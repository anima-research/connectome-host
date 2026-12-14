import { afterEach, describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { JsStore } from '@animalabs/chronicle';
import { ContextManager, DEFAULT_DREAM_RECALL_RULE } from '@animalabs/context-manager';
import type { ModuleContext } from '@animalabs/agent-framework';
import { DreamsModule, readDreams, renderDreamsBlock, DEFAULT_DREAMS_HEADER, DEFAULT_DREAMS_LABELS, DEFAULT_MAX_BLOCK_CHARS } from '../src/modules/dreams-module.js';
import { importDreams, type DreamWriter } from '../src/dreams/import.js';
import { dreamFieldsOf, isDreamMessage, type DreamRow } from '../src/dreams/contract.js';
import { buildFrameworkStrategy } from '../src/framework-strategy.js';
import { keepNonDreams, strategyViewFilterSupported } from '../src/dreams/strategy.js';
import { validateRecipe } from '../src/recipe.js';

const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

async function record() {
  const dir = mkdtempSync(join(tmpdir(), 'dreams-module-'));
  dirs.push(dir);
  const store = JsStore.openOrCreate({ path: join(dir, 'store') });
  const cm = await ContextManager.open({ store });
  /** The parts of a module context the dreams module uses, over a real record. */
  const ctx = {
    queryMessages: (filter: Parameters<ContextManager['queryMessages']>[0]) => cm.queryMessages(filter),
    addMessage: (participant: string, content: never, metadata?: Record<string, unknown>) => cm.addMessage(participant, content, metadata),
  } as unknown as ModuleContext;
  return { cm, ctx, close: async () => { await cm.close?.(); store.close?.(); } };
}

const row = (n: number, fields: Partial<DreamRow['fields']> = {}, text = `dream ${n} ` + 'words '.repeat(20)): DreamRow => ({
  id: `m${n}`, sequence: n, timestamp: new Date(0), text, fields: { source: 'seed', id: `S${String(n).padStart(3, '0')}`, title: `Title ${n}`, recordedAt: '2026-12-08T00:00:00Z', ...fields },
});

describe('renderDreamsBlock', () => {
  test('no dreams, no block', () => {
    expect(renderDreamsBlock([])).toBeNull();
  });

  test('header first, then dreams with their source; non-general sensitivity is marked with its note', () => {
    const text = renderDreamsBlock([
      row(1, { sensitivity: 'general' }),
      row(2, { sensitivity: 'budget' }),
      row(3, { source: 'night', id: undefined, title: undefined, recordedAt: '2026-12-09T03:00:00Z' }),
    ], { sensitivityNotes: { budget: 'only with Alice and Bob' } })!;
    expect(text.startsWith(DEFAULT_DREAMS_HEADER)).toBe(true);
    expect(text).toContain('[S001 · seed] Title 1\n<dream>\ndream 1');
    expect(text).not.toContain('sensitivity: general');
    expect(text).toContain('[S002 · seed · sensitivity: budget — only with Alice and Bob] Title 2');
    expect(text).toContain('[#3 · night · 2026-12-09]\n<dream>\ndream 3');
    expect(text.indexOf('S001')).toBeLessThan(text.indexOf('S002'));
  });

  test('several sensitivities in one ("budget; people") are each marked, their notes once', () => {
    const text = renderDreamsBlock([row(1, { sensitivity: 'budget; people' })], {
      sensitivityNotes: { budget: 'only with Alice and Bob', people: 'only with Alice and Bob' },
    })!;
    expect(text).toContain('[S001 · seed · sensitivity: budget, people — only with Alice and Bob] Title 1');
  });

  test('over budget: the newest in full, the older by title only', () => {
    const dreams = Array.from({ length: 30 }, (_, i) => row(i + 1));
    const text = renderDreamsBlock(dreams, { maxBlockChars: 1800, header: '# Dreams' })!;
    expect(text.length).toBeLessThanOrEqual(1800);
    expect(text).toContain('[S030 · seed] Title 30\n<dream>\ndream 30');
    expect(text).not.toContain('dream 1 ');
    expect(text).toMatch(/Dreams shown by title only \(\d+\): history--search with dreams: "only" finds them in full\./);
    expect(text).toContain('- [S001 · seed] Title 1 (title only)');
  });

  test('a dream of 1 MB is cut to maxDreamChars, with where to read it whole; the block stays within maxBlockChars', () => {
    const text = renderDreamsBlock([row(1, {}, 'x'.repeat(1_000_000))])!;
    expect(text.length).toBeLessThanOrEqual(DEFAULT_MAX_BLOCK_CHARS);
    expect(text).toContain(`${'x'.repeat(4000)}${DEFAULT_DREAMS_LABELS.cut}`);
    expect(text).not.toContain('x'.repeat(4001));
    const smaller = renderDreamsBlock([row(1, {}, 'x'.repeat(5000))], { maxDreamChars: 100 })!;
    expect(smaller).toContain(`${'x'.repeat(100)}${DEFAULT_DREAMS_LABELS.cut}`);
  });

  test('a dream over the block is shown by title; titles over it leave the oldest out, said in a line', () => {
    const one = renderDreamsBlock([row(1, {}, 'x'.repeat(3000))], { maxBlockChars: 1000, header: '# Dreams' })!;
    expect(one.length).toBeLessThanOrEqual(1000);
    expect(one).toContain('(title only)');
    const many = Array.from({ length: 500 }, (_, i) => row(i + 1));
    const text = renderDreamsBlock(many, { maxBlockChars: 3000, header: '# Dreams' })!;
    expect(text.length).toBeLessThanOrEqual(3000);
    expect(text).toContain('Title 500');
    expect(text).not.toContain('Title 1 ');
    expect(text).toMatch(/The oldest dreams \(\d+\) didn't fit even by title/);
  });
});

describe('DreamsModule', () => {
  test('shows the record\'s dreams in one system block, apart from events', async () => {
    const { cm, ctx, close } = await record();
    try {
      cm.addMessage('User', [{ type: 'text', text: 'an event' }]);
      importDreams(cm as unknown as DreamWriter, [{ id: 'S001', title: 'First', text: 'I dream that…', sensitivity: 'people' }]);
      const module = new DreamsModule({ placement: 'block', sensitivityNotes: { people: 'only with Alice and Bob' } });
      await module.start(ctx);
      const injections = await module.gatherContext('Resident');
      expect(injections).toHaveLength(1);
      expect(injections[0]!.namespace).toBe('dreams');
      expect(injections[0]!.position).toBe('system');
      const text = (injections[0]!.content[0] as { text: string }).text;
      expect(text).toContain('[S001 · seed · sensitivity: people — only with Alice and Bob] First\n<dream>\nI dream that…\n</dream>');
      expect(text).not.toContain('an event');
      expect(readDreams(ctx)).toHaveLength(1);
    } finally {
      await close();
    }
  });

  test('the block stays byte-identical until a dream is recorded, which shows at the next gather', async () => {
    const { cm, ctx, close } = await record();
    try {
      const module = new DreamsModule({ placement: 'block', now: () => new Date('2026-12-09T03:00:00Z') });
      await module.start(ctx);
      expect(await module.gatherContext('Resident')).toEqual([]);

      const recorded = await module.handleToolCall({ id: 'c1', name: 'record', input: { text: 'I dreamt of the sea.', title: 'The sea' } });
      expect(recorded.success).toBe(true);
      // The answer marks the call's text as a dream, beside the unwrapped argument.
      expect((recorded.data as { dream: string }).dream).toMatch(/^<dream\b[\s\S]*dreams--record[\s\S]*<\/dream>$/);
      const stored = cm.getAllMessages().filter(isDreamMessage);
      expect(stored).toHaveLength(1);
      expect(dreamFieldsOf(stored[0])).toMatchObject({ source: 'night', title: 'The sea', recordedAt: '2026-12-09T03:00:00.000Z' });

      const first = await module.gatherContext('Resident');
      expect((first[0]!.content[0] as { text: string }).text).toContain('I dreamt of the sea.');
      // An event in the record doesn't change the block.
      cm.addMessage('User', [{ type: 'text', text: 'later event' }]);
      expect(await module.gatherContext('Resident')).toEqual(first);
    } finally {
      await close();
    }
  });

  test('record refuses a missing text and the reserved "seed" source', async () => {
    const { ctx, close } = await record();
    try {
      const module = new DreamsModule();
      await module.start(ctx);
      const noText = await module.handleToolCall({ id: 'c', name: 'record', input: {} });
      expect(noText.success).toBe(false);
      const seed = await module.handleToolCall({ id: 'c', name: 'record', input: { text: 'x', source: 'seed' } });
      expect(seed.success).toBe(false);
      expect(seed.error).toContain('"source" is "night" or "other"');
      // The agent's words never name the source its first dreams came from.
      expect(seed.error).not.toContain('seed');
      const unknown = await module.handleToolCall({ id: 'c', name: 'nope', input: {} });
      expect(unknown.success).toBe(false);
      // Over maxDreamChars (default 4000): refused, nothing written.
      const long = await module.handleToolCall({ id: 'c', name: 'record', input: { text: 'x'.repeat(1_000_000) } });
      expect(long.success).toBe(false);
      expect(long.error).toContain('over the 4000');
      expect(readDreams(ctx)).toHaveLength(0);
    } finally {
      await close();
    }
  });
});

describe('modules.dreams in the recipe and the strategy', () => {
  const recipe = (modules: Record<string, unknown>, strategy?: Record<string, unknown>) =>
    validateRecipe({ name: 'dreams', agent: { systemPrompt: 'sys', ...(strategy ? { strategy } : {}) }, modules });
  const configOf = (s: object) => (s as { config?: Record<string, unknown> }).config ?? {};

  test('the recipe takes true or an object, and refuses an unknown key', () => {
    expect(recipe({ dreams: true, future: true }).modules?.dreams).toBe(true);
    expect(recipe({ dreams: { placement: 'inline', maxBlockChars: 100, sensitivityNotes: { budget: 'x' } } }).modules?.dreams)
      .toMatchObject({ placement: 'inline' });
    expect(() => recipe({ dreams: { placment: 'block' } })).toThrow();
    expect(() => recipe({ future: { minRebuildMs: -1 } })).toThrow();
  });

  test('dreams on: the strategy leaves dream rows out and compression gets the dream rule', () => {
    const strategy = buildFrameworkStrategy(recipe({ dreams: true }), 'm', 'UTC');
    expect((strategy as { viewFilter?: unknown }).viewFilter).toBe(keepNonDreams);
    expect(configOf(strategy).dreamRecallRule).toBe(true);
    // The rule `true` stands for names a dream tool's text as a dream.
    expect(DEFAULT_DREAM_RECALL_RULE).toContain('dreams--record');
    expect(keepNonDreams({ metadata: { kind: 'dream' } } as never)).toBe(false);
    expect(keepNonDreams({ metadata: {} } as never)).toBe(true);
  });

  test('placement inline keeps dreams in view; the recipe\'s own rule wins; dreams off changes nothing', () => {
    const inline = buildFrameworkStrategy(recipe({ dreams: { placement: 'inline' } }), 'm', 'UTC');
    expect((inline as { viewFilter?: unknown }).viewFilter).toBeUndefined();
    expect(configOf(inline).dreamRecallRule).toBe(true);
    const own = buildFrameworkStrategy(recipe({ dreams: true }, { dreamRecallRule: false }), 'm', 'UTC');
    expect(configOf(own).dreamRecallRule).toBe(false);
    const off = buildFrameworkStrategy(recipe({}), 'm', 'UTC');
    expect((off as { viewFilter?: unknown }).viewFilter).toBeUndefined();
    expect(configOf(off).dreamRecallRule).toBeUndefined();
  });

  // The host needs a context-manager that composes a strategy's own
  // viewFilter (ContextStrategy.viewFilter): this runs, never skipped. Against a
  // context-manager without it the premise below fails loudly.
  test('end to end: a compile carries events, not dreams', async () => {
    expect(strategyViewFilterSupported()).toBe(true);
    const dir = mkdtempSync(join(tmpdir(), 'dreams-compile-'));
    dirs.push(dir);
    const strategy = buildFrameworkStrategy(recipe({ dreams: true }, { type: 'passthrough' }), 'm', 'UTC');
    const cm = await ContextManager.open({ path: join(dir, 'store'), strategy: strategy as never });
    try {
      cm.addMessage('User', [{ type: 'text', text: 'EVENT-TEXT' }]);
      importDreams(cm as unknown as DreamWriter, [{ id: 'S001', text: 'DREAM-TEXT' }]);
      const compiled = JSON.stringify((await cm.compile()).messages);
      expect(compiled).toContain('EVENT-TEXT');
      expect(compiled).not.toContain('DREAM-TEXT');
      expect(cm.getAllMessages()).toHaveLength(2);
    } finally {
      cm.close();
    }
  });
});

describe('DreamsModule after a rollback, an undo or a branch switch', () => {
  test('the block follows the record\'s dreams with no restart: one taken back, one written past the module', async () => {
    const { cm, ctx, close } = await record();
    try {
      importDreams(cm as unknown as DreamWriter, [{ id: 'S001', text: 'I dream of the sea.', title: 'The sea' }]);
      const module = new DreamsModule({ placement: 'block' });
      await module.start(ctx);
      const text = async () => ((await module.gatherContext('Resident'))[0]?.content[0] as { text: string } | undefined)?.text ?? '';
      expect(await text()).toContain('The sea');
      // Written past the module (as an import, or another branch's): shown without a restart.
      const later = importDreams(cm as unknown as DreamWriter, [{ id: 'S002', text: 'I dream of a forest.', title: 'The forest' }]);
      expect(later.imported).toEqual(["S002"]);
      expect(await text()).toContain('The forest');
      // Taken back (a rollback or an undo removes the row): gone from the block.
      const row = cm.getAllMessages().find((m) => dreamFieldsOf(m)?.id === 'S002')!;
      cm.removeMessage(row.id);
      const after = await text();
      expect(after).toContain('The sea');
      expect(after).not.toContain('The forest');
    } finally {
      await close();
    }
  });
});
