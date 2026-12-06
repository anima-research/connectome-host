import { describe, test, expect } from 'bun:test';
import { LatestReleases, RELEASE_PENDING, RELEASE_UNANSWERED, planHealthAlerts, providerWaitRelease, releaseAnswer, withReleaseGated } from '../web/src/health-alerts';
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
  type Row = { message: string; actions?: Array<{ id: string; label: string }> };
  const planOnto = (h: HealthSnapshot, rows: Map<string, Row>, canRelease: boolean): void => {
    const plan = planHealthAlerts(h, rows, { canRelease });
    for (const key of plan.remove) rows.delete(key);
    for (const u of plan.upsert) rows.set(`${u.agent}:${u.kind}`, { message: u.message, actions: u.actions });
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

  test("rewrites agent-framework's own row for the wait, and keeps a row for an agent the snapshot doesn't list", () => {
    const rows = new Map<string, Row>([
      ['main:provider-wait', { message: 'provider wait on claude-x holds until … release it with release-provider-wait' }],
      ['framework:provider-wait', { message: 'recorded provider waits could not be read' }],
      ['fork-1:provider-wait', { message: 'provider wait on claude-x holds until …' }],
    ]);
    planOnto(held(), rows, true);
    expect(rows.get('main:provider-wait')!.message).toStartWith('Held by a provider wait: claude-x');
    expect(rows.get('main:provider-wait')!.actions).toHaveLength(1);
    planOnto({ agents: [{ name: 'main', providerAdmission: { providerWaits: [] } }] }, rows, true);
    expect([...rows.keys()].sort()).toEqual(['fork-1:provider-wait', 'framework:provider-wait']);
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
    expect(rows.get('fork-1:provider-wait')).toEqual({ message, actions: [] });
    expect(rows.get('main:provider-wait')!.actions).toHaveLength(1);
    // Nothing more to change on the next read; the gate gives nothing back.
    expect(planHealthAlerts(held(), rows, { canRelease: true }).upsert).toEqual([]);
    const shown = withReleaseGated([...rows.entries()].map(([key, r]) => ({ key, ...r })), true);
    expect(shown.find((a) => a.key === 'fork-1:provider-wait')!.actions).toEqual([]);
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
  latest.begin('alpha', 'rpw-1');
  expect(latest.isLatest('alpha', 'rpw-1')).toBe(true);
  latest.begin('alpha', 'rpw-2');
  latest.begin('beta', 'rpw-3');
  // The first click's late answer does not overwrite the second's row.
  expect(latest.isLatest('alpha', 'rpw-1')).toBe(false);
  expect(latest.isLatest('alpha', 'rpw-2')).toBe(true);
  expect(latest.isLatest('beta', 'rpw-3')).toBe(true);
  expect(latest.isLatest('beta', 'rpw-2')).toBe(false);
});
