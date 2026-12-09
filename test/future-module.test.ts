import { describe, expect, test } from 'bun:test';
import type { ModuleContext } from '@animalabs/agent-framework';
import {
  FutureModule,
  calibrationOf,
  checkDateReached,
  parseFutureDate,
  reduceFuture,
  type FutureEvent,
  type FutureItem,
} from '../src/modules/future-module.js';

/** A module context's log states, kept in memory as Chronicle would keep them across a restart. */
function logContext(logs = new Map<string, unknown[]>()) {
  const ctx = {
    registerLogState: (name: string) => { if (!logs.has(name)) logs.set(name, []); },
    appendToLog: (name: string, item: unknown) => { logs.get(name)!.push(structuredClone(item)); },
    getLog: (name: string) => structuredClone(logs.get(name) ?? []),
  } as unknown as ModuleContext;
  return { ctx, logs };
}

function clock(iso: string) {
  let now = new Date(iso).getTime();
  return {
    now: () => new Date(now),
    advance: (ms: number) => { now += ms; },
    set: (when: string) => { now = new Date(when).getTime(); },
  };
}

const HOUR = 3_600_000;

async function setup(start = '2026-12-08T10:00:00Z', logs?: Map<string, unknown[]>) {
  const c = clock(start);
  const { ctx, logs: l } = logContext(logs);
  const module = new FutureModule({ now: c.now });
  await module.start(ctx);
  const call = (input: Record<string, unknown>) => module.handleToolCall({ id: 'c', name: 'note', input });
  const blockText = async () => {
    const inj = await module.gatherContext('Resident');
    return inj.length ? (inj[0]!.content[0] as { text: string }).text : null;
  };
  return { module, call, clock: c, logs: l, blockText };
}

const forecast = { action: 'add', type: 'prediction', text: 'Release by Friday', probability: 0.7, checkAt: '2026-12-12', basis: 'Alice confirmed at the 07.12 sync' };

describe('future: add', () => {
  test('a forecast needs probability 0–1, a future check date and a basis', async () => {
    const { call } = await setup();
    const ok = await call(forecast);
    expect(ok.success).toBe(true);
    expect((ok.data as { item: FutureItem }).item).toMatchObject({ id: 'P1', type: 'prediction', probability: 0.7, checkAt: '2026-12-12', status: 'open' });
    for (const bad of [
      { probability: 1.2 }, { probability: '0.5' }, { checkAt: undefined }, { checkAt: 'soon' },
      { checkAt: '2026-12-01' }, { basis: ' ' }, { text: '' },
    ]) {
      const r = await call({ ...forecast, ...bad });
      expect(r.success).toBe(false);
      expect(r.error).toStartWith('Nothing changed:');
    }
  });

  test('a to-do needs only text; ids count per type', async () => {
    const { call } = await setup();
    await call(forecast);
    const t1 = await call({ action: 'add', type: 'todo', text: 'Remind about the deadline', due: '2026-12-10' });
    const t2 = await call({ action: 'add', type: 'todo', text: 'Second' });
    const p2 = await call({ ...forecast, text: 'Other' });
    expect([t1, t2, p2].map((r) => (r.data as { item: FutureItem }).item.id)).toEqual(['T1', 'T2', 'P2']);
    expect((await call({ action: 'add', type: 'todo', text: 'x', due: 'nope' })).success).toBe(false);
    expect((await call({ action: 'add', type: 'goal', text: 'x' })).success).toBe(false);
    expect((await call({ action: 'explode' })).success).toBe(false);
  });
});

describe('future: update, drop, resolve', () => {
  test('update before the check date is kept in the revisions', async () => {
    const { call } = await setup();
    await call(forecast);
    const r = await call({ action: 'update', id: 'P1', probability: 0.5, basis: 'a new risk' });
    expect(r.success).toBe(true);
    const item = (r.data as { item: FutureItem }).item;
    expect(item.probability).toBe(0.5);
    expect(item.revisions).toHaveLength(1);
    expect(item.revisions[0]!.changes).toEqual({ probability: { from: 0.7, to: 0.5 }, basis: { from: 'Alice confirmed at the 07.12 sync', to: 'a new risk' } });
    expect((await call({ action: 'update', id: 'P1', probability: 0.5 })).error).toContain('changes nothing');
    expect((await call({ action: 'update', id: 'P1', due: '2026-12-20' })).error).toContain('has no "due"');
    expect((await call({ action: 'update', id: 'P9', text: 'x' })).error).toContain('no item');
  });

  test('once the check date has come, update and drop are refused; only resolve, with an outcome', async () => {
    const { call, clock } = await setup();
    await call(forecast);
    clock.set('2026-12-12T00:00:00Z');
    const upd = await call({ action: 'update', id: 'P1', probability: 0.9 });
    expect(upd.success).toBe(false);
    expect(upd.error).toContain('check date (2026-12-12) has come');
    expect((await call({ action: 'drop', id: 'P1', note: 'no longer relevant' })).success).toBe(false);
    expect((await call({ action: 'resolve', id: 'P1' })).error).toContain('needs its "outcome"');
    const res = await call({ action: 'resolve', id: 'P1', outcome: 'partial', note: 'released on Monday' });
    expect((res.data as { item: FutureItem }).item).toMatchObject({ status: 'resolved', outcome: 'partial', note: 'released on Monday' });
    expect((await call({ action: 'resolve', id: 'P1', outcome: 'yes' })).error).toContain('already resolved');
  });

  test('a forecast can be resolved early; drop needs a note; a to-do resolves as done', async () => {
    const { call } = await setup();
    await call(forecast);
    await call({ ...forecast, text: 'Second' });
    await call({ action: 'add', type: 'todo', text: 'Do it' });
    expect((await call({ action: 'resolve', id: 'P1', outcome: 'yes' })).error).toContain('needs a "note"');
    expect((await call({ action: 'resolve', id: 'P1', outcome: 'yes', note: 'already released' })).success).toBe(true);
    expect((await call({ action: 'drop', id: 'P2' })).error).toContain('"note" is required');
    expect((await call({ action: 'drop', id: 'P2', note: 'changed my mind' })).success).toBe(true);
    expect((await call({ action: 'resolve', id: 'T1', outcome: 'yes' })).success).toBe(false);
    const done = await call({ action: 'resolve', id: 'T1' });
    expect((done.data as { item: FutureItem }).item.status).toBe('resolved');
  });
});

describe('future: the block', () => {
  test('is rebuilt on no timer: the first gather, the session\'s first note, then the same text however long', async () => {
    const { call, clock, blockText } = await setup();
    expect(await blockText()).toBeNull();
    await call(forecast);
    // The session's first note is shown at once.
    const first = await blockText();
    expect(first).toContain('P1 · 70% · check 2026-12-12: Release by Friday (basis: Alice confirmed at the 07.12 sync)');
    await call({ action: 'add', type: 'todo', text: 'Remind', due: '2026-12-10' });
    for (const step of [HOUR, 5 * HOUR, 18 * HOUR]) {
      clock.advance(step);
      expect(await blockText()).toBe(first);
    }
  });

  test('marks forecasts whose check date has come, and shows calibration', async () => {
    const { call, clock, blockText } = await setup();
    await call(forecast);
    await call({ ...forecast, text: 'B', probability: 0.2, checkAt: '2026-12-09' });
    await call({ ...forecast, text: 'C', probability: 0.9, checkAt: '2026-12-20' });
    await call({ action: 'resolve', id: 'P3', outcome: 'yes', note: 'it happened' });
    clock.set('2026-12-10T00:00:00Z');
    const text = (await blockText())!;
    expect(text).toContain('P2 · 20% · check 2026-12-09: B');
    expect(text).toMatch(/P2 .* CHECK DATE REACHED/);
    expect(text).not.toMatch(/P1 .* CHECK DATE REACHED/);
    expect(text).toContain('Calibration: 1 forecast resolved, Brier 0.01');
    expect(text).toContain('Not in calibration: 0 dropped, 1 past the check date and not resolved.');
  });
});

describe('future: storage', () => {
  test('every action is an event in the module log; a restart reduces them back', async () => {
    const { call, logs } = await setup();
    await call(forecast);
    await call({ action: 'update', id: 'P1', text: 'Release by Saturday' });
    await call({ action: 'add', type: 'todo', text: 'T' });
    await call({ action: 'resolve', id: 'T1' });
    const events = logs.get('events') as FutureEvent[];
    expect(events.map((e) => e.op)).toEqual(['add', 'update', 'add', 'resolve']);

    const again = await setup('2026-12-08T11:00:00Z', logs);
    const items = again.module.items();
    expect(items.map((i) => [i.id, i.status, i.text])).toEqual([['P1', 'open', 'Release by Saturday'], ['T1', 'resolved', 'T']]);
    const listed = await again.call({ action: 'list' });
    expect((listed.data as { items: FutureItem[] }).items).toHaveLength(2);
  });
});

describe('future: helpers', () => {
  test('dates: YYYY-MM-DD is the start of the day, UTC', () => {
    expect(parseFutureDate('2026-12-12')).toBe(Date.parse('2026-12-12T00:00:00Z'));
    expect(parseFutureDate('2026-12-12T15:00:00+02:00')).toBe(Date.parse('2026-12-12T13:00:00Z'));
    expect(parseFutureDate('nope')).toBeNull();
    const item = reduceFuture([{ op: 'add', at: 'x', item: { id: 'P1', type: 'prediction', text: 't', probability: 0.5, checkAt: '2026-12-12', basis: 'b' } }])[0]!;
    expect(checkDateReached(item, new Date('2026-12-11T23:59:59Z'))).toBe(false);
    expect(checkDateReached(item, new Date('2026-12-12T00:00:00Z'))).toBe(true);
  });

  test('calibration: Brier over resolved forecasts, partial counts as 0.5', () => {
    const mk = (id: string, probability: number, outcome?: 'yes' | 'no' | 'partial'): FutureItem => ({
      id, type: 'prediction', text: id, probability, checkAt: '2026-01-01', basis: 'b',
      status: outcome ? 'resolved' : 'open', ...(outcome ? { outcome } : {}), createdAt: '', updatedAt: '', revisions: [],
    });
    const cal = calibrationOf([mk('a', 0.8, 'yes'), mk('b', 0.8, 'no'), mk('c', 0.5, 'partial'), mk('d', 0.3)]);
    expect(cal.resolved).toBe(3);
    expect(cal.brier).toBe(Math.round(((0.04 + 0.64 + 0) / 3) * 1000) / 1000);
    expect(cal.outcomes).toEqual({ yes: 1, no: 1, partial: 1 });
    expect(cal.bands.map((b) => b.band)).toEqual(['40–60%', '80–100%']);
    expect(calibrationOf([]).brier).toBeNull();
  });
});

describe('future: the tool is future--note', () => {
  test('one tool, named "note" (future--note on the wire); the old name future--future is unknown and points to the new one', async () => {
    const { module } = await setup();
    expect(module.getTools().map((t) => `${module.name}--${t.name}`)).toEqual(['future--note']);
    const old = await module.handleToolCall({ id: 'c', name: 'future', input: { action: 'list' } });
    expect(old.success).toBe(false);
    expect(old.isError).toBe(true);
    expect(JSON.stringify(old)).toContain('future--note');
  });

  test('the block names the tool by its new name', async () => {
    const { call, blockText } = await setup();
    await call(forecast);
    const text = await blockText();
    expect(text).toContain('future--note');
    expect(text).not.toContain('future--future');
  });
});

describe('future after a rollback, an undo or a branch switch', () => {
  test('the items are read from the log as it stands, with no restart', async () => {
    const { call, logs } = await setup();
    await call(forecast);
    await call({ ...forecast, text: 'Second' });
    await call({ ...forecast, text: 'Third' });
    logs.get('events')!.splice(2); // a rollback takes P3 back
    const listed = await call({ action: 'list' });
    expect((listed.data as { items: FutureItem[] }).items.map((i) => i.id)).toEqual(['P1', 'P2']);
  });

  test('ids are one past the highest added, so a rolled-back id is not reused against a kept one', async () => {
    const { call, logs } = await setup();
    await call(forecast); // P1
    await call({ ...forecast, text: 'Second' }); // P2
    await call({ ...forecast, text: 'Third' }); // P3
    logs.get('events')!.splice(2); // rollback: P3 gone
    const after = await call({ ...forecast, text: 'After the rollback' });
    expect((after.data as { item: FutureItem }).item.id).toBe('P3');
    const next = await call({ ...forecast, text: 'One more' });
    expect((next.data as { item: FutureItem }).item.id).toBe('P4');
    // A log with a gap (P1, P2, P4: as the count-based ids could leave it) goes on past the highest.
    const gap = await setup('2026-12-08T10:00:00Z', new Map([['events', [
      { op: 'add', at: '2026-12-08T09:00:00Z', item: { id: 'P1', type: 'prediction', text: 'a', probability: 0.5, checkAt: '2026-12-20', basis: 'b' } },
      { op: 'add', at: '2026-12-08T09:00:00Z', item: { id: 'P2', type: 'prediction', text: 'b', probability: 0.5, checkAt: '2026-12-20', basis: 'b' } },
      { op: 'add', at: '2026-12-08T09:00:00Z', item: { id: 'P4', type: 'prediction', text: 'c', probability: 0.5, checkAt: '2026-12-20', basis: 'b' } },
    ]]]));
    const added = await gap.call(forecast);
    expect((added.data as { item: FutureItem }).item.id).toBe('P5');
    const listed = await gap.call({ action: 'list' });
    expect((listed.data as { items: FutureItem[] }).items.map((i) => i.id)).toEqual(['P1', 'P2', 'P4', 'P5']);
  });

  test('the block is rebuilt at once when the log was rewound; a later append waits', async () => {
    const { call, logs, blockText, clock: c } = await setup();
    await call(forecast);
    await call({ ...forecast, text: 'Second' });
    expect(await blockText()).toContain('Second');
    c.advance(60_000);
    await call({ ...forecast, text: 'Third' });
    expect(await blockText()).not.toContain('Third'); // a later append waits for the next rebuild
    logs.get('events')!.splice(1); // a rollback to before "Second"
    const text = await blockText();
    expect(text).not.toContain('Second');
    expect(text).not.toContain('Third');
  });
});

describe('future: calibration can\'t be fitted', () => {
  test('Brier is by the probability first forecast; updating toward the outcome changes only brierLatest', async () => {
    const { call } = await setup();
    await call({ ...forecast, probability: 0.2 }); // P1, checkAt 2026-12-12
    await call({ action: 'update', id: 'P1', probability: 0.95 }); // 3.6 days before: still allowed
    await call({ action: 'resolve', id: 'P1', outcome: 'yes', note: 'released' });
    const cal = ((await call({ action: 'list' })).data as { calibration: ReturnType<typeof calibrationOf> }).calibration;
    expect(cal.brier).toBe(0.64); // (0.2 - 1)²
    expect(cal.brierLatest).toBe(0.003); // (0.95 - 1)²
    expect(cal.bands.map((b) => b.band)).toEqual(['20–40%']);
  });

  test('within freezeDays of the check date, probability, check date and text are fixed; the basis is not', async () => {
    const { call, clock } = await setup();
    await call(forecast); // check 2026-12-12
    clock.set('2026-12-09T00:00:00Z'); // 3 days before
    const p = await call({ action: 'update', id: 'P1', probability: 0.99 });
    expect(p.success).toBe(false);
    expect(p.error).toContain('"probability" can\'t change');
    expect((await call({ action: 'update', id: 'P1', text: 'Other' })).success).toBe(false);
    expect((await call({ action: 'update', id: 'P1', checkAt: '2026-12-30', note: 'x' })).success).toBe(false);
    expect((await call({ action: 'update', id: 'P1', basis: 'new data' })).success).toBe(true);
    // freezeDays from the recipe
    const loose = new FutureModule({ now: () => new Date('2026-12-11T00:00:00Z'), freezeDays: 0 });
    const { ctx } = logContext(new Map([['events', [
      { op: 'add', at: '2026-12-08T09:00:00Z', item: { id: 'P1', type: 'prediction', text: 'a', probability: 0.5, checkAt: '2026-12-12', basis: 'b' } },
    ]]]));
    await loose.start(ctx);
    expect((await loose.handleToolCall({ id: 'c', name: 'note', input: { action: 'update', id: 'P1', probability: 0.6 } })).success).toBe(true);
  });

  test('a check date moves only later, once, with a note; kept in the revision', async () => {
    const { call } = await setup();
    await call({ ...forecast, checkAt: '2026-12-20' });
    expect((await call({ action: 'update', id: 'P1', checkAt: '2026-12-15', note: 'earlier' })).error).toContain('only be moved later');
    expect((await call({ action: 'update', id: 'P1', checkAt: '2026-12-25' })).error).toContain('needs a "note"');
    const moved = await call({ action: 'update', id: 'P1', checkAt: '2026-12-25', note: 'the release was moved' });
    expect(moved.success).toBe(true);
    const item = (moved.data as { item: FutureItem }).item;
    expect(item.revisions.at(-1)).toMatchObject({ changes: { checkAt: { from: '2026-12-20', to: '2026-12-25' } }, note: 'the release was moved' });
    expect(item.initialCheckAt).toBe('2026-12-20');
    expect((await call({ action: 'update', id: 'P1', checkAt: '2026-12-31', note: 'once more' })).error).toContain('moved once already');
  });

  test('dropped and overdue forecasts are counted, in the block too', async () => {
    const { call, clock, blockText } = await setup();
    await call(forecast); // P1, check 12-12
    await call({ ...forecast, text: 'Second', checkAt: '2026-12-20' }); // P2
    await call({ action: 'drop', id: 'P2', note: 'not coming true' });
    clock.set('2026-12-13T00:00:00Z');
    const cal = ((await call({ action: 'list' })).data as { calibration: ReturnType<typeof calibrationOf> }).calibration;
    expect(cal).toMatchObject({ resolved: 0, dropped: 1, overdue: 1 });
    expect(await blockText()).toContain('Not in calibration: 1 dropped, 1 past the check date and not resolved.');
  });
});
