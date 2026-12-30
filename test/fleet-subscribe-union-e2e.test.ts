import { describe, test, expect, beforeAll, afterAll } from 'bun:test';
import { mkdtempSync, writeFileSync, readFileSync, rmSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { FleetModule } from '../src/modules/fleet-module.js';
import type { WireEvent } from '../src/modules/fleet-types.js';
import { REDUCER_REQUIRED_EVENTS } from '../src/state/agent-tree-reducer.js';

const TEST_DIR = dirname(fileURLToPath(import.meta.url));

const NARROW_RECIPE = {
  name: 'NarrowSubscriptionTest',
  agent: { name: 'commander', systemPrompt: 'never inferred in this test' },
  modules: {
    subagents: false,
    lessons: false,
    retrieval: false,
    wake: false,
    workspace: false,
  },
};

async function waitFor(check: () => boolean, timeoutMs: number, label: string): Promise<void> {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    if (check()) return;
    await new Promise((r) => setTimeout(r, 50));
  }
  throw new Error(`waitFor timed out after ${timeoutMs}ms: ${label}`);
}

describe('FleetModule subscribe union e2e', () => {
  let tmpDir: string;
  let recipePath: string;
  let fleet: FleetModule;
  let logPath: string;
  const narrowSubscription = [
    'lifecycle',
    'inference:completed',
    'inference:speech',
    'tool:completed',
    'tool:failed',
    'inference:failed',
  ];

  beforeAll(async () => {
    tmpDir = mkdtempSync(join(tmpdir(), 'fkm-sub-union-'));
    recipePath = join(tmpDir, 'recipe.json');
    writeFileSync(recipePath, JSON.stringify(NARROW_RECIPE), 'utf-8');

    fleet = new FleetModule({
      childRuntimePath: 'bun',
      childIndexPath: join(TEST_DIR, 'mock-runheadless-child.ts'),
      readyTimeoutMs: 15_000,
    });

    const dataDir = join(tmpDir, 'narrow-child-data');
    const result = await fleet.handleToolCall({
      id: 'launch-narrow',
      name: 'launch',
      input: {
        name: 'narrow-child',
        recipe: recipePath,
        dataDir,
        subscription: narrowSubscription,
      },
    });
    expect((result as { success?: boolean }).success).toBe(true);

    logPath = join(dataDir, 'headless.log');
    await waitFor(
      () => existsSync(logPath) && readFileSync(logPath, 'utf-8').includes('subscription set:'),
      4_000,
      'child logs the subscription it applied',
    );
  }, 20_000);

  afterAll(async () => {
    try {
      await fleet.handleToolCall({
        id: 'cleanup',
        name: 'kill',
        input: { name: 'narrow-child' },
      });
    } catch { }
    await new Promise((r) => setTimeout(r, 500));
    try { rmSync(tmpDir, { recursive: true, force: true }); } catch { }
  });

  test('narrow recipe subscription gets reducer-required events forced in by FleetModule', async () => {
    const lastSet = readFileSync(logPath, 'utf-8').split('\n').filter(l => l.includes('subscription set: ')).at(-1)!;
    const applied = lastSet.slice(lastSet.indexOf('subscription set: ') + 'subscription set: '.length).split(', ');
    // The host's own: its usage, the window moves at which the Web UI
    // reads the child's panels again (#485 bot review 5, finding 18), the
    // changes of its record, which its chat tab shows, and its ops alerts,
    // which the TUI shows.
    const expected = [...new Set([...narrowSubscription, ...REDUCER_REQUIRED_EVENTS, 'usage:updated', 'window:undone', 'presentation:retracted',
      'record:appended', 'record:changed', 'ops:alert'])];
    expect(applied.sort()).toEqual(expected.sort());
  });

  test("a child's ops alert reaches the parent under a subscription that leaves it out (#61)", async () => {
    const heard: WireEvent[] = [];
    const unsubscribe = fleet.onChildEvent('*', (_name, event) => { heard.push(event); });
    try {
      const sent = await fleet.handleToolCall({ id: 'send', name: 'send', input: { name: 'narrow-child', content: 'raise it' } });
      expect((sent as { success?: boolean }).success).toBe(true);
      await waitFor(() => heard.some((event) => event.type === 'tool:completed'), 4_000, 'the event after the alert');
    } finally {
      unsubscribe();
    }
    expect(heard.filter((event) => event.type === 'ops:alert')).toMatchObject([
      { kind: 'compression-quarantine', agentName: 'commander', message: '3 chunk(s) held' },
    ]);
  });
});
