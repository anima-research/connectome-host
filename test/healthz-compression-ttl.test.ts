import { describe, test, expect } from 'bun:test';
import { buildHealthSnapshot, reusedRead, type PanelAppRef } from '../src/web/panel-data.js';

describe('healthz compression debt and quarantine', () => {
  test('two snapshots in a row read the debt and the quarantine status once', () => {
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
    expect(calls).toEqual({ debt: 1, quarantine: 1 });
    expect(b.compressionDebt).toEqual(a.compressionDebt);
    expect(b.compressionQuarantine).toEqual(a.compressionQuarantine);
  });

  test('a quarantine that could not be read is read again at the next snapshot', () => {
    let reads = 0;
    const agent = {
      name: 'resident',
      getContextManager: () => ({
        getStrategy: () => ({ getCompressionQuarantineStatus: () => (++reads === 1 ? { count: 0, keys: [], spans: [], unreadable: true } : { count: 2, keys: ['a', 'b'], spans: [] }) }),
      }),
    };
    const app = { framework: { healthSnapshot: () => ({ agents: [] }), getAllAgents: () => [agent] }, recipe: {} } as unknown as PanelAppRef;
    expect(Object.keys(buildHealthSnapshot(app).readFailures as object)).toEqual(['resident']);
    expect(buildHealthSnapshot(app).compressionQuarantine).toMatchObject({ resident: { count: 2 } });
  });

  test('is read again after 10 s, after the clock goes back, and after a read that threw', () => {
    const agent = {};
    let reads = 0;
    const read = () => ++reads;
    expect(reusedRead(agent, 'compressionDebt', read, 10_000)).toBe(1);
    expect(reusedRead(agent, 'compressionDebt', read, 19_999)).toBe(1);
    expect(reusedRead(agent, 'compressionDebt', read, 20_000)).toBe(2);
    expect(reusedRead(agent, 'compressionDebt', read, 5_000)).toBe(3);
    expect(reusedRead(agent, 'compressionQuarantine', read, 5_001)).toBe(4);
    const other = {};
    expect(() => reusedRead(other, 'compressionDebt', () => { throw new Error('not ready'); }, 1)).toThrow('not ready');
    expect(reusedRead(other, 'compressionDebt', read, 2)).toBe(5);
  });
});
