/**
 * GET /debug/dreams-future, the Dreams tab's read: the dreams module's
 * dreams with what its block shows of each, and the future module's items
 * and rebuilds. Read-only, and the operator's alone: an observer's 'debug'
 * scope doesn't open it (web-ui-observers.test.ts).
 */
import { afterAll, afterEach, beforeAll, describe, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { JsStore } from '@animalabs/chronicle';
import { ContextManager } from '@animalabs/context-manager';
import type { ModuleContext } from '@animalabs/agent-framework';
import { DreamsModule, renderDreamsBlock, layoutDreamsBlock, readDreams } from '../src/modules/dreams-module.js';
import { FutureModule } from '../src/modules/future-module.js';
import { dreamContent, dreamMetadata, type DreamFields } from '../src/dreams/contract.js';
import { buildDreamsFuture } from '../src/web/dreams-future.js';
import { WebUiModule, __getSharedServerPortForTests, stopWebUiServer, DREAMS_FUTURE_ROUTE } from '../src/modules/web-ui-module.js';
import { groupDreams, nextRebuildLines, type FutureSnapshot, type DreamView } from '../web/src/dreams-future-view.js';

const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

const MIN = 60_000;
const HOUR = 60 * MIN;

function clock(iso: string) {
  let now = new Date(iso).getTime();
  return { now: () => new Date(now), advance: (ms: number) => { now += ms; } };
}

async function record() {
  const dir = mkdtempSync(join(tmpdir(), 'dreams-future-api-'));
  dirs.push(dir);
  const store = JsStore.openOrCreate({ path: join(dir, 'store') });
  const cm = await ContextManager.open({ store });
  const state = new Map<string, unknown>();
  const ctx = {
    queryMessages: (filter: Parameters<ContextManager['queryMessages']>[0]) => cm.queryMessages(filter),
    addMessage: (participant: string, content: never, metadata?: Record<string, unknown>) => cm.addMessage(participant, content, metadata),
    getState: () => state.get('s'),
    setState: (v: unknown) => { state.set('s', v); },
  } as unknown as ModuleContext;
  const write = (text: string, fields: Omit<DreamFields, 'recordedAt'>, at = '2026-12-01T03:00:00Z') =>
    cm.addMessage('Dream', dreamContent(text, fields) as never, dreamMetadata(fields, new Date(at)) as never);
  return { cm, ctx, write };
}

async function dreamsWith(config: ConstructorParameters<typeof DreamsModule>[0] = {}) {
  const r = await record();
  r.write('The sea, and I stand on the shore. ' + 'waves '.repeat(40), { source: 'seed', id: 'S001', title: 'Sea', pattern: 'P01 Water', sensitivity: 'general' });
  r.write('A budget on the wall. ' + 'digit '.repeat(40), { source: 'seed', id: 'S002', title: 'Numbers', pattern: ['P02 Money', 'P01 Water'], sensitivity: 'budget; people' });
  r.write('A talk in the corridor. ' + 'words '.repeat(40), {
    source: 'simulation', title: 'Corridor', pattern: 'P01 Water', sensitivity: 'personal', periphery: true, trigger: 'tool',
    basedOn: { events: [{ messageId: 'm1', sequence: 1 }, { messageId: 'm2', sequence: 2, periphery: true }], dreams: ['S001'] },
  }, '2026-12-07T02:00:00Z');
  r.write('A night dream without a pattern.', { source: 'night', title: 'Night' }, '2026-12-08T01:00:00Z');
  const module = new DreamsModule({ primaryAgent: 'Resident', placement: 'block', sensitivityNotes: { budget: 'only with Alice' }, ...config });
  await module.start(r.ctx);
  return { module, ...r };
}

describe('the dreams snapshot', () => {
  test('every dream whole, with its id, title, source, sensitivity, periphery and date', async () => {
    const { module } = await dreamsWith();
    const s = module.snapshot();
    expect(s.running).toBe(true);
    expect(s.dreams.map((d) => [d.id, d.title, d.sourceKind])).toEqual([
      ['S001', 'Sea', 'seed'],
      ['S002', 'Numbers', 'seed'],
      [null, 'Corridor', 'simulation'],
      [null, 'Night', 'record'],
    ]);
    const [sea, money, corridor, night] = s.dreams as [DreamView, DreamView, DreamView, DreamView];
    // A general sensitivity isn't marked; the others are, with their notes.
    expect(sea.sensitive).toEqual([]);
    expect(money.sensitive).toEqual(['budget', 'people']);
    expect(money.sensitivityNotes).toEqual(['only with Alice']);
    expect(money.pattern).toBe('P02 Money');
    expect(money.patterns).toEqual(['P02 Money', 'P01 Water']);
    expect(corridor.periphery).toBe(true);
    expect(corridor.basedOn).toEqual({ events: 2, peripheryEvents: 1, dreams: ['S001'] });
    expect(corridor.recordedAt).toBe('2026-12-07T02:00:00.000Z');
    expect(night.pattern).toBeNull();
    expect(night.source).toBe('night');
    expect(sea.text.startsWith('The sea, and I stand on the shore.')).toBe(true);
    expect(sea.text).not.toContain('<dream');
  });

  test('who sees the block: the primary by default, `agents` where the recipe names them', async () => {
    expect((await dreamsWith()).module.snapshot().agents).toEqual(['Resident']);
    expect((await dreamsWith({ agents: ['Resident', 'fork'] })).module.snapshot().agents).toEqual(['Resident', 'fork']);
    expect((await dreamsWith({ primaryAgent: undefined })).module.snapshot().agents).toBeNull();
  });

  test('which dreams the block shows in full and which by title, as the block itself does', async () => {
    const { module, ctx } = await dreamsWith({ maxBlockChars: 1100 });
    const s = module.snapshot();
    const full = s.dreams.filter((d) => d.inBlock === 'full').map((d) => d.title);
    const titles = s.dreams.filter((d) => d.inBlock === 'title').map((d) => d.title);
    expect(full.length).toBeGreaterThan(0);
    expect(titles.length).toBeGreaterThan(0);
    // The newest are the ones in full.
    expect(full).toContain('Night');
    expect(titles).toContain('Sea');
    const text = renderDreamsBlock(readDreams(ctx), { maxBlockChars: 1100, sensitivityNotes: { budget: 'only with Alice' } })!;
    for (const d of s.dreams) {
      if (d.inBlock === 'full') expect(text).toContain(`${d.title}\n<dream>`);
      else expect(text).toContain(`${d.title} (title only)`);
    }
    expect(s.block).toMatchObject({ full: full.length, titleOnly: titles.length, omitted: 0, chars: text.length, current: false, renderedAt: null });
  });

  test("after a gather the block is current, with when it was rendered; a new dream makes it stale", async () => {
    const c = clock('2026-12-08T10:00:00Z');
    const { module, write } = await dreamsWith({ now: c.now });
    await module.gatherContext('Resident');
    expect(module.snapshot().block).toMatchObject({ current: true, renderedAt: '2026-12-08T10:00:00.000Z' });
    write('One more.', { source: 'night', title: 'More' });
    expect(module.snapshot().block!.current).toBe(false);
    expect(module.snapshot().dreams.at(-1)!.title).toBe('More');
  });

  test('a snapshot changes nothing: the block the agent is sent is the same before and after', async () => {
    const { module } = await dreamsWith();
    const before = await module.gatherContext('Resident');
    module.snapshot();
    module.snapshot();
    expect(await module.gatherContext('Resident')).toEqual(before);
  });

  test('a dream past maxDreamChars is given whole, marked as cut in the block', async () => {
    const { module } = await dreamsWith({ maxDreamChars: 50 });
    const cut = module.snapshot().dreams.filter((d) => d.cutInBlock);
    expect(cut.length).toBeGreaterThan(0);
    expect(cut[0]!.text.length).toBeGreaterThan(50);
  });

  test('the layout leaves the oldest out when even the titles are over', () => {
    const rows = Array.from({ length: 40 }, (_, i) => ({
      id: `m${i}`, sequence: i, timestamp: new Date(0), text: 'x'.repeat(200),
      fields: { source: 'seed' as const, id: `S${i}`, title: `A long dream title, number ${i} `.repeat(3), recordedAt: '' },
    }));
    const layout = layoutDreamsBlock(rows, { maxBlockChars: 1200, header: '# Dreams' })!;
    expect(layout.omitted).toBeGreaterThan(0);
    expect(layout.text).toBe(renderDreamsBlock(rows, { maxBlockChars: 1200, header: '# Dreams' })!);
  });

  test('the tab groups them by pattern, named ones by name, then those without, newest first', async () => {
    const { module } = await dreamsWith();
    const s = module.snapshot();
    const groups = groupDreams(s.dreams, s.groupBy, s.noPatternLabel);
    expect(groups.map((g) => [g.label, g.dreams.map((d) => d.title)])).toEqual([
      ['Pattern: P01 Water', ['Corridor', 'Sea']],
      ['Pattern: P02 Money', ['Numbers']],
      ['No pattern', ['Night']],
    ]);
  });
});

function logContext() {
  const logs = new Map<string, unknown[]>();
  return {
    registerLogState: (name: string) => { if (!logs.has(name)) logs.set(name, []); },
    appendToLog: (name: string, item: unknown) => { logs.get(name)!.push(structuredClone(item)); },
    getLog: (name: string) => structuredClone(logs.get(name) ?? []),
  } as unknown as ModuleContext;
}

describe('the future snapshot', () => {
  async function future() {
    const c = clock('2026-12-08T10:00:00Z');
    const module = new FutureModule({ now: c.now });
    await module.start(logContext());
    const call = (input: Record<string, unknown>) => module.handleToolCall({ id: 'c', name: 'note', input });
    return { module, call, clock: c };
  }

  test('before any gather: the items, and no block yet', async () => {
    const { module, call } = await future();
    await call({ action: 'add', type: 'prediction', text: 'Release', probability: 0.7, checkAt: '2026-12-20', basis: 'sync' });
    const s = module.snapshot();
    expect(s.block).toBeNull();
    expect(s.items.map((i) => [i.id, i.type, i.status, i.probability, i.checkAt, i.basis])).toEqual([['P1', 'prediction', 'open', 0.7, '2026-12-20', 'sync']]);
    expect(nextRebuildLines(s as FutureSnapshot)).toEqual(["not built yet: the agent's first turn builds it"]);
  });

  test('why the block was last rebuilt: the start, the first note, a dream; and when it can be next', async () => {
    const { module, call, clock: c } = await future();
    await module.gatherContext('Resident');
    expect(module.snapshot().block).toMatchObject({ reason: 'start', builtAt: '2026-12-08T10:00:00.000Z', shown: false });

    c.advance(MIN);
    await call({ action: 'add', type: 'todo', text: 'Write the report', due: '2026-12-10' });
    expect(module.snapshot().block!.firstNotePending).toBe(true);
    await module.gatherContext('Resident');
    const first = module.snapshot().block!;
    expect(first).toMatchObject({ reason: 'first-note', shown: true, changesSince: 0 });
    expect(first.nextRebuildFrom).toBe(new Date(Date.parse('2026-12-08T10:01:00Z') + 5 * MIN).toISOString());
    expect(first.staleAt).toBe(new Date(Date.parse('2026-12-08T10:01:00Z') + 6 * HOUR).toISOString());

    await call({ action: 'add', type: 'todo', text: 'Second' });
    expect(module.snapshot().block!.changesSince).toBe(1);

    module.rebuildAfterDream();
    expect(module.snapshot().block!.pending).toBe('dream');
    const lines = nextRebuildLines(module.snapshot() as FutureSnapshot);
    expect(lines[0]).toContain('rebuild pending (dream)');
    c.advance(5 * MIN);
    await module.gatherContext('Resident');
    expect(module.snapshot().block).toMatchObject({ reason: 'dream', pending: null, changesSince: 0 });
  });

  test('closed items with their outcome, and the calibration', async () => {
    const { module, call, clock: c } = await future();
    await call({ action: 'add', type: 'prediction', text: 'Rain', probability: 0.8, checkAt: '2026-12-09', basis: 'forecast' });
    c.advance(2 * 24 * HOUR);
    await call({ action: 'resolve', id: 'P1', outcome: 'yes', note: 'wet' });
    const s = module.snapshot();
    expect(s.items[0]).toMatchObject({ status: 'resolved', outcome: 'yes', note: 'wet' });
    expect(s.calibration.resolved).toBe(1);
    expect(s.calibration.brier).toBeCloseTo(0.04, 6);
  });

  test("a snapshot neither rebuilds the block nor takes compression's mark from the next gather", async () => {
    let summaries = 0;
    const c = clock('2026-12-08T10:00:00Z');
    const module = new FutureModule({ now: c.now, compressionMark: () => summaries });
    await module.start(logContext());
    await module.handleToolCall({ id: 'c', name: 'note', input: { action: 'add', type: 'todo', text: 'x' } });
    await module.gatherContext('Resident'); // start (the first note's too)
    c.advance(7 * HOUR);
    summaries++;
    module.snapshot();
    await module.gatherContext('Resident');
    expect(module.snapshot().block).toMatchObject({ reason: 'compression', builtAt: '2026-12-08T17:00:00.000Z' });
  });
});

describe('buildDreamsFuture', () => {
  test('null for a module the recipe leaves out', () => {
    const payload = buildDreamsFuture({ getModule: () => null }, new Date('2026-12-08T10:00:00Z'));
    expect(payload).toEqual({ generatedAt: '2026-12-08T10:00:00.000Z', dreams: null, future: null });
  });
});

describe('GET /debug/dreams-future', () => {
  let tmp: string;
  let mod: WebUiModule;
  let port: number;
  let dreams: DreamsModule;
  const BASIC = `Basic ${Buffer.from('admin:pw').toString('base64')}`;

  beforeAll(async () => {
    tmp = mkdtempSync(join(tmpdir(), 'webui-dreams-future-'));
    const staticRoot = join(tmp, 'web');
    mkdirSync(staticRoot, { recursive: true });
    writeFileSync(join(staticRoot, 'index.html'), '<!doctype html><title>t</title>');
    mod = new WebUiModule({ port: 0, host: '127.0.0.1', basicAuth: { username: 'admin', password: 'pw' }, staticDir: staticRoot });
    await mod.start({} as ModuleContext);
    port = __getSharedServerPortForTests()!;
    ({ module: dreams } = await dreamsWith());
    const future = new FutureModule();
    await future.start(logContext());
    await future.handleToolCall({ id: 'c', name: 'note', input: { action: 'add', type: 'todo', text: 'Report' } });
    mod.setApp({
      framework: {
        getAllAgents: () => [],
        getAllModules: () => [dreams, future],
        getModule: (name: string) => (name === 'dreams' ? dreams : name === 'future' ? future : null),
        getSessionUsage: () => { throw new Error('no usage in this harness'); },
        onTrace: () => {},
      },
    } as never);
  });

  afterAll(async () => {
    await mod.stop();
    await stopWebUiServer();
    rmSync(tmp, { recursive: true, force: true });
  });

  const url = (q = '') => `http://127.0.0.1:${port}${DREAMS_FUTURE_ROUTE}${q}`;

  test('without the operator\'s credentials: 401, no dream in the answer', async () => {
    const res = await fetch(url());
    expect(res.status).toBe(401);
    expect(await res.text()).not.toContain('Sea');
  });

  test("with them: the dreams, sensitive ones whole, and the future, uncached", async () => {
    const res = await fetch(url(), { headers: { authorization: BASIC } });
    expect(res.status).toBe(200);
    expect(res.headers.get('cache-control')).toBe('no-store');
    const body = await res.json() as { dreams: { dreams: DreamView[]; agents: string[] }; future: { items: Array<{ text: string }> } };
    expect(body.dreams.dreams.map((d) => d.title)).toEqual(['Sea', 'Numbers', 'Corridor', 'Night']);
    expect(body.dreams.dreams[1]!.text).toContain('A budget on the wall.');
    expect(body.dreams.dreams[1]!.sensitive).toEqual(['budget', 'people']);
    expect(body.dreams.agents).toEqual(['Resident']);
    expect(body.future.items.map((i) => i.text)).toEqual(['Report']);
  });

  test("a fleet child's scope is refused: it is this host's alone", async () => {
    const res = await fetch(url('?scope=child-a'), { headers: { authorization: BASIC } });
    expect(res.status).toBe(400);
  });

  test('GET only', async () => {
    const res = await fetch(url(), { method: 'POST', headers: { authorization: BASIC } });
    expect(res.status).toBe(405);
  });
});
