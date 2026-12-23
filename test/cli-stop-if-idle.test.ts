import { afterEach, expect, test } from 'bun:test';
import { spawn, type ChildProcess } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, type Server, type Socket } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { COMMANDS, main } from '../src/cli/connectome.js';
import { stopIfIdle } from '../src/cli/stop-if-idle.js';

const made: string[] = [];
const servers: Server[] = [];
const children: ChildProcess[] = [];
afterEach(async () => {
  for (const child of children.splice(0)) if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
  await Promise.all(servers.splice(0).map((server) => new Promise((done) => server.close(done))));
  for (const dir of made.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function install(): { root: string; data: string } {
  const top = realpathSync(mkdtempSync(join(tmpdir(), 'cli-stop-if-idle-')));
  made.push(top);
  const root = join(top, 'connectome-host');
  const data = join(top, 'data');
  mkdirSync(root);
  mkdirSync(data, { mode: 0o700 });
  writeFileSync(join(root, 'install.json'), JSON.stringify({ v: 1, dataDir: data, extraState: [] }));
  return { root, data };
}

type Answer = (request: Record<string, unknown>, socket: Socket) => Record<string, unknown> | 'close' | 'silent' | string;

async function fakeHost(data: string, answer: Answer): Promise<Array<Record<string, unknown>>> {
  const asked: Array<Record<string, unknown>> = [];
  const server = createServer((socket) => {
    let buffer = '';
    socket.setEncoding('utf8');
    socket.on('error', () => {});
    socket.on('data', (chunk: string) => {
      buffer += chunk;
      const at = buffer.indexOf('\n');
      if (at < 0) return;
      const request = JSON.parse(buffer.slice(0, at));
      asked.push(request);
      const reply = answer(request, socket);
      if (reply === 'close') socket.destroy();
      else if (reply === 'silent') return;
      else socket.end(typeof reply === 'string' ? reply : `${JSON.stringify({ v: 1, id: request.id, ...reply })}\n`);
    });
  });
  servers.push(server);
  await new Promise<void>((listening) => server.listen(join(data, 'idle-stop.sock'), () => listening()));
  return asked;
}

async function run(root: string | null, argv: string[], waitMs?: number) {
  const out: string[] = [];
  const err: string[] = [];
  const status = await stopIfIdle({ root, argv, out: (line) => out.push(line), err: (line) => err.push(line) }, waitMs);
  return { status, out, err, json: out.length === 1 ? JSON.parse(out[0]!) : null };
}

function shortLived(ms: number): ChildProcess {
  const child = spawn(process.execPath, ['-e', `setTimeout(() => {}, ${ms})`], { stdio: 'ignore' });
  children.push(child);
  return child;
}

test('stop-if-idle is one of the install command\'s commands', () => {
  expect(COMMANDS.map((command) => command.name)).toContain('stop-if-idle');
});

test('words it doesn\'t take exit 2 before any host is asked, and print nothing on stdout', async () => {
  const { root, data } = install();
  const asked = await fakeHost(data, () => ({ result: 'busy', reason: 'turn' }));
  for (const argv of [['now'], ['--data-dir'], ['--data-dir', 'relative/data'], ['--data-dir', data, '--force'], ['--force']]) {
    const ran = await run(root, argv);
    expect(ran.status, argv.join(' ')).toBe(2);
    expect(ran.out).toEqual([]);
    expect(ran.err[0]).toContain('usage: ');
  }
  const outside = await run(null, []);
  expect(outside.status).toBe(2);
  expect(outside.err[0]).toContain('name the host\'s data directory with --data-dir');
  expect(outside.err[0]).toEndWith('usage: connectome-host stop-if-idle --data-dir <absolute path>');
  for (const argv of [['now'], ['--data-dir', 'relative/data']]) {
    const wrong = await run(null, argv);
    expect(wrong.status).toBe(2);
    expect(wrong.err[0]).toEndWith('usage: connectome-host stop-if-idle --data-dir <absolute path>');
  }
  expect((await run(root, ['now'])).err[0]).toEndWith(`stop-if-idle [--data-dir <absolute path>]`);
  expect(asked).toEqual([]);
});

test('busy exits 3 and says the reason as JSON; refused and failed exit 1', async () => {
  const { root, data } = install();
  let next: Record<string, unknown> = { result: 'busy', reason: 'turn' };
  const asked = await fakeHost(data, () => next);
  const busy = await run(root, []);
  expect(busy.status).toBe(3);
  expect(busy.json).toEqual({ op: 'stop-if-idle', result: 'busy', reason: 'turn' });
  expect(asked).toEqual([{ v: 1, id: asked[0]!.id, op: 'stop-if-idle' }]);
  expect(String(asked[0]!.id)).toMatch(/^[A-Za-z0-9_-]{1,64}$/);
  next = { result: 'refused', reason: 'fleet' };
  expect(await run(root, [])).toMatchObject({ status: 1, json: { op: 'stop-if-idle', result: 'refused', reason: 'fleet' } });
  next = { result: 'failed', reason: 'store-open', pid: 99999999, boot: 'b', session: 's' };
  expect(await run(root, [])).toMatchObject({ status: 1, json: { result: 'failed', reason: 'store-open', pid: 99999999 } });
});

test('closed exits 0 only once that process has gone, and is unknown, exit 1, while it still runs', async () => {
  const { root, data } = install();
  const brief = shortLived(400);
  const lasting = shortLived(60_000);
  let pid = brief.pid!;
  await fakeHost(data, () => ({ result: 'closed', pid, boot: 'boot-1', session: 'session-1' }));
  const started = performance.now();
  const gone = await run(root, []);
  expect(gone.status).toBe(0);
  expect(gone.json).toEqual({ op: 'stop-if-idle', result: 'closed', pid: brief.pid, boot: 'boot-1', session: 'session-1' });
  expect(brief.exitCode !== null || brief.signalCode !== null || performance.now() - started >= 300).toBe(true);
  pid = lasting.pid!;
  const running = await run(root, [], 500);
  expect(running.status).toBe(1);
  expect(running.json).toEqual({ op: 'stop-if-idle', result: 'unknown', reason: 'still-running', pid: lasting.pid });
  expect(running.err[0]).toContain('Nothing was killed');
  expect(lasting.exitCode).toBeNull();
});

test('an answer lost, unreadable, for another request or naming this process is unknown, exit 1, and is never retried', async () => {
  const { root, data } = install();
  const replies: Array<Answer> = [
    () => 'close',
    () => 'not json\n',
    (request) => `${JSON.stringify({ v: 1, id: `${request.id}x`, result: 'busy', reason: 'turn' })}\n`,
    () => ({ result: 'closed', pid: process.pid, boot: 'b', session: null }),
    () => ({ result: 'closed', boot: 'b', session: null }),
    () => ({ result: 'retry-later' }),
    () => 'silent',
  ];
  let which = 0;
  const asked = await fakeHost(data, (request, socket) => replies[which]!(request, socket));
  for (which = 0; which < replies.length; which++) {
    const ran = await run(root, [], 300);
    expect(ran.status, String(which)).toBe(1);
    expect(ran.json, String(which)).toEqual({ op: 'stop-if-idle', result: 'unknown', reason: 'no-answer' });
    expect(ran.err[0]).toContain('Nothing was retried');
  }
  expect(asked).toHaveLength(replies.length);
});

test('no socket, a socket that isn\'t this user\'s private one, or a data directory others can write is refused before asking', async () => {
  const { root, data } = install();
  const none = await run(root, []);
  expect(none).toMatchObject({ status: 1, json: { result: 'refused', reason: 'no-host' } });
  expect(none.err[0]).toContain('CONNECTOME_IDLE_STOP=1');
  writeFileSync(join(data, 'idle-stop.sock'), 'not a socket');
  expect(await run(root, [])).toMatchObject({ status: 1, json: { result: 'refused', reason: 'socket-not-private' } });
  rmSync(join(data, 'idle-stop.sock'));
  const asked = await fakeHost(data, () => ({ result: 'busy', reason: 'turn' }));
  chmodSync(data, 0o777);
  expect(await run(root, [])).toMatchObject({ status: 1, json: { result: 'refused', reason: 'data-dir-not-private' } });
  chmodSync(data, 0o700);
  expect(asked).toEqual([]);
});

test('an install\'s command refuses a --data-dir that isn\'t its own, and takes its own', async () => {
  const { root, data } = install();
  const other = install();
  const asked = await fakeHost(data, () => ({ result: 'busy', reason: 'queue' }));
  const conflict = await run(root, ['--data-dir', other.data]);
  expect(conflict).toMatchObject({ status: 1, json: { result: 'refused', reason: 'data-dir-conflict' } });
  expect(asked).toEqual([]);
  expect(await run(root, ['--data-dir', data])).toMatchObject({ status: 3, json: { result: 'busy', reason: 'queue' } });
});

test('the package\'s connectome-host takes stop-if-idle --data-dir with no install anywhere near', async () => {
  const { data } = install();
  await fakeHost(data, () => ({ result: 'busy', reason: 'script' }));
  const written: string[] = [];
  const write = process.stdout.write;
  process.stdout.write = ((chunk: string) => { written.push(String(chunk)); return true; }) as typeof process.stdout.write;
  const errWrite = process.stderr.write;
  process.stderr.write = (() => true) as typeof process.stderr.write;
  let status: number;
  try {
    status = await main(null, ['stop-if-idle', '--data-dir', data]);
  } finally {
    process.stdout.write = write;
    process.stderr.write = errWrite;
  }
  expect(status).toBe(3);
  expect(JSON.parse(written.join(''))).toEqual({ op: 'stop-if-idle', result: 'busy', reason: 'script' });
});

test('the package\'s connectome-host never hands stop-if-idle to an install in the directory: without --data-dir it exits 2', async () => {
  const { root, data } = install();
  writeFileSync(join(root, 'connectome'), `require('node:fs').writeFileSync(${JSON.stringify(join(data, 'forwarded'))}, '');\n`);
  const asked = await fakeHost(data, () => ({ result: 'busy', reason: 'script' }));
  const errors: string[] = [];
  const errWrite = process.stderr.write;
  process.stderr.write = ((chunk: string) => { errors.push(String(chunk)); return true; }) as typeof process.stderr.write;
  const cwd = process.cwd();
  let status: number;
  try {
    process.chdir(join(root, '..'));
    status = await main(null, ['stop-if-idle']);
  } finally {
    process.chdir(cwd);
    process.stderr.write = errWrite;
  }
  expect(status).toBe(2);
  expect(errors.join('')).toContain('connectome-host looks for no install, so name the host\'s data directory with --data-dir');
  expect(existsSync(join(data, 'forwarded'))).toBe(false);
  expect(asked).toEqual([]);
});

test('end to end: against a headless host started with CONNECTOME_IDLE_STOP=1, the command exits 0 once the host has exited 0', async () => {
  const data = realpathSync(mkdtempSync(join(tmpdir(), 'cli-stop-if-idle-host-')));
  made.push(data);
  const { CONNECTOME_IDLE_STOP: _inherited, ...base } = process.env;
  const host = spawn(process.execPath, [join(import.meta.dir, 'mock-headless-idle-stop-child.ts')], {
    cwd: data, env: { ...base, CONNECTOME_IDLE_STOP: '1', DATA_DIR: data }, stdio: 'ignore',
  });
  children.push(host);
  const exited = new Promise<number | null>((done) => host.once('close', (code) => done(code)));
  const log = () => readFileSync(join(data, 'headless.log'), { encoding: 'utf8', flag: 'a+' });
  while (!log().includes('idle-stop socket listening at')) await Bun.sleep(10);
  writeFileSync(join(data, 'hold-script'), '');
  expect(await run(null, ['--data-dir', data])).toMatchObject({ status: 3, json: { result: 'busy', reason: 'script' } });
  rmSync(join(data, 'hold-script'));
  await Bun.sleep(800);
  let ran = await run(null, ['--data-dir', data]);
  for (let i = 0; i < 20 && ran.json?.reason === 'not-yet-quiet'; i++) {
    await Bun.sleep(100);
    ran = await run(null, ['--data-dir', data]);
  }
  expect(ran).toMatchObject({ status: 0, json: { result: 'closed', pid: host.pid, session: 'session-1' } });
  expect(host.exitCode).toBe(0);
  expect(await exited).toBe(0);
}, 20_000);
