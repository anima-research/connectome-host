import { expect, test } from 'bun:test';
import { fleetChildEnv } from '../src/modules/fleet-module.js';
import { IDLE_STOP_ENV, frameworkIdleStopBlocker, readIdleStopRequest, type IdleStopFramework } from '../src/idle-stop.js';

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
      turnAlive: false, retrying: null, budgetHold: null,
      providerAdmission: { primaryActive: false, primaryPending: false, auxiliaryInFlight: 0, auxiliaryDeferred: 0, heldRequests: 0 },
      upcomingWakes: [],
    }],
  }),
  eventGate: { policiesInForce: () => [{ name: 'quiet', match: {}, behavior: { debounce: 1000 } }] },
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

test('a wake the gate holds, an upcoming-wake list that can\'t say, and a judge rule read busy, gate; a sleep\'s end doesn\'t', () => {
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
  expect(frameworkIdleStopBlocker(wakes(undefined))).toBe('gate');
  expect(frameworkIdleStopBlocker(wakes(Array.from({ length: 7 }, () => wake('reminder'))))).toBeNull();
  expect(frameworkIdleStopBlocker(wakes(Array.from({ length: 8 }, () => wake('reminder'))))).toBe('gate');
  expect(() => frameworkIdleStopBlocker(wakes('soon'))).toThrow('upcomingWakes isn\'t a list');
  const rules = (policies: unknown[]): IdleStopFramework => ({ ...quiet(), eventGate: { policiesInForce: () => policies } });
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
