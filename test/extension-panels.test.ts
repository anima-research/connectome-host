/**
 * Extension panels (src/extension-panels.ts): registration through
 * `api.registerPanel`, the snapshot check and its caps, the runner's error
 * and timeout results, the routes' authentication (operator-only: no
 * observer reads a panel) and discovery, and the page's
 * reading of the routes' JSON (web/src/extension-panel-view.ts).
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from 'bun:test';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { ModuleContext } from '@animalabs/agent-framework';
import { validateRecipe } from '../src/recipe.js';
import { loadExtensions } from '../src/extensions.js';
import {
  PANEL_LIMITS,
  checkPanelRegistration,
  normalizePanelData,
  readPanelSnapshot,
  type RegisteredPanel,
} from '../src/extension-panels.js';
import { WebUiModule } from '../src/modules/web-ui-module.js';
import { BASIC, startObservedHost, type ObservedHost } from './web-ui-observed-host.js';
import {
  panelIdOfTab,
  panelTabId,
  panelValueText,
  readPanelListing,
  readPanelSnapshot as readPanelView,
} from '../web/src/extension-panel-view';

const SAMPLE = {
  sections: [
    { kind: 'key-value', title: 'Totals', items: [{ key: 'rows', value: 3 }, { key: 'ok', value: true }] },
    { kind: 'table', columns: ['id', 'state'], rows: [['a', 'open'], ['b', null]] },
    { kind: 'card', title: 'Latest', subtitle: 'item a', body: 'line one\nline two', fields: [{ key: 'age', value: '2h' }] },
  ],
};

function panel(overrides: Partial<RegisteredPanel> = {}): RegisteredPanel {
  return { id: 'p', label: 'P', extensionName: 'ext', snapshot: () => SAMPLE as never, ...overrides };
}

describe('registerPanel', () => {
  let dir: string;
  beforeEach(() => { dir = mkdtempSync(join(tmpdir(), 'ext-panels-')); });
  afterEach(() => { rmSync(dir, { recursive: true, force: true }); });

  const load = (files: Record<string, string>) => {
    const extensions: Record<string, unknown> = {};
    for (const [name, body] of Object.entries(files)) {
      const path = join(dir, `${name}.mjs`);
      writeFileSync(path, body, 'utf-8');
      extensions[name] = { kind: 'module', path };
    }
    return loadExtensions(validateRecipe({ name: 'r', agent: { systemPrompt: 'x' }, extensions }));
  };

  test('collects a panel under its id, with the registering extension', async () => {
    const registry = await load({
      stats: `export function register(api) {
        api.registerPanel({ id: 'stats', label: '  Stats  ', snapshot: () => ({ sections: [] }) });
      }`,
    });
    expect([...registry.panels.keys()]).toEqual(['stats']);
    const p = registry.panels.get('stats')!;
    expect(p.extensionName).toBe('stats');
    expect(p.label).toBe('Stats');
    expect(Object.keys(p).sort()).toEqual(['extensionName', 'id', 'label', 'snapshot']);
  });

  test('a recipe with no extensions has no panels', async () => {
    expect((await load({})).panels.size).toBe(0);
  });

  test('rejects a duplicate id across extensions, naming both', async () => {
    const body = `export function register(api) { api.registerPanel({ id: 'same', label: 'S', snapshot: () => ({ sections: [] }) }); }`;
    await expect(load({ one: body, two: body })).rejects.toThrow(/extension "two".*already registered by extension "one"/);
  });

  test.each([
    ['an id with markup', { id: '<b>', label: 'L', snapshot: () => ({}) }, /requires an id/],
    ['an uppercase id', { id: 'Stats', label: 'L', snapshot: () => ({}) }, /requires an id/],
    ['an empty label', { id: 'a', label: ' ', snapshot: () => ({}) }, /non-empty label/],
    ['no snapshot', { id: 'a', label: 'L' }, /snapshot function/],
  ])('rejects %s', (_what, reg, message) => {
    expect(() => checkPanelRegistration('ext', reg, new Map())).toThrow(message);
  });

  test('a key outside the registration, such as a scope, is not kept', () => {
    const p = checkPanelRegistration('ext', { id: 'a', label: 'L', snapshot: () => ({ sections: [] }), observerScope: 'health' }, new Map());
    expect('observerScope' in p).toBe(false);
  });
});

describe('normalizePanelData', () => {
  test('keeps each section kind as given', () => {
    const { data, truncated } = normalizePanelData(SAMPLE);
    expect(data).toEqual(SAMPLE as never);
    expect(truncated).toBe(false);
  });

  test('drops keys outside the shape', () => {
    const { data } = normalizePanelData({
      sections: [{ kind: 'card', title: 't', html: '<script>x</script>', onClick: 'y' }],
      extra: 1,
    });
    expect(data).toEqual({ sections: [{ kind: 'card', title: 't' }] });
  });

  test('strings stay as given: the page draws them as text', () => {
    const { data } = normalizePanelData({ sections: [{ kind: 'card', title: '<img src=x onerror=alert(1)>' }] });
    expect((data.sections[0] as { title: string }).title).toBe('<img src=x onerror=alert(1)>');
  });

  test.each([
    [{ sections: [{ kind: 'html', items: [] }] }, /kind must be/],
    [{ sections: [{ kind: 'key-value', items: [{ key: 'a', value: { nested: 1 } }] }] }, /must be a string, number, boolean or null/],
    [{ sections: [{ kind: 'table', columns: ['a'], rows: ['not a row'] }] }, /rows\[0\] must be an array/],
    [{ sections: [{ kind: 'card' }] }, /title must be a string/],
    [{ nope: [] }, /sections must be an array/],
    [null, /snapshot must be an object/],
  ])('refuses a malformed snapshot (%#)', (raw, message) => {
    expect(() => normalizePanelData(raw)).toThrow(message);
  });

  test('caps lists and strings, and says so', () => {
    const rows = Array.from({ length: PANEL_LIMITS.rows + 10 }, (_, i) => [i, 'x', 'dropped cell']);
    const { data, truncated } = normalizePanelData({
      sections: [
        { kind: 'table', columns: ['n', 's'], rows },
        { kind: 'card', title: 'y'.repeat(PANEL_LIMITS.textChars + 5) },
      ],
    });
    expect(truncated).toBe(true);
    const table = data.sections[0] as { rows: unknown[][] };
    expect(table.rows.length).toBe(PANEL_LIMITS.rows);
    expect(table.rows[0]).toEqual([0, 'x']);
    expect((data.sections[1] as { title: string }).title.length).toBe(PANEL_LIMITS.textChars + 1);
  });

  const bytesOf = (data: unknown) => Buffer.byteLength(JSON.stringify(data), 'utf8');

  test('cuts a snapshot at the byte cap, keeping what fits, and says so', () => {
    // 30 cards each within their caps, over the whole-snapshot cap together.
    const cards = Array.from({ length: 30 }, (_, i) => ({ kind: 'card', title: `c${i}`, body: 'z'.repeat(PANEL_LIMITS.bodyChars) }));
    const { data, truncated } = normalizePanelData({ sections: cards });
    expect(truncated).toBe(true);
    expect(data.sections.length).toBeGreaterThan(20);
    expect(data.sections.length).toBeLessThan(30);
    expect(data.sections.map((c) => (c as { title: string }).title)).toEqual(cards.slice(0, data.sections.length).map((c) => c.title));
    expect(bytesOf(data)).toBeLessThanOrEqual(PANEL_LIMITS.totalBytes);
  });

  test("a value that repeats one large row isn't expanded past the cap", () => {
    const row = Array.from({ length: PANEL_LIMITS.columns }, () => 'q'.repeat(PANEL_LIMITS.textChars));
    const table = { kind: 'table', columns: row.map((_, i) => `c${i}`), rows: Array(PANEL_LIMITS.rows).fill(row) };
    const { data, truncated } = normalizePanelData({ sections: Array(PANEL_LIMITS.sections).fill(table) });
    expect(truncated).toBe(true);
    expect(bytesOf(data)).toBeLessThanOrEqual(PANEL_LIMITS.totalBytes);
    expect(data.sections.length).toBe(1);
    expect((data.sections[0] as { rows: unknown[] }).rows.length).toBeGreaterThan(0);
  });

  test('items and multi-byte text count toward the cap as serialized', () => {
    const items = Array.from({ length: PANEL_LIMITS.items }, (_, i) => ({ key: `k${i}`, value: 'é"\n'.repeat(500) }));
    const sections = Array.from({ length: 10 }, () => ({ kind: 'key-value', items }));
    const { data, truncated } = normalizePanelData({ sections });
    expect(truncated).toBe(true);
    expect(bytesOf(data)).toBeLessThanOrEqual(PANEL_LIMITS.totalBytes);
    expect(bytesOf(data)).toBeGreaterThan(PANEL_LIMITS.totalBytes * 0.9);
  });

  test.each([
    ['a hole in sections', () => { const a: unknown[] = []; a[1] = { kind: 'card', title: 't' }; return { sections: a }; }, /sections\[0\] must be an object/],
    ['a hole in items', () => { const a: unknown[] = []; a[1] = { key: 'k', value: 1 }; return { sections: [{ kind: 'key-value', items: a }] }; }, /sections\[0\]\.items\[0\] must be an object/],
    ['a hole in rows', () => { const a: unknown[] = []; a[2] = ['x']; return { sections: [{ kind: 'table', columns: ['c'], rows: a }] }; }, /sections\[0\]\.rows\[0\] must be an array/],
    ['a hole in a row', () => { const r: unknown[] = []; r[1] = 'x'; return { sections: [{ kind: 'table', columns: ['a', 'b'], rows: [r] }] }; }, /rows\[0\]\[0\] must be a string, number, boolean or null/],
    ['a hole in columns', () => { const c: unknown[] = []; c[1] = 'b'; return { sections: [{ kind: 'table', columns: c, rows: [] }] }; }, /columns\[0\] must be a string/],
  ])('refuses %s, naming its path', (_what, build, message) => {
    expect(() => normalizePanelData(build())).toThrow(message);
  });

  test('a non-finite number becomes its text', () => {
    const { data } = normalizePanelData({ sections: [{ kind: 'key-value', items: [{ key: 'n', value: Infinity }] }] });
    expect((data.sections[0] as { items: Array<{ value: unknown }> }).items[0]!.value).toBe('Infinity');
  });
});

describe('readPanelSnapshot', () => {
  const ctx = { agentName: 'main' };

  test('passes the agent name and returns the checked data', async () => {
    let seen: unknown;
    const r = await readPanelSnapshot(panel({ snapshot: (c) => { seen = c; return SAMPLE as never; } }), ctx);
    expect(Object.keys(seen as object).sort()).toEqual(['agentName', 'signal']);
    expect((seen as { agentName: string }).agentName).toBe('main');
    expect((seen as { signal: AbortSignal }).signal.aborted).toBe(false);
    expect(r).toEqual({ id: 'p', label: 'P', agentName: 'main', data: SAMPLE as never });
  });

  test('a snapshot that throws gives an error result', async () => {
    const r = await readPanelSnapshot(panel({ snapshot: () => { throw new Error('boom'); } }), ctx);
    expect(r.error).toBe('boom');
    expect(r.data).toBeUndefined();
  });

  test('a snapshot that rejects gives an error result', async () => {
    const r = await readPanelSnapshot(panel({ snapshot: async () => { throw new Error('later boom'); } }), ctx);
    expect(r.error).toBe('later boom');
  });

  test('a snapshot that never settles times out', async () => {
    const r = await readPanelSnapshot(panel({ snapshot: () => new Promise(() => {}) }), ctx, 30);
    expect(r.timedOut).toBe(true);
    expect(r.error).toContain('timed out after 30 ms');
  });

  test("a snapshot that rejects after its timeout doesn't surface", async () => {
    const r = await readPanelSnapshot(panel({
      snapshot: () => new Promise((_, reject) => setTimeout(() => reject(new Error('too late')), 40)),
    }), ctx, 10);
    expect(r.timedOut).toBe(true);
    await new Promise((r) => setTimeout(r, 60));
  });

  test("the snapshot's signal aborts at the timeout", async () => {
    let signal: AbortSignal | undefined;
    const r = await readPanelSnapshot(panel({ snapshot: (c) => { signal = c.signal; return new Promise(() => {}); } }), ctx, 20);
    expect(r.timedOut).toBe(true);
    expect(signal!.aborted).toBe(true);
    expect(String((signal!.reason as Error).message)).toContain('timed out after 20 ms');
  });

  test('reads that overlap share one call, per agent, until it settles', async () => {
    const finishers: Array<() => void> = [];
    const p = panel({ snapshot: () => new Promise((resolve) => { finishers.push(() => resolve(SAMPLE as never)); }) });
    const tick = () => new Promise((r) => setTimeout(r, 5));
    const a = readPanelSnapshot(p, ctx);
    const b = readPanelSnapshot(p, ctx);
    expect(b).toBe(a);
    await tick();
    expect(finishers.length).toBe(1);
    const other = readPanelSnapshot(p, { agentName: 'helper' });
    await tick();
    expect(finishers.length).toBe(2);
    for (const finish of finishers) finish();
    expect((await a).data).toEqual(SAMPLE as never);
    expect((await other).agentName).toBe('helper');
    await tick();
    const later = readPanelSnapshot(p, ctx);
    expect(later).not.toBe(a);
    await tick();
    expect(finishers.length).toBe(3);
    finishers[2]!();
    await later;
  });

  test('a read after the timeout, while the call still runs, gets the timeout at once and starts none', async () => {
    let calls = 0;
    const p = panel({ snapshot: () => { calls++; return new Promise(() => {}); } });
    expect((await readPanelSnapshot(p, ctx, 20)).timedOut).toBe(true);
    const started = performance.now();
    const again = await readPanelSnapshot(p, ctx, 20);
    expect(again.timedOut).toBe(true);
    expect(performance.now() - started).toBeLessThan(15);
    expect(calls).toBe(1);
  });

  test('a snapshot whose synchronous part holds the event loop is logged', async () => {
    const warned: string[] = [];
    const original = console.warn;
    console.warn = (...args: unknown[]) => { warned.push(args.map(String).join(' ')); };
    try {
      const busy = panel({ snapshot: () => { const end = performance.now() + 130; while (performance.now() < end) { /* busy */ } return SAMPLE as never; } });
      expect((await readPanelSnapshot(busy, ctx)).data).toBeDefined();
      expect(warned.some((w) => /extension panel "p".*before its first await/.test(w))).toBe(true);
      warned.length = 0;
      await readPanelSnapshot(panel(), ctx);
      expect(warned).toEqual([]);
    } finally {
      console.warn = original;
    }
  });

  test("a thrown value String() can't convert still gives an error result", async () => {
    const r = await readPanelSnapshot(panel({ snapshot: () => { throw Object.create(null); } }), ctx);
    expect(r.error).toBe('snapshot failed');
    const getterThrows = new Error('x');
    Object.defineProperty(getterThrows, 'message', { get() { throw new Error('no'); } });
    expect((await readPanelSnapshot(panel({ snapshot: () => { throw getterThrows; } }), ctx)).error).toBe('snapshot failed');
  });

  test('a malformed value gives an error result', async () => {
    const r = await readPanelSnapshot(panel({ snapshot: () => ({ sections: 'x' }) as never }), ctx);
    expect(r.error).toBe('sections must be an array');
  });
});

describe('the /panels routes', () => {
  let host: ObservedHost;
  let observerCookie: string;
  let fullObserverCookie: string;
  let base: string;
  const seenAgents: string[] = [];

  const panels = new Map<string, RegisteredPanel>([
    ['ops-only', panel({ id: 'ops-only', label: 'Ops only', snapshot: (c) => { seenAgents.push(c.agentName); return SAMPLE as never; } })],
    // A scope key the registration no longer has opens nothing.
    ['shared', panel({ id: 'shared', label: 'Shared', observerScope: 'health' } as Partial<RegisteredPanel>)],
    ['broken', panel({ id: 'broken', label: 'Broken', snapshot: () => { throw new Error('store unreadable'); } })],
    ['slow', panel({ id: 'slow', label: 'Slow', snapshot: () => new Promise(() => {}) })],
  ]);

  beforeAll(async () => {
    host = await startObservedHost({
      grants: { dashboard: ['health'], debugger: ['health', 'ops', 'messages', 'tools', 'thinking', 'debug'] },
      framework: {
        getAllAgents: () => [{ name: 'main', getContextManager: () => undefined }],
        getAgent: (name: string) => (name === 'main' || name === 'helper' ? { name } : undefined),
      },
      config: { extensionPanels: panels, extensionPanelTimeoutMs: 50 },
    });
    base = `http://127.0.0.1:${host.port}`;
    const ackOf = async (label: string) => {
      const c = await host.observer(label);
      const ack = await c.until('observer-ack');
      c.ws.close();
      return `fkm_obs=${ack.sessionToken as string}`;
    };
    observerCookie = await ackOf('dashboard');
    fullObserverCookie = await ackOf('debugger');
  }, 20_000);
  afterAll(async () => { await host.stop(); });

  const get = (path: string, headers: Record<string, string> = {}) => fetch(`${base}${path}`, { headers });
  const asOperator = { authorization: BASIC };

  test('the operator lists every panel, in registration order', async () => {
    const res = await get('/panels', asOperator);
    expect(res.status).toBe(200);
    expect(res.headers.get('cache-control')).toBe('no-store');
    expect(await res.json()).toEqual({ panels: [
      { id: 'ops-only', label: 'Ops only' },
      { id: 'shared', label: 'Shared' },
      { id: 'broken', label: 'Broken' },
      { id: 'slow', label: 'Slow' },
    ] });
  });

  test('the operator reads a panel, for the primary agent or the one asked for', async () => {
    const res = await get('/panels/ops-only', asOperator);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ id: 'ops-only', label: 'Ops only', agentName: 'main', data: SAMPLE });
    await get('/panels/ops-only?agent=helper', asOperator);
    expect(seenAgents.slice(-2)).toEqual(['main', 'helper']);
  });

  test('no credentials: 401 for the listing and a panel, not the app shell', async () => {
    expect((await get('/panels')).status).toBe(401);
    expect((await get('/panels/shared')).status).toBe(401);
  });

  test('an observer lists no panel and reads none, whatever its grant', async () => {
    for (const cookie of [observerCookie, fullObserverCookie]) {
      const listed = await get('/panels', { cookie });
      expect(listed.status).toBe(200);
      expect(await listed.json()).toEqual({ panels: [] });
      for (const id of ['ops-only', 'shared', 'broken', 'slow']) {
        expect((await get(`/panels/${id}`, { cookie })).status).toBe(404);
      }
    }
  });

  test("a failing snapshot's text never reaches an observer, and its snapshot isn't run", async () => {
    let calls = 0;
    const leaky = panel({ id: 'leaky', label: 'Leaky', snapshot: () => { calls++; throw new Error('ENOENT /srv/secret token=abc123'); } });
    panels.set('leaky', leaky);
    try {
      for (const cookie of [observerCookie, fullObserverCookie]) {
        const res = await get('/panels/leaky', { cookie });
        expect(res.status).toBe(404);
        expect(await res.text()).not.toContain('secret');
      }
      expect(calls).toBe(0);
      const asOp = await get('/panels/leaky', asOperator);
      expect(asOp.status).toBe(502);
      expect(((await asOp.json()) as { error: string }).error).toContain('token=abc123');
      expect(calls).toBe(1);
    } finally {
      panels.delete('leaky');
    }
  });

  test('a failing snapshot answers 502 with its error, and the server keeps serving', async () => {
    const res = await get('/panels/broken', asOperator);
    expect(res.status).toBe(502);
    expect(await res.json()).toEqual({ id: 'broken', label: 'Broken', agentName: 'main', error: 'store unreadable' });
    expect((await get('/panels/ops-only', asOperator)).status).toBe(200);
  });

  test('concurrent reads of a snapshot that never settles run it once', async () => {
    let calls = 0;
    panels.set('stuck', panel({ id: 'stuck', label: 'Stuck', snapshot: () => { calls++; return new Promise(() => {}); } }));
    try {
      const answers = await Promise.all(Array.from({ length: 8 }, () => get('/panels/stuck', asOperator)));
      expect(answers.map((r) => r.status)).toEqual(Array(8).fill(504));
      for (let i = 0; i < 3; i++) expect((await get('/panels/stuck', asOperator)).status).toBe(504);
      expect(calls).toBe(1);
    } finally {
      panels.delete('stuck');
    }
  });

  test('a snapshot over the byte cap answers 200, cut and marked', async () => {
    const cards = Array.from({ length: 30 }, (_, i) => ({ kind: 'card', title: `c${i}`, body: 'z'.repeat(PANEL_LIMITS.bodyChars) }));
    panels.set('big', panel({ id: 'big', label: 'Big', snapshot: () => ({ sections: cards }) as never }));
    try {
      const res = await get('/panels/big', asOperator);
      expect(res.status).toBe(200);
      const body = await res.json() as { truncated?: boolean; data: { sections: unknown[] } };
      expect(body.truncated).toBe(true);
      expect(body.data.sections.length).toBeGreaterThan(0);
    } finally {
      panels.delete('big');
    }
  });

  test('a snapshot past the timeout answers 504', async () => {
    const res = await get('/panels/slow', asOperator);
    expect(res.status).toBe(504);
    const body = await res.json() as { timedOut?: boolean; error?: string };
    expect(body.timedOut).toBe(true);
    expect(body.error).toContain('timed out');
  });

  test('an agent the host has no such agent for is a 404, and the snapshot is not run', async () => {
    const before = seenAgents.length;
    const res = await get('/panels/ops-only?agent=nobody', asOperator);
    expect(res.status).toBe(404);
    expect(seenAgents.length).toBe(before);
  });

  test('an unknown or malformed id is a 404', async () => {
    expect((await get('/panels/nope', asOperator)).status).toBe(404);
    expect((await get('/panels/%E0%A4%A', asOperator)).status).toBe(404);
  });

  test('a panel registered after the module was built is served (late registration)', async () => {
    const late = new Map<string, RegisteredPanel>();
    const next = new WebUiModule({ extensionPanels: late });
    await next.start({} as ModuleContext);
    const app = { framework: { getAllAgents: () => [{ name: 'main', getContextManager: () => undefined }], getAgent: (n: string) => (n === 'main' ? { name: n } : undefined), getAllModules: () => [], onTrace: () => () => {}, pushEvent: () => {} }, frameworkSessionId: 's', sessionManager: { findSession: () => null }, recipe: { name: 'r', agent: {} } };
    next.setApp(app as never);
    try {
      expect(await (await get('/panels', asOperator)).json()).toEqual({ panels: [] });
      late.set('late', panel({ id: 'late', label: 'Late' }));
      expect(await (await get('/panels', asOperator)).json()).toEqual({ panels: [{ id: 'late', label: 'Late' }] });
      expect((await get('/panels/late', asOperator)).status).toBe(200);
    } finally {
      host.rebind();
    }
  });

  test("a rebind takes the new module's panels (a session switch loads the extensions again)", async () => {
    const next = new WebUiModule({ extensionPanels: new Map([['other', panel({ id: 'other', label: 'Other' })]]) });
    await next.start({} as ModuleContext);
    const app = { framework: { getAllAgents: () => [], getAllModules: () => [], onTrace: () => () => {}, pushEvent: () => {} }, frameworkSessionId: 's', sessionManager: { findSession: () => null }, recipe: { name: 'r', agent: {} } };
    next.setApp(app as never);
    try {
      expect(await (await get('/panels', asOperator)).json()).toEqual({ panels: [{ id: 'other', label: 'Other' }] });
    } finally {
      host.rebind();
    }
    expect(((await (await get('/panels', asOperator)).json()) as { panels: unknown[] }).panels.length).toBe(4);
  });
});

describe('the page reads the routes', () => {
  test('a listing keeps well-formed rows, once each', () => {
    expect(readPanelListing({ panels: [{ id: 'a', label: 'A' }, { id: 'a', label: 'again' }, { id: 3 }, null] }))
      .toEqual([{ id: 'a', label: 'A' }]);
    expect(readPanelListing('<html>')).toEqual([]);
  });

  test("a main-area tab id round-trips and can't be a built-in view's", () => {
    for (const builtIn of ['chat', 'context', 'dry']) {
      expect(panelTabId(builtIn)).toBe(`panel:${builtIn}`);
      expect(panelIdOfTab(panelTabId(builtIn))).toBe(builtIn);
      expect(panelIdOfTab(builtIn)).toBeNull();
    }
  });

  test('values are drawn as text', () => {
    expect(panelValueText(null)).toBe('—');
    expect(panelValueText(true)).toBe('yes');
    expect(panelValueText(12345)).toBe('12345');
    expect(panelValueText(7340)).toBe('7340');
    expect(panelValueText(1766800000000)).toBe('1766800000000');
    expect(panelValueText(-2026)).toBe('-2026');
    expect(panelValueText(0.5)).toBe('0.5');
    expect(panelValueText('<b>x</b>')).toBe('<b>x</b>');
  });

  test('each section kind comes through to be drawn', () => {
    const view = readPanelView(200, { id: 'p', label: 'P', agentName: 'main', data: SAMPLE });
    expect(view).toEqual({ state: 'data', sections: SAMPLE.sections as never, truncated: false, agentName: 'main' });
  });

  test('an unknown section kind is left out', () => {
    const view = readPanelView(200, { data: { sections: [{ kind: 'html', html: '<b>' }, { kind: 'card', title: 't' }] } });
    expect(view).toEqual({ state: 'data', sections: [{ kind: 'card', title: 't' }] as never, truncated: false });
  });

  test('items that are not objects and rows that are not arrays are left out', () => {
    const view = readPanelView(200, { data: { sections: [
      { kind: 'key-value', items: [null, { key: 'k', value: 1 }, 'x'] },
      { kind: 'table', columns: ['c'], rows: [null, null, ['x'], 'y'] },
      { kind: 'card', title: 't', fields: [null, { key: 'f', value: 'v' }] },
      { kind: 'card', title: 'u', fields: 'not a list' },
    ] } });
    expect(view).toEqual({ state: 'data', truncated: false, sections: [
      { kind: 'key-value', items: [{ key: 'k', value: 1 }] },
      { kind: 'table', columns: ['c'], rows: [['x']] },
      { kind: 'card', title: 't', fields: [{ key: 'f', value: 'v' }] },
      { kind: 'card', title: 'u' },
    ] as never });
  });

  test('an error, a timeout and a bare HTTP failure each give the error state', () => {
    expect(readPanelView(502, { error: 'boom' })).toEqual({ state: 'error', message: 'boom' });
    expect(readPanelView(504, { error: 'snapshot timed out after 5000 ms', timedOut: true }))
      .toEqual({ state: 'error', message: 'Timed out: snapshot timed out after 5000 ms' });
    expect(readPanelView(401, null)).toEqual({ state: 'error', message: 'HTTP 401' });
  });

  test('the component sets no markup: every string is a text node', () => {
    const source = readFileSync(new URL('../web/src/ExtensionPanel.tsx', import.meta.url), 'utf8');
    expect(source).not.toMatch(/innerHTML|outerHTML|insertAdjacentHTML|marked|DOMPurify/);
  });
});
