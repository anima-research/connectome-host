/**
 * The dreamer's examples are seed dreams and the agent's own generated
 * dreams, the own ones' share growing with how many there are (never the 2
 * newest); and a dream of mode "memory" is dreamt around one of the agent's
 * compressed memories (a summary), chosen at random, not one of the last
 * dreamt of, and is refused while there are none.
 */
import { afterEach, describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { JsStore } from '@animalabs/chronicle';
import { ContextManager } from '@animalabs/context-manager';
import type { ModuleContext } from '@animalabs/agent-framework';
import type { NormalizedRequest, NormalizedResponse } from '@animalabs/membrane';
import { DreamsModule, readDreams } from '../src/modules/dreams-module.js';
import { importDreams, type DreamWriter } from '../src/dreams/import.js';
import { dreamMetadata, dreamContent, type DreamRow } from '../src/dreams/contract.js';
import {
  DEFAULT_DREAMING,
  DEFAULT_MEMORY_DREAMING_PROMPT,
  OWN_ECHO_GUARD,
  RECENT_MEMORIES,
  chooseMaterial,
  chooseMemory,
  dreamRequest,
  dreamingSettings,
  ownShare,
  rememberMemory,
  type DreamEvent,
  type DreamMemory,
} from '../src/dreams/dreaming.js';
import { memoriesOf, summaryMemories } from '../src/dreams/memories.js';
import { validateRecipe } from '../src/recipe.js';

const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

const ev = (n: number, text: string): DreamEvent => ({ id: `e${n}`, sequence: n, participant: 'Alice', timestamp: new Date(Date.UTC(2026, 11, 1, 10, n)), text });
const seed = (n: number, pattern?: string): DreamRow => ({
  id: `m${100 + n}`, sequence: 100 + n, timestamp: new Date(0), text: `I dream of the sea ${n}`,
  fields: { source: 'seed', id: `S${n}`, title: `Dream ${n}`, recordedAt: '', ...(pattern ? { pattern } : {}) },
});
const own = (n: number, text = `I dream own ${n}`): DreamRow => ({
  id: `o${n}`, sequence: 1000 + n, timestamp: new Date(0), text,
  fields: { source: 'simulation', title: `Own ${n}`, recordedAt: '' },
});
const seeds = Array.from({ length: 10 }, (_, i) => seed(i + 1));
const owns = (n: number) => Array.from({ length: n }, (_, i) => own(i + 1));
const events = [ev(1, 'The release waits'), ev(2, 'Lunch')];

describe('examples: seed dreams and the agent\'s own', () => {
  test('the own share grows with how many own dreams there are, up to maxOwnShare', () => {
    const s = { ownHalf: 12, maxOwnShare: 0.75 };
    expect(ownShare(0, s)).toBe(0);
    expect(ownShare(12, s)).toBeCloseTo(0.5);
    expect(ownShare(4, s)).toBeCloseTo(0.25);
    expect(ownShare(1000, s)).toBe(0.75);
    const shares = [0, 3, 6, 12, 24, 48, 200].map((n) => ownShare(n, s));
    for (let i = 1; i < shares.length; i++) expect(shares[i]!).toBeGreaterThanOrEqual(shares[i - 1]!);

    // And so the count of own examples among k = settings.seeds.
    const k = { ...DEFAULT_DREAMING, seeds: 4 };
    const ownCount = (n: number) => chooseMaterial(events, [...seeds, ...owns(n)], {}, k).seeds.filter((d) => d.fields.source === 'simulation').length;
    expect(ownCount(0)).toBe(0);
    expect(ownCount(3)).toBe(1); // 3/15 = 0.2 → round(0.8) = 1
    expect(ownCount(12)).toBe(2); // 0.5 → 2
    expect(ownCount(200)).toBe(3); // 0.75 → 3
    for (const n of [0, 3, 12, 200]) expect(chooseMaterial(events, [...seeds, ...owns(n)], {}, k).seeds).toHaveLength(4);
  });

  test('defaults: ownHalf 12, maxOwnShare 0.75; the recipe overrides them, and the schema takes them', () => {
    expect(DEFAULT_DREAMING).toMatchObject({ ownHalf: 12, maxOwnShare: 0.75 });
    expect(dreamingSettings({ ownHalf: 4, maxOwnShare: 0.5 })).toMatchObject({ ownHalf: 4, maxOwnShare: 0.5 });
    const recipe = (dreaming: unknown) => ({ name: 'r', agent: { systemPrompt: 'x' }, modules: { dreams: { dreaming } } });
    expect(() => validateRecipe(recipe({ ownHalf: 4, maxOwnShare: 0.5, memoryPrompt: 'Dream it.', labels: { memory: 'A recollection' } }))).not.toThrow();
    expect(() => validateRecipe(recipe({ maxOwnShare: 1.5 }))).toThrow();
    expect(() => validateRecipe(recipe({ ownHalf: 0 }))).toThrow();
  });

  test('maxOwnShare 0: seed dreams alone', () => {
    const m = chooseMaterial(events, [...seeds, ...owns(100)], {}, { ...DEFAULT_DREAMING, maxOwnShare: 0 });
    expect(m.seeds.every((d) => d.fields.source === 'seed')).toBe(true);
  });

  test(`the ${OWN_ECHO_GUARD} newest own dreams are never examples`, () => {
    const all = owns(40);
    const newest = new Set(all.slice(-OWN_ECHO_GUARD).map((d) => d.id));
    for (let rotation = 0; rotation < 60; rotation++) {
      const m = chooseMaterial(events, [...seeds, ...all], {}, { ...DEFAULT_DREAMING, seeds: 4, maxOwnShare: 1 }, rotation);
      expect(m.seeds.some((d) => newest.has(d.id))).toBe(false);
    }
    // Hit by the theme or not, the newest stay out.
    const themed = [...owns(5), own(6, 'I dream of the contractor'), own(7, 'I dream of the contractor again')];
    const m = chooseMaterial(events, themed, { theme: 'contractor' }, { ...DEFAULT_DREAMING, maxOwnShare: 1 });
    expect(m.seeds.map((d) => d.id)).not.toContain('o6');
    expect(m.seeds.map((d) => d.id)).not.toContain('o7');
    // With only the 2 newest own dreams, the examples are all seeds.
    expect(chooseMaterial(events, [...seeds, ...owns(2)], {}, { ...DEFAULT_DREAMING, maxOwnShare: 1 }).seeds.every((d) => d.fields.source === 'seed')).toBe(true);
  });

  test('own dreams the theme hits are preferred; with no theme they rotate', () => {
    const pool = [...owns(20), own(21, 'I dream of the contractor in the fog'), ...[22, 23, 24].map((n) => own(n))];
    const m = chooseMaterial(events, [...seeds, ...pool], { theme: 'contractor' }, { ...DEFAULT_DREAMING, seeds: 4, maxOwnShare: 1, ownHalf: 1 });
    expect(m.seeds.map((d) => d.id)).toContain('o21');
    const a = chooseMaterial(events, [...seeds, ...owns(30)], {}, { ...DEFAULT_DREAMING, seeds: 4 }, 0).seeds.filter((d) => d.fields.source === 'simulation');
    const b = chooseMaterial(events, [...seeds, ...owns(30)], {}, { ...DEFAULT_DREAMING, seeds: 4 }, 1).seeds.filter((d) => d.fields.source === 'simulation');
    expect(a.map((d) => d.id)).not.toEqual(b.map((d) => d.id));
  });

  test('the request never says "seed"', () => {
    const m = chooseMaterial(events, [...seeds, ...owns(30)], {}, DEFAULT_DREAMING);
    const r = dreamRequest(m, {}, DEFAULT_DREAMING, 'm');
    const text = (r.messages[0]!.content[0] as { text: string }).text;
    expect(text).toContain('## Earlier dreams');
    expect(text).toContain('I dream own');
    expect(text).toContain('I dream of the sea');
    expect(text.toLowerCase()).not.toContain('seed');
  });
});

describe('memory mode: choosing the memory', () => {
  const mems: DreamMemory[] = Array.from({ length: 8 }, (_, i) => ({ id: `L1-${i}`, level: 1, text: `Summary ${i}` }));

  test('chosen at random, never one of the last RECENT_MEMORIES while another is left', () => {
    const recent = ['L1-0', 'L1-1', 'L1-2', 'L1-3', 'L1-4'];
    expect(RECENT_MEMORIES).toBe(5);
    for (const r of [0, 0.2, 0.5, 0.99]) expect(recent).not.toContain(chooseMemory(mems, recent, () => r)!.id);
    expect(chooseMemory(mems, recent, () => 0)!.id).toBe('L1-5');
    expect(chooseMemory(mems, recent, () => 0.99)!.id).toBe('L1-7');
    // Every memory recent: any.
    expect(chooseMemory(mems.slice(0, 2), ['L1-0', 'L1-1'], () => 0)!.id).toBe('L1-0');
    expect(chooseMemory([], [], () => 0)).toBeNull();
    expect(chooseMemory([{ id: 'x', level: 1, text: '  ' }], [], () => 0)).toBeNull();
  });

  test('the recent list keeps the last 5, the newest last', () => {
    let recent: string[] = [];
    for (const id of ['a', 'b', 'c', 'd', 'e', 'f', 'b']) recent = rememberMemory(recent, id);
    expect(recent).toEqual(['c', 'd', 'e', 'f', 'b']);
  });

  test('the request: the memory in place of events, the examples still, and the memory prompt', () => {
    const memory = { id: 'L2-3', level: 2, text: 'Over the week I waited on the contractor; the release slipped.', from: '2026-11-01T10:00:00.000Z', to: '2026-11-07T18:00:00.000Z' };
    const m = chooseMaterial([], [...seeds, ...owns(30)], {}, DEFAULT_DREAMING, 0, DEFAULT_MEMORY_DREAMING_PROMPT.length, memory);
    expect(m.events).toEqual([]);
    expect(m.memory!.id).toBe('L2-3');
    const r = dreamRequest(m, { mode: 'memory' }, DEFAULT_DREAMING, 'm');
    const text = (r.messages[0]!.content[0] as { text: string }).text;
    expect(text).toContain('## A memory\n<memory>\n[2026-11-01 10:00 – 2026-11-07 18:00]\nOver the week I waited on the contractor');
    expect(text).not.toContain('<events>');
    expect(text).toContain('## Earlier dreams');
    expect(r.system).toBe(DEFAULT_MEMORY_DREAMING_PROMPT);
    expect(DEFAULT_MEMORY_DREAMING_PROMPT).toContain('in the voice of the examples');
    expect(DEFAULT_MEMORY_DREAMING_PROMPT).toContain('invent no new facts');
    // The recipe's words.
    const own = dreamRequest(m, {}, { ...DEFAULT_DREAMING, memoryPrompt: 'Dream it.', labels: { ...DEFAULT_DREAMING.labels, memory: 'A recollection' } }, 'm');
    expect(own.system).toBe('Dream it.');
    expect((own.messages[0]!.content[0] as { text: string }).text).toContain('## A recollection');
  });
});

describe('memories from the context manager', () => {
  test('summaries of any level, with their span; witnessed ones and empty ones left out', () => {
    const manager = {
      getSummariesInRange: () => [
        { id: 'L1-0', level: 1, content: 'First stretch', startMs: Date.UTC(2026, 10, 1), endMs: Date.UTC(2026, 10, 2) },
        { id: 'L1-1', level: 1, content: 'Witnessed record' },
        { id: 'L2-0', level: 2, content: 'A longer stretch' },
        { id: 'L1-2', level: 1, content: '   ' },
      ],
      getSummary: (id: string) => (id === 'L1-1' ? { witnessed: true } : {}),
    };
    expect(memoriesOf(manager)).toEqual([
      { id: 'L1-0', level: 1, text: 'First stretch', from: '2026-11-01T00:00:00.000Z', to: '2026-11-02T00:00:00.000Z' },
      { id: 'L2-0', level: 2, text: 'A longer stretch' },
    ]);
    const fw = { getAllAgents: () => [{ name: 'Resident', getContextManager: () => manager }] };
    expect(summaryMemories(fw, 'Resident')!.map((m) => m.id)).toEqual(['L1-0', 'L2-0']);
    expect(summaryMemories(fw, 'Other')).toBeUndefined();
    expect(summaryMemories(null, 'Resident')).toBeUndefined();
  });

  test('a real context manager with no summaries lists none', async () => {
    const { cm, close } = await record();
    try {
      cm.addMessage('Alice', [{ type: 'text', text: 'event' }]);
      expect(memoriesOf(cm as never)).toEqual([]);
    } finally {
      await close();
    }
  });
});

/** A real record with the module context parts the dreams module uses. */
async function record(state: { value: unknown } = { value: null }) {
  const dir = mkdtempSync(join(tmpdir(), 'dreams-own-memory-'));
  dirs.push(dir);
  const store = JsStore.openOrCreate({ path: join(dir, 'store') });
  const cm = await ContextManager.open({ store });
  const ctx = {
    queryMessages: (filter: Parameters<ContextManager['queryMessages']>[0]) => cm.queryMessages(filter),
    addMessage: (participant: string, content: never, metadata?: Record<string, unknown>) => cm.addMessage(participant, content, metadata),
    getState: () => structuredClone(state.value),
    setState: (v: unknown) => { state.value = structuredClone(v); },
  } as unknown as ModuleContext;
  return { cm, ctx, state, close: async () => { await cm.close?.(); store.close?.(); } };
}

function dreamer(answer = 'Title: The fog\nPattern: —\n\nI dream that the fog comes back.') {
  const calls: NormalizedRequest[] = [];
  const complete = async (request: NormalizedRequest): Promise<NormalizedResponse> => {
    calls.push(request);
    return { content: [{ type: 'text', text: answer }], usage: { inputTokens: 900, outputTokens: 100 } } as unknown as NormalizedResponse;
  };
  return { complete, calls };
}

/** Writes a generated dream as the module would (source simulation). */
function writeOwn(cm: ContextManager, n: number) {
  const fields = { source: 'simulation' as const, title: `Own ${n}` };
  cm.addMessage('Dream', dreamContent(`I dream own ${n}`, fields) as never, dreamMetadata(fields));
}

describe('DreamsModule: own examples and mode "memory"', () => {
  test('basedOn lists the seed and the own examples, each as which', async () => {
    const { cm, ctx, close } = await record();
    try {
      cm.addMessage('Alice', [{ type: 'text', text: 'The release waits on the contractor' }]);
      importDreams(cm as unknown as DreamWriter, Array.from({ length: 6 }, (_, i) => ({ id: `S0${i}`, text: `I dream seed ${i}.` })));
      for (let n = 1; n <= 40; n++) writeOwn(cm, n);
      const d = dreamer();
      const module = new DreamsModule({ complete: d.complete, model: 'm', placement: 'block', dreaming: { minIntervalMinutes: 0, seeds: 4 } });
      await module.start(ctx);
      const result = await module.handleToolCall({ id: 'c1', name: 'dream', input: {} });
      expect(result.success).toBe(true);
      const f = readDreams(ctx).at(-1)!.fields;
      expect(f.mode).toBe('window');
      const b = f.basedOn!;
      expect(b.seedDreams!.length).toBeGreaterThan(0);
      expect(b.ownDreams!.length).toBeGreaterThan(0);
      expect(b.seedDreams!.every((id) => /^S0/.test(id))).toBe(true);
      expect([...b.seedDreams!, ...b.ownDreams!].sort()).toEqual([...b.dreams].sort());
      expect(b.dreams).toHaveLength(4);
      // The own examples are the agent's generated dreams, not the 2 newest.
      const rows = readDreams(ctx).filter((r) => r.fields.source === 'simulation');
      const byId = new Map(rows.map((r) => [r.id, r]));
      const newest = rows.slice(-3, -1).map((r) => r.id); // the 2 newest before this dream
      for (const id of b.ownDreams!) {
        expect(byId.get(id)!.fields.source).toBe('simulation');
        expect(newest).not.toContain(id);
      }
      const user = (d.calls[0]!.messages[0]!.content[0] as { text: string }).text;
      expect(user).toContain('I dream own');
      expect(user).toContain('I dream seed');
    } finally {
      await close();
    }
  });

  test('mode "memory" dreams around one summary, records it, and avoids the recent ones', async () => {
    const { cm, ctx, close } = await record();
    try {
      cm.addMessage('Alice', [{ type: 'text', text: 'A RECENT EVENT that a memory dream leaves out' }]);
      importDreams(cm as unknown as DreamWriter, [{ id: 'S01', text: 'I dream seed one.' }]);
      const memories: DreamMemory[] = Array.from({ length: 7 }, (_, i) => ({ id: `L${1 + (i % 2)}-${i}`, level: 1 + (i % 2), text: `MEMORY TEXT ${i}: the week of waiting.` }));
      const d = dreamer();
      const module = new DreamsModule({
        complete: d.complete, model: 'm', placement: 'block',
        dreaming: { minIntervalMinutes: 0 },
        memories: () => memories,
        random: () => 0,
      });
      await module.start(ctx);
      const used: string[] = [];
      for (let i = 0; i < 7; i++) {
        const result = await module.handleToolCall({ id: `c${i}`, name: 'dream', input: { mode: 'memory' } });
        expect(result.success).toBe(true);
        const f = readDreams(ctx).at(-1)!.fields;
        expect(f.mode).toBe('memory');
        expect(f.basedOn!.events).toEqual([]);
        const m = memories.find((x) => x.id === f.memory!.id)!;
        expect(f.memory).toEqual({ id: m.id, level: m.level });
        expect((result.data as { memory: unknown }).memory).toEqual({ id: m.id, level: m.level });
        // Not one of the last 5 dreamt of.
        expect(used.slice(-5)).not.toContain(m.id);
        used.push(m.id);
        const call = d.calls.at(-1)!;
        const user = (call.messages[0]!.content[0] as { text: string }).text;
        expect(user).toContain(m.text);
        expect(user).not.toContain('RECENT EVENT');
        expect(user).toContain('## A memory');
        expect(call.system).toBe(DEFAULT_MEMORY_DREAMING_PROMPT);
      }
      // random() 0 with the 5 recent avoided: the first 6 are all different.
      expect(new Set(used.slice(0, 6)).size).toBe(6);
    } finally {
      await close();
    }
  });

  test('mode "memory" is refused with no summaries, or with no way to read them; "window" still dreams', async () => {
    const { cm, ctx, close } = await record();
    try {
      cm.addMessage('Alice', [{ type: 'text', text: 'event' }]);
      for (const memories of [() => [], () => undefined, undefined]) {
        const d = dreamer();
        const module = new DreamsModule({ complete: d.complete, model: 'm', dreaming: { minIntervalMinutes: 0 }, ...(memories ? { memories } : {}) });
        await module.start(ctx);
        const result = await module.handleToolCall({ id: 'c', name: 'dream', input: { mode: 'memory' } });
        expect(result.success).toBe(false);
        expect(result.error).toContain('compressed memory');
        expect(d.calls).toHaveLength(0);
        expect((await module.handleToolCall({ id: 'w', name: 'dream', input: { mode: 'window' } })).success).toBe(true);
      }
      const module = new DreamsModule({ complete: dreamer().complete, model: 'm', dreaming: { minIntervalMinutes: 0 } });
      await module.start(ctx);
      const bad = await module.handleToolCall({ id: 'b', name: 'dream', input: { mode: 'night' } });
      expect(bad.success).toBe(false);
      expect(bad.error).toContain('"mode"');
      const schema = module.getTools().find((t) => t.name === 'dream')!.inputSchema as { properties: Record<string, { enum?: string[] }> };
      expect(schema.properties.mode!.enum).toEqual(['window', 'memory']);
    } finally {
      await close();
    }
  });

  test('a summary listing that throws refuses the memory dream with the reason', async () => {
    const { cm, ctx, close } = await record();
    try {
      cm.addMessage('Alice', [{ type: 'text', text: 'event' }]);
      const module = new DreamsModule({
        complete: dreamer().complete, model: 'm', dreaming: { minIntervalMinutes: 0 },
        memories: () => { throw new Error('branch not loaded'); },
      });
      await module.start(ctx);
      const result = await module.handleToolCall({ id: 'c', name: 'dream', input: { mode: 'memory' } });
      expect(result.success).toBe(false);
      expect(result.error).toContain('branch not loaded');
    } finally {
      await close();
    }
  });
});
