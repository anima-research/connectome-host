import { afterEach, describe, expect, setDefaultTimeout, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { AgentFramework } from '@animalabs/agent-framework';
import { AutobiographicalStrategy } from '@animalabs/context-manager';
import type { NormalizedResponse, StreamEvent, YieldingStream } from '@animalabs/membrane';
import { Beacon, DEFAULT_FAIL_ON, NO_SESSION_GRACE_MS, __resetBeaconForTests, beaconFor, reportUrls, stopBeacon, type BeaconConfig, type BeaconDeps } from '../src/beacon.js';
import { validateRecipe } from '../src/recipe.js';

type Listener = (event: Record<string, unknown>) => void;

/** What a beacon needs of a framework: traces, a queue depth for the processing follower, the agents' state, and somewhere to raise an alert. */
function fakeFramework(replayed: Array<Record<string, unknown>> = []) {
  const listeners = new Set<Listener>();
  const raised: Array<{ kind: string; agent: string; message: string }> = [];
  const agent = { name: 'kr', model: 'main-model', state: { status: 'idle' } };
  const helper = { name: 'helper', model: 'main-model', state: { status: 'idle' } };
  const free = () => ({ primaryActive: true, cooldownUntil: null, hostHold: false, heldRequests: 0, providerWaits: [] as Array<{ model: string }> });
  /** What the health snapshot says of the agent beyond its status. */
  const health: Record<string, unknown> = { turnAlive: false, retrying: null, budgetHold: null, providerAdmission: free() };
  return {
    agent,
    helper,
    health,
    raised,
    getAllAgents: () => [agent, helper],
    healthSnapshot: () => ({ agents: [
      { name: 'kr', status: agent.state.status, ...health },
      { name: 'helper', status: helper.state.status, turnAlive: false, retrying: null, budgetHold: null, providerAdmission: free() },
    ] }),
    notifyOpsAlert(kind: string, agentName: string, message: string) { raised.push({ kind, agent: agentName, message }); },
    onTrace(listener: Listener, options?: { replay?: boolean }) {
      if (options?.replay) for (const event of replayed) listener(event);
      listeners.add(listener);
      return () => { listeners.delete(listener); };
    },
    getQueueDepth: () => 0,
    emit(event: Record<string, unknown>) { for (const listener of [...listeners]) listener(event); },
    listeners,
  };
}

function rig(
  config: Partial<BeaconConfig> = {},
  answer: (url: string) => Response | Promise<Response> = () => new Response('{"ok":true}'),
  deps: BeaconDeps = {},
) {
  const sent: Array<{ url: string; headers: Record<string, string>; body: Record<string, unknown> }> = [];
  const logs: string[] = [];
  const clock = { t: 1_800_000_000_000 };
  let tick: (() => void) | null = null;
  let everyMs = 0;
  const beacon = new Beacon({ url: 'https://gate.example/gate/beacon', ...config }, '0.34.0', {
    fetch: (async (url: string, init: RequestInit) => {
      sent.push({ url, headers: init.headers as Record<string, string>, body: JSON.parse(String(init.body)) });
      return answer(url);
    }) as unknown as typeof fetch,
    now: () => clock.t,
    log: (line) => { logs.push(line); },
    every: (ms, run) => { everyMs = ms; tick = run; return () => { tick = null; }; },
    agentName: 'kr',
    ...deps,
  });
  const settle = () => new Promise((r) => setTimeout(r, 0));
  return { beacon, sent, logs, clock, settle, tick: async () => { await settle(); tick?.(); await settle(); }, ticking: () => tick !== null, everyMs: () => everyMs };
}

const alert = (kind: string, agentName = 'kr') => ({ type: 'ops:alert', kind, agentName, message: 'never sent anywhere' });
const paths = (sent: Array<{ url: string }>) => sent.map((s) => new URL(s.url).pathname.replace('/gate/beacon', '') || '/');

describe('liveness beacon', () => {
  test('says start once, then reports on its timer, with the token as a bearer and metadata only', async () => {
    const r = rig({ token: 'gt_kr_secret', instance: 'blue', everyMs: 30_000 });
    r.beacon.setFramework(fakeFramework() as never);
    r.beacon.start();
    r.beacon.start();
    await r.settle();
    await r.tick();
    await r.tick();
    expect(paths(r.sent)).toEqual(['/start', '/', '/']);
    expect(r.everyMs()).toBe(30_000);
    expect(r.sent[0].headers.authorization).toBe('Bearer gt_kr_secret');
    expect(r.sent[1].body).toEqual({ everyMs: 30_000, instance: 'blue', version: '0.34.0', alerts: [] });
    expect(r.logs).toEqual([]);
  });

  test('without a token sends no authorization, and reports no more often than every 10 s nor less than daily', async () => {
    const r = rig({ url: 'https://hc.example/ping/uuid-secret', everyMs: 1 });
    r.beacon.start();
    await r.settle();
    await r.tick();
    expect(r.everyMs()).toBe(10_000);
    expect(r.sent.map((s) => s.url)).toEqual(['https://hc.example/ping/uuid-secret/start', 'https://hc.example/ping/uuid-secret']);
    expect(r.sent[0].headers.authorization).toBeUndefined();
    expect(r.sent[0].body).toEqual({ everyMs: 10_000, version: '0.34.0', alerts: [] });

    // Past 2^31-1 ms a timer fires at once, over and over; a day is the most.
    const slow = rig({ everyMs: 2 ** 31 });
    slow.beacon.start();
    expect(slow.everyMs()).toBe(86_400_000);
  });

  test('the four addresses share one path: a trailing slash is not part of it and a query stays after the state', () => {
    const plain = { ok: 'https://w.example/gate/beacon', fail: 'https://w.example/gate/beacon/fail', start: 'https://w.example/gate/beacon/start', stop: 'https://w.example/gate/beacon/stop' };
    expect(reportUrls('https://w.example/gate/beacon')).toEqual(plain);
    expect(reportUrls('https://w.example/gate/beacon/')).toEqual(plain);
    expect(reportUrls('https://w.example/gate/beacon//')).toEqual(plain);
    expect(reportUrls('https://w.example/ping?k=v')).toEqual({
      ok: 'https://w.example/ping?k=v', fail: 'https://w.example/ping/fail?k=v',
      start: 'https://w.example/ping/start?k=v', stop: 'https://w.example/ping/stop?k=v',
    });
    expect(reportUrls('http://10.0.0.5:8484')).toEqual({
      ok: 'http://10.0.0.5:8484/', fail: 'http://10.0.0.5:8484/fail', start: 'http://10.0.0.5:8484/start', stop: 'http://10.0.0.5:8484/stop',
    });
  });

  test('reports fail while an alert that stops the host is open, with its kind and never its message', async () => {
    const r = rig();
    const fw = fakeFramework();
    r.beacon.setFramework(fw as never);
    r.beacon.start();
    fw.emit(alert('auth-expiring'));            // a warning: the host still works
    fw.emit(alert('mcpl-down', 'zulip'));
    await r.tick();
    expect(paths(r.sent).at(-1)).toBe('/');
    fw.emit(alert('quota-spent'));
    fw.emit(alert('hard-down'));
    await r.tick();
    expect(paths(r.sent).at(-1)).toBe('/fail');
    expect(r.sent.at(-1)!.body.alerts).toEqual(['hard-down', 'quota-spent']);
    expect(JSON.stringify(r.sent)).not.toContain('never sent anywhere');
    fw.emit(alert('quota-spent-clear'));
    await r.tick();
    expect(r.sent.at(-1)!.body.alerts).toEqual(['hard-down']);
    fw.emit({ type: 'inference:completed', agentName: 'helper' });  // another agent's turn says nothing of this one's
    expect(r.beacon.failing()).toEqual(['hard-down']);
    fw.emit({ type: 'inference:turn_ended', agentName: 'kr' });     // hard-down has no clear: a turn that ran ends it
    await r.tick();
    expect(paths(r.sent).at(-1)).toBe('/');
    expect(DEFAULT_FAIL_ON).toContain('hard-down');
    expect(DEFAULT_FAIL_ON).not.toContain('mcpl-down');
  });

  test("a subagent's alert is not the host's: it would stay open once the subagent is gone", () => {
    const r = rig();
    const fw = fakeFramework();
    r.beacon.setFramework(fw as never);
    fw.emit(alert('hard-down', 'helper-7'));
    fw.emit(alert('quota-spent', 'helper-7'));
    expect(r.beacon.failing()).toEqual([]);
    fw.emit(alert('hard-down', ''));                             // one that names no agent is the host's
    expect(r.beacon.failing()).toEqual(['hard-down']);

    // A beacon told no agent name counts every agent's, as it has no way to choose.
    const any = rig({}, undefined, { agentName: undefined });
    const fw2 = fakeFramework();
    any.beacon.setFramework(fw2 as never);
    fw2.emit(alert('hard-down', 'helper-7'));
    expect(any.beacon.failing()).toEqual(['hard-down']);
  });

  test('a component alert is open under its id and closes when that server reconnects or is added again', () => {
    const r = rig({ failOn: ['mcpl-down'] });
    const fw = fakeFramework();
    r.beacon.setFramework(fw as never);
    fw.emit(alert('mcpl-down', 'zulip'));
    fw.emit(alert('mcpl-down', 'gitlab'));
    expect(r.beacon.failing()).toEqual(['mcpl-down']);
    fw.emit({ type: 'mcpl:server-reconnected', serverId: 'zulip' });
    expect(r.beacon.failing()).toEqual(['mcpl-down']);          // gitlab is still down
    fw.emit({ type: 'module:added', moduleName: 'gitlab-tools' });  // some other module
    fw.emit({ type: 'module:added', moduleName: 'gitlab' });        // nor one that only shares the server's id
    expect(r.beacon.failing()).toEqual(['mcpl-down']);
    fw.emit({ type: 'module:added', moduleName: 'mcpl:gitlab' });   // a server's module carries the prefix
    expect(r.beacon.failing()).toEqual([]);
  });

  test('failOn chooses the kinds; alerts open before the beacon attached are replayed', async () => {
    const r = rig({ failOn: ['mcpl-down'] });
    r.beacon.setFramework(fakeFramework([alert('mcpl-down', 'zulip'), alert('hard-down')]) as never);
    r.beacon.start();
    await r.tick();
    expect(paths(r.sent).at(-1)).toBe('/fail');
    expect(r.sent.at(-1)!.body.alerts).toEqual(['mcpl-down']);
  });

  test('reports stalled once a turn has gone stallMs with no trace, and not for an idle host', async () => {
    const r = rig({ stallMs: 60_000 });
    const fw = fakeFramework();
    r.beacon.setFramework(fw as never);
    r.beacon.start();
    r.clock.t += 10 * 60_000;
    await r.tick();
    expect(paths(r.sent).at(-1)).toBe('/');                     // nothing under way: quiet is not a stall
    // The framework's order: the event is done with at dispatch, and the turn it started runs on.
    const work = { type: 'external-message' };
    fw.emit({ type: 'process:received', processEvent: work });
    fw.agent.state.status = 'streaming';
    fw.emit({ type: 'inference:started', agentName: 'kr' });
    fw.emit({ type: 'process:completed', processEvent: work });
    r.clock.t += 59_000;
    await r.tick();
    expect(paths(r.sent).at(-1)).toBe('/');
    r.clock.t += 1_000;
    await r.tick();
    expect(paths(r.sent).at(-1)).toBe('/fail');
    expect(r.sent.at(-1)!.body.alerts).toEqual(['stalled']);
    fw.emit({ type: 'inference:tokens', agentName: 'kr' });     // any trace: it moves again
    await r.tick();
    expect(paths(r.sent).at(-1)).toBe('/');
    fw.agent.state.status = 'waiting_for_tools';                // a tool that says nothing for stallMs reads the same
    fw.emit({ type: 'tool:started', agentName: 'kr' });
    r.clock.t += 60_000;
    expect(r.beacon.failing()).toEqual(['stalled']);
    fw.agent.state.status = 'idle';
    fw.emit({ type: 'inference:completed', agentName: 'kr' });
    r.clock.t += 10 * 60_000;
    await r.tick();
    expect(paths(r.sent).at(-1)).toBe('/');                     // the turn is over: quiet again

    // An event received and not yet dispatched counts too: no agent has it yet. Its clock starts when it arrives.
    fw.emit({ type: 'process:received', processEvent: { type: 'external-message' } });
    r.clock.t += 59_000;
    expect(r.beacon.failing()).toEqual([]);
    r.clock.t += 1_000;
    expect(r.beacon.failing()).toEqual(['stalled']);

    const off = rig({ stallMs: 0 });
    const fw2 = fakeFramework();
    off.beacon.setFramework(fw2 as never);
    off.beacon.start();
    fw2.agent.state.status = 'streaming';
    off.clock.t += 24 * 3_600_000;
    await off.tick();
    expect(paths(off.sent).at(-1)).toBe('/');
  });

  test('a hung turn stays stalled whatever else the framework traces: only the turn\'s own traces show it moving', () => {
    const r = rig({ stallMs: 60_000 });
    const fw = fakeFramework();
    r.beacon.setFramework(fw as never);
    fw.agent.state.status = 'streaming';
    fw.emit({ type: 'inference:started', agentName: 'kr' });
    // Someone writes to the stuck resident; the framework puts each request off and says so.
    for (let i = 0; i < 4; i++) {
      r.clock.t += 30_000;
      const wake = { type: 'external-message' };
      fw.emit({ type: 'process:received', processEvent: wake });
      fw.emit({ type: 'message:added', source: 'external-message' });
      fw.emit({ type: 'process:completed', processEvent: wake });
      fw.emit({ type: 'inference:request_stale', agentName: 'kr' });
      fw.emit({ type: 'mcpl:stderr', serverId: 'zulip' });
      fw.emit(alert('beacon-refused'));
    }
    expect(r.beacon.failing()).toEqual(['stalled']);
    fw.emit({ type: 'inference:tokens', agentName: 'kr' });
    expect(r.beacon.failing()).toEqual([]);
  });

  test("another agent's turns do not hide a hung one, unless the hung one is waiting on a tool", () => {
    const r = rig({ stallMs: 60_000 });
    const fw = fakeFramework();
    r.beacon.setFramework(fw as never);
    fw.agent.state.status = 'streaming';
    fw.emit({ type: 'inference:started', agentName: 'kr' });
    // A second agent takes a turn every 30 s, with tools, a retry wait and a late dropped result.
    const others = () => {
      fw.helper.state.status = 'streaming';
      fw.emit({ type: 'inference:started', agentName: 'helper' });
      fw.emit({ type: 'inference:waiting', agentName: 'helper' });
      fw.emit({ type: 'tool:started' });
      fw.emit({ type: 'tool:completed' });
      fw.emit({ type: 'tool:result_dropped' });
      fw.emit({ type: 'inference:completed', agentName: 'helper' });
      fw.helper.state.status = 'idle';
    };
    for (let i = 0; i < 2; i++) { r.clock.t += 30_000; others(); }
    expect(r.beacon.failing()).toEqual(['stalled']);
    fw.emit({ type: 'inference:tokens', agentName: 'kr' });
    expect(r.beacon.failing()).toEqual([]);

    // In `ready` it has its tool results already and waits on nobody: no credit there either.
    fw.agent.state.status = 'ready';
    for (let i = 0; i < 2; i++) { r.clock.t += 30_000; others(); }
    expect(r.beacon.failing()).toEqual(['stalled']);

    // Waiting on a tool, it may be waiting on that very agent: the helper's work counts for it.
    fw.emit({ type: 'inference:tokens', agentName: 'kr' });
    fw.agent.state.status = 'waiting_for_tools';
    for (let i = 0; i < 4; i++) { r.clock.t += 30_000; others(); }
    expect(r.beacon.failing()).toEqual([]);
    // But not another agent's retry wait, nor a result that was dropped: neither is anyone's tool moving.
    for (let i = 0; i < 2; i++) {
      r.clock.t += 30_000;
      fw.emit({ type: 'inference:waiting', agentName: 'helper' });
      fw.emit({ type: 'tool:result_dropped' });
    }
    expect(r.beacon.failing()).toEqual(['stalled']);
  });

  test('an event a module never finishes handling is stalled, and later messages do not start its clock again', () => {
    const r = rig({ stallMs: 60_000 });
    const fw = fakeFramework();
    r.beacon.setFramework(fw as never);
    r.clock.t += 3_600_000;
    expect(r.beacon.failing()).toEqual([]);
    fw.emit({ type: 'process:received', processEvent: { type: 'external-message' } });   // never completed
    r.clock.t += 61_000;
    expect(r.beacon.failing()).toEqual(['stalled']);
    for (let i = 0; i < 3; i++) {
      r.clock.t += 30_000;
      fw.emit({ type: 'process:received', processEvent: { type: 'external-message' } });
      fw.emit({ type: 'inference:waiting', agentName: 'helper' });   // nor does another agent's activity
      fw.emit({ type: 'inference:started', agentName: 'helper' });
      expect(r.beacon.failing()).toEqual(['stalled']);
    }
  });

  test('a completion of an event that was never queued does not move the pending clock', () => {
    const r = rig({ stallMs: 60_000 });
    const fw = fakeFramework();
    r.beacon.setFramework(fw as never);
    fw.emit({ type: 'process:received', processEvent: { type: 'external-message' } });   // its handler never returns
    // The framework delivers coalesced channel messages outside its queue: completed, never received.
    for (let i = 0; i < 6; i++) {
      r.clock.t += 35_000;
      fw.emit({ type: 'process:completed', processEvent: { type: 'mcpl-channel-incoming' } });
      expect(r.beacon.failing()).toEqual(i === 0 ? [] : ['stalled']);
    }
  });

  test('a health snapshot that does not say whether the agent\'s call is under way excuses nothing', () => {
    const r = rig({ stallMs: 60_000 });
    const fw = fakeFramework();
    r.beacon.setFramework(fw as never);
    Object.assign(fw.health, { turnAlive: true, providerAdmission: { heldRequests: 1, providerWaits: [{ model: 'main-model' }] } });
    r.clock.t += 60_000;
    expect(r.beacon.failing()).toEqual(['stalled']);
  });

  test('a backlog of events that each complete is not stalled, however long the queue lasts', () => {
    const r = rig({ stallMs: 60_000 });
    const fw = fakeFramework();
    r.beacon.setFramework(fw as never);
    const queue = Array.from({ length: 6 }, () => ({ type: 'timer-fired' }));
    for (const event of queue) fw.emit({ type: 'process:received', processEvent: event });
    for (const event of queue) {
      r.clock.t += 45_000;                                      // each takes a while, and no inference runs
      expect(r.beacon.failing()).toEqual([]);
      fw.emit({ type: 'process:completed', processEvent: event });
    }
    r.clock.t += 3_600_000;
    expect(r.beacon.failing()).toEqual([]);
    // One that then stops completing is stalled, counted from the last completion.
    const stuck = [{ type: 'timer-fired' }, { type: 'timer-fired' }];
    for (const event of stuck) fw.emit({ type: 'process:received', processEvent: event });
    r.clock.t += 45_000;
    fw.emit({ type: 'process:completed', processEvent: stuck[0] });
    r.clock.t += 59_000;
    expect(r.beacon.failing()).toEqual([]);
    r.clock.t += 1_000;
    expect(r.beacon.failing()).toEqual(['stalled']);
  });

  test('an agent that reads idle and still holds its turn is mid-turn; one kept waiting on purpose is not', () => {
    const r = rig({ stallMs: 60_000 });
    const fw = fakeFramework();
    r.beacon.setFramework(fw as never);
    // The turn is being put together, or what it said is being delivered: status idle, turn alive.
    fw.health.turnAlive = true;
    fw.emit({ type: 'inference:completed', agentName: 'kr' });
    r.clock.t += 60_000;
    expect(r.beacon.failing()).toEqual(['stalled']);
    const admission = (over: Record<string, unknown>) => ({ providerAdmission: { primaryActive: false, cooldownUntil: null, hostHold: false, heldRequests: 0, providerWaits: [], ...over } });
    const after = (over: Record<string, unknown>) => {
      const held = rig({ stallMs: 60_000 });
      const fw2 = fakeFramework();
      held.beacon.setFramework(fw2 as never);
      Object.assign(fw2.health, { turnAlive: true }, over);
      held.clock.t += 3_600_000;
      return held.beacon.failing();
    };
    // Kept on purpose: a retry's wait, a budget hold, and, with the agent's own call not under way,
    // a provider hold with its request in it or a wait on its own model.
    for (const waiting of [
      { retrying: { until: 1 } }, { budgetHold: { since: 1 } },
      admission({ cooldownUntil: 1, heldRequests: 1 }), admission({ hostHold: true, heldRequests: 2 }),
      admission({ providerWaits: [{ model: 'main-model' }] }), admission({ providerWaits: [{ model: '*' }] }),
    ]) expect(after(waiting)).toEqual([]);
    // Not this turn's: a wait on another model, a hold with no request of its own in it.
    for (const elsewhere of [
      admission({ providerWaits: [{ model: 'summary-model' }] }),
      admission({ cooldownUntil: 1 }), admission({ hostHold: true }),
    ]) expect(after(elsewhere)).toEqual(['stalled']);
    // Nor anything at all while its own call is under way: a hold takes in a wake that arrives for a
    // busy agent, and a summarizer's failed call can leave a wait on the agent's own model.
    for (const running of [
      admission({ primaryActive: true, hostHold: true, heldRequests: 1 }),
      admission({ primaryActive: true, providerWaits: [{ model: 'main-model' }] }),
    ]) expect(after(running)).toEqual(['stalled']);
  });

  test("a session switch follows the new framework; the credential's condition is the process's and carries over", async () => {
    let credential: string | null = null;
    const r = rig({}, undefined, { credential: () => credential });
    const first = fakeFramework();
    r.beacon.setFramework(first as never);
    r.beacon.sessionStarted();
    r.beacon.start();
    first.emit(alert('hard-down'));
    credential = 'auth-expired';                                // the monitor said so once, on the first framework
    first.emit(alert('auth-expired'));
    expect(r.beacon.failing()).toEqual(['auth-expired', 'hard-down']);
    const second = fakeFramework();
    r.beacon.detach();
    expect(first.listeners.size).toBe(0);
    expect(r.beacon.failing()).toEqual(['auth-expired', 'hard-down']);  // a switch is not a recovery
    r.beacon.setFramework(second as never);
    expect(r.beacon.failing()).toEqual(['auth-expired', 'hard-down']);  // nor is a session that has not started
    r.beacon.sessionStarted();
    expect(r.beacon.failing()).toEqual(['auth-expired']);       // nothing on the new framework would close the old hard-down
    first.emit(alert('quota-spent'));
    expect(r.beacon.failing()).toEqual(['auth-expired']);
    credential = 'auth-expiring';                               // a warning is not in failOn
    expect(r.beacon.state()).toBe('ok');
    credential = null;
    second.emit(alert('quota-spent'));
    expect(r.beacon.state()).toBe('fail');
    await r.settle();
    expect(paths(r.sent)).toEqual(['/start']);                  // one start per process, not per session
  });

  test('a switch that never brings up its session is reported as no-session, after a grace no retry starts again', async () => {
    const r = rig();
    const first = fakeFramework();
    r.beacon.setFramework(first as never);
    r.beacon.sessionStarted();
    r.beacon.start();
    r.beacon.detach();
    expect(first.listeners.size).toBe(0);
    await r.tick();
    expect(paths(r.sent).at(-1)).toBe('/');                     // a healthy host between its sessions

    // One that was failing only as stalled goes on saying so through the gap.
    const stuck = rig({ stallMs: 60_000 });
    const hung = fakeFramework();
    stuck.beacon.setFramework(hung as never);
    stuck.beacon.sessionStarted();
    hung.agent.state.status = 'streaming';
    stuck.clock.t += 60_000;
    expect(stuck.beacon.failing()).toEqual(['stalled']);
    stuck.beacon.detach();
    expect(stuck.beacon.failing()).toEqual(['stalled']);
    stuck.clock.t += NO_SESSION_GRACE_MS;
    expect(stuck.beacon.failing()).toEqual(['no-session', 'stalled']);
    stuck.beacon.setFramework(fakeFramework() as never);
    stuck.beacon.sessionStarted();
    expect(stuck.beacon.failing()).toEqual([]);
    r.clock.t += NO_SESSION_GRACE_MS - 1_000;
    // The switch is tried again and fails again, after its framework was made and before it started.
    r.beacon.setFramework(fakeFramework() as never);
    r.beacon.detach();
    expect(r.beacon.failing()).toEqual([]);
    r.clock.t += 1_000;
    await r.tick();
    expect(paths(r.sent).at(-1)).toBe('/fail');
    expect(r.sent.at(-1)!.body.alerts).toEqual(['no-session']);
    r.beacon.setFramework(fakeFramework() as never);
    expect(r.beacon.failing()).toEqual(['no-session']);         // made is not started
    r.beacon.sessionStarted();
    await r.tick();
    expect(paths(r.sent).at(-1)).toBe('/');
  });

  test('a watcher that is down costs a log line per outage, and reports go on', async () => {
    let up = false;
    const r = rig({ url: 'https://gate.example/gate/beacon?k=secret' }, () => {
      if (!up) throw new Error('connect ECONNREFUSED');
      return new Response('ok');
    });
    r.beacon.start();
    await r.settle();
    await r.tick();
    await r.tick();
    expect(r.logs.length).toBe(1);
    expect(r.logs[0]).toContain('https://gate.example did not take a report (connect ECONNREFUSED)');
    expect(r.logs[0]).not.toContain('secret');
    up = true;
    await r.tick();
    expect(r.logs).toEqual([r.logs[0], '[beacon] the watcher takes reports again']);
    expect(r.sent.length).toBe(4);

    const broken = rig({}, () => new Response('bad gateway', { status: 502 }));
    broken.beacon.start();
    await broken.settle();
    expect(broken.logs[0]).toContain('(HTTP 502)');
  });

  test('a watcher that refuses the reports may not know the host: the host raises its own alert, once, and clears it', async () => {
    let status = 401;
    const r = rig({ url: 'https://gate.example/gate/beacon?k=secret' }, () => new Response('{"error":"unknown gate token"}', { status }));
    const fw = fakeFramework();
    r.beacon.setFramework(fw as never);
    r.beacon.start();
    await r.settle();
    await r.tick();
    expect(fw.raised.map((a) => a.kind)).toEqual(['beacon-refused']);
    expect(fw.raised[0].agent).toBe('kr');
    expect(fw.raised[0].message).toContain('HTTP 401: it does not accept the token');
    expect(fw.raised[0].message).toContain('may tell nobody if this host goes down');
    expect(fw.raised[0].message).not.toContain('secret');
    expect(r.logs).toEqual([`[beacon] ${fw.raised[0].message}`]);
    fw.emit(alert('beacon-refused'));                           // its own alert never makes it report failure
    expect(r.beacon.failing()).toEqual([]);
    status = 200;
    await r.tick();
    expect(fw.raised.map((a) => a.kind)).toEqual(['beacon-refused', 'beacon-refused-clear']);
    expect(r.logs.at(-1)).toBe('[beacon] the watcher takes reports again');

    // "Later" is not "no": a watcher that throttles or times out has not refused the host.
    for (const later of [408, 429]) {
      const busy = rig({}, () => new Response('', { status: later }));
      const fw3 = fakeFramework();
      busy.beacon.setFramework(fw3 as never);
      busy.beacon.start();
      await busy.settle();
      expect(fw3.raised).toEqual([]);
      expect(busy.logs[0]).toContain(`did not take a report (HTTP ${later})`);
    }

    for (const [code, why] of [[404, 'it has nothing at that URL'], [409, 'it will not enrol this instance'], [400, 'it finds the report wrong']] as const) {
      const other = rig({}, () => new Response('', { status: code }));
      other.beacon.start();
      await other.settle();
      expect(other.logs[0]).toContain(`HTTP ${code}: ${why}`);
    }
  });

  test('a refusal met between sessions is raised on the session that follows, and cleared there', async () => {
    let status = 401;
    const r = rig({}, () => new Response('', { status }));
    const first = fakeFramework();
    r.beacon.setFramework(first as never);
    r.beacon.detach();
    r.beacon.start();                                           // refused with no framework to tell
    await r.settle();
    expect(r.logs.length).toBe(1);
    const second = fakeFramework();
    r.beacon.setFramework(second as never);
    expect(second.raised.map((a) => a.kind)).toEqual(['beacon-refused']);
    const third = fakeFramework();                              // and a later session hears of it too
    r.beacon.detach();
    r.beacon.setFramework(third as never);
    expect(third.raised.map((a) => a.kind)).toEqual(['beacon-refused']);
    status = 200;
    await r.tick();
    expect(third.raised.map((a) => a.kind)).toEqual(['beacon-refused', 'beacon-refused-clear']);
    expect(first.raised).toEqual([]);
    expect(r.logs.length).toBe(2);
  });

  test('a refusal that ends between sessions owes its clear to the next one', async () => {
    let status = 401;
    const r = rig({}, () => new Response('', { status }));
    const first = fakeFramework();
    r.beacon.setFramework(first as never);
    r.beacon.start();
    await r.settle();
    expect(first.raised.map((a) => a.kind)).toEqual(['beacon-refused']);
    r.beacon.detach();
    status = 200;
    await r.tick();                                             // taken again, with nobody to tell
    const second = fakeFramework();
    r.beacon.setFramework(second as never);
    expect(second.raised.map((a) => a.kind)).toEqual(['beacon-refused-clear']);
    const third = fakeFramework();
    r.beacon.detach();
    r.beacon.setFramework(third as never);
    expect(third.raised).toEqual([]);                           // owed once
  });

  test('the process\'s beacon does not come back after it has reported the stop', async () => {
    __resetBeaconForTests();
    const quiet = { fetch: (async () => new Response('ok')) as unknown as typeof fetch, log: () => {}, every: () => () => {} };
    const config = { url: 'https://gate.example/gate/beacon' };
    const beacon = beaconFor(config, null, quiet);
    expect(beacon).toBeDefined();
    expect(beaconFor(config, null, quiet)).toBe(beacon!);
    beacon!.start();
    await stopBeacon();
    expect(beaconFor(config, null, quiet)).toBeUndefined();     // a session a switch makes during the stop
    __resetBeaconForTests();
  });

  test('an error that quotes the token back is logged without it', async () => {
    const token = 'gt_kr_first\ngt_kr_second';
    const r = rig({ token }, () => { throw new TypeError(`Header 'authorization' has invalid value: 'Bearer ${token}'`); });
    r.beacon.start();
    await r.settle();
    expect(r.logs.length).toBe(1);
    expect(r.logs[0]).not.toContain('gt_kr_first');
    expect(r.logs[0]).not.toContain('gt_kr_second');
    expect(r.logs[0]).not.toContain('\n');
    expect(r.logs[0]).toContain("'Bearer <token>'");
  });

  test('stop says stop, waits for it, and ends the reports; a beacon never started says nothing', async () => {
    const r = rig();
    const fw = fakeFramework();
    r.beacon.setFramework(fw as never);
    r.beacon.start();
    await r.settle();
    await r.beacon.stop();
    expect(paths(r.sent)).toEqual(['/start', '/stop']);
    expect(r.ticking()).toBe(false);
    expect(fw.listeners.size).toBe(0);
    await r.beacon.stop();
    r.beacon.start();
    await r.settle();
    expect(r.sent.length).toBe(2);

    const idle = rig();
    await idle.beacon.stop();
    expect(idle.sent).toEqual([]);
  });

  test('a report still on its way lands before the stop or not at all, and the timer sends one report at a time', async () => {
    // The receiver takes each report when its answer is released, as a slow network would deliver it.
    const landed: string[] = [];
    const held: Array<() => void> = [];
    const slow = (url: string) => new Promise<Response>((done) => {
      held.push(() => { landed.push(new URL(url).pathname.replace('/gate/beacon', '') || '/'); done(new Response('ok')); });
    });
    const r = rig({}, slow);
    r.beacon.start();
    await r.settle();
    await r.tick();                                             // start is still out: this tick sends nothing
    expect(r.sent.length).toBe(1);
    held.shift()!();
    await r.settle();
    await r.tick();                                             // an ok report, held on its way
    expect(paths(r.sent)).toEqual(['/start', '/']);
    const stopping = r.beacon.stop();
    await r.settle();
    expect(paths(r.sent)).toEqual(['/start', '/']);             // the stop waits for it
    held.shift()!();
    await r.settle();
    expect(paths(r.sent)).toEqual(['/start', '/', '/stop']);
    held.shift()!();
    await stopping;
    expect(landed).toEqual(['/start', '/', '/stop']);
  });
});

describe('recipe modules.beacon validation', () => {
  const recipe = (beacon: unknown) => ({ name: 'beacon-test', agent: { systemPrompt: 'test' }, modules: { beacon } });

  test('accepts a url alone and the full object', () => {
    expect(validateRecipe({ name: 'x', agent: { systemPrompt: 'test' } }).modules?.beacon).toBeUndefined();
    expect(validateRecipe(recipe({ url: 'https://gate.example/gate/beacon' })).modules?.beacon).toEqual({ url: 'https://gate.example/gate/beacon' });
    const full = { url: 'http://10.0.0.5:8484/gate/beacon', token: 'gt_kr_x', everyMs: 30_000, instance: 'kr-blue.1', failOn: ['hard-down', 'mcpl-down'], stallMs: 0 };
    expect(validateRecipe(recipe(full)).modules?.beacon).toEqual(full);
  });

  test('rejects malformed shapes with a path-naming error', () => {
    const bad: Array<[unknown, RegExp]> = [
      [true, /modules\.beacon must be an object/],
      [{}, /modules\.beacon\.url/],
      [{ url: 'gate.example/beacon' }, /modules\.beacon\.url must be an http\(s\) URL/],
      [{ url: 'ftp://gate.example/beacon' }, /modules\.beacon\.url must be an http\(s\) URL/],
      [{ url: 'https://user:pass@gate.example/beacon' }, /modules\.beacon\.url must be an http\(s\) URL/],
      [{ url: 'https://g.example/b', bogus: 1 }, /modules\.beacon has unknown key "bogus"/],
      [{ url: 'https://g.example/b', token: ' ' }, /modules\.beacon\.token/],
      [{ url: 'https://g.example/b', token: 'gt_a\ngt_b' }, /modules\.beacon\.token must be a non-blank string with no control characters/],
      [{ url: 'https://g.example/b', token: 'gt_a\u0000' }, /modules\.beacon\.token/],
      [{ url: 'https://g.example/b', everyMs: 5000 }, /everyMs must be a number of milliseconds, from 10000 to 86400000/],
      [{ url: 'https://g.example/b', everyMs: 86_400_001 }, /everyMs must be a number of milliseconds, from 10000 to 86400000/],
      [{ url: 'https://g.example/b', instance: 'two words' }, /instance must be 1 to 64 letters/],
      [{ url: 'https://g.example/b', failOn: 'hard-down' }, /failOn must be a list of non-empty strings/],
      [{ url: 'https://g.example/b', stallMs: -1 }, /stallMs must be a number of milliseconds, 0 or more/],
    ];
    for (const [value, message] of bad) expect(() => validateRecipe(recipe(value))).toThrow(message);
  });
});

describe('liveness beacon on a real framework', () => {
  // A real framework's start and stop run past bun's 5 s default on a loaded host.
  setDefaultTimeout(30_000);
  let cleanup: (() => Promise<void>) | undefined;
  afterEach(async () => { await cleanup?.(); cleanup = undefined; });

  test('a turn whose provider stream hangs in silence is stalled, with the framework\'s own event order', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'beacon-'));
    const response = {
      content: [{ type: 'text', text: 'late' }], stopReason: 'end_turn', rawAssistantText: 'late', toolCalls: [], toolResults: [],
      usage: { inputTokens: 10, outputTokens: 5 },
      details: { raw: {}, stop: { reason: 'end_turn', wasTruncated: false }, model: { requested: 'test-model', actual: 'test-model' } },
    } as unknown as NormalizedResponse;
    let release!: () => void;
    const released = new Promise<void>((resolve) => { release = resolve; });
    let begun!: () => void;
    const streaming = new Promise<void>((resolve) => { begun = resolve; });
    const membrane = {
      async complete() { return response; },
      async stream() { return response; },
      streamYielding(): YieldingStream {
        let cancelled = false;
        return {
          async *[Symbol.asyncIterator](): AsyncGenerator<StreamEvent> {
            begun();
            await released;
            if (cancelled) { yield { type: 'aborted', reason: 'user' } as StreamEvent; return; }
            yield { type: 'block', event: { event: 'block_start', index: 0, block: { type: 'text' } } } as StreamEvent;
            yield { type: 'tokens', content: 'late', meta: { type: 'text', visible: true, blockIndex: 0 } } as StreamEvent;
            yield { type: 'block', event: { event: 'block_complete', index: 0, block: { type: 'text', content: 'late' } } } as StreamEvent;
            yield { type: 'usage', usage: response.usage } as StreamEvent;
            yield { type: 'complete', response } as StreamEvent;
          },
          provideToolResults() { throw new Error('Not waiting for tools'); },
          cancel() { cancelled = true; },
          isWaitingForTools: false,
          pendingToolCallIds: [],
        } as unknown as YieldingStream;
      },
    };
    const framework = await AgentFramework.create({
      storePath: join(dir, 'store'),
      membrane: membrane as never,
      agents: [{ name: 'main', model: 'test-model', systemPrompt: 'You are main.', strategy: new AutobiographicalStrategy({}) }],
      modules: [],
    });
    cleanup = async () => { release(); await framework.stop(); rmSync(dir, { recursive: true, force: true }); };

    const clock = { t: Date.now() };
    const beacon = new Beacon({ url: 'https://gate.example/gate/beacon', stallMs: 60_000 }, null, {
      fetch: (async () => new Response('ok')) as unknown as typeof fetch,
      now: () => clock.t,
      log: () => {},
      every: () => () => {},
      agentName: 'main',
    });
    beacon.setFramework(framework);
    clock.t += 3_600_000;
    expect(beacon.failing()).toEqual([]);                       // an hour idle is not a stall

    framework.getAgent('main')!.getContextManager().addMessage('user', [{ type: 'text', text: 'hello' }]);
    framework.nudgeAgent('main', 'test');
    const idle = framework.runUntilIdle();
    await streaming;
    await new Promise((r) => setTimeout(r, 50));                // the dispatch that started the turn has finished by now
    expect(framework.getAgent('main')!.state.status).not.toBe('idle');
    clock.t += 59_000;
    expect(beacon.failing()).toEqual([]);
    clock.t += 1_000;
    expect(beacon.failing()).toEqual(['stalled']);

    release();
    await idle;
    expect(framework.getAgent('main')!.state.status).toBe('idle');
    expect(beacon.failing()).toEqual([]);                       // it traced as it finished
    clock.t += 3_600_000;
    expect(beacon.failing()).toEqual([]);
    await beacon.stop();
  });
});
