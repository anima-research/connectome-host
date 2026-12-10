import { afterAll, beforeAll, expect, test } from 'bun:test';
import { spawn, type ChildProcess } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { type Socket } from 'node:net';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { quarantine } from '../src/cli/quarantine.js';
import { connectWhenAccepting } from './ipc-connect.js';

const INDEX_PATH = join(resolve(dirname(fileURLToPath(import.meta.url)), '..'), 'src', 'index.ts');

const RECIPE = {
  name: 'Quarantine Request Test',
  agent: { name: 'commander', systemPrompt: 'never asked to infer in this test' },
  modules: { subagents: false, lessons: false, retrieval: false, wake: false, workspace: false },
};

let tmpDir: string;
let root: string;
let child: ChildProcess;

async function waitFor(check: () => boolean, timeoutMs: number, label: string): Promise<void> {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    if (check()) return;
    await new Promise((r) => setTimeout(r, 50));
  }
  throw new Error(`waitFor timed out after ${timeoutMs}ms: ${label}`);
}

/** A JSON Lines connection that keeps every line it hears, and whether it was ended. */
async function attach(path: string): Promise<{ sock: Socket; events: Array<Record<string, unknown>>; ended: () => boolean }> {
  const sock = await connectWhenAccepting(path);
  sock.setEncoding('utf8');
  const events: Array<Record<string, unknown>> = [];
  let ended = false;
  sock.on('end', () => { ended = true; });
  sock.on('close', () => { ended = true; });
  let buf = '';
  sock.on('data', (chunk: string) => {
    buf += chunk;
    for (let i = buf.indexOf('\n'); i >= 0; i = buf.indexOf('\n')) {
      const line = buf.slice(0, i).trim();
      buf = buf.slice(i + 1);
      if (line) events.push(JSON.parse(line));
    }
  });
  await waitFor(() => events.some((e) => e.type === 'lifecycle' && e.phase === 'ready'), 5_000, `lifecycle:ready on ${path}`);
  return { sock, events, ended: () => ended };
}

async function cli(argv: string[]): Promise<{ status: number; out: string; err: string }> {
  const out: string[] = [];
  const err: string[] = [];
  const status = await quarantine({ root, argv, out: (line) => out.push(line), err: (line) => err.push(line) });
  return { status, out: out.join('\n'), err: err.join('\n') };
}

beforeAll(async () => {
  tmpDir = realpathSync(mkdtempSync(join(tmpdir(), 'headless-quarantine-')));
  root = join(tmpDir, 'connectome-host');
  mkdirSync(root);
  writeFileSync(join(root, 'install.json'), JSON.stringify({ v: 1, dataDir: tmpDir, extraState: [] }));
  writeFileSync(join(tmpDir, 'recipe.json'), JSON.stringify(RECIPE), 'utf-8');
  child = spawn('bun', [INDEX_PATH, join(tmpDir, 'recipe.json'), '--headless'], {
    cwd: tmpDir, env: { ...process.env, ANTHROPIC_API_KEY: 'sk-test-quarantine', DATA_DIR: tmpDir },
    stdio: ['ignore', 'ignore', 'ignore'],
  });
  await waitFor(() => existsSync(join(tmpDir, 'ipc.sock')), 15_000, 'socket file appears');
});

afterAll(async () => {
  const exited = child.exitCode !== null ? Promise.resolve() : new Promise((done) => child.once('exit', done));
  const sock = await connectWhenAccepting(join(tmpDir, 'ipc.sock'));
  sock.write(JSON.stringify({ type: 'shutdown' }) + '\n');
  await exited;
  sock.destroy();
  expect(existsSync(join(tmpDir, 'quarantine.sock'))).toBe(false);
  rmSync(tmpDir, { recursive: true, force: true });
});

test('connectome quarantine leaves the interactive client connected and current, and the boot replay to it', async () => {
  // Before any client: the boot replay stays for the first interactive client.
  const first = await cli(['inspect', 'commander']);
  expect(first.status).toBe(0);
  expect(JSON.parse(first.out)).toMatchObject({ status: 'ok', totalRecords: 0 });
  const client = await attach(join(tmpDir, 'ipc.sock'));
  await waitFor(() => client.events.some((e) => e.replay === true), 5_000, 'the boot replay');
  // While a client is attached: it stays connected and current.
  const second = await cli(['inspect', 'commander']);
  expect(second.status).toBe(0);
  client.sock.write(JSON.stringify({ type: 'describe', corrId: 'after-quarantine' }) + '\n');
  await waitFor(() => client.events.some((e) => e.corrId === 'after-quarantine'), 5_000, 'the client\'s own answer');
  expect(client.ended()).toBe(false);
  const log = readFileSync(join(tmpDir, 'headless.log'), 'utf8');
  expect(log).not.toContain('closing previous client');
  expect(log).toContain(`quarantine socket listening at ${join(tmpDir, 'quarantine.sock')}`);
  client.sock.destroy();
});

test('the quarantine socket answers only quarantine requests: the named agent, the strategy\'s own checks', async () => {
  const conn = await attach(join(tmpDir, 'quarantine.sock'));
  expect(conn.events[0]).toMatchObject({ type: 'lifecycle', phase: 'ready', pid: child.pid, recipe: RECIPE.name });
  let corrSeq = 0;
  const ask = async (line: Record<string, unknown>) => {
    const corrId = `quarantine-test-${++corrSeq}`;
    conn.sock.write(JSON.stringify({ ...line, corrId }) + '\n');
    await waitFor(() => conn.events.some((e) => e.corrId === corrId), 10_000, `answer for ${corrId}`);
    return conn.events.find((e) => e.corrId === corrId)!;
  };
  const request = (body: Record<string, unknown>) => ask({ type: 'quarantine-request', request: body });
  const read = await request({ op: 'inspect', agent: 'commander' });
  // A copy: toMatchObject's asymmetric matchers write themselves into what they match (Bun 1.4.4).
  const binding = structuredClone(read.binding);
  expect(read).toMatchObject({
    type: 'quarantine-response', status: 'ok', records: [], totalRecords: 0, complete: true,
    binding: { namespace: expect.any(String), branch: expect.any(String), loadId: expect.any(String) },
  });
  expect(await request({ op: 'inspect', agent: 'nobody' }))
    .toMatchObject({ type: 'quarantine-response', status: 'refused', reason: 'no agent named "nobody" is loaded' });
  expect(await request({ op: 'release', agent: 'commander', key: 'all', expectedGeneration: '1', expectedBinding: binding }))
    .toMatchObject({ type: 'quarantine-response', status: 'invalidSelection' });
  expect(await request({ op: 'release', agent: 'commander', key: 'c'.repeat(64), expectedGeneration: '1', expectedBinding: binding }))
    .toMatchObject({ type: 'quarantine-response', status: 'not-held' });
  expect(await ask({ type: 'describe' }))
    .toMatchObject({ type: 'quarantine-response', status: 'refused', reason: 'this socket takes quarantine-request only' });
  // Nothing else reaches it: no snapshot, no live or replayed events.
  expect(conn.events.every((e) => e.type === 'quarantine-response' || (e.type === 'lifecycle' && e.phase === 'ready'))).toBe(true);
  conn.sock.destroy();
});
