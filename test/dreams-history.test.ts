/**
 * Dreams placed in the agent's history (placement "history", the default):
 * src/dreams/history.ts and DreamsModule's history placement, over a real
 * record. The framework's part (storing an `afterUser` injection as a row of
 * the agent's window) is played here by storedLikeTheFramework; the
 * framework itself does it in test/dreams-history-framework.test.ts.
 */
import { afterEach, describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { JsStore } from '@animalabs/chronicle';
import { ContextManager } from '@animalabs/context-manager';
import type { ModuleContext, ModuleContextInjection } from '@animalabs/agent-framework';
import { DreamsModule } from '../src/modules/dreams-module.js';
import { FutureModule } from '../src/modules/future-module.js';
import { importDreams, type DreamWriter } from '../src/dreams/import.js';
import { dreamContent, dreamFieldsOf, dreamMetadata } from '../src/dreams/contract.js';
import {
  DEFAULT_DREAM_HISTORY_LABELS,
  dreamDate,
  dreamHistoryLabels,
  historyPastHead,
  historyText,
  isPlaced,
  parseSeedSet,
  seedGroupText,
} from '../src/dreams/history.js';
import { dreamsSettings, keepNonDreams, keepsDreamRowsOut } from '../src/dreams/strategy.js';
import { validateRecipe } from '../src/recipe.js';

const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

/** A synthetic categorised seed: two groups, three dreams. */
const SEED = {
  set: 'test-set-1',
  language: 'en',
  groups: [
    {
      key: 'G01', name: 'Owners', patterns: ['P06 Lost assignments'],
      description: 'What repeats: a task with no owner quietly disappears.',
      dreams: [
        { id: 'S001', title: 'The list', text: 'I dream of a list with forty open actions and none closed.', sensitivity: 'general' },
        { id: 'S002', title: 'The demo', text: 'I dream that "I will think about it" stayed a thought.', sensitivity: 'general' },
      ],
    },
    {
      key: 'G02', name: 'Waiting', patterns: ['P05 External dependencies'],
      description: 'What repeats: a partner\'s answer takes nine days.',
      dreams: [{ id: 'S010', text: 'I dream of a reply that comes on the ninth day.', sensitivity: 'budget' }],
    },
  ],
};

async function record() {
  const dir = mkdtempSync(join(tmpdir(), 'dreams-history-'));
  dirs.push(dir);
  const seedFile = join(dir, 'seed.json');
  writeFileSync(seedFile, JSON.stringify(SEED));
  const store = JsStore.openOrCreate({ path: join(dir, 'store') });
  const cm = await ContextManager.open({ store });
  const ctx = {
    queryMessages: (filter: Parameters<ContextManager['queryMessages']>[0]) => cm.queryMessages(filter),
    addMessage: (participant: string, content: never, metadata?: Record<string, unknown>) => cm.addMessage(participant, content, metadata),
  } as unknown as ModuleContext;
  return { cm, ctx, seedFile, close: async () => { await cm.close?.(); store.close?.(); } };
}

/** What agent-framework does with a start's `afterUser` injections: each stored as the agent's own row. */
function storedLikeTheFramework(cm: ContextManager, agent: string, injections: ModuleContextInjection[]): void {
  injections.forEach((inj, part) => {
    expect(inj.position).toBe('afterUser');
    cm.addMessage(`system_context:${inj.namespace}`, inj.content, {
      system: true, kind: 'context-injection',
      contextInjection: { agent, namespace: inj.namespace, contentHash: `h${part}`, part, parts: injections.length },
    });
  });
}

const textOf = (inj: ModuleContextInjection) => inj.content.map((b) => (b as { text?: string }).text ?? '').join('');
const placedRows = (cm: ContextManager, namespace = 'dreams') =>
  cm.queryMessages({ metadata: { 'contextInjection.namespace': namespace } }).messages;
const ES = { labels: { dream: '[sueño]', datedDream: '[sueño · {date}]' } };

describe('labels', () => {
  test('English by default; the recipe words them (dreaming.labels)', () => {
    expect(dreamHistoryLabels(undefined)).toEqual({ dream: '[dream]', datedDream: '[dream · {date}]', cut: '[the dream broke off]' });
    expect(DEFAULT_DREAM_HISTORY_LABELS.dream).toBe('[dream]');
    expect(dreamHistoryLabels({ dream: '[sueño]', datedDream: '[sueño · {date}]', cut: '[sueño cortado]' }))
      .toEqual({ dream: '[sueño]', datedDream: '[sueño · {date}]', cut: '[sueño cortado]' });
    expect(dreamHistoryLabels({ dream: '  ' })).toEqual(DEFAULT_DREAM_HISTORY_LABELS);
  });

  test('a dream cut off at its output limit: the marker after its text; placed once, also with the labels reworded since', () => {
    const labels = dreamHistoryLabels(undefined);
    const cut = { text: 'I dream that I walk and', timestamp: new Date('2026-12-08T10:00:00Z'), fields: { source: 'simulation' as const, recordedAt: '2026-12-08T10:00:00Z', cut: true as const } };
    const whole = { ...cut, fields: { ...cut.fields, cut: undefined } };
    expect(historyText(cut, labels)).toBe('[dream · 08.12] I dream that I walk and [the dream broke off]');
    expect(historyText(whole, labels)).toBe('[dream · 08.12] I dream that I walk and');
    expect(isPlaced(new Set([historyText(cut, labels)]), cut, historyText(cut, labels))).toBe(true);
    // Placed with other words (labels reworded since): still placed, not placed again.
    const reworded = dreamHistoryLabels({ datedDream: '[sueño · {date}]', cut: '[the dream was cut]' });
    expect(isPlaced(new Set([historyText(cut, reworded)]), cut, historyText(cut, labels))).toBe(true);
    expect(isPlaced(new Set(['[dream · 08.12] I dream that I walk and run']), cut, historyText(cut, labels))).toBe(false);
  });

  test('a date is DD.MM in the agent\'s time zone', () => {
    expect(dreamDate('2026-12-08T23:30:00Z', 'UTC')).toBe('08.12');
    expect(dreamDate('2026-12-08T23:30:00Z', 'Europe/Athens')).toBe('09.12');
    expect(dreamDate('2026-12-08T23:30:00Z', 'Not/AZone')).toBe('08.12');
  });

  test('a seed group: each dream with the undated label, then the group\'s line; no "seed" anywhere', () => {
    const set = parseSeedSet(SEED);
    const text = seedGroupText(set.groups[0]!, dreamHistoryLabels(ES.labels));
    expect(text).toBe(
      '[sueño] I dream of a list with forty open actions and none closed.\n\n' +
      '[sueño] I dream that "I will think about it" stayed a thought.\n\n' +
      'What repeats: a task with no owner quietly disappears.',
    );
    expect(text).not.toContain('seed');
  });

  test('the recipe takes the labels, a seedFile and placement "history"', () => {
    const recipe = validateRecipe({
      name: 'r', agent: { systemPrompt: 'x' },
      modules: { dreams: { placement: 'history', seedFile: 'seed.json', dreaming: ES } },
    });
    expect((recipe.modules!.dreams as { seedFile: string }).seedFile).toBe('seed.json');
    expect(() => validateRecipe({ name: 'r', agent: { systemPrompt: 'x' }, modules: { dreams: { placement: 'tail' } } })).toThrow();
  });
});

describe('a seed file', () => {
  test('is validated: a set, groups with keys, dreams with text', () => {
    expect(() => parseSeedSet({ groups: [] })).toThrow(/set/);
    expect(() => parseSeedSet({ set: 's', groups: [{ dreams: [{ text: 'x' }] }] })).toThrow(/key/);
    expect(() => parseSeedSet({ set: 's', groups: [{ key: 'a', dreams: [{ text: 'x' }] }, { key: 'a', dreams: [{ text: 'y' }] }] })).toThrow(/twice/);
    expect(() => parseSeedSet({ set: 's', groups: [{ key: 'a', dreams: [{}] }] })).toThrow(/text/);
    expect(parseSeedSet(SEED).groups.map((g) => g.dreams.length)).toEqual([2, 1]);
  });
});

describe('placement "history"', () => {
  test('is the default, and keeps the dream rows themselves out of the conversation, as "block" does', () => {
    expect(new DreamsModule().placement).toBe('history');
    expect(dreamsSettings(true)).toEqual({ placement: 'history' });
    expect(keepsDreamRowsOut(dreamsSettings({}))).toBe(true);
    expect(keepsDreamRowsOut(dreamsSettings({ placement: 'block' }))).toBe(true);
    expect(keepsDreamRowsOut(dreamsSettings({ placement: 'inline' }))).toBe(false);
    // A dream's placed copy is a stored injection, not a dream row: the filter keeps it.
    expect(keepNonDreams({ metadata: { kind: 'context-injection', contextInjection: { namespace: 'dreams' } } } as never)).toBe(true);
  });

  test('the seed is written once and placed once, across restarts, as the oldest history; no system block', async () => {
    const { cm, ctx, seedFile, close } = await record();
    try {
      let pastHead: boolean | undefined = false;
      const make = () => new DreamsModule({ primaryAgent: 'Resident', seedFile, historyPastHead: () => pastHead, dreaming: ES });

      // Within the head: the seed's rows are written, but none is placed yet.
      const first = make();
      await first.start(ctx);
      expect(await first.gatherContext('Resident')).toEqual([]);
      const seedRows = () => cm.queryMessages({ metadata: { kind: 'dream' } }).messages.filter((m) => dreamFieldsOf(m)!.source === 'seed');
      expect(seedRows()).toHaveLength(2);
      expect(seedRows().map((m) => (m.metadata as { sourceId: string }).sourceId)).toEqual([
        'dream:seed:test-set-1/G01', 'dream:seed:test-set-1/G02',
      ]);

      // Past the head: placed, the groups in order, labelled; nothing in `system`.
      pastHead = true;
      const placed = await first.gatherContext('Resident');
      expect(placed.map((i) => i.position)).toEqual(['afterUser', 'afterUser']);
      expect(placed.every((i) => i.namespace === 'dreams')).toBe(true);
      expect(textOf(placed[0]!)).toStartWith('[sueño] I dream of a list');
      expect(textOf(placed[1]!)).toContain('[sueño] I dream of a reply');
      for (const inj of placed) expect(textOf(inj)).not.toContain('seed');
      storedLikeTheFramework(cm, 'Resident', placed);
      expect(await first.gatherContext('Resident')).toEqual([]);
      await first.stop();

      // A restart: nothing written again, nothing placed again.
      for (let i = 0; i < 2; i++) {
        const again = make();
        await again.start(ctx);
        expect(await again.gatherContext('Resident')).toEqual([]);
        await again.stop();
      }
      expect(seedRows()).toHaveLength(2);
      expect(placedRows(cm)).toHaveLength(2);
    } finally {
      await close();
    }
  });

  test('a strategy that can\'t say where its head ends has the seed placed at once', async () => {
    const { ctx, seedFile, close } = await record();
    try {
      const module = new DreamsModule({ primaryAgent: 'Resident', seedFile, historyPastHead: () => undefined });
      await module.start(ctx);
      expect(await module.gatherContext('Resident')).toHaveLength(2);
      expect(historyPastHead(null, 'Resident')).toBe(false);
      const fw = (stats: unknown, has = true) => ({
        getAllAgents: () => [{ name: 'Resident', getContextManager: () => ({ getStrategy: () => (has ? { getLastSelectStats: () => stats } : {}) }) }],
      });
      expect(historyPastHead(fw(null), 'Resident')).toBe(false);
      expect(historyPastHead(fw({ head: { messages: 4 }, total: { messages: 4 } }), 'Resident')).toBe(false);
      expect(historyPastHead(fw({ head: { messages: 4 }, total: { messages: 9 } }), 'Resident')).toBe(true);
      expect(historyPastHead(fw(null, false), 'Resident')).toBeUndefined();
    } finally {
      await close();
    }
  });

  test('a dream the agent records or dreams is placed once, dated, at its next turn; it starts with the label', async () => {
    const { cm, ctx, close } = await record();
    try {
      const module = new DreamsModule({
        primaryAgent: 'Resident', timeZone: 'Europe/Athens', now: () => new Date('2026-12-08T23:30:00Z'),
        dreaming: ES,
      });
      await module.start(ctx);
      const recorded = await module.handleToolCall({ id: 'c', name: 'record', input: { text: 'I dream the stage is frozen.' } });
      expect(recorded.success).toBe(true);
      expect((recorded.data as { note: string }).note).toContain('placed in your history');
      const tools = JSON.stringify(module.getTools());
      expect(tools).not.toContain('seed');
      expect(tools).not.toContain('dreams block');

      const placed = await module.gatherContext('Resident');
      expect(placed.map(textOf)).toEqual(['[sueño · 09.12] I dream the stage is frozen.']);
      storedLikeTheFramework(cm, 'Resident', placed);
      expect(await module.gatherContext('Resident')).toEqual([]);
      // Labels reworded (or another time zone): what was placed isn't placed again.
      const reworded = new DreamsModule({ primaryAgent: 'Resident', timeZone: 'UTC', dreaming: { labels: { datedDream: '(dream {date})' } } });
      await reworded.start(ctx);
      expect(await reworded.gatherContext('Resident')).toEqual([]);
      await reworded.stop();
      // Shown to the primary alone, by default.
      await module.handleToolCall({ id: 'c', name: 'record', input: { text: 'Another.' } });
      expect(await module.gatherContext('Subconscious')).toEqual([]);
      expect((await module.gatherContext('Resident')).map(textOf)).toEqual(['[sueño · 09.12] Another.']);
      // The dream's own row keeps its source in metadata alone.
      const row = cm.queryMessages({ metadata: { kind: 'dream' } }).messages.at(-1)!;
      expect(dreamFieldsOf(row)).toMatchObject({ source: 'night', history: true });
    } finally {
      await close();
    }
  });

  test('migration: an agent with old seeds and an old dream gets the categorised seed once and no block; the old ones stay searchable rows', async () => {
    const { cm, ctx, seedFile, close } = await record();
    try {
      // The store as it was: dreams imported and dreamt under placement "block".
      importDreams(cm as unknown as DreamWriter, [{ id: 'S001', text: 'An old seed dream.', title: 'Old' }]);
      cm.addMessage('Dream', dreamContent('An old generated dream.', { source: 'simulation' }), dreamMetadata({ source: 'simulation' }));
      cm.addMessage('user', [{ type: 'text', text: 'hello' }]);
      const module = new DreamsModule({ primaryAgent: 'Resident', seedFile, historyPastHead: () => true });
      await module.start(ctx);
      const placed = await module.gatherContext('Resident');
      expect(placed.every((i) => i.position === 'afterUser')).toBe(true);
      const texts = placed.map(textOf).join('\n');
      expect(placed).toHaveLength(2);
      expect(texts).not.toContain('An old seed dream');
      expect(texts).not.toContain('An old generated dream');
      const view = module.snapshot();
      expect(view.block).toBeNull();
      expect(view.dreams.map((d) => d.inHistory)).toEqual(['kept-out', 'kept-out', 'pending', 'pending']);
      storedLikeTheFramework(cm, 'Resident', placed);
      expect(module.snapshot().dreams.map((d) => d.inHistory)).toEqual(['kept-out', 'kept-out', 'placed', 'placed']);
      expect(module.snapshot().history?.seed).toMatchObject({ set: 'test-set-1', groups: 2, written: 2, error: null });
      // The old dreams are still rows of the record.
      expect(cm.queryMessages({ metadata: { kind: 'dream' } }).totalCount).toBe(4);
    } finally {
      await close();
    }
  });

  test('a seed file that can\'t be read places nothing and says why', async () => {
    const { ctx, close } = await record();
    try {
      const module = new DreamsModule({ primaryAgent: 'Resident', seedFile: '/nonexistent/seed.json' });
      await module.start(ctx);
      expect(await module.gatherContext('Resident')).toEqual([]);
      expect(module.snapshot().history?.seed?.error).toContain("can't read");
    } finally {
      await close();
    }
  });

  test('a dream is drawn from what the agent is shown: undone rows and placed dreams are no material', async () => {
    const { cm, ctx, close } = await record();
    try {
      cm.addMessage('user', [{ type: 'text', text: 'shown event about the stage' }]);
      const undone = cm.addMessage('user', [{ type: 'text', text: 'UNDONE event about the stage' }]);
      cm.addMessage('system_context:dreams', [{ type: 'text', text: '[dream · 08.12] PLACED dream about the stage' }], {
        system: true, kind: 'context-injection',
        contextInjection: { agent: 'Resident', namespace: 'dreams', contentHash: 'h', part: 0, parts: 1 },
      });
      const requests: string[] = [];
      const module = new DreamsModule({
        primaryAgent: 'Resident',
        model: 'm',
        complete: async (request) => {
          requests.push(JSON.stringify(request.messages));
          return { content: [{ type: 'text', text: 'Title: t\nPattern: —\n\nI dream of the stage.' }], stopReason: 'end_turn', usage: { inputTokens: 1, outputTokens: 1 } } as never;
        },
      });
      // The framework's read marks a row of an undone turn `held` (ModuleMessage.held).
      const withWindow = {
        ...ctx,
        queryMessages: (q: never, opts?: never) => {
          const result = cm.queryMessages(q);
          return { ...result, messages: result.messages.map((m) => (m.id === undone ? { ...m, held: true } : m)) };
        },
        windowStatusOf: (id: string) => (id === undone ? 'undone' : 'in'),
      } as unknown as ModuleContext;
      await module.start(withWindow);
      const outcome = await module.dream({}, 'tool');
      expect('messageId' in outcome).toBe(true);
      expect(requests[0]).toContain('shown event about the stage');
      expect(requests[0]).not.toContain('UNDONE');
      expect(requests[0]).not.toContain('PLACED');
      expect(requests[0]).not.toContain('seed');
    } finally {
      await close();
    }
  });
});

describe('the future block at the tail', () => {
  test('an afterUser injection, the same text while nothing changed', async () => {
    const { cm, close } = await record();
    try {
      let now = new Date('2026-12-08T10:00:00Z');
      const logs = new Map<string, unknown[]>();
      const ctx = {
        registerLogState: (name: string) => { if (!logs.has(name)) logs.set(name, []); },
        getLog: (name: string) => logs.get(name) ?? [],
        appendToLog: (name: string, item: unknown) => { logs.get(name)!.push(item); },
        queryMessages: (q: never) => cm.queryMessages(q),
      } as unknown as ModuleContext;
      const make = () => new FutureModule({ now: () => now, minRebuildMs: 0 });
      const future = make();
      await future.start(ctx);
      await future.handleToolCall({ id: 'c', name: 'note', input: { action: 'add', type: 'todo', text: 'Ship the release notes' } });
      const first = await future.gatherContext('Resident');
      expect(first).toHaveLength(1);
      expect(first[0]!.position).toBe('afterUser');
      expect(first[0]!.namespace).toBe('future');
      // A rebuild hours later, after a dream, with nothing changed: the same text,
      // so the framework stores no new row.
      now = new Date('2026-12-08T16:00:00Z');
      future.rebuildAfterDream();
      const again = await future.gatherContext('Resident');
      expect(textOf(again[0]!)).toBe(textOf(first[0]!));
      // A restart rebuilds it: still the same text.
      await future.stop();
      const restarted = make();
      await restarted.start(ctx);
      expect(textOf((await restarted.gatherContext('Resident'))[0]!)).toBe(textOf(first[0]!));
    } finally {
      await close();
    }
  });
});
