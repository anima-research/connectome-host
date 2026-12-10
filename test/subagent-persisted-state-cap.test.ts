/**
 * The subagent module's persisted state is rewritten whole on every status
 * change, so it keeps every running subagent but only the most recently ended
 * ones: a long-lived resident had 1,603 ended entries (2.8 MB per write).
 */
import { test, expect } from 'bun:test';
import { SubagentModule, type ActiveSubagent } from '../src/modules/subagent-module.js';

type Persisted = { agents: Record<string, { status: string; completedAt?: number }>; hudEnabled?: boolean };

function withState(initial: Record<string, unknown>) {
  let state: Record<string, unknown> = initial;
  const ctx = {
    getState: () => state,
    setState: (value: Record<string, unknown>) => { state = value; },
  };
  return { ctx, state: () => state as unknown as Persisted };
}

function entry(i: number, status: ActiveSubagent['status']): ActiveSubagent {
  return {
    name: `a${i}`,
    type: 'spawn',
    task: `task ${i} `.repeat(200),
    status,
    startedAt: i,
    lastActivityAt: i,
    ...(status === 'running' ? {} : { completedAt: 10_000 + i }),
    toolCallsCount: 0,
    findingsCount: 0,
  };
}

test('persisted subagent state keeps running subagents and only the most recently ended ones', () => {
  const limit = SubagentModule.PERSISTED_ENDED_LIMIT;
  const total = limit * 3;
  const mod = new SubagentModule({ parentAgentName: 'parent' });
  const store = withState({ hudEnabled: true });
  (mod as unknown as { ctx: unknown }).ctx = store.ctx;
  // Inserted oldest first; every 50th is still running.
  for (let i = 0; i < total; i++) {
    mod.activeSubagents.set(`spawn-a${i}`, entry(i, i % 50 === 0 ? 'running' : i % 7 === 0 ? 'failed' : 'completed'));
  }
  const running = [...mod.activeSubagents.values()].filter((sa) => sa.status === 'running').length;
  (mod as unknown as { persistState(): void }).persistState();

  const persisted = store.state();
  expect(persisted.hudEnabled).toBe(true);
  const keys = Object.keys(persisted.agents);
  expect(keys.length).toBe(running + limit);
  for (let i = 0; i < total; i += 50) expect(persisted.agents[`spawn-a${i}`]?.status).toBe('running');
  const endedKept = keys.filter((k) => persisted.agents[k].status !== 'running').map((k) => Number(k.slice('spawn-a'.length)));
  // The newest `limit` ended entries by completion, and none older.
  const newestEnded = [...Array(total).keys()].filter((i) => i % 50 !== 0).slice(-limit);
  expect(endedKept.sort((a, b) => a - b)).toEqual(newestEnded);
  // The in-memory table is untouched.
  expect(mod.activeSubagents.size).toBe(total);

  // A restart restores what was persisted.
  const restored = new SubagentModule({ parentAgentName: 'parent' });
  (restored as unknown as { ctx: unknown }).ctx = store.ctx;
  restored.restoreFromStore();
  expect(restored.activeSubagents.size).toBe(running + limit);
});

test('persisted subagent state under the limit keeps every entry', () => {
  const mod = new SubagentModule({ parentAgentName: 'parent' });
  const store = withState({});
  (mod as unknown as { ctx: unknown }).ctx = store.ctx;
  for (let i = 0; i < 10; i++) mod.activeSubagents.set(`spawn-a${i}`, entry(i, i < 2 ? 'running' : 'cancelled'));
  (mod as unknown as { persistState(): void }).persistState();
  expect(Object.keys(store.state().agents).length).toBe(10);
});
