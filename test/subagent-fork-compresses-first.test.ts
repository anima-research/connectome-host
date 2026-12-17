import { describe, expect, test } from 'bun:test';
import { SubagentModule } from '../src/modules/subagent-module.js';

const named = (name: string): Error => Object.assign(new Error(`made-up ${name}`), { name });

/** The launch's compile on a stand-in context: refused until `needs` compression steps have run. */
function launch(options: { needs?: number; pending?: () => boolean; tick?: () => Promise<void>; error?: string }) {
  const module = new SubagentModule({ parentAgentName: 'parent' }) as any;
  module.requestTools = () => [{ name: 'zz-tool' }];
  const seen = { steps: 0, compiles: 0, budgets: [] as unknown[], tools: 0 }, entry = { lastActivityAt: 0 }, stop = { now: false };
  const manager = {
    compile: async (budget: unknown) => { seen.compiles++; seen.budgets.push(budget); if (seen.steps < (options.needs ?? Infinity)) throw named(options.error ?? 'OverBudgetError'); return { messages: ['zz'] }; },
    getStrategy: () => ({ checkReadiness: () => ({ ready: !(options.pending?.() ?? true) }) }),
    setToolDefinitions: () => { seen.tools++; },
    tick: async () => { seen.steps++; await (options.tick?.() ?? new Promise((resolve) => setTimeout(resolve, 60))); },
  };
  const run = () => module.compileCompressing(manager, { name: 'zz-fork' }, { maxTokens: 1000, strategy: { contextBudgetTokens: 11_000 } }, entry, () => { if (stop.now) throw named('Stopped'); });
  return { run, seen, entry, stop };
}

describe('a fork whose first compile is refused', () => {
  test('compresses, then compiles again at the budget of its launch', async () => {
    const one = launch({ needs: 6 });
    expect(await one.run()).toEqual({ messages: ['zz'] });
    expect(one.seen).toEqual({ steps: 8, compiles: 3, budgets: Array(3).fill({ maxTokens: 11_000, reserveForResponse: 1000 }), tools: 2 });
    expect(one.entry.lastActivityAt).toBeGreaterThan(0);
  });

  test('is refused at once when nothing is left to compress, and for any other error', async () => {
    const idle = launch({ pending: () => false });
    await expect(idle.run()).rejects.toThrow('made-up OverBudgetError');
    const other = launch({ needs: 1, error: 'TypeError' });
    await expect(other.run()).rejects.toThrow('made-up TypeError');
    expect([idle.seen.compiles, idle.seen.steps, other.seen.compiles, other.seen.steps]).toEqual([1, 0, 1, 0]);
  });

  test('while compression is paused, holds up nothing else, and can be stopped', async () => {
    const one = launch({ tick: async () => {} });
    const ended = one.run().then(() => 'ran', (error: Error) => error.name);
    let turns = 0;
    const others = setInterval(() => { turns++; }, 20);
    await new Promise((resolve) => setTimeout(resolve, 1200));
    clearInterval(others);
    expect(turns).toBeGreaterThan(30);
    expect(one.seen.steps).toBeLessThan(5);
    one.stop.now = true;
    expect(await ended).toBe('Stopped');
  });
});
