import { describe, test, expect } from 'bun:test';
import { LatestReleases, releasesUnreadableRecordsHold, RELEASE_PENDING, RELEASE_UNANSWERED, planHealthAlerts, providerWaitRelease, releaseAnswer, releaseConfirmation, withReleaseGated } from '../web/src/health-alerts';
import { quarantineAlarm } from '../src/web/quarantine-alert.js';
import type { HealthSnapshot } from '../web/src/Health';

type Alerts = Map<string, { message: string }>;

function apply(h: HealthSnapshot, alerts: Alerts): void {
  const plan = planHealthAlerts(h, alerts);
  for (const key of plan.remove) alerts.delete(key);
  for (const u of plan.upsert) alerts.set(`${u.agent}:${u.kind}`, { message: u.message });
}

const SUB = 'spawn-reader-1760000000';

test("a quarantine row counts records as records, and spans once the snapshot lists them, in the live alert's words", () => {
  const alerts: Alerts = new Map();
  apply({
    agents: [{ name: 'main' }, { name: SUB }],
    compressionQuarantine: { main: { count: 3 }, [SUB]: { count: 3, spans: [{}, {}] } },
  }, alerts);
  expect(alerts.get('main:compression-quarantine')!.message)
    .toBe(quarantineAlarm({ count: 3, keys: [] }).message);
  expect(alerts.get(`${SUB}:compression-quarantine`)!.message)
    .toBe(quarantineAlarm({ count: 3, keys: [], spans: [{}, {}] }).message);
  expect(alerts.get('main:compression-quarantine')!.message).toStartWith('3 quarantine record(s) in compression quarantine (one span can hold several) — ');
  expect(alerts.get(`${SUB}:compression-quarantine`)!.message).toStartWith('2 span(s) in compression quarantine (3 record(s)) — ');
});

test('a subagent quarantine row clears when the subagent leaves the snapshot', () => {
  const alerts: Alerts = new Map();
  apply({
    agents: [{ name: 'main' }, { name: SUB }],
    compressionQuarantine: { main: { count: 0 }, [SUB]: { count: 1 } },
  }, alerts);
  expect(alerts.has(`${SUB}:compression-quarantine`)).toBe(true);

  apply({ agents: [{ name: 'main' }], compressionQuarantine: { main: { count: 0 } } }, alerts);
  expect(alerts.has(`${SUB}:compression-quarantine`)).toBe(false);
});

test('a subagent inference-exhausted row clears when the subagent leaves the snapshot', () => {
  const alerts: Alerts = new Map();
  apply({ agents: [{ name: 'main' }, { name: SUB, consecutiveInferenceFailures: 4 }] }, alerts);
  expect(alerts.has(`${SUB}:inference-exhausted`)).toBe(true);

  apply({ agents: [{ name: 'main' }] }, alerts);
  expect(alerts.has(`${SUB}:inference-exhausted`)).toBe(false);
});

test('a row a live trace raised clears too, once its agent leaves', () => {
  const alerts: Alerts = new Map([[`${SUB}:compression-quarantine`, { message: 'from a live trace' }]]);
  apply({ agents: [{ name: 'main' }], compressionQuarantine: { main: { count: 0 } } }, alerts);
  expect(alerts.has(`${SUB}:compression-quarantine`)).toBe(false);
});

test("a listed agent's row stays when the snapshot has no quarantine entry for it, as when its read fails", () => {
  const alerts: Alerts = new Map();
  apply({ agents: [{ name: SUB }], compressionQuarantine: { [SUB]: { count: 2 } } }, alerts);
  apply({
    agents: [{ name: SUB }],
    compressionQuarantine: {},
    readFailures: { [SUB]: { compressionQuarantine: 'context manager not initialized' } },
  }, alerts);
  expect(alerts.has(`${SUB}:compression-quarantine`)).toBe(true);
});

test("a departed agent's rows of other kinds stay, as does a framework-wide row of another kind", () => {
  const alerts: Alerts = new Map([
    [`${SUB}:hard-down`, { message: '3 consecutive inference failures. Last reason: overloaded' }],
    ['framework:provider-wait', { message: 'recorded provider waits could not be read' }],
  ]);
  apply({ agents: [{ name: 'main' }], compressionQuarantine: { main: { count: 0 } } }, alerts);
  expect([...alerts.keys()].sort()).toEqual(['framework:provider-wait', `${SUB}:hard-down`]);
});

test("a streak row comes at three failures, and is rewritten when its count changes, with the last error", () => {
  const alerts: Alerts = new Map();
  apply({ agents: [{ name: 'main', consecutiveInferenceFailures: 2 }] }, alerts);
  expect(alerts.has('main:inference-exhausted')).toBe(false);

  apply({ agents: [{ name: 'main', consecutiveInferenceFailures: 3 }] }, alerts);
  expect(alerts.get('main:inference-exhausted')?.message).toBe('3 consecutive inference failures — agent is down.');

  apply({ agents: [{ name: 'main', consecutiveInferenceFailures: 5, lastInference: {} }] }, alerts);
  expect(alerts.get('main:inference-exhausted')?.message).toBe('5 consecutive inference failures — agent is down.');

  apply({
    agents: [{ name: 'main', consecutiveInferenceFailures: 9, lastInference: { lastError: 'HTTP 529 overloaded' } }],
  }, alerts);
  expect(alerts.get('main:inference-exhausted')?.message)
    .toBe('9 consecutive inference failures — agent is down. Last: HTTP 529 overloaded');
});

test("while a turn is alive, through its tries and its waits alike, the streak row keeps its count and says a turn is under way", () => {
  const alerts: Alerts = new Map();
  const underWay = '3 consecutive inference failures — a turn is under way.';
  apply({ agents: [{ name: 'main', consecutiveInferenceFailures: 3, turnAlive: true, retrying: null }] }, alerts);
  expect(alerts.get('main:inference-exhausted')?.message).toBe(underWay);

  const wait: HealthSnapshot = { agents: [{ name: 'main', consecutiveInferenceFailures: 3, turnAlive: true, retrying: { nextTry: 2, until: 5_000 } }] };
  expect(planHealthAlerts(wait, alerts).upsert).toEqual([]);

  apply({ agents: [{ name: 'main', consecutiveInferenceFailures: 4, turnAlive: false, retrying: null, lastInference: { lastError: 'HTTP 529 overloaded' } }] }, alerts);
  expect(alerts.get('main:inference-exhausted')?.message)
    .toBe('4 consecutive inference failures — agent is down. Last: HTTP 529 overloaded');
});

test('a snapshot without the sections (older host) clears nothing', () => {
  const alerts: Alerts = new Map();
  apply({
    agents: [{ name: SUB, consecutiveInferenceFailures: 3 }],
    compressionQuarantine: { [SUB]: { count: 1 } },
  }, alerts);
  expect(alerts.size).toBe(2);
  apply({}, alerts);
  expect(alerts.size).toBe(2);
});

test('present agents keep the existing behaviour', () => {
  const alerts: Alerts = new Map();
  const down = { agents: [{ name: 'main', consecutiveInferenceFailures: 3 }], compressionQuarantine: { main: { count: 2 } } };
  apply(down, alerts);
  expect([...alerts.keys()].sort()).toEqual(['main:compression-quarantine', 'main:inference-exhausted']);
  expect(planHealthAlerts(down, alerts).upsert).toEqual([]);
  apply({ agents: [{ name: 'main' }], compressionQuarantine: { main: { count: 0 } } }, alerts);
  expect(alerts.size).toBe(0);
});

describe('a provider-wait row (#760)', () => {
  type Row = { message: string; actions?: Array<{ id: string; label: string }>; planned?: boolean };
  // The page shows the snapshot's session unless a test says otherwise
  // (null: no welcome has come yet).
  const planOnto = (h: HealthSnapshot, rows: Map<string, Row>, canRelease: boolean,
    shownSession: string | null = typeof h.sessionId === 'string' && h.sessionId !== '' ? h.sessionId : 'sess-a',
    welcomedSinceAsked = false): void => {
    const plan = planHealthAlerts(h, rows, { canRelease, shownSession, welcomedSinceAsked });
    for (const key of plan.remove) rows.delete(key);
    for (const u of plan.upsert) rows.set(`${u.agent}:${u.kind}`, { message: u.message, actions: u.actions, planned: u.planned });
  };
  const WAIT = { model: 'claude-x', until: '2026-12-06T18:00:00.000Z', setAt: '2026-12-06T13:00:00.000Z' };
  const held = (waits = [WAIT], sessionId = 'sess-a'): HealthSnapshot =>
    ({ sessionId, agents: [{ name: 'main', providerAdmission: { providerWaits: waits } }] });
  const id = (model: string, agent = 'main', session = 'sess-a') => `release-provider-wait:${JSON.stringify([session, agent, model])}`;

  test('shows the model, until and when it was set while a wait holds the agent, and goes when none does', () => {
    const rows = new Map<string, Row>();
    planOnto({ agents: [{ name: 'main', providerAdmission: { providerWaits: [] } }] }, rows, true);
    expect(rows.has('main:provider-wait')).toBe(false);

    planOnto(held(), rows, true);
    expect(rows.get('main:provider-wait')!.message).toBe(
      'Held by a provider wait: claude-x until 2026-12-06T18:00:00.000Z (set 2026-12-06T13:00:00.000Z)');
    planOnto(held([{ ...WAIT, until: null }]), rows, true);
    expect(rows.get('main:provider-wait')!.message).toBe(
      'Held by a provider wait: claude-x until released (set 2026-12-06T13:00:00.000Z)');
    planOnto(held([{ ...WAIT, reason: 'usage limit reached' }]), rows, true);
    expect(rows.get('main:provider-wait')!.message).toContain('(set 2026-12-06T13:00:00.000Z: usage limit reached)');

    // A snapshot that says nothing of the waits leaves the row; an empty list takes it away.
    planOnto({ agents: [{ name: 'main' }] }, rows, true);
    expect(rows.has('main:provider-wait')).toBe(true);
    planOnto({ agents: [{ name: 'main', providerAdmission: { providerWaits: [] } }] }, rows, true);
    expect(rows.has('main:provider-wait')).toBe(false);
  });

  test('has a release button for a full-authority client only', () => {
    const full = new Map<string, Row>();
    planOnto(held(), full, true);
    expect(full.get('main:provider-wait')!.actions).toEqual([
      { id: id('claude-x'), label: 'Release', hint: "Lift main's wait on claude-x now (recorded as your override)" },
    ]);

    const observer = new Map<string, Row>();
    planOnto(held(), observer, false);
    expect(observer.get('main:provider-wait')!.message).toContain('claude-x');
    expect(observer.get('main:provider-wait')!.actions).toEqual([]);

    // A row planned before the client's authority was known loses its button.
    planOnto(held(), full, false);
    expect(full.get('main:provider-wait')!.actions).toEqual([]);
  });

  // R1-1: agent-framework raises its own provider-wait alert only for a wait
  // held past an hour or until released, and for a run of shorter waits
  // spanning an hour; the planner keeps to that, and leaves its rows alone.
  test('a short wait, which agent-framework would not alert on, plans no row', () => {
    const rows = new Map<string, Row>();
    const short = { model: 'claude-x', until: '2026-12-06T13:00:30.000Z', setAt: '2026-12-06T13:00:00.000Z' };
    planOnto(held([short]), rows, true);
    expect(rows.has('main:provider-wait')).toBe(false);
    // Exactly an hour is not past one; just past it is.
    planOnto(held([{ ...short, until: '2026-12-06T14:00:00.000Z' }]), rows, true);
    expect(rows.has('main:provider-wait')).toBe(false);
    planOnto(held([{ ...short, until: '2026-12-06T14:00:00.001Z' }]), rows, true);
    expect(rows.get('main:provider-wait')!.message).toStartWith('Held by a provider wait: claude-x until 2026-12-06T14:00:00.001Z');
    // Beside a long wait, a short one is neither listed nor offered.
    planOnto(held([short, { ...short, model: 'claude-y', until: null }]), rows, true);
    expect(rows.get('main:provider-wait')!.message).toBe('Held by a provider wait: claude-y until released (set 2026-12-06T13:00:00.000Z)');
    expect(rows.get('main:provider-wait')!.actions!.map((a) => a.label)).toEqual(['Release']);
    // Only short waits left: the planner's own row goes.
    planOnto(held([short]), rows, true);
    expect(rows.has('main:provider-wait')).toBe(false);
  });

  test("agent-framework's own row keeps its words, gets the Release buttons, and is never taken away by a read", () => {
    const runAlert = "a turn's 13 stated waits in a row on claude-x span 65 min since 2026-12-06T12:00:00.000Z: rate limited; " +
      "a provider stating waits that long in a row points to the account's rate limit or quota, or this host's load";
    const rows = new Map<string, Row & { model?: string }>([
      ['main:provider-wait', { message: runAlert, model: 'claude-x' }],
      ['framework:provider-wait', { message: 'recorded provider waits could not be read' }],
      ['fork-1:provider-wait', { message: 'provider wait on claude-x holds until …' }],
    ]);
    // Between two short waits: nothing holds the agent, and the alert stays as it was.
    planOnto({ sessionId: 'sess-a', agents: [{ name: 'main', providerAdmission: { providerWaits: [] } }] }, rows, true);
    expect(rows.get('main:provider-wait')).toEqual({ message: runAlert, model: 'claude-x' });
    // A short wait holds it: the alert's words stay, and it offers that wait's release.
    const short = { model: 'claude-x', until: '2026-12-06T13:05:00.000Z', setAt: '2026-12-06T13:00:00.000Z' };
    planOnto(held([short]), rows, true);
    expect(rows.get('main:provider-wait')!.message).toBe(runAlert);
    expect(rows.get('main:provider-wait')!.planned).toBeFalsy();
    expect(rows.get('main:provider-wait')!.actions!.map((a) => a.id)).toEqual([id('claude-x')]);
    // The wait passes: the buttons go, the alert stays until it is dismissed.
    planOnto({ sessionId: 'sess-a', agents: [{ name: 'main', providerAdmission: { providerWaits: [] } }] }, rows, true);
    expect(rows.get('main:provider-wait')!.message).toBe(runAlert);
    expect(rows.get('main:provider-wait')!.actions).toEqual([]);
    expect([...rows.keys()].sort()).toEqual(['fork-1:provider-wait', 'framework:provider-wait', 'main:provider-wait']);
  });

  test("a row from another session's snapshot is not planned, and the hold on unreadable records says what Release does", () => {
    const rows = new Map<string, Row>();
    // R1-3: a read of session A landing once B is shown plans nothing.
    planOnto(held([WAIT], 'sess-a'), rows, true, 'sess-b');
    expect(rows.has('main:provider-wait')).toBe(false);
    planOnto(held([WAIT], 'sess-b'), rows, true, 'sess-b');
    expect(rows.has('main:provider-wait')).toBe(true);

    // R1-5: agent-framework lists '*' while the recorded waits can't be read.
    const all = new Map<string, Row>();
    planOnto(held([UNREADABLE]), all, true);
    const row = all.get('main:provider-wait')!;
    expect(row.message).toStartWith('Held by a provider wait: * until released (set 2026-12-06T13:00:00.000Z: recorded provider waits could not be read (EACCES)');
    expect(row.actions!.map((a) => a.label)).toEqual(['Release all models']);
    const frame = providerWaitRelease({ kind: 'provider-wait', agent: 'main' }, row.actions![0]!.id)!;
    expect(frame.model).toBe('*');
    const asked = releaseConfirmation(frame, true);
    expect(asked).toContain('every model');
    expect(asked).toContain("If this is agent-framework's hold for that, the release lasts only until this host restarts");
    expect(asked).not.toContain('"*"');
    expect(releaseConfirmation({ ...frame, model: 'claude-x' }))
      .toBe("Lift main's provider wait on \"claude-x\" now? The provider may refuse calls until its limit resets.");
  });

  // R1-3 (round 2): on mount the page reads health before the socket's first
  // welcome. That read may be session A's (the host switched to B while the
  // page loaded); a row it planned would stay under B, kept by the
  // disposed-agent rule for an agent B lacks.
  test('a read answered before the first welcome plans no provider-wait row, and the first welcome\'s read plans that session\'s', () => {
    const rows = new Map<string, Row>();
    const fromA: HealthSnapshot = { sessionId: 'sess-a', agents: [
      { name: 'absent-from-b', providerAdmission: { providerWaits: [{ model: 'old-model', until: null, setAt: WAIT.setAt }] } },
    ] };
    planOnto(fromA, rows, true, null);
    expect(rows.has('absent-from-b:provider-wait')).toBe(false);
    // Nor before the welcome when the snapshot names no session.
    planOnto({ ...fromA, sessionId: undefined }, rows, true, null);
    expect(rows.has('absent-from-b:provider-wait')).toBe(false);
    // welcome(B); the read the welcome asks for, and the next poll, are B's.
    planOnto({ sessionId: 'sess-b', agents: [{ name: 'main', providerAdmission: { providerWaits: [] } }] }, rows, true, 'sess-b');
    planOnto({ sessionId: 'sess-b', agents: [{ name: 'main', providerAdmission: { providerWaits: [] } }] }, rows, true, 'sess-b');
    expect([...rows.keys()]).toEqual([]);
    // A's read landing after welcome(B) plans nothing either; B's own wait shows.
    planOnto(fromA, rows, true, 'sess-b');
    expect([...rows.keys()]).toEqual([]);
    planOnto(held([{ ...WAIT, until: null }], 'sess-b'), rows, true, 'sess-b');
    expect([...rows.keys()]).toEqual(['main:provider-wait']);
  });

  // R1-3 (round 3): an observer without the ops scope reads `sessionId` blank
  // but still sees each agent's waits. Its read of A, asked before welcome(B)
  // and answered after it, said nothing of which session it was, and was
  // taken as B's: a row for an agent only A had then stayed under B.
  test("an unstamped read in flight across a welcome plans no provider-wait row; one asked after it does", () => {
    const onlyA = (sessionId?: string): HealthSnapshot => ({ ...(sessionId === undefined ? {} : { sessionId }), agents: [
      { name: 'only-in-a', providerAdmission: { providerWaits: [{ model: 'old-model', until: null, setAt: WAIT.setAt }] } },
    ] });
    const bOwn = (waits: unknown[]): HealthSnapshot =>
      ({ agents: [{ name: 'main', providerAdmission: { providerWaits: waits } }] } as HealthSnapshot);
    {
      const rows = new Map<string, Row>();
      // welcome(B), a switch or the first welcome: A's read lands after it.
      planOnto(onlyA(), rows, false, 'sess-b', true);
      expect(rows.has('only-in-a:provider-wait')).toBe(false);
      planOnto({ ...onlyA(), sessionId: '' }, rows, false, 'sess-b', true);
      expect(rows.has('only-in-a:provider-wait')).toBe(false);
      // B's read, and B's next poll, asked after the welcome.
      planOnto(bOwn([]), rows, false, 'sess-b');
      planOnto(bOwn([]), rows, false, 'sess-b');
      expect([...rows.keys()]).toEqual([]);
      // A read-only row from a read of the shown session asked after its welcome stays.
      planOnto(bOwn([{ ...WAIT, until: null }]), rows, false, 'sess-b');
      expect([...rows.keys()]).toEqual(['main:provider-wait']);
      expect(rows.get('main:provider-wait')!.actions).toEqual([]);
      // And a later read in flight across a same-session welcome changes nothing it planned.
      planOnto(bOwn([]), rows, false, 'sess-b', true);
      expect([...rows.keys()]).toEqual(['main:provider-wait']);
    }
    // A stamped read says its session, welcome or not.
    const rows = new Map<string, Row>();
    planOnto(held([{ ...WAIT, until: null }], 'sess-b'), rows, true, 'sess-b', true);
    expect([...rows.keys()]).toEqual(['main:provider-wait']);
    planOnto(onlyA('sess-a'), rows, true, 'sess-b', true);
    expect(rows.has('only-in-a:provider-wait')).toBe(false);
  });

  // Round 3: the look of agent-framework's hold for unreadable records is its
  // reason's words, and a provider's own bounded error text can read the same.
  // In a readable store such a wait is recorded and survives no restart
  // question: the confirmation must not tell of a restart as fact.
  test("a provider reason that reads like the unreadable-records hold gets no categorical restart warning", () => {
    const providerSaid = { model: '*', until: null, setAt: '2026-12-06T13:00:00.000Z',
      reason: 'recorded provider waits could not be read (provider-side data)' };
    const rows = new Map<string, Row>();
    planOnto(held([providerSaid]), rows, true);
    const row = rows.get('main:provider-wait')!;
    expect(row.message).not.toContain("can't be read");
    const action = row.actions![0]!;
    expect(action.hint).not.toMatch(/stands while|which stands/);
    const asked = releaseConfirmation(providerWaitRelease({ kind: 'provider-wait', agent: 'main' }, action.id)!,
      releasesUnreadableRecordsHold(action.id));
    expect(asked).not.toContain('It stands because');
    expect(asked).not.toContain('The release lasts only until this host restarts');
    expect(asked).toContain('If this is');
    expect(asked).toContain('"recorded" for a recorded wait');
  });

  // R1-5 (round 2): agent-framework marks its hold for unreadable records
  // only by its words: model '*', held until released, and a reason that
  // starts "recorded provider waits could not be read (". A recorded wait on
  // a model literally named '*' is no such hold.
  const UNREADABLE = {
    model: '*', until: null, setAt: '2026-12-06T13:00:00.000Z',
    reason: "recorded provider waits could not be read (EACCES); held until they can be read or an operator releases this agent's waits",
  };
  test("a recorded wait on a model named '*' is released on every model, and nothing says the records can't be read", () => {
    for (const literal of [
      { model: '*', until: '2026-12-06T15:00:00.000Z', setAt: '2026-12-06T13:00:00.000Z', reason: 'quota' },
      { model: '*', until: null, setAt: '2026-12-06T13:00:00.000Z', reason: 'usage limit reached' },
      // A reason not read (an observer's snapshot keeps none) claims nothing either.
      { model: '*', until: null, setAt: '2026-12-06T13:00:00.000Z' },
    ]) {
      const rows = new Map<string, Row>();
      planOnto(held([literal, { ...WAIT, model: 'other' }]), rows, true);
      const row = rows.get('main:provider-wait')!;
      expect(row.message).toStartWith('Held by a provider wait: * until ');
      expect(row.message).not.toContain("can't be read");
      expect(row.actions!.map((a) => a.label)).toEqual(['Release all models', 'Release other']);
      const action = row.actions![0]!;
      expect(action.hint).not.toContain('restart');
      expect(releasesUnreadableRecordsHold(action.id)).toBe(false);
      const frame = providerWaitRelease({ kind: 'provider-wait', agent: 'main' }, action.id)!;
      expect(frame).toEqual({ type: 'release-provider-wait', agent: 'main', model: '*', sessionId: 'sess-a' });
      const asked = releaseConfirmation(frame, releasesUnreadableRecordsHold(action.id));
      // The scope: agent-framework takes '*' as every model, whatever the wait.
      expect(asked).toContain('every model');
      expect(asked).not.toContain("can't be read");
      expect(asked).not.toContain('restart');
    }
  });

  test("a wait that reads like the hold for unreadable records is asked about with the restart as an if", () => {
    const rows = new Map<string, Row>();
    planOnto(held([UNREADABLE]), rows, true);
    const row = rows.get('main:provider-wait')!;
    // The row quotes the wait's own reason; it doesn't say on its own that the records can't be read.
    expect(row.message).toContain(UNREADABLE.reason);
    expect(row.message).not.toContain("can't be read");
    const action = row.actions![0]!;
    expect(action.label).toBe('Release all models');
    expect(action.hint).toContain('if this is the hold for unreadable records, until this host restarts');
    expect(releasesUnreadableRecordsHold(action.id)).toBe(true);
    const frame = providerWaitRelease({ kind: 'provider-wait', agent: 'main' }, action.id)!;
    expect(frame).toEqual({ type: 'release-provider-wait', agent: 'main', model: '*', sessionId: 'sess-a' });
    const asked = releaseConfirmation(frame, releasesUnreadableRecordsHold(action.id));
    expect(asked).toContain('every model');
    expect(asked).toContain("If this is agent-framework's hold for that, the release lasts only until this host restarts");
    expect(asked).toContain('"in-process override" for that hold, "recorded" for a recorded wait');
    expect(asked).toContain("or \"pending\" when the release's record has not landed yet, which a restart may undo");
    // Beside a recorded wait on another model, the look is still carried to the question.
    const both = new Map<string, Row>();
    planOnto(held([UNREADABLE, { ...WAIT, model: 'other' }]), both, true);
    expect(both.get('main:provider-wait')!.message).toContain(UNREADABLE.reason);
    expect(both.get('main:provider-wait')!.actions!.map((a) => releasesUnreadableRecordsHold(a.id))).toEqual([true, false]);
    // A button only says what it carries: any other id is no such hold.
    expect(releasesUnreadableRecordsHold(id('*'))).toBe(false);
    expect(releasesUnreadableRecordsHold('refresh')).toBe(false);
  });

  test("a row whose agent leaves the snapshot keeps its words but loses its Release button", () => {
    // A fork held a wait and had a button; then it was disposed, and no
    // later snapshot lists it: its row can't be checked or released here.
    const rows = new Map<string, Row>();
    planOnto({ sessionId: 'sess-a', agents: [
      { name: 'main', providerAdmission: { providerWaits: [WAIT] } },
      { name: 'fork-1', providerAdmission: { providerWaits: [WAIT] } },
    ] }, rows, true);
    const message = rows.get('fork-1:provider-wait')!.message;
    expect(rows.get('fork-1:provider-wait')!.actions).toHaveLength(1);

    planOnto(held(), rows, true);
    expect(rows.get('fork-1:provider-wait')).toEqual({ message, actions: [], planned: true });
    expect(rows.get('main:provider-wait')!.actions).toHaveLength(1);
    // Nothing more to change on the next read; the gate gives nothing back.
    expect(planHealthAlerts(held(), rows, { canRelease: true }).upsert).toEqual([]);
    const shown = withReleaseGated([...rows.entries()].map(([key, r]) => ({ key, ...r })), true);
    expect(shown.find((a) => a.key === 'fork-1:provider-wait')!.actions).toEqual([]);
  });

  // R2-2: agent-framework's row offers only its own model's waits, and
  // waits that alert on their own, each named on its button.
  test("agent-framework's row offers its model's waits and alerting ones only, named, and keeps its age", () => {
    const rows = new Map<string, Row & { model?: string }>([
      ['main:provider-wait', { message: 'provider wait on claude-x holds until yesterday (… usage limit) …', model: 'claude-x' }],
    ]);
    const short = (model: string) => ({ model, until: '2026-12-06T13:00:30.000Z', setAt: '2026-12-06T13:00:00.000Z' });
    const plan = (h: HealthSnapshot) => planHealthAlerts(h, rows, { canRelease: true, shownSession: 'sess-a' });
    // Only a short wait on another model: nothing to offer, nothing to change.
    expect(plan(held([short('claude-y')])).upsert).toEqual([]);
    // A short wait on the row's model: offered, with the model on the button, and the row keeps its age.
    let up = plan(held([short('claude-x')])).upsert;
    expect(up.map((u) => u.actions!.map((a) => [a.id, a.label]))).toEqual([[[id('claude-x'), 'Release claude-x']]]);
    expect(up[0]!.keepAt).toBe(true);
    // A wait on another model that alerts on its own is offered beside it.
    up = plan(held([short('claude-x'), short('claude-y'), { ...WAIT, model: 'claude-z' }])).upsert;
    expect(up[0]!.actions!.map((a) => a.label)).toEqual(['Release claude-x', 'Release claude-z']);
    // A row from a trace without a model offers only alerting waits.
    rows.set('main:provider-wait', { message: 'a run alert' });
    expect(plan(held([short('claude-x')])).upsert).toEqual([]);
  });

  test('names each model on its button when more than one wait holds the agent', () => {
    const rows = new Map<string, Row>();
    planOnto(held([WAIT, { ...WAIT, model: 'claude-y' }]), rows, true);
    expect(rows.get('main:provider-wait')!.actions!.map((a) => [a.id, a.label])).toEqual([
      [id('claude-x'), 'Release claude-x'],
      [id('claude-y'), 'Release claude-y'],
    ]);
  });

  test('a Release button sends the agent and model exactly as recorded, a space and all', () => {
    const rows = new Map<string, Row>();
    planOnto(held([{ ...WAIT, model: 'alpha ' }, { ...WAIT, model: 'alpha' }]), rows, true);
    const row = rows.get('main:provider-wait')!;
    expect(row.message).toStartWith('Held by a provider wait: "alpha " until');
    expect(row.actions!.map((a) => a.label)).toEqual(['Release "alpha "', 'Release alpha']);
    expect(row.actions!.map((a) => providerWaitRelease({ kind: 'provider-wait', agent: 'main' }, a.id))).toEqual([
      { type: 'release-provider-wait', agent: 'main', model: 'alpha ', sessionId: 'sess-a' },
      { type: 'release-provider-wait', agent: 'main', model: 'alpha', sessionId: 'sess-a' },
    ]);
    // An agent with a space in its name goes as itself too.
    expect(providerWaitRelease({ kind: 'provider-wait', agent: 'my agent' }, id('m', 'my agent')))
      .toEqual({ type: 'release-provider-wait', agent: 'my agent', model: 'm', sessionId: 'sess-a' });
    // Any other row's buttons are not a release.
    expect(providerWaitRelease({ kind: 'quota-spent', agent: 'main' }, id('m'))).toBeNull();
    expect(providerWaitRelease({ kind: 'provider-wait', agent: 'main' }, 'refresh')).toBeNull();
  });

  test('a Release button names the session its row was read in, and a row read in another session is restamped', () => {
    const rows = new Map<string, Row>();
    planOnto(held(), rows, true);
    const inA = providerWaitRelease({ kind: 'provider-wait', agent: 'main' }, rows.get('main:provider-wait')!.actions![0]!.id);
    expect(inA).toEqual({ type: 'release-provider-wait', agent: 'main', model: 'claude-x', sessionId: 'sess-a' });

    // The same wait read in session B is B's row: its button names B.
    planOnto(held([WAIT], 'sess-b'), rows, true);
    expect(providerWaitRelease({ kind: 'provider-wait', agent: 'main' }, rows.get('main:provider-wait')!.actions![0]!.id)!.sessionId)
      .toBe('sess-b');
    // A snapshot that doesn't name its session (blanked for an observer without ops) gives no button.
    planOnto(held([WAIT], ''), rows, true);
    expect(rows.get('main:provider-wait')!.actions).toEqual([]);
    // A button whose stamp names another agent than its row, or no session, is no release.
    expect(providerWaitRelease({ kind: 'provider-wait', agent: 'main' }, id('claude-x', 'other'))).toBeNull();
    expect(providerWaitRelease({ kind: 'provider-wait', agent: 'main' }, id('claude-x', 'main', ''))).toBeNull();
  });

  test('the strip shows no Release button to a client not full-authority now, whatever its rows were planned with', () => {
    // Planned while full; then the client reconnected as an observer, and the
    // health read that would replan the row failed: the row keeps its button.
    const rows = new Map<string, Row>();
    planOnto(held(), rows, true);
    const shown = [...rows.entries()].map(([key, r]) => ({ key, kind: 'provider-wait', ...r }));
    expect(shown[0]!.actions).toHaveLength(1);

    const observer = withReleaseGated(shown, false);
    expect(observer.map((a) => a.actions)).toEqual([[]]);
    expect(observer[0]!.message).toBe(shown[0]!.message);
    // Other buttons stay; a full client sees the row as planned.
    const credential = { key: 'main:credential', kind: 'credential', message: 'm', actions: [{ id: 'refresh', label: 'Refresh' }] };
    expect(withReleaseGated([credential], false)).toEqual([credential]);
    expect(withReleaseGated(shown, true)).toEqual(shown);
  });
});

test("a Release's answer is the host's reply to that frame only, read as one row", () => {
  const refusal = { type: 'command-result', corrId: 'rpw-2', lines: [{ text: '/release-provider-wait refused: a session switch is under way.' }] };
  expect(releaseAnswer(refusal, 'rpw-2')).toBe('/release-provider-wait refused: a session switch is under way.');
  const released = { type: 'command-result', corrId: 'rpw-3', lines: [{ text: 'Released 1 provider wait(s) for main:' }, { text: '  claude-x — held until t (recorded)' }] };
  expect(releaseAnswer(released, 'rpw-3')).toBe('Released 1 provider wait(s) for main: · claude-x — held until t (recorded)');
  // Another frame's answer, an uncorrelated command's, or another kind of message is not this one's.
  expect(releaseAnswer(released, 'rpw-2')).toBeNull();
  expect(releaseAnswer({ type: 'command-result', lines: [{ text: 'x' }] }, 'rpw-2')).toBeNull();
  expect(releaseAnswer({ type: 'welcome' }, 'rpw-2')).toBeNull();
});

test("only an error reply echoing the Release's corrId ends it as a refusal", () => {
  expect(releaseAnswer({ type: 'error', corrId: 'rpw-2', message: 'host not ready' }, 'rpw-2')).toBe('Release refused: host not ready');
  expect(releaseAnswer({ type: 'error', corrId: 'rpw-2', message: ' forbidden ' }, 'rpw-2')).toBe('Release refused: forbidden');
  expect(releaseAnswer({ type: 'error', corrId: 'rpw-2' }, 'rpw-2')).toBe('Release refused: the host answered with an error');
  // Another request's error, or one without a corrId (another workspace's or
  // command's), is not this Release's: the row waits for its own answer.
  expect(releaseAnswer({ type: 'error', corrId: 'other-1', message: 'x' }, 'rpw-2')).toBeNull();
  expect(releaseAnswer({ type: 'error', message: 'host not ready' }, 'rpw-2')).toBeNull();
  expect(RELEASE_PENDING).toBe('Release sent, waiting for the host');
  expect(RELEASE_UNANSWERED).toBe('No answer from the host yet; check the wait');
  expect(RELEASE_UNANSWERED).not.toContain('refused');
});

test("only an agent's latest Release may write its answer row", () => {
  const latest = new LatestReleases();
  expect(latest.begin('alpha')).toBe('rpw-1');
  expect(latest.isLatest('alpha', 'rpw-1')).toBe(true);
  expect(latest.begin('alpha')).toBe('rpw-2');
  expect(latest.begin('beta')).toBe('rpw-3');
  // The first click's late answer does not overwrite the second's row.
  expect(latest.isLatest('alpha', 'rpw-1')).toBe(false);
  expect(latest.isLatest('alpha', 'rpw-2')).toBe(true);
  expect(latest.isLatest('beta', 'rpw-3')).toBe(true);
  expect(latest.isLatest('beta', 'rpw-2')).toBe(false);
  // R1-3: another session is shown; no earlier click's answer writes a row.
  latest.forget();
  expect(latest.isLatest('alpha', 'rpw-2')).toBe(false);
  expect(latest.isLatest('beta', 'rpw-3')).toBe(false);
});

// R1-3 reply (round 2): the chat's generic command-result and error handling
// takes a Release's answer too; one for a click made before another session
// was shown goes nowhere, as its strip row went with that session.
// Round 3: before, the page remembered only its last 100 clicks' sessions,
// and an older click's late answer reached the chat; now any number may come.
test("a Release's answer is known as an earlier session's once another session is shown, however many clicks follow", () => {
  const latest = new LatestReleases();
  const inA = latest.begin('main');
  expect(latest.answersEarlierSession(inA)).toBe(false);
  latest.forget();
  expect(latest.answersEarlierSession(inA)).toBe(true);
  const inB = latest.begin('main');
  expect(latest.answersEarlierSession(inB)).toBe(false);
  // Not a Release this page sent (a command's answer, or none): the chat's as ever.
  expect(latest.answersEarlierSession('c-7')).toBe(false);
  expect(latest.answersEarlierSession('rpw-x')).toBe(false);
  expect(latest.answersEarlierSession(undefined)).toBe(false);
  // The cap witness: 100 and more clicks in B, then A's click is answered.
  for (let i = 0; i < 300; i++) latest.begin('main');
  expect(latest.answersEarlierSession(inA)).toBe(true);
  expect(latest.answersEarlierSession(inB)).toBe(false);
  latest.forget();
  expect(latest.answersEarlierSession(inB)).toBe(true);
});
