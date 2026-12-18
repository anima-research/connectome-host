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
    }],
  }),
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

test('a fleet child never inherits the opt-in, from the parent\'s environment or its own entry', () => {
  const env = fleetChildEnv({ [IDLE_STOP_ENV]: '1', PATH: '/bin' }, { [IDLE_STOP_ENV]: '1' }, 'UTC', '/data');
  expect(env[IDLE_STOP_ENV]).toBeUndefined();
  expect(env.PATH).toBe('/bin');
});
