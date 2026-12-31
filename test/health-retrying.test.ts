import { describe, expect, test } from 'bun:test';
import { HEALTH_STRINGS, keepNamedStrings } from '../src/modules/web-ui-observers.js';
import { createBranchState, handleCommand } from '../src/commands.js';
import { agentActivity, waitText } from '../src/web/agent-activity';

const inFor = (ms: number) => `${Math.ceil(ms / 1000)}s`;
const at = (ms: number) => new Date(ms).toISOString();

describe("the health row's word for what an agent is doing", () => {
  test('a turn waiting for its next try reads retrying, with what it retries as, which try is next, and when', () => {
    const a = { status: 'idle', turnAlive: true, retrying: { since: 100, until: 61_000, nextTry: 7, maxTries: 13, retryClass: 'overloaded' } };
    expect(agentActivity(a, at(1_000), inFor)).toEqual({ word: 'retrying', detail: 'overloaded · try 7 of 13 · in 60s' });
  });

  test('it says what the policy said, and no more', () => {
    expect(agentActivity({ status: 'idle', retrying: { nextTry: 2, until: 5_000 } }, at(1_000), inFor)).toEqual({ word: 'retrying', detail: 'try 2 · in 4s' });
    expect(agentActivity({ status: 'idle', retrying: {} }, at(1_000), inFor)).toEqual({ word: 'retrying' });
  });

  test('a wait whose time has come reads due now, until the next poll', () => {
    expect(agentActivity({ status: 'idle', retrying: { nextTry: 3, until: 900 } }, at(1_000), inFor)).toEqual({ word: 'retrying', detail: 'try 3 · due now' });
  });

  test('an idle state with a turn alive says so; any other state reads as it is', () => {
    expect(agentActivity({ status: 'idle', turnAlive: true, retrying: null }, at(0), inFor)).toEqual({ word: 'idle+turn-alive' });
    expect(agentActivity({ status: 'idle', turnAlive: false, retrying: null }, at(0), inFor)).toEqual({ word: 'idle' });
    expect(agentActivity({ status: 'streaming', turnAlive: true }, at(0), inFor)).toEqual({ word: 'streaming' });
    expect(agentActivity({}, at(0), inFor)).toEqual({ word: '?' });
  });

  test('a held turn reads as waiting for quota, or for the provider until its stated time; a running turn, or a hold with no request, reads as it is', () => {
    const reason = 'anthropic subscription quota spent (weekly); resets 2026-01-05T00:00:00.000Z';
    const held = { status: 'idle', turnAlive: true, retrying: null, providerAdmission: { hostHold: true, cooldownReason: reason, cooldownUntil: 600_000, heldRequests: 1 } };
    expect(agentActivity(held, at(0))).toEqual({ word: 'waiting for quota', detail: reason });
    expect(agentActivity({ ...held, providerAdmission: { ...held.providerAdmission, hostHold: false } }, at(0))).toEqual({ word: 'waiting for the provider', detail: 'until 1970-01-01T00:10:00.000Z' });
    expect(agentActivity({ ...held, status: 'streaming' }, at(0))).toEqual({ word: 'streaming' });
    expect(agentActivity({ ...held, providerAdmission: { ...held.providerAdmission, heldRequests: 0 } }, at(0))).toEqual({ word: 'idle+turn-alive' });
  });

  test('a retry record wins over any state and over turnAlive', () => {
    const retrying = { nextTry: 2, until: 5_000 };
    for (const status of ['idle', 'ready', 'streaming', 'inferring', 'waiting_for_tools', undefined]) {
      for (const turnAlive of [true, false, undefined]) {
        expect(agentActivity({ status, turnAlive, retrying }, at(1_000), inFor).word).toBe('retrying');
      }
    }
  });

  test('without a formatter it counts in seconds under two minutes, then in minutes', () => {
    expect(agentActivity({ status: 'idle', retrying: { until: 130_000 } }, at(10_000)).detail).toBe('in 2m');
    expect(agentActivity({ status: 'idle', retrying: { until: 11_000 } }, at(10_000)).detail).toBe('in 1s');
  });

  test("it counts down from the snapshot's time, not this process's clock", () => {
    const taken = Date.parse('2026-01-01T00:00:10.000Z');
    expect(agentActivity({ status: 'idle', retrying: { until: taken + 60_000 } }, '2026-01-01T00:00:10.000Z', inFor).detail).toBe('in 60s');
  });

  test("an agent-framework without the fields reads its status, as before", () => {
    expect(agentActivity({ status: 'idle' }, at(0), inFor)).toEqual({ word: 'idle' });
  });
});

describe('a health client gets the retry', () => {
  test('its class, a class name, and its numbers; no other string of it', () => {
    const snapshot = {
      agents: [{
        name: 'main', status: 'idle', turnAlive: true,
        retrying: { since: 100, until: 61_000, nextTry: 7, maxTries: 13, retryClass: 'overloaded', note: 'zz unnamed text' },
      }],
    };
    const sent = JSON.parse(JSON.stringify(keepNamedStrings(snapshot, HEALTH_STRINGS))) as typeof snapshot;
    const r = sent.agents[0]!.retrying as Record<string, unknown>;
    expect(r.retryClass).toBe('overloaded');
    expect(r.nextTry).toBe(7);
    expect(r.maxTries).toBe(13);
    expect(r.until).toBe(61_000);
    expect(r.since).toBe(100);
    expect(JSON.stringify(sent)).not.toContain('zz unnamed text');
    expect(sent.agents[0]!.turnAlive).toBe(true);
    expect(agentActivity(sent.agents[0]!, at(1_000), inFor)).toEqual({ word: 'retrying', detail: 'overloaded · try 7 of 13 · in 60s' });
  });

  test("a held turn reads as waiting for compression across agent states, with its refusal type and no progress text", () => {
    const agent = { name: 'main', status: 'idle', budgetHold: { errorType: 'context_refusal', pending: 'raw', heldRequests: 2 } } as const;
    const sent = keepNamedStrings({ agents: [agent] }, HEALTH_STRINGS) as { agents: [typeof agent] };
    expect(sent.agents[0].budgetHold).toEqual({ errorType: 'context_refusal', pending: '', heldRequests: 2 });
    for (const status of ['idle', 'compressing', 'inferring']) {
      expect(agentActivity({ ...sent.agents[0], status }, at(0))).toEqual({ word: 'waiting for compression', detail: 'context_refusal' });
    }
  });
});

describe('the countdown', () => {
  test('seconds under two minutes, rounded up', () => {
    expect(waitText(1)).toBe('1s');
    expect(waitText(59_001)).toBe('60s');
    expect(waitText(119_000)).toBe('119s');
    expect(waitText(119_500)).toBe('2m');
  });

  test('then minutes, then hours and minutes', () => {
    expect(waitText(150_000)).toBe('3m');
    expect(waitText(299_000)).toBe('5m');
    expect(waitText(3_569_000)).toBe('59m');
    expect(waitText(3_599_000)).toBe('1h 0m');
    expect(waitText(5_400_000)).toBe('1h 30m');
  });
});

describe('/status', () => {
  test("says what the health row says while a turn waits to retry, counted from the snapshot's time", () => {
    const taken = Date.parse('2026-01-01T00:00:10.000Z');
    const app = {
      framework: {
        getAllAgents: () => [{ name: 'main', model: 'claude-test', state: { status: 'idle' }, getContextManager: () => null }],
        getAgent: () => undefined,
        getAllModules: () => [],
        getQueueDepth: () => 0,
        healthSnapshot: () => ({
          at: '2026-01-01T00:00:10.000Z',
          agents: [{ name: 'main', status: 'idle', turnAlive: true, retrying: { nextTry: 2, maxTries: 5, until: taken + 30_000, retryClass: 'overloaded' } }],
        }),
      },
      branchState: createBranchState(),
    } as any;
    const lines = handleCommand('/status', app).lines.map((l) => l.text);
    expect(lines).toContain('  main: retrying · overloaded · try 2 of 5 · in 30s (claude-test)');
  });
});
