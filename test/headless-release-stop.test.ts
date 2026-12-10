import { afterEach, expect, test } from 'bun:test';
import { spawn } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { connectWhenAccepting } from './ipc-connect.js';

let dir = '';
afterEach(() => { if (dir) rmSync(dir, { recursive: true, force: true }); });

async function waitFor(check: () => boolean, timeoutMs: number, label: string): Promise<void> {
  const start = Date.now();
  while (!check()) {
    if (Date.now() - start > timeoutMs) throw new Error(`waitFor timed out after ${timeoutMs}ms: ${label}`);
    await new Promise((r) => setTimeout(r, 25));
  }
}

test('a stop waits for a release that never answers only up to its bound, says so, and stops anyway', async () => {
  dir = realpathSync(mkdtempSync(join(tmpdir(), 'headless-release-stop-')));
  const BOUND_MS = 1_000;
  const child = spawn(process.execPath, [join(import.meta.dir, 'headless-release-stop-child.ts')], {
    env: { ...process.env, DATA_DIR: dir, RELEASE_STOP_WAIT_MS: String(BOUND_MS) }, stdio: 'ignore',
  });
  const exited = new Promise<number | null>((done) => child.once('exit', (code) => done(code)));
  try {
    const log = () => existsSync(join(dir, 'headless.log')) ? readFileSync(join(dir, 'headless.log'), 'utf8') : '';
    await waitFor(() => log().includes('quarantine socket listening at'), 15_000, 'the quarantine socket');
    const sock = await connectWhenAccepting(join(dir, 'quarantine.sock'));
    sock.setEncoding('utf8');
    const events: Array<Record<string, unknown>> = [];
    let buf = '';
    sock.on('data', (chunk: string) => {
      buf += chunk;
      for (let i = buf.indexOf('\n'); i >= 0; i = buf.indexOf('\n')) {
        const line = buf.slice(0, i).trim();
        buf = buf.slice(i + 1);
        if (line) events.push(JSON.parse(line));
      }
    });
    sock.on('error', () => {});
    sock.write(JSON.stringify({ type: 'quarantine-request', corrId: 'read', request: { op: 'inspect', agent: 'resident' } }) + '\n');
    await waitFor(() => events.some((e) => e.corrId === 'read'), 10_000, 'the read');
    const read = events.find((e) => e.corrId === 'read') as { binding: unknown; records: Array<{ key: string; generation: string }> };
    const record = read.records[0]!;
    sock.write(JSON.stringify({ type: 'quarantine-request', corrId: 'release', request: {
      op: 'release', agent: 'resident', key: record.key, expectedGeneration: record.generation, expectedBinding: read.binding,
    } }) + '\n');
    await new Promise((r) => setTimeout(r, 200));
    expect(events.some((e) => e.corrId === 'release')).toBe(false);

    const stopped = Date.now();
    child.kill('SIGTERM');
    const code = await Promise.race([exited, new Promise<'hung'>((r) => setTimeout(() => r('hung'), BOUND_MS + 5_000))]);
    expect(code).toBe(1);
    expect(Date.now() - stopped).toBeGreaterThanOrEqual(BOUND_MS);
    const text = log();
    expect(text).toContain('waiting for the quarantine release under way to answer');
    expect(text).toContain('quarantine release failed to answer within 1 s of the stop; stopping anyway');
    expect(text).not.toContain('framework.stop() failed');
    sock.destroy();
  } finally {
    if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
  }
}, 30_000);
