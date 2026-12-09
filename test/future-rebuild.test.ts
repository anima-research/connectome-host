/**
 * When the future block is rebuilt, and when dreams come on their own:
 *  1. the block is rebuilt (a) after each generated dream (dreams--dream and
 *     the trigger), (b) after the session's first future--note and at the
 *     first gather after a (re)start, (c) with compression, only when the
 *     block is older than `staleAfterMs` (6 h by default); never on a timer,
 *     and a dream's or compression's rebuild no sooner than `minRebuildMs`
 *     (5 min by default) after the last;
 *     (d) clustered misses (`missCluster`) make it stale at once, rebuilt at
 *     the next gather past the floor;
 *  2. `dreaming.trigger` unset or `false`: no dream on its own (no timer),
 *     only dreams--dream; the limits still hold.
 */
import { afterEach, describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { JsStore } from '@animalabs/chronicle';
import { ContextManager } from '@animalabs/context-manager';
import type { ModuleContext } from '@animalabs/agent-framework';
import type { NormalizedRequest, NormalizedResponse } from '@animalabs/membrane';
import {
  DEFAULT_MIN_REBUILD_MS,
  DEFAULT_MISS_CLUSTER,
  DEFAULT_STALE_AFTER_MS,
  FutureModule,
  missClusterSettings,
  missOf,
  summaryMark,
  type FutureItem,
  type FutureModuleConfig,
} from '../src/modules/future-module.js';
import { DreamsModule, readDreams } from '../src/modules/dreams-module.js';
import { dreamingSettings, triggerDue } from '../src/dreams/dreaming.js';
import { validateRecipe } from '../src/recipe.js';

const MIN = 60_000;
const HOUR = 60 * MIN;

function clock(iso: string) {
  let now = new Date(iso).getTime();
  return { now: () => new Date(now), advance: (ms: number) => { now += ms; } };
}

function logContext(logs = new Map<string, unknown[]>()) {
  const ctx = {
    registerLogState: (name: string) => { if (!logs.has(name)) logs.set(name, []); },
    appendToLog: (name: string, item: unknown) => { logs.get(name)!.push(structuredClone(item)); },
    getLog: (name: string) => structuredClone(logs.get(name) ?? []),
  } as unknown as ModuleContext;
  return { ctx, logs };
}

const forecast = { action: 'add', type: 'prediction', text: 'Release by Friday', probability: 0.7, checkAt: '2026-12-20', basis: 'sync' };
const todo = (text: string) => ({ action: 'add', type: 'todo', text });

async function future(config: Omit<FutureModuleConfig, 'now'> = {}, logs?: Map<string, unknown[]>, c = clock('2026-12-08T10:00:00Z')) {
  const { ctx, logs: l } = logContext(logs);
  const module = new FutureModule({ ...config, now: c.now });
  await module.start(ctx);
  const call = (input: Record<string, unknown>) => module.handleToolCall({ id: 'c', name: 'note', input });
  const block = async () => {
    const inj = await module.gatherContext('Resident');
    return inj.length ? (inj[0]!.content[0] as { text: string }).text : null;
  };
  return { module, call, block, clock: c, logs: l };
}

/** A compression mark the test moves, as the strategy's count of summaries would. */
function summaries() {
  let n = 0;
  return { mark: () => n, write: () => { n++; } };
}

describe('defaults', () => {
  test('staleAfterMs 6 h; minRebuildMs is a 5 min floor', () => {
    expect(DEFAULT_STALE_AFTER_MS).toBe(6 * HOUR);
    expect(DEFAULT_MIN_REBUILD_MS).toBe(5 * MIN);
  });
});

describe('(b) start and the first note', () => {
  test('the first gather after a start builds the block; a restart builds it again from the log', async () => {
    const a = await future();
    await a.call(forecast);
    expect(await a.block()).toContain('P1');
    const b = await future({}, a.logs, a.clock); // a host restart: a new module over the same log
    a.clock.advance(MIN);
    expect(await b.block()).toContain('P1');
  });

  test('the session\'s first note is shown at the next gather, even right after a build; later notes wait', async () => {
    const f = await future();
    await f.call(todo('First')); // a change before any gather
    expect(await f.block()).toContain('First');
    f.clock.advance(MIN);
    await f.call(todo('Second'));
    expect(await f.block()).not.toContain('Second');

    const g = await future({}, undefined, clock('2026-12-08T10:00:00Z'));
    expect(await g.block()).toBeNull(); // built empty
    g.clock.advance(1000); // well within minRebuildMs
    const added = await g.call(todo('At once'));
    expect((added.data as { note: string }).note).toContain('next turn');
    expect(await g.block()).toContain('At once');
    await g.call(todo('Later'));
    expect(await g.block()).not.toContain('Later');
    const later = await g.call(todo('More'));
    expect((later.data as { note: string }).note).toContain('next rebuild');
  });

  test('a refused note is no first note', async () => {
    const f = await future();
    expect(await f.block()).toBeNull();
    await f.call({ action: 'add', type: 'todo' }); // no text: refused
    await f.call({ action: 'list' });
    f.clock.advance(MIN);
    await f.call(todo('Real'));
    expect(await f.block()).toContain('Real');
  });

  test('no timer: without a dream or compression the block stays as it was for days', async () => {
    const f = await future();
    await f.call(todo('First'));
    const first = await f.block();
    await f.call(todo('Second'));
    for (let i = 0; i < 72; i++) {
      f.clock.advance(HOUR);
      expect(await f.block()).toBe(first);
    }
  });
});

describe('(a) after a dream', () => {
  test('rebuildAfterDream: the next gather rebuilds the block', async () => {
    const f = await future();
    await f.call(todo('First'));
    await f.block();
    f.clock.advance(10 * MIN);
    await f.call(todo('Second'));
    expect(await f.block()).not.toContain('Second');
    f.module.rebuildAfterDream();
    expect(await f.block()).toContain('Second');
    await f.call(todo('Third'));
    f.clock.advance(10 * MIN);
    expect(await f.block()).not.toContain('Third'); // once per dream
  });

  test('within minRebuildMs of the last rebuild it waits for the floor, and then happens with no other cause', async () => {
    const f = await future();
    await f.call(todo('First'));
    await f.block();
    await f.call(todo('Second'));
    f.clock.advance(2 * MIN);
    f.module.rebuildAfterDream();
    expect(await f.block()).not.toContain('Second');
    f.clock.advance(3 * MIN - 1);
    expect(await f.block()).not.toContain('Second');
    f.clock.advance(1);
    expect(await f.block()).toContain('Second');
  });

  test('minRebuildMs from the recipe sets the floor', async () => {
    const f = await future({ minRebuildMs: HOUR });
    await f.call(todo('First'));
    await f.block();
    await f.call(todo('Second'));
    f.clock.advance(30 * MIN);
    f.module.rebuildAfterDream();
    expect(await f.block()).not.toContain('Second');
    f.clock.advance(30 * MIN);
    expect(await f.block()).toContain('Second');
  });

  test('a generated dream (dreams--dream, or the trigger) rebuilds the future block; a refused one does not', async () => {
    const { cm, ctx: dctx, close } = await record();
    try {
      cm.addMessage('Alice', [{ type: 'text', text: 'The contractor is silent' }]);
      const c = clock('2026-12-08T10:00:00Z');
      const f = await future({}, undefined, c);
      const seen: string[] = [];
      const d = dreamer();
      const dreams = new DreamsModule({
        complete: d.complete, model: 'm', now: c.now,
        dreaming: { minIntervalMinutes: 30, trigger: { afterEvents: 1 } },
        onDream: ({ trigger }) => { seen.push(trigger); f.module.rebuildAfterDream(); },
      });
      await dreams.start(dctx);
      try {
        await f.call(todo('First'));
        await f.block();
        c.advance(10 * MIN);
        await f.call(todo('After the dream'));
        expect(await f.block()).not.toContain('After the dream');
        // dreams--dream
        const r = await dreams.handleToolCall({ id: 'd', name: 'dream', input: {} });
        expect(r.success).toBe(true);
        expect(seen).toEqual(['tool']);
        expect(await f.block()).toContain('After the dream');
        // refused (within minIntervalMinutes): no rebuild
        await f.call(todo('Refused'));
        c.advance(10 * MIN);
        const refused = await dreams.handleToolCall({ id: 'd', name: 'dream', input: {} });
        expect(refused.success).toBe(false);
        expect(seen).toEqual(['tool']);
        expect(await f.block()).not.toContain('Refused');
        // the trigger
        c.advance(30 * MIN);
        await dreams.onProcess({ type: 'external-message' } as never, {} as never);
        await dreams.checkTrigger();
        expect(seen).toEqual(['tool', 'events']);
        expect(await f.block()).toContain('Refused');
      } finally {
        await dreams.stop();
      }
    } finally {
      await close();
    }
  });

  test('onDream throwing does not undo the dream', async () => {
    const { cm, ctx, close } = await record();
    try {
      cm.addMessage('Alice', [{ type: 'text', text: 'an event' }]);
      const dreams = new DreamsModule({ complete: dreamer().complete, model: 'm', onDream: () => { throw new Error('boom'); } });
      await dreams.start(ctx);
      const r = await dreams.handleToolCall({ id: 'd', name: 'dream', input: {} });
      expect(r.success).toBe(true);
      expect(readDreams(ctx)).toHaveLength(1);
      await dreams.stop();
    } finally {
      await close();
    }
  });
});

describe('(c) with compression, only when stale', () => {
  test('a summary written while the block is younger than staleAfterMs: no rebuild, then or later', async () => {
    const s = summaries();
    const f = await future({ compressionMark: s.mark });
    await f.call(todo('First'));
    await f.block();
    await f.call(todo('Second'));
    f.clock.advance(HOUR);
    s.write();
    expect(await f.block()).not.toContain('Second');
    f.clock.advance(6 * HOUR); // stale now, but no new compression
    expect(await f.block()).not.toContain('Second');
  });

  test('a summary written once the block is older than staleAfterMs rebuilds it', async () => {
    const s = summaries();
    const f = await future({ compressionMark: s.mark });
    await f.call(todo('First'));
    await f.block();
    await f.call(todo('Second'));
    f.clock.advance(6 * HOUR); // exactly 6 h: not yet "more than"
    s.write();
    expect(await f.block()).not.toContain('Second');
    f.clock.advance(1);
    s.write();
    expect(await f.block()).toContain('Second');
    await f.call(todo('Third'));
    f.clock.advance(HOUR);
    s.write();
    expect(await f.block()).not.toContain('Third'); // fresh again
  });

  test('staleAfterMs from the recipe', async () => {
    const s = summaries();
    const f = await future({ compressionMark: s.mark, staleAfterMs: HOUR });
    await f.call(todo('First'));
    await f.block();
    await f.call(todo('Second'));
    f.clock.advance(HOUR + 1);
    s.write();
    expect(await f.block()).toContain('Second');
  });

  test('the first read of the mark is its baseline, not a compression; a mark that throws or says nothing is none', async () => {
    const s = summaries();
    s.write(); s.write();
    const c = clock('2026-12-08T10:00:00Z');
    const f = await future({ compressionMark: s.mark }, undefined, c);
    await f.call(todo('First'));
    await f.block();
    await f.call(todo('Second'));
    c.advance(7 * HOUR);
    expect(await f.block()).not.toContain('Second');

    let fail = true;
    const g = await future({ compressionMark: () => { if (fail) throw new Error('branch not loaded'); return undefined; } });
    await g.call(todo('First'));
    await g.block();
    await g.call(todo('Second'));
    g.clock.advance(7 * HOUR);
    expect(await g.block()).not.toContain('Second');
    fail = false;
    expect(await g.block()).not.toContain('Second');
  });

  test('summaryMark: the primary strategy\'s summaries (L1–L3), else compressionCount, else nothing', () => {
    const fw = (strategy: unknown) => ({ getAllAgents: () => [{ name: 'Resident', getContextManager: () => ({ getStrategy: () => strategy }) }] });
    expect(summaryMark(fw({ getProgressSnapshot: () => ({ summaryCounts: { l1: 4, l2: 2, l3: 1 } }) }), 'Resident')).toBe(7);
    expect(summaryMark(fw({ getStats: () => ({ compressionCount: 3 }) }), 'Resident')).toBe(3);
    expect(summaryMark(fw({}), 'Resident')).toBeUndefined();
    expect(summaryMark(fw({ getStats: () => ({ compressionCount: 3 }) }), 'other')).toBeUndefined();
    expect(summaryMark(null, 'Resident')).toBeUndefined();
  });

  test('a rewound log still rebuilds at once, whatever the floor', async () => {
    const f = await future({ minRebuildMs: HOUR });
    await f.call(todo('First'));
    await f.call(todo('Second'));
    expect(await f.block()).toContain('Second');
    f.logs.get('events')!.splice(1);
    expect(await f.block()).not.toContain('Second');
  });
});

describe('(d) clustered misses make the block stale at once (missCluster)', () => {
  const at = (days: number) => `2026-12-${String(20 + days).padStart(2, '0')}`;
  /** A module with forecasts of these probabilities (P1, P2, …), the block built, and 10 min passed. */
  async function forecasts(probabilities: number[], config: Omit<FutureModuleConfig, 'now'> = {}) {
    const f = await future(config);
    for (const [i, probability] of probabilities.entries()) {
      await f.call({ ...forecast, text: `Forecast ${i + 1}`, probability, checkAt: at(i) });
    }
    await f.block(); // the first gather (and the session's first note)
    f.clock.advance(10 * MIN);
    const resolve = (id: string, outcome: string) => f.call({ action: 'resolve', id, outcome, note: 'seen' });
    return { ...f, resolve };
  }
  const logged = () => {
    const lines: string[] = [];
    const original = console.error;
    console.error = (...args: unknown[]) => { lines.push(args.map(String).join(' ')); };
    return { lines, restore: () => { console.error = original; } };
  };

  test('defaults: 2 misses within 24 h, or one at 80% or more', () => {
    expect(DEFAULT_MISS_CLUSTER).toEqual({ count: 2, windowMs: 24 * HOUR, confidentAt: 0.8 });
    expect(missClusterSettings(undefined)).toEqual(DEFAULT_MISS_CLUSTER);
    expect(missClusterSettings(false)).toBeNull();
    expect(missClusterSettings({ count: 3 })).toEqual({ ...DEFAULT_MISS_CLUSTER, count: 3 });
    expect(missClusterSettings({ count: 0, confidentAt: 2 })).toEqual(DEFAULT_MISS_CLUSTER);
  });

  test('a miss: "no" over 50%, "yes" under 50%, "partial" at confidentAt or more either way, by the probability first stated', () => {
    const item = (probability: number, outcome: 'yes' | 'no' | 'partial', initialProbability?: number) => ({
      id: 'P1', type: 'prediction', text: 't', probability, ...(initialProbability !== undefined ? { initialProbability } : {}),
      status: 'resolved', outcome, createdAt: '', updatedAt: '', resolvedAt: '2026-12-08T10:00:00Z', revisions: [],
    }) as FutureItem;
    expect(missOf(item(0.7, 'no'))).toEqual({ confidence: 0.7 });
    expect(missOf(item(0.5, 'no'))).toBeNull();
    expect(missOf(item(0.3, 'no'))).toBeNull();
    expect(missOf(item(0.1, 'yes'))!.confidence).toBeCloseTo(0.9);
    expect(missOf(item(0.7, 'yes'))).toBeNull();
    expect(missOf(item(0.9, 'partial'))).toEqual({ confidence: 0.9 });
    expect(missOf(item(0.6, 'partial'))).toBeNull();
    // Updated toward the outcome: the forecast first stated counts.
    expect(missOf(item(0.2, 'no', 0.9))).toEqual({ confidence: 0.9 });
  });

  test('by count: the second miss within the window marks it stale; the next gather rebuilds it, logged', async () => {
    const f = await forecasts([0.7, 0.6, 0.3]);
    const log = logged();
    try {
      await f.resolve('P3', 'no'); // a hit, no miss
      await f.resolve('P1', 'no'); // the first miss
      expect(f.module.snapshot().block!.pending).toBeNull();
      expect(await f.block()).not.toContain('Calibration');
      f.clock.advance(5 * HOUR);
      await f.resolve('P2', 'no'); // the second, 5 h later
      expect(f.module.snapshot().block!.pending).toBe('miss-cluster');
      expect(log.lines.filter((l) => l.startsWith('[future] stale: miss-cluster'))).toHaveLength(1);
      expect(log.lines.at(-1)).toContain('P1, P2');
    } finally {
      log.restore();
    }
    expect(await f.block()).toContain('Calibration: 3 forecasts resolved');
    expect(f.module.snapshot().block).toMatchObject({ reason: 'miss-cluster', pending: null });
  });

  test('by confidence: one miss at confidentAt or more marks it stale alone ("yes" at 10% is 90% against)', async () => {
    const f = await forecasts([0.85, 0.1]);
    await f.resolve('P1', 'no');
    expect(f.module.snapshot().block!.pending).toBe('miss-cluster');
    expect(await f.block()).toContain('Calibration: 1 forecast resolved');
    f.clock.advance(10 * MIN);
    await f.resolve('P2', 'yes');
    expect(f.module.snapshot().block!.pending).toBe('miss-cluster');
    expect(await f.block()).toContain('Calibration: 2 forecasts resolved');
  });

  test('outside the window: two misses 25 h apart don\'t cluster', async () => {
    const f = await forecasts([0.7, 0.6]);
    await f.resolve('P1', 'no');
    f.clock.advance(25 * HOUR);
    await f.resolve('P2', 'no');
    expect(f.module.snapshot().block!.pending).toBeNull();
    expect(await f.block()).not.toContain('Calibration');
  });

  test('the recipe\'s count, windowMs and confidentAt', async () => {
    const f = await forecasts([0.7, 0.6, 0.85], { missCluster: { count: 3, windowMs: HOUR, confidentAt: 0.9 } });
    await f.resolve('P3', 'no'); // 85%: under confidentAt 0.9
    await f.resolve('P1', 'no');
    expect(f.module.snapshot().block!.pending).toBeNull();
    f.clock.advance(30 * MIN);
    await f.resolve('P2', 'no'); // the third within the hour
    expect(f.module.snapshot().block!.pending).toBe('miss-cluster');
    expect(f.module.snapshot().missCluster).toEqual({ count: 3, windowMs: HOUR, confidentAt: 0.9 });
  });

  test('missCluster: false — no miss marks it stale', async () => {
    const f = await forecasts([0.95, 0.7], { missCluster: false });
    await f.resolve('P1', 'no');
    await f.resolve('P2', 'no');
    expect(f.module.snapshot().block!.pending).toBeNull();
    expect(f.module.snapshot().missCluster).toBeNull();
    expect(await f.block()).not.toContain('Calibration');
  });

  test('the rebuild keeps the minRebuildMs floor, as a dream\'s does', async () => {
    const f = await future();
    await f.call({ ...forecast, probability: 0.9 });
    await f.block();
    f.clock.advance(MIN);
    await f.call({ action: 'resolve', id: 'P1', outcome: 'no', note: 'seen' });
    expect(await f.block()).not.toContain('Calibration');
    f.clock.advance(4 * MIN);
    expect(await f.block()).toContain('Calibration');
  });

  test('the recipe takes missCluster: false or an object of count, windowMs and confidentAt', () => {
    const recipe = (missCluster: unknown) => validateRecipe({ name: 't', agent: { systemPrompt: 'x' }, modules: { future: { missCluster } } });
    expect(() => recipe(false)).not.toThrow();
    expect(() => recipe({ count: 3, windowMs: 3_600_000, confidentAt: 0.9 })).not.toThrow();
    expect(() => recipe(true)).toThrow();
    expect(() => recipe({ count: 0 })).toThrow();
    expect(() => recipe({ confidentAt: 1.5 })).toThrow();
    expect(() => recipe({ other: 1 })).toThrow();
  });
});

describe('2. dreaming.trigger: unset or false — no dream on its own', () => {
  test('settings: `trigger: false` is no trigger; triggerDue(false) is null', () => {
    expect(dreamingSettings({ trigger: false })!.trigger).toBeUndefined();
    expect(dreamingSettings({})!.trigger).toBeUndefined();
    expect(dreamingSettings(undefined)!.trigger).toBeUndefined();
    const s = { now: new Date('2026-12-09T00:00:00Z'), lastActivityAt: new Date(0), eventsSinceDream: 999 };
    expect(triggerDue(false, s)).toBeNull();
    expect(triggerDue(undefined, s)).toBeNull();
  });

  test('the recipe takes `trigger: false` (and an object), not true', () => {
    const recipe = (dreaming: unknown) => validateRecipe({ name: 't', agent: { systemPrompt: 'x' }, modules: { dreams: { dreaming } } });
    expect(() => recipe({ trigger: false })).not.toThrow();
    expect(() => recipe({ trigger: { idleMinutes: 60 } })).not.toThrow();
    expect(() => recipe({ trigger: true })).toThrow();
  });

  for (const [label, trigger] of [['unset', undefined], ['false', false], ['{}', {}]] as const) {
    test(`trigger ${label}: no timer, no dream after days idle or many events; dreams--dream still works`, async () => {
      const { cm, ctx, close } = await record();
      try {
        cm.addMessage('Alice', [{ type: 'text', text: 'an event' }]);
        const d = dreamer();
        const c = clock('2026-12-08T10:00:00Z');
        const dreams = new DreamsModule({
          complete: d.complete, model: 'm', now: c.now,
          dreaming: trigger === undefined ? {} : { trigger: trigger as never },
        });
        await dreams.start(ctx);
        try {
          expect((dreams as unknown as { timer: unknown }).timer).toBeNull();
          for (let i = 0; i < 200; i++) await dreams.onProcess({ type: 'external-message' } as never, {} as never);
          c.advance(72 * HOUR);
          await dreams.checkTrigger();
          expect(d.calls).toHaveLength(0);
          expect(readDreams(ctx)).toHaveLength(0);
          const r = await dreams.handleToolCall({ id: 'd', name: 'dream', input: {} });
          expect(r.success).toBe(true);
          expect(readDreams(ctx).at(-1)!.fields.trigger).toBe('tool');
        } finally {
          await dreams.stop();
        }
      } finally {
        await close();
      }
    });
  }

  test('a trigger set: the timer runs (and the limits hold)', async () => {
    const { cm, ctx, close } = await record();
    try {
      cm.addMessage('Alice', [{ type: 'text', text: 'an event' }]);
      const d = dreamer();
      const c = clock('2026-12-08T10:00:00Z');
      const dreams = new DreamsModule({ complete: d.complete, model: 'm', now: c.now, dreaming: { trigger: { afterEvents: 1 }, minIntervalMinutes: 60, maxInputTokens: 1000, maxOutputTokens: 500, maxTokensPerDay: 2000 } });
      await dreams.start(ctx);
      try {
        expect((dreams as unknown as { timer: unknown }).timer).not.toBeNull();
        await dreams.onProcess({ type: 'external-message' } as never, {} as never);
        await dreams.checkTrigger();
        expect(d.calls).toHaveLength(1);
        // minIntervalMinutes
        c.advance(30 * MIN);
        await dreams.onProcess({ type: 'external-message' } as never, {} as never);
        await dreams.checkTrigger();
        expect(d.calls).toHaveLength(1);
        // the day's budget (2000: 1000 used, the next may take 1000 + 500 more than what's left)
        c.advance(60 * MIN);
        await dreams.checkTrigger();
        expect(d.calls).toHaveLength(1);
        const r = await dreams.handleToolCall({ id: 'd', name: 'dream', input: {} });
        expect(r.success).toBe(false);
        expect(JSON.stringify(r)).toContain('budget');
      } finally {
        await dreams.stop();
      }
    } finally {
      await close();
    }
  });

  test('minIntervalMinutes is still never under 5 with a trigger (with none it may be lower)', () => {
    expect(dreamingSettings({ minIntervalMinutes: 1, trigger: { idleMinutes: 60 } })!.minIntervalMinutes).toBe(5);
    expect(dreamingSettings({ minIntervalMinutes: 1, trigger: false })!.minIntervalMinutes).toBe(1);
  });
});

// ---------------------------------------------------------------------------

const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

async function record(state: { value: unknown } = { value: null }) {
  const dir = mkdtempSync(join(tmpdir(), 'future-rebuild-'));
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

function dreamer(answer = 'Title: Fog\nPattern: P05\n\nI dream the contractor answers out of the fog.') {
  const calls: NormalizedRequest[] = [];
  const complete = async (request: NormalizedRequest): Promise<NormalizedResponse> => {
    calls.push(request);
    return { content: [{ type: 'text', text: answer }], usage: { inputTokens: 900, outputTokens: 100 } } as unknown as NormalizedResponse;
  };
  return { complete, calls };
}
