/**
 * The Context page's makeup with the modules' system injections (the dreams
 * block, the future block, …): agent-framework appends them to the system
 * prompt after the compile, so the compile's render stats leave them out.
 * The host keeps each module's latest turn gather (InjectionLedger) and
 * /debug/context/makeup gives them as segments, priced as context-manager's
 * store prices a text block; the page adds them to the last live compile's
 * total, so the segments sum to it.
 */
import { describe, expect, test } from 'bun:test';
import { defaultTokenEstimator, MessageStore } from '@animalabs/context-manager';
import { JsStore } from '@animalabs/chronicle';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  InjectionLedger,
  attachInjectionLedger,
  injectionLedgerOf,
  injectionSegments,
  priceTextBlocks,
} from '../src/web/module-injections.js';
import { buildContextMakeup, buildDebugContext } from '../src/web/panel-data.js';
import { makeupRows, type MakeupStats } from '../web/src/makeup-rows.js';
import { withCountEnv } from './count-env.js';

const DREAMS = '# Dreams\nThese are your dreams.\n<dream>\nI dreamt of the sea\n</dream>';
const FUTURE = '# Future: forecasts and to-dos\n- P1 · 70% · check 2026-12-20: Release (basis: sync)';

function moduleGiving(name: string, answers: () => unknown[]) {
  return { name, gatherContext: async (_agent: string) => answers() };
}

const sys = (namespace: string, text: string) => ({ namespace, position: 'system', content: [{ type: 'text', text }] });

describe('InjectionLedger', () => {
  test("keeps each module's system injections per agent, and not its afterUser ones", async () => {
    const ledger = new InjectionLedger();
    const dreams = moduleGiving('dreams', () => [sys('dreams', DREAMS)]);
    const lessons = moduleGiving('lessons', () => [{ namespace: 'lessons', position: 'afterUser', content: [{ type: 'text', text: 'x' }] }]);
    ledger.wrap(dreams);
    ledger.wrap(lessons);
    const answer = await dreams.gatherContext('Resident');
    // The module's answer goes on to the framework unchanged.
    expect(answer).toEqual([sys('dreams', DREAMS)]);
    await lessons.gatherContext('Resident');
    const kept = ledger.injectionsFor('Resident');
    expect(kept.map((k) => [k.module, k.namespace, k.text])).toEqual([['dreams', 'dreams', DREAMS]]);
    expect(ledger.injectionsFor('other')).toEqual([]);
  });

  test('a later gather replaces the module\'s, and an empty one takes it out', async () => {
    const ledger = new InjectionLedger();
    let text: string | null = 'first';
    const future = moduleGiving('future', () => (text ? [sys('future', text)] : []));
    ledger.wrap(future);
    await future.gatherContext('a');
    text = 'second';
    await future.gatherContext('a');
    expect(ledger.injectionsFor('a').map((k) => k.text)).toEqual(['second']);
    text = null;
    await future.gatherContext('a');
    expect(ledger.injectionsFor('a')).toEqual([]);
  });

  test("a preview's gather isn't kept: the makeup keeps the turn's", async () => {
    const ledger = new InjectionLedger();
    let text = 'turn';
    const future = moduleGiving('future', () => [sys('future', text)]);
    ledger.wrap(future);
    await future.gatherContext('a');
    text = 'preview';
    await ledger.whilePreviewing(() => future.gatherContext('a'));
    expect(ledger.injectionsFor('a').map((k) => k.text)).toEqual(['turn']);
  });

  test('a module is wrapped once, and one without gatherContext is left alone', async () => {
    const ledger = new InjectionLedger();
    let calls = 0;
    const m = { name: 'm', gatherContext: async () => { calls++; return [sys('m', 'x')]; } };
    ledger.wrap(m);
    const once = m.gatherContext;
    ledger.wrap(m);
    expect(m.gatherContext).toBe(once);
    await m.gatherContext();
    expect(calls).toBe(1);
    const bare = { name: 'bare' } as { name: string; gatherContext?: () => Promise<unknown> };
    ledger.wrap(bare);
    expect(bare.gatherContext).toBeUndefined();
  });

  test("the gather is called on its module, so its own fields are there", async () => {
    class Holder {
      readonly name = 'holder';
      private text = 'own';
      async gatherContext() { return [sys('holder', this.text)]; }
    }
    const ledger = new InjectionLedger();
    const h = new Holder();
    ledger.wrap(h);
    // As the framework's registry calls it: gather.call(module, agent).
    const gather = h.gatherContext;
    await gather.call(h);
    expect(ledger.injectionsFor(undefined as never).map((k) => k.text)).toEqual(['own']);
  });
});

describe('pricing', () => {
  test("a block is priced as context-manager's store prices a text message, at its calibration", () => {
    const dir = mkdtempSync(join(tmpdir(), 'makeup-price-'));
    try {
      const store = new MessageStore(JsStore.openOrCreate({ path: join(dir, 'store') }) as never);
      for (const multiplier of [1, 1.37]) {
        store.setTokenCalibration(multiplier);
        const asStored = store.estimateTokens({ content: [{ type: 'text', text: DREAMS }] } as never);
        expect(priceTextBlocks([DREAMS], multiplier)).toBe(asStored);
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('the known namespaces are named in English (Dreams, Future), any other by its namespace', () => {
    const segs = injectionSegments([
      { module: 'dreams', namespace: 'dreams', text: DREAMS, blocks: [DREAMS], at: 0 },
      { module: 'future', namespace: 'future', text: FUTURE, blocks: [FUTURE], at: 0 },
      { module: 'ext', namespace: 'weather', text: 'sunny', blocks: ['sunny'], at: 0 },
    ]);
    expect(segs.map((s) => s.label)).toEqual(['Dreams', 'Future', 'weather']);
    expect(segs[0]!.tokens).toBe(defaultTokenEstimator(DREAMS));
    expect(segs[0]!.chars).toBe(DREAMS.length);
  });
});

const STATS: MakeupStats & { calibration?: { multiplier: number } } = {
  head: { messages: 2, tokens: 300 },
  tail: { messages: 10, tokens: 2000 },
  middleRaw: { messages: 0, tokens: 0 },
  summaries: { l1: { count: 4, tokens: 600 }, l2: { count: 0, tokens: 0 }, l3: { count: 0, tokens: 0 } },
  pending: { chunks: 0, merges: 0 },
  total: { messages: 16, tokens: 2900 },
};

function appWith(stats: unknown, ledger: InjectionLedger | null) {
  const framework = {
    getAgent: () => ({ model: 'gpt-5', getContextManager: () => ({ getRenderStats: () => stats, getStrategy: () => ({ getRenderStats() {} }) }) }),
    previewActivation: async () => ({ messages: [] }),
    getRequestToolPresentation: () => null,
  };
  if (ledger) attachInjectionLedger(framework, ledger);
  return { recipe: { agent: { name: 'Resident' } }, framework };
}

describe('/debug/context/makeup', () => {
  test("gives the agent's module system injections as segments, priced at the compile's calibration", async () => {
    const ledger = new InjectionLedger();
    ledger.record('Resident', 'dreams', [sys('dreams', DREAMS)]);
    ledger.record('Resident', 'future', [sys('future', FUTURE)]);
    ledger.record('other', 'dreams', [sys('dreams', 'not this agent\'s')]);
    const stats = { ...STATS, calibration: { multiplier: 1.2 } };
    const makeup = await withCountEnv({}, () => buildContextMakeup(appWith(stats, ledger) as never, 'Resident'));
    const segs = makeup.moduleInjections as Array<{ label: string; tokens: number }>;
    expect(segs.map((s) => s.label)).toEqual(['Dreams', 'Future']);
    expect(segs[0]!.tokens).toBe(priceTextBlocks([DREAMS], 1.2));
    expect(segs[1]!.tokens).toBe(priceTextBlocks([FUTURE], 1.2));
    expect(makeup.stats).toBe(stats);
  });

  test('without stats (a strategy that keeps none, or no live compile yet) there are no segments to add', async () => {
    const ledger = new InjectionLedger();
    ledger.record('Resident', 'dreams', [sys('dreams', DREAMS)]);
    const makeup = await withCountEnv({}, () => buildContextMakeup(appWith(null, ledger) as never, 'Resident'));
    expect(makeup.moduleInjections).toEqual([]);
  });

  test('a host without the ledger gives none, the rest as it was', async () => {
    const makeup = await withCountEnv({}, () => buildContextMakeup(appWith(STATS, null) as never, 'Resident'));
    expect(makeup.moduleInjections).toEqual([]);
    expect(makeup.stats).toBe(STATS);
  });

  test("/debug/context?injections=1 previews without its gathers replacing the turn's", async () => {
    const ledger = new InjectionLedger();
    let text = 'turn';
    const future = moduleGiving('future', () => [sys('future', text)]);
    ledger.wrap(future);
    await future.gatherContext('Resident');
    const app = appWith(STATS, ledger);
    app.framework.previewActivation = async () => {
      text = 'preview';
      await future.gatherContext('Resident');
      return { messages: [] };
    };
    await buildDebugContext(app as never, 'Resident', { injections: true });
    expect(injectionLedgerOf(app.framework)!.injectionsFor('Resident').map((k) => k.text)).toEqual(['turn']);
  });
});

describe("the Context page's rows", () => {
  test('the injections are rows of their own, first, and the rows sum to the total shown', () => {
    const injections = [
      { module: 'dreams', namespace: 'dreams', label: 'Dreams', chars: 900, tokens: 310, gatheredAt: '2026-12-08T10:00:00.000Z' },
      { module: 'future', namespace: 'future', label: 'Future', chars: 200, tokens: 70, gatheredAt: '2026-12-08T10:00:00.000Z' },
    ];
    const { rows, totalTokens, totalMessages } = makeupRows(STATS, injections);
    expect(rows.map((r) => r.label)).toEqual([
      'Module injection · Dreams',
      'Module injection · Future',
      'Head (oldest, verbatim)',
      'Summaries · L1',
      'Recent tail (verbatim)',
    ]);
    expect(totalTokens).toBe(2900 + 310 + 70);
    expect(rows.reduce((s, r) => s + r.tokens, 0)).toBe(totalTokens);
    expect(rows.reduce((s, r) => s + r.percent, 0)).toBeCloseTo(100, 6);
    expect(rows[0]!.messages).toBeNull();
    expect(rows[0]!.percent).toBeCloseTo((310 / 3280) * 100, 6);
    expect(totalMessages).toBe(16);
  });

  test('without injections the rows and the total are the strategy\'s, as before', () => {
    const { rows, totalTokens } = makeupRows(STATS);
    expect(rows.map((r) => r.key)).toEqual(['head', 'l1', 'tail']);
    expect(totalTokens).toBe(2900);
    expect(rows.map((r) => r.percent.toFixed(1))).toEqual(['10.3', '20.7', '69.0']);
  });

  test("another module's injection is named by its label, in a colour of its own", () => {
    const { rows } = makeupRows(STATS, [{ module: 'ext', namespace: 'weather', label: 'weather', chars: 5, tokens: 2, gatheredAt: '' }]);
    expect(rows[0]!.label).toBe('Module injection · weather');
    expect(new Set(rows.map((r) => r.color)).size).toBe(rows.length);
  });
});
