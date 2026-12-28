import { expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { connect } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fleetChildEnv } from '../src/modules/fleet-module.js';
import { IDLE_STOP_ENV, followProcessing, frameworkIdleStopBlocker, readIdleStopRequest, serveIdleStopRequests, type IdleStopFramework, type ProcessingTraceSource } from '../src/idle-stop.js';
import { holdBootTraces } from '../src/boot-traces.js';

test('a request is exactly {v: 1, id, op: "stop-if-idle"}; anything else is refused, with its id only when that is valid', () => {
  expect(readIdleStopRequest('{"v":1,"id":"j7","op":"stop-if-idle"}')).toEqual({ v: 1, id: 'j7', op: 'stop-if-idle' });
  expect(readIdleStopRequest('{"op":"stop-if-idle","id":"j7","v":1}')).toEqual({ v: 1, id: 'j7', op: 'stop-if-idle' });
  expect(readIdleStopRequest('{"v":1,"id":"j7","op":"stop-if-idle","wait":true}')).toEqual({ refused: 'malformed', id: 'j7' });
  expect(readIdleStopRequest('{"v":"1","id":"j7","op":"stop-if-idle"}')).toEqual({ refused: 'version', id: 'j7' });
  expect(readIdleStopRequest('{"v":1,"id":"j7","op":"backup"}')).toEqual({ refused: 'op', id: 'j7' });
  expect(readIdleStopRequest('{"v":1,"id":"","op":"stop-if-idle"}')).toEqual({ refused: 'malformed', id: null });
  expect(readIdleStopRequest('{"v":1,"id":7,"op":"stop-if-idle"}')).toEqual({ refused: 'malformed', id: null });
  expect(readIdleStopRequest('null')).toEqual({ refused: 'malformed', id: null });
  expect(readIdleStopRequest('{')).toEqual({ refused: 'malformed', id: null });
});

const quiet = (): IdleStopFramework => ({
  getHostModeStatus: () => ({
    quiesced: false, drained: true, activeTurns: 0, activeTurnAgents: [], parkedAdmissions: 0, gatedRequests: 0,
    backgroundScripts: 0, deferredWrites: 0,
  }),
  getQueueDepth: () => 0,
  healthSnapshot: () => ({
    gate: { inferring: [], bufferedEvents: 0, judgeHeldEvents: 0 },
    pendingRequests: 0,
    activeStreams: [],
    agents: [{
      name: 'a', turnAlive: false, retrying: null, budgetHold: null,
      providerAdmission: { primaryActive: false, primaryPending: false, auxiliaryInFlight: 0, auxiliaryDeferred: 0, heldRequests: 0 },
      upcomingWakes: [],
    }],
  }),
  eventGate: { policiesInForce: () => [{ name: 'quiet', match: {}, behavior: { debounce: 1000 } }], upcomingWakes: () => [] },
  getContextMaintenanceSnapshot: () => ({ intervalMs: 1, ticksPerPass: 1, current: null, history: [], agents: [{ agentName: 'a', ready: true }] }),
});

test('the framework reads quiet only when each count it reads is there and zero; a reading it can\'t make throws', () => {
  expect(frameworkIdleStopBlocker(quiet())).toBeNull();
  const health = (patch: Record<string, unknown>): IdleStopFramework => ({ ...quiet(), healthSnapshot: () => ({ ...quiet().healthSnapshot(), ...patch }) });
  expect(frameworkIdleStopBlocker(health({ gate: { inferring: [], bufferedEvents: 0, judgeHeldEvents: 2 } }))).toBe('gate');
  expect(frameworkIdleStopBlocker(health({ gate: null }))).toBeNull();
  expect(frameworkIdleStopBlocker({ ...quiet(), getHostModeStatus: () => ({ ...quiet().getHostModeStatus(), unabandonable: ['a'] }) })).toBe('turn');
  expect(() => frameworkIdleStopBlocker(health({ pendingRequests: undefined }))).toThrow('pendingRequests isn\'t a count');
  expect(() => frameworkIdleStopBlocker(health({ agents: [{ turnAlive: false, retrying: null, budgetHold: null }] }))).toThrow('providerAdmission');
  expect(() => frameworkIdleStopBlocker({ ...quiet(), getQueueDepth: () => Number.NaN })).toThrow('queue depth');
  const [agent] = quiet().healthSnapshot().agents as Array<Record<string, unknown>>;
  expect(frameworkIdleStopBlocker(health({ agents: [{ ...agent, turnAlive: undefined }] }))).toBe('turn');
  expect(frameworkIdleStopBlocker(health({ agents: [{ ...agent, retrying: { attempt: 2 } }] }))).toBe('retry');
});

test('a wake the gate holds, in the health snapshot or in its own list, and a judge rule read busy, gate; a sleep\'s end and a snapshot without wakes don\'t', () => {
  const [agent] = quiet().healthSnapshot().agents as Array<Record<string, unknown>>;
  const wakes = (upcomingWakes: unknown): IdleStopFramework => ({
    ...quiet(), healthSnapshot: () => ({ ...quiet().healthSnapshot(), agents: [{ ...agent, upcomingWakes }] }),
  });
  const wake = (kind: string) => ({ at: 1, kind, certain: true });
  expect(frameworkIdleStopBlocker(wakes([wake('heartbeat'), wake('reminder'), wake('sleep-end')]))).toBeNull();
  for (const kind of ['debounce', 'judge-batch', 'self-wake', 'queued', 'provider-hold', 'a-kind-from-a-later-release']) {
    expect(frameworkIdleStopBlocker(wakes([wake('heartbeat'), wake(kind)])), kind).toBe('gate');
  }
  expect(frameworkIdleStopBlocker(wakes([{ certain: false, what: 'no kind' }]))).toBe('gate');
  expect(frameworkIdleStopBlocker(wakes(undefined))).toBeNull();
  expect(frameworkIdleStopBlocker(wakes(Array.from({ length: 8 }, () => wake('reminder'))))).toBeNull();
  expect(() => frameworkIdleStopBlocker(wakes('soon'))).toThrow('upcomingWakes isn\'t a list');
  const gate = (patch: Record<string, unknown>): IdleStopFramework => ({
    ...wakes(undefined), eventGate: { policiesInForce: () => [], upcomingWakes: () => [], ...patch },
  });
  for (const kind of ['debounce', 'judge-batch', 'self-wake', 'a-kind-from-a-later-release']) {
    expect(frameworkIdleStopBlocker(gate({ upcomingWakes: (names: string[]) => names.join() === 'a' ? [wake('sleep-end'), wake(kind)] : [] })), kind).toBe('gate');
  }
  expect(frameworkIdleStopBlocker(gate({ upcomingWakes: () => [wake('sleep-end')] }))).toBeNull();
  expect(() => frameworkIdleStopBlocker(gate({ upcomingWakes: undefined }))).toThrow('the gate\'s wakes can\'t be read');
  expect(() => frameworkIdleStopBlocker(gate({ upcomingWakes: () => undefined }))).toThrow('the gate\'s wakes isn\'t a list');
  expect(() => frameworkIdleStopBlocker(gate({ upcomingWakes: () => { throw new Error('the gate is gone'); } }))).toThrow('the gate is gone');
  const rules = (policies: unknown[]): IdleStopFramework => gate({ policiesInForce: () => policies });
  expect(frameworkIdleStopBlocker(rules([{ name: 'j', match: {}, behavior: { judge: { debounceMs: 1000 } } }]))).toBe('gate');
  expect(frameworkIdleStopBlocker(rules([{ name: 'a', match: {}, behavior: 'always' }]))).toBeNull();
  expect(() => frameworkIdleStopBlocker({ ...quiet(), eventGate: undefined })).toThrow('the event gate isn\'t an object');
  expect(() => frameworkIdleStopBlocker({ ...quiet(), eventGate: {} })).toThrow('the gate\'s rules can\'t be read');
  expect(frameworkIdleStopBlocker({ ...quiet(), eventGate: undefined, healthSnapshot: () => ({ ...quiet().healthSnapshot(), gate: null }) })).toBeNull();
});

test('a fleet child never inherits the opt-in, from the parent\'s environment or its own entry', () => {
  const env = fleetChildEnv({ [IDLE_STOP_ENV]: '1', PATH: '/bin' }, { [IDLE_STOP_ENV]: '1' }, 'UTC', '/data');
  expect(env[IDLE_STOP_ENV]).toBeUndefined();
  expect(env.PATH).toBe('/bin');
});

async function claimedServer(flushLimitMs?: number) {
  const dir = mkdtempSync(join(tmpdir(), 'idle-stop-'));
  const path = join(dir, 's.sock');
  const lines: string[] = [];
  const listening = Promise.withResolvers<void>();
  const claimed = Promise.withResolvers<void>();
  let claims = 0;
  const server = serveIdleStopRequests(path, () => {
    if (claims++ > 0) return { result: 'refused', reason: 'stopping' };
    claimed.resolve();
    return 'claimed';
  }, (line) => {
    lines.push(line);
    if (line.includes('listening at')) listening.resolve();
  }, { flushLimitMs });
  const ask = (id: string) => {
    const socket = connect(path);
    socket.on('connect', () => socket.write(`${JSON.stringify({ v: 1, id, op: 'stop-if-idle' })}\n`));
    return socket;
  };
  await listening.promise;
  const client = ask('req1');
  await claimed.promise;
  const finish = async (boot = 'b'): Promise<string[]> => {
    lines.length = 0;
    await server.finish({ result: 'closed', pid: 1, boot, session: null });
    await new Promise((resolve) => setImmediate(resolve));
    return lines;
  };
  return { client, ask, finish, end: () => { client.destroy(); server.close(); rmSync(dir, { recursive: true, force: true }); } };
}

for (const seen of [false, true]) {
  test(`a claimant that goes ${seen ? 'and whose close the host has read' : 'before the host has read its close'} is logged once, with its request and outcome`, async () => {
    const host = await claimedServer();
    try {
      host.client.destroy();
      if (seen) await new Promise((resolve) => host.ask('req2').once('close', resolve).resume());
      const lines = await host.finish();
      expect(lines.filter((line) => line.startsWith('stop-if-idle'))).toEqual(['stop-if-idle req1: closed, but its client had gone']);
      expect(lines.filter((line) => line.includes('EPIPE'))).toHaveLength(seen ? 0 : 1);
    } finally {
      host.end();
    }
  });
}

test('a claimant still there that doesn\'t take its answer is logged as that, not as gone', async () => {
  const host = await claimedServer(50);
  try {
    expect(await host.finish('b'.repeat(5_000_000))).toEqual(['idle-stop socket: the closed answer wasn\'t taken within 0.05 s; closed']);
  } finally {
    host.end();
  }
});

function traced(early: Array<Record<string, unknown>> = [], queued: number | null = 0) {
  let listeners: Array<(event: unknown) => void> = [];
  const framework = {
    onTrace(listener: (event: unknown) => void, options?: { replay?: boolean }) {
      listeners.push(listener);
      if (options?.replay) for (const event of early) listener(event);
      return () => { listeners = listeners.filter((each) => each !== listener); };
    },
    ...(queued === null ? {} : { getQueueDepth: () => queued }),
  };
  return {
    framework: framework as unknown as ProcessingTraceSource,
    emit: (event: Record<string, unknown>) => { for (const listener of [...listeners]) listener(event); },
    listeners: () => listeners.length,
  };
}
const received = (processEvent: object) => ({ type: 'process:received', processEvent });
const completed = (processEvent: object) => ({ type: 'process:completed', processEvent });
const dropped = { type: 'dendrite:early-traces-dropped', dropped: 3 };

test('an event is processing from its received trace to its completion, a tool result aside, and the boot hold\'s cap loses none', () => {
  const fw = traced();
  const hold = holdBootTraces(fw.framework, 1, { processing: true });
  const noops = Array.from({ length: 5 }, () => ({ type: 'noop' }));
  for (const noop of noops) { fw.emit(received(noop)); fw.emit(completed(noop)); }
  const work = { type: 'work' };
  fw.emit(received(work));
  fw.emit(received({ type: 'tool-result', callId: 'c1' }));
  expect(hold.handOver(() => {}).lost).toBeGreaterThan(0);
  expect(hold.processing!.blocker()).toBe('processing');
  fw.emit(completed(work));
  expect(hold.processing!.blocker()).toBeNull();
  expect(holdBootTraces(traced().framework, 1, { processing: false }).processing).toBeNull();

  const replayed = { type: 'restored' };
  const follow = followProcessing(traced([received(replayed)]).framework);
  expect(follow.blocker()).toBe('processing');
});

test('an event that completes, other than an external message, ends every event received before it, one whose handling threw included', () => {
  const fw = traced();
  const follow = followProcessing(fw.framework);
  const threw = { type: 'mcpl:channel-incoming' };
  const message = { type: 'external-message' };
  const later = { type: 'mcpl:push-event' };
  const last = { type: 'timer' };
  fw.emit(received(threw));
  fw.emit(received(message));
  fw.emit(received(later));
  fw.emit(received(last));
  fw.emit(completed(message));
  expect(follow.blocker()).toBe('processing');
  fw.emit(completed({ type: 'coalesced' }));
  fw.emit(completed({ type: 'tool-result', callId: 'c3' }));
  expect(follow.blocker()).toBe('processing');
  fw.emit(completed(later));
  expect(follow.blocker()).toBe('processing');
  fw.emit(completed(last));
  expect(follow.blocker()).toBeNull();
  fw.emit(completed(later));
  expect(follow.blocker()).toBeNull();
});

test('an external message that went ahead of an earlier event ends only itself', () => {
  const fw = traced();
  const follow = followProcessing(fw.framework);
  const queued = { type: 'mcpl:channel-incoming' };
  const message = { type: 'external-message' };
  fw.emit(received(queued));
  fw.emit(received(message));
  fw.emit(completed(message));
  expect(follow.blocker()).toBe('processing');
  fw.emit(completed(queued));
  expect(follow.blocker()).toBeNull();
});

test('when the framework\'s replay dropped traces while events were queued, processing is unseen until an event queued after it completes', () => {
  for (const queued of [2, null]) {
    const fw = traced([dropped], queued);
    const follow = followProcessing(fw.framework);
    expect(follow.blocker()).toBe('processing-unseen');
    const message = { type: 'external-message' };
    fw.emit(received(message));
    expect(follow.blocker()).toBe('processing');
    fw.emit(completed(message));
    expect(follow.blocker()).toBe('processing-unseen');
    fw.emit(completed({ type: 'coalesced' }));
    expect(follow.blocker()).toBe('processing-unseen');
    const later = { type: 'tool-result', callId: 'c2' };
    fw.emit(received(later));
    expect(follow.blocker()).toBe('processing-unseen');
    fw.emit(completed(later));
    expect(follow.blocker()).toBeNull();
    follow.stop();
    expect(fw.listeners()).toBe(0);
  }
  expect(followProcessing(traced([dropped], 0).framework).blocker()).toBeNull();
  const live = traced([], 2);
  const follow = followProcessing(live.framework);
  live.emit(dropped);
  expect(follow.blocker()).toBeNull();
});
