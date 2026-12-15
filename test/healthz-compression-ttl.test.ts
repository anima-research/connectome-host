import { describe, test, expect } from 'bun:test';
import { buildHealthSnapshot, cachedDebt, type PanelAppRef } from '../src/web/panel-data.js';

describe('healthz compression debt', () => {
  test('two snapshots in a row read the debt once, and the quarantine status each time', () => {
    const calls = { debt: 0, quarantine: 0 };
    const agent = {
      name: 'resident',
      getContextManager: () => ({
        getStrategy: () => ({
          getCompressionDebt: () => ({ state: 'healthy', n: ++calls.debt }),
          getCompressionQuarantineStatus: () => ({ count: 0, keys: [], spans: [], n: ++calls.quarantine }),
        }),
      }),
    };
    const app = { framework: { healthSnapshot: () => ({ agents: [] }), getAllAgents: () => [agent] }, recipe: {} } as unknown as PanelAppRef;
    const a = buildHealthSnapshot(app);
    const b = buildHealthSnapshot(app);
    expect(calls).toEqual({ debt: 1, quarantine: 2 });
    expect(b.compressionDebt).toEqual(a.compressionDebt);
  });

  test('is read again after 10 s, after the clock goes back, and after a read that threw or reports a failure', () => {
    const agent = {};
    let reads = 0;
    const read = () => ++reads;
    expect(cachedDebt(agent, read, 10_000)).toBe(1);
    expect(cachedDebt(agent, read, 19_999)).toBe(1);
    expect(cachedDebt(agent, read, 20_000)).toBe(2);
    expect(cachedDebt(agent, read, 5_000)).toBe(3);
    const other = {};
    expect(() => cachedDebt(other, () => { throw new Error('not ready'); }, 1)).toThrow('not ready');
    expect(cachedDebt(other, () => ({ state: 'unknown', failure: 'quarantine-ledger' }), 1)).toMatchObject({ state: 'unknown' });
    expect(cachedDebt(other, read, 2)).toBe(4);
  });
});
