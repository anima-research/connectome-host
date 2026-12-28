import { expect, test } from 'bun:test';
import { spawn } from 'node:child_process';
import { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, unlinkSync, writeFileSync } from 'node:fs';
import { connect } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { HOME_DIRECTORY } from './idle-stop-notice-home.ts';
import { connectWhenAccepting } from './ipc-connect.ts';

const FIXTURE = join(import.meta.dir, 'mock-headless-idle-stop-child.ts');
const MCP_SERVER = join(import.meta.dir, 'idle-stop-mcp-server.mjs');

type Host = ReturnType<typeof start>;

function start(given: Record<string, string> | ((dir: string) => Record<string, string>) = {}, prepare?: (dir: string) => void, fixture = FIXTURE) {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'idle-stop-')));
  prepare?.(dir);
  const env = typeof given === 'function' ? given(dir) : given;
  const { CONNECTOME_IDLE_STOP: _inherited, ...base } = process.env;
  const child = spawn(process.execPath, [fixture], {
    cwd: dir, env: { ...base, CONNECTOME_IDLE_STOP: '1', ...env, DATA_DIR: dir }, stdio: ['ignore', 'pipe', 'pipe'],
  });
  const watchdog = setTimeout(() => child.kill('SIGKILL'), 20_000);
  let output = '';
  child.stdout!.on('data', (c) => { output += c; });
  child.stderr!.on('data', (c) => { output += c; });
  const closed = new Promise<{ code: number | null; signal: string | null }>((resolve, reject) => {
    child.once('error', reject);
    child.once('close', (code, signal) => { clearTimeout(watchdog); resolve({ code, signal }); });
  });
  let exited = false;
  void closed.then(() => { exited = true; });
  const log = (): string => readFileSync(join(dir, 'headless.log'), { encoding: 'utf8', flag: 'a+' });
  const until = async (check: () => boolean, what: string, ms = 8_000): Promise<void> => {
    const deadline = performance.now() + ms;
    while (!check()) {
      if (exited) throw new Error(`the host ended before ${what}: ${output}\n${log()}`);
      if (performance.now() > deadline) throw new Error(`timed out waiting for ${what}: ${log()}`);
      await Bun.sleep(10);
    }
  };
  const finish = async (): Promise<void> => {
    if (!exited) child.kill('SIGKILL');
    await closed;
    rmSync(dir, { recursive: true, force: true });
  };
  return {
    dir, child, closed, log, until, finish, output: () => output,
    stopCalls: () => (existsSync(join(dir, 'stop-calls')) ? readFileSync(join(dir, 'stop-calls'), 'utf8').split('\n').filter(Boolean).length : 0),
    hold: (kind: string) => writeFileSync(join(dir, `hold-${kind}`), ''),
    release: (kind: string) => unlinkSync(join(dir, `hold-${kind}`)),
    write: (name: string) => writeFileSync(join(dir, name), ''),
    has: (name: string) => existsSync(join(dir, name)),
    listening: () => until(() => log().includes('idle-stop socket listening at') && log().includes('socket listening at'), 'the idle-stop socket'),
  };
}

type Heard = { reply: Record<string, unknown> | null; raw: string };

function send(host: Host, line: string | Buffer, opts: { keepOpen?: boolean } = {}): Promise<Heard> & { socket: ReturnType<typeof connect> } {
  const socket = connect(join(host.dir, 'idle-stop.sock'));
  const heard = new Promise<Heard>((resolve, reject) => {
    let raw = '';
    socket.setEncoding('utf8');
    socket.on('connect', () => { socket.write(line); if (!opts.keepOpen) socket.end(); });
    socket.on('data', (chunk: string) => { raw += chunk; });
    socket.on('error', reject);
    socket.on('close', () => {
      const first = raw.split('\n')[0];
      resolve({ reply: first ? JSON.parse(first) : null, raw });
    });
  });
  return Object.assign(heard, { socket });
}

const request = (id = 'req1'): string => `${JSON.stringify({ v: 1, id, op: 'stop-if-idle' })}\n`;
const ask = (host: Host, id = 'req1'): Promise<Heard> => send(host, request(id), { keepOpen: true });

async function askOnceQuiet(host: Host): Promise<Heard> {
  const deadline = performance.now() + 8_000;
  for (;;) {
    const heard = await ask(host);
    if (heard.reply?.reason !== 'not-yet-quiet' || performance.now() > deadline) return heard;
    await Bun.sleep(100);
  }
}

async function askWhileBusy(host: Host): Promise<Heard> {
  const deadline = performance.now() + 8_000;
  let heard = await ask(host);
  while (heard.reply?.result === 'busy' && performance.now() < deadline) {
    await Bun.sleep(20);
    heard = await ask(host);
  }
  return heard;
}

async function ipcClient(host: Host) {
  const socket = await connectWhenAccepting(join(host.dir, 'ipc.sock'));
  const lines: Array<Record<string, unknown>> = [];
  let buffer = '';
  let closed = false;
  socket.setEncoding('utf8');
  socket.on('data', (chunk: string) => {
    buffer += chunk;
    for (let at = buffer.indexOf('\n'); at >= 0; at = buffer.indexOf('\n')) {
      lines.push(JSON.parse(buffer.slice(0, at)));
      buffer = buffer.slice(at + 1);
    }
  });
  socket.on('close', () => { closed = true; });
  socket.on('error', () => {});
  const next = async (matches: (e: Record<string, unknown>) => boolean, what: string) => {
    await host.until(() => lines.some(matches), what);
    return lines.find(matches)!;
  };
  return {
    lines, next, closed: () => closed,
    send: (message: object) => socket.write(`${JSON.stringify(message)}\n`),
    write: (raw: string) => socket.write(raw),
    close: () => socket.destroy(),
  };
}

test.concurrent('a host that never ran a turn stops once it has been quiet for 500 ms, answers closed and cleans up', async () => {
  const host = start();
  try {
    await host.listening();
    expect(lstatSync(join(host.dir, 'idle-stop.sock')).mode & 0o777).toBe(0o600);
    const heard = await askOnceQuiet(host);
    expect(heard.reply).toMatchObject({ v: 1, id: 'req1', result: 'closed', pid: host.child.pid, session: 'session-1' });
    expect(typeof heard.reply!.boot).toBe('string');
    expect(heard.raw.split('\n').filter(Boolean)).toHaveLength(1);
    expect(await host.closed).toEqual({ code: 0, signal: null });
    expect(host.stopCalls()).toBe(1);
    expect(readdirSync(host.dir).filter((name) => name.endsWith('.sock') || name === 'headless.pid' || name.startsWith('.'))).toEqual([]);
    expect(host.log()).toContain('shutdown: stop-if-idle');
  } finally {
    await host.finish();
  }
}, 20_000);

test.concurrent('work traced again and again keeps the host from stopping: it answers busy, not-yet-quiet, and keeps serving', async () => {
  const host = start();
  try {
    await host.listening();
    host.write('keep-working');
    await Bun.sleep(700);
    for (let i = 0; i < 3; i++) {
      expect((await ask(host)).reply).toEqual({ v: 1, id: 'req1', result: 'busy', reason: 'not-yet-quiet' });
      await Bun.sleep(200);
    }
    expect(host.stopCalls()).toBe(0);
    unlinkSync(join(host.dir, 'keep-working'));
    expect((await askOnceQuiet(host)).reply).toMatchObject({ result: 'closed' });
    expect(await host.closed).toEqual({ code: 0, signal: null });
  } finally {
    await host.finish();
  }
}, 20_000);

test.concurrent('each kind of work in flight is answered busy with its own reason, and none of them stops the host', async () => {
  const host = start();
  try {
    await host.listening();
    for (const [kind, reason] of [
      ['status', 'turn'], ['active-turn', 'turn'], ['retry', 'retry'], ['script', 'script'], ['subagent', 'subagent'],
      ['queue', 'queue'], ['gated', 'gated'], ['parked', 'parked'], ['quiesced', 'quiesced'], ['deferred', 'deferred-writes'],
      ['pending', 'pending-requests'], ['stream', 'stream'], ['gate', 'gate'], ['provider', 'provider'], ['budget', 'budget-hold'],
      ['maintenance', 'context-maintenance'], ['not-ready', 'context-maintenance'], ['update', 'update'], ['switching', 'switch'],
      ['wake-debounce', 'gate'], ['wake-judge-batch', 'gate'], ['wake-self-wake', 'gate'], ['wake-queued', 'gate'],
      ['wake-provider-hold', 'gate'], ['wake-not-known-yet', 'gate'], ['judge-rule', 'gate'],
    ] as const) {
      host.hold(kind);
      expect((await ask(host)).reply, kind).toEqual({ v: 1, id: 'req1', result: 'busy', reason });
      host.release(kind);
    }
    host.write('start-operator-work');
    await host.until(() => host.has('operator-work-started'), 'operator work');
    expect((await ask(host)).reply).toMatchObject({ result: 'busy', reason: 'operator' });
    host.write('end-operator-work');
    await host.until(() => host.has('operator-work-ended'), 'the operator work\'s end');
    for (const [kind, reason] of [['unreadable', 'unreadable'], ['no-resident', 'no-resident']] as const) {
      host.hold(kind);
      expect((await ask(host)).reply, kind).toEqual({ v: 1, id: 'req1', result: 'refused', reason });
      host.release(kind);
    }
    expect(host.stopCalls()).toBe(0);
    expect(host.child.exitCode).toBeNull();
    host.hold('wake-sleep-end');
    expect((await askOnceQuiet(host)).reply).toMatchObject({ result: 'closed' });
    expect(await host.closed).toEqual({ code: 0, signal: null });
    expect(host.stopCalls()).toBe(1);
  } finally {
    await host.finish();
  }
}, 30_000);

for (const [name, holds] of [
  ['a heartbeat server that leaves the health snapshot\'s wakes out', ['heartbeat-server']],
  ['more reminders than the health snapshot lists', ['reminders-eight']],
] as const) {
  test.concurrent(`with ${name}, only what the gate itself holds is busy: a batch, a self-wake or a list that can't be read`, async () => {
    const host = start();
    try {
      await host.listening();
      for (const hold of holds) host.hold(hold);
      await Bun.sleep(700);
      for (const kind of ['wake-debounce', 'wake-judge-batch', 'wake-self-wake', 'wake-not-known-yet', 'judge-rule']) {
        host.hold(kind);
        expect((await ask(host)).reply, kind).toEqual({ v: 1, id: 'req1', result: 'busy', reason: 'gate' });
        host.release(kind);
      }
      host.hold('gate-wakes-throw');
      expect((await ask(host)).reply).toEqual({ v: 1, id: 'req1', result: 'refused', reason: 'unreadable' });
      host.release('gate-wakes-throw');
      expect(host.stopCalls()).toBe(0);
      expect((await askOnceQuiet(host)).reply).toMatchObject({ result: 'closed' });
      expect(await host.closed).toEqual({ code: 0, signal: null });
    } finally {
      await host.finish();
    }
  }, 20_000);
}

test.concurrent('a gate without a list of its wakes is refused unreadable, never taken for an idle one', async () => {
  const host = start({}, (dir) => { for (const kind of ['heartbeat-server', 'gate-wakes-missing']) writeFileSync(join(dir, `hold-${kind}`), ''); });
  try {
    await host.listening();
    await Bun.sleep(700);
    expect((await ask(host)).reply).toEqual({ v: 1, id: 'req1', result: 'refused', reason: 'unreadable' });
    expect(host.stopCalls()).toBe(0);
  } finally {
    await host.finish();
  }
}, 20_000);

test.concurrent('an event is busy from its process:received to its process:completed; a tool result\'s missing completion isn\'t', async () => {
  const host = start();
  try {
    await host.listening();
    host.write('receive-event');
    await host.until(() => host.has('event-received'), 'the received event');
    await Bun.sleep(700);
    expect((await ask(host)).reply).toEqual({ v: 1, id: 'req1', result: 'busy', reason: 'processing' });
    host.write('complete-event');
    await host.until(() => host.has('event-completed'), 'the completed event');
    expect(host.stopCalls()).toBe(0);
    expect((await askOnceQuiet(host)).reply).toMatchObject({ result: 'closed' });
    expect(await host.closed).toEqual({ code: 0, signal: null });
  } finally {
    await host.finish();
  }
}, 20_000);

test.concurrent('a notices post or a tts-relay interruption under way is busy', async () => {
  const host = start({ FIXTURE_CONFIG: 'busy-modules' });
  try {
    await host.listening();
    await Bun.sleep(700);
    for (const [kind, reason] of [['notices-post', 'notices'], ['tts-interruption', 'tts-relay']] as const) {
      host.hold(kind);
      expect((await ask(host)).reply, kind).toEqual({ v: 1, id: 'req1', result: 'busy', reason });
      host.release(kind);
    }
    expect(host.stopCalls()).toBe(0);
    expect((await askOnceQuiet(host)).reply).toMatchObject({ result: 'closed' });
    expect(await host.closed).toEqual({ code: 0, signal: null });
  } finally {
    await host.finish();
  }
}, 20_000);

type HomeRecord = { kind: string; outcome: { state: string } };
const homeRecords = (host: Host): HomeRecord[] => JSON.parse(readFileSync(join(host.dir, HOME_DIRECTORY, 'journal.json'), 'utf8')).records;

test.concurrent('a notices home is busy until what it accepted is sent and written, and takes nothing once the stop is claimed', async () => {
  const host = start({ FIXTURE_CONFIG: 'notices-home' }, (dir) => writeFileSync(join(dir, 'hold-send'), ''));
  try {
    await host.listening();
    await host.until(() => host.has('reached-send'), 'the startup send');
    host.write('raise-alert');
    await host.until(() => host.has('alert-raised'), 'the alert');
    await Bun.sleep(700);
    expect((await ask(host)).reply).toEqual({ v: 1, id: 'req1', result: 'busy', reason: 'notices' });
    expect(homeRecords(host).map((record) => record.outcome.state)).toEqual(['intent']);
    expect(host.stopCalls()).toBe(0);
    host.release('send');
    expect((await askWhileBusy(host)).reply).toMatchObject({ v: 1, id: 'req1', result: 'closed' });
    expect(await host.closed).toEqual({ code: 0, signal: null });
    expect(readFileSync(join(host.dir, 'home-queued-in-stop'), 'utf8')).toBe('0');
    const records = homeRecords(host);
    expect(records.map((record) => record.kind)).toEqual(['startup-observation', 'hard-down', 'status-change']);
    expect(records.map((record) => record.outcome.state)).toEqual(['sent', 'sent', 'sent']);
  } finally {
    await host.finish();
  }
}, 20_000);

for (const real of [false, true]) {
  test.concurrent(`${real ? 'against a real agent-framework, ' : ''}a notices home that can't write what became of a notice is refused, never closed, and the ordinary stop still works`, async () => {
    const host = start(real ? { FIXTURE_HOME_SERVER: MCP_SERVER } : { FIXTURE_CONFIG: 'notices-home' }, (dir) => writeFileSync(join(dir, 'hold-send'), ''),
      real ? join(import.meta.dir, 'real-framework-headless-child.ts') : FIXTURE);
    try {
      await host.listening();
      await host.until(() => host.has(real ? 'send-1' : 'reached-send'), 'the startup send');
      await Bun.sleep(700);
      expect((await askOnceQuiet(host)).reply).toEqual({ v: 1, id: 'req1', result: 'busy', reason: 'notices' });
      mkdirSync(join(host.dir, HOME_DIRECTORY, 'journal.next'));
      host.release('send');
      await host.until(() => host.output().includes('[notices:home] delivery disabled'), 'the home\'s failure');
      await Bun.sleep(700);
      expect((await askWhileBusy(host)).reply).toEqual({ v: 1, id: 'req1', result: 'refused', reason: 'notices-home-failed' });
      expect(homeRecords(host).map((record) => record.outcome.state)).toEqual(['intent']);
      expect(host.child.exitCode).toBeNull();
      host.child.kill('SIGTERM');
      expect(await host.closed).toEqual({ code: 0, signal: null });
    } finally {
      await host.finish();
    }
  }, 30_000);
}

test.concurrent('a notices home whose journal couldn\'t be started is refused: its startup notice is written nowhere', async () => {
  const host = start({ FIXTURE_CONFIG: 'notices-home' }, (dir) => {
    mkdirSync(join(dir, HOME_DIRECTORY));
    chmodSync(join(dir, HOME_DIRECTORY), 0o755);
  });
  try {
    await host.listening();
    await host.until(() => host.output().includes('[notices:home] delivery disabled'), 'the home\'s failure');
    await Bun.sleep(700);
    expect((await ask(host)).reply).toEqual({ v: 1, id: 'req1', result: 'refused', reason: 'notices-home-failed' });
    expect(host.has('reached-send')).toBe(false);
    expect(existsSync(join(host.dir, HOME_DIRECTORY, 'journal.json'))).toBe(false);
    expect(host.stopCalls()).toBe(0);
  } finally {
    await host.finish();
  }
}, 20_000);

test.concurrent('a notice whose send failed doesn\'t keep the host up or refuse the stop once its journal says so', async () => {
  const host = start({ FIXTURE_CONFIG: 'notices-home' }, (dir) => writeFileSync(join(dir, 'hold-send-refused'), ''));
  try {
    await host.listening();
    expect((await askWhileBusy(host)).reply).toMatchObject({ v: 1, id: 'req1', result: 'closed' });
    expect(await host.closed).toEqual({ code: 0, signal: null });
    expect(homeRecords(host).map((record) => record.outcome.state)).toEqual(['uncertain']);
  } finally {
    await host.finish();
  }
}, 20_000);

async function openTab(host: Host) {
  await host.until(() => host.has('web-port'), 'the Web UI');
  const origin = `http://127.0.0.1:${readFileSync(join(host.dir, 'web-port'), 'utf8')}`;
  const page = new WebSocket(`${origin.replace('http', 'ws')}/ws`, { headers: { origin } } as unknown as undefined);
  const frames: Array<Record<string, unknown>> = [];
  page.addEventListener('message', (event) => { frames.push(JSON.parse(String(event.data))); });
  await host.until(() => frames.some((frame) => frame.type === 'welcome'), 'the welcome');
  return { origin, frames, send: (message: object) => page.send(JSON.stringify(message)), close: () => page.close() };
}

test.concurrent('an open Web UI tab, its polls and its reads that have ended don\'t keep the host up', async () => {
  const host = start({ FIXTURE_CONFIG: 'webui' });
  try {
    await host.listening();
    const tab = await openTab(host);
    await Bun.sleep(700);
    for (const path of ['/healthz', '/quota', '/nothing']) await fetch(`${tab.origin}${path}`);
    tab.send({ type: 'ping' });
    tab.send({ type: 'request-host-mode', corrId: 'mode' });
    tab.send({ type: 'request-workspace-mounts' });
    await host.until(() => tab.frames.some((frame) => frame.type === 'workspace-mounts'), 'the mounts');
    expect((await ask(host)).reply).toMatchObject({ v: 1, id: 'req1', result: 'closed', pid: host.child.pid });
    expect(await host.closed).toEqual({ code: 0, signal: null });
  } finally {
    await host.finish();
  }
}, 20_000);

test.concurrent('whatever a Web UI client started is busy, web-ui, while it runs, also once its tab has closed', async () => {
  const host = start({ FIXTURE_CONFIG: 'webui' });
  try {
    await host.listening();
    const tab = await openTab(host);
    const web = (path: string) => (): void => { void fetch(`${tab.origin}${path}`).catch(() => {}); };
    const wire = (message: object) => (): void => { tab.send(message); };
    for (const [kind, begin] of [
      ['read', wire({ type: 'request-workspace-mounts' })],
      ['read', wire({ type: 'request-workspace-tree', mount: 'm' })],
      ['read', wire({ type: 'request-workspace-file', path: 'm/x.txt' })],
      ['file', web('/files/m/x.txt')],
      ['preview', web('/debug/context?injections=1')],
      ['preview', web('/debug/context/makeup')],
      ['compile', web('/debug/context/curve')],
      ['quota', web('/quota')],
      ['peek', wire({ type: 'subscribe-peek', scope: 'reader', active: true })],
      ['session', wire({ type: 'command', command: '/session new', corrId: 'c1' })],
    ] as const) {
      host.hold(kind);
      begin();
      await host.until(() => host.has(`reached-${kind}`), kind);
      if (kind === 'session') tab.close();
      await Bun.sleep(700);
      expect((await ask(host)).reply, kind).toEqual({ v: 1, id: 'req1', result: 'busy', reason: 'web-ui' });
      host.release(kind);
      unlinkSync(join(host.dir, `reached-${kind}`));
      await Bun.sleep(50);
    }
    expect(host.stopCalls()).toBe(0);
    expect((await askOnceQuiet(host)).reply).toMatchObject({ result: 'closed' });
    expect(await host.closed).toEqual({ code: 0, signal: null });
  } finally {
    await host.finish();
  }
}, 30_000);

test.concurrent('a /quota read that waits for the provider is busy, web-ui, and its client gets the answer', async () => {
  const host = start({ FIXTURE_CONFIG: 'webui' }, (dir) => writeFileSync(join(dir, 'hold-quota'), ''));
  try {
    await host.listening();
    const tab = await openTab(host);
    const read = fetch(`${tab.origin}/quota`);
    await host.until(() => host.has('reached-quota'), 'the read');
    await Bun.sleep(700);
    expect((await ask(host)).reply).toEqual({ v: 1, id: 'req1', result: 'busy', reason: 'web-ui' });
    host.release('quota');
    const answer = await read;
    expect([answer.status, await answer.json()]).toMatchObject([200, { subscription: true, provider: 'fixture', windows: [] }]);
    expect((await askOnceQuiet(host)).reply).toMatchObject({ result: 'closed' });
    expect(await host.closed).toEqual({ code: 0, signal: null });
  } finally {
    await host.finish();
  }
}, 20_000);

test.concurrent('an HTTP read is busy after its client has gone, while the host still works on it', async () => {
  const host = start({ FIXTURE_CONFIG: 'webui' }, (dir) => writeFileSync(join(dir, 'hold-preview'), ''));
  try {
    await host.listening();
    const tab = await openTab(host);
    const leaving = new AbortController();
    const read = fetch(`${tab.origin}/debug/context?injections=1`, { signal: leaving.signal }).catch(() => 'left');
    await host.until(() => host.has('reached-preview'), 'the read');
    leaving.abort();
    expect(await read).toBe('left');
    await Bun.sleep(700);
    expect((await ask(host)).reply).toEqual({ v: 1, id: 'req1', result: 'busy', reason: 'web-ui' });
    host.release('preview');
    expect((await askWhileBusy(host)).reply).toMatchObject({ result: 'closed' });
    expect(await host.closed).toEqual({ code: 0, signal: null });
  } finally {
    await host.finish();
  }
}, 20_000);

test.concurrent('a response its client is still taking is busy, web-ui, and arrives whole before the stop', async () => {
  const size = 40_000_000;
  const host = start({ FIXTURE_CONFIG: 'webui' }, (dir) => {
    mkdirSync(join(dir, 'static'));
    writeFileSync(join(dir, 'static', 'large.bin'), new Uint8Array(size));
  });
  try {
    await host.listening();
    const tab = await openTab(host);
    const slow = connect(Number(new URL(tab.origin).port), '127.0.0.1');
    let received = 0;
    const taken = new Promise<void>((resolve) => slow.on('close', () => resolve()));
    slow.on('data', (chunk) => { received += chunk.length; });
    slow.pause();
    slow.write(`GET /large.bin HTTP/1.1\r\nHost: 127.0.0.1\r\nConnection: close\r\n\r\n`);
    await Bun.sleep(700);
    expect((await ask(host)).reply).toEqual({ v: 1, id: 'req1', result: 'busy', reason: 'web-ui' });
    slow.resume();
    expect((await askWhileBusy(host)).reply).toMatchObject({ result: 'closed' });
    await taken;
    expect(received).toBeGreaterThan(size);
    expect(await host.closed).toEqual({ code: 0, signal: null });
  } finally {
    await host.finish();
  }
}, 20_000);

test.concurrent('a Web UI message under way is busy, and one just handled keeps the host up for 500 ms', async () => {
  const host = start({ FIXTURE_CONFIG: 'webui' });
  try {
    await host.listening();
    const tab = await openTab(host);
    const pushed = (content: string) => host.has('pushes') && readFileSync(join(host.dir, 'pushes'), 'utf8').includes(`${content}\n`);
    tab.send({ type: 'user-message', content: 'slow' });
    await host.until(() => pushed('slow'), 'the slow message');
    await Bun.sleep(700);
    expect((await ask(host)).reply).toEqual({ v: 1, id: 'req1', result: 'busy', reason: 'processing' });
    host.write('release-text');
    await Bun.sleep(700);
    for (const message of [{ type: 'user-message', content: 'quick' }, { type: 'command', command: '/no-such-command', corrId: 'c1' }]) {
      tab.send(message);
      await host.until(() => (message.corrId ? tab.frames.some((frame) => frame.corrId === message.corrId) : pushed('quick')), message.type);
      expect((await ask(host)).reply, message.type).toEqual({ v: 1, id: 'req1', result: 'busy', reason: 'not-yet-quiet' });
      await Bun.sleep(700);
    }
    expect(host.stopCalls()).toBe(0);
    expect((await askOnceQuiet(host)).reply).toMatchObject({ result: 'closed' });
    expect(await host.closed).toEqual({ code: 0, signal: null });
  } finally {
    await host.finish();
  }
}, 20_000);

test.concurrent('after the claim, a Web UI message, command, change or read is refused and reaches no framework', async () => {
  const host = start({ FIXTURE_CONFIG: 'webui', FIXTURE_STOP: 'slow' });
  try {
    await host.listening();
    const tab = await openTab(host);
    await Bun.sleep(700);
    const heard = ask(host);
    await host.until(() => host.has('stop-entered'), 'the claim');
    const refused = 'the host is stopping, so nothing was done; try again once it is back';
    tab.send({ type: 'user-message', content: 'after the claim' });
    tab.send({ type: 'command', command: '/session new', corrId: 'late' });
    tab.send({ type: 'rollback', corrId: 'surgery', messageId: 'm1', sessionId: 'session-1' });
    await host.until(() => tab.frames.some((frame) => frame.corrId === 'surgery'), 'the last refusal');
    expect(tab.frames.filter((frame) => frame.type === 'error')).toEqual([
      { type: 'error', message: refused }, { type: 'error', corrId: 'late', message: refused },
    ]);
    expect(tab.frames.find((frame) => frame.corrId === 'surgery')).toEqual(
      { type: 'surgery-result', corrId: 'surgery', op: 'rollback', ok: false, error: `rollback refused: ${refused}` },
    );
    const read = await fetch(`${tab.origin}/debug/context?injections=1`);
    expect([read.status, await read.json()]).toEqual([503, { error: refused }]);
    for (const path of ['/quota', '/healthz', '/', '/assets/app.js', '/curve']) {
      const late = await fetch(`${tab.origin}${path}`);
      expect([late.status, await late.json()], path).toEqual([503, { error: refused }]);
    }
    const upgrade = await fetch(`${tab.origin}/ws`, { headers: { origin: tab.origin } });
    expect([upgrade.status, await upgrade.json()]).toEqual([503, { error: refused }]);
    const heardByNewTab: string[] = [];
    const newTab = new WebSocket(`${tab.origin.replace('http', 'ws')}/ws`, { headers: { origin: tab.origin } } as unknown as undefined);
    await new Promise<void>((done) => {
      for (const kind of ['open', 'message'] as const) newTab.addEventListener(kind, () => { heardByNewTab.push(kind); newTab.close(); });
      newTab.addEventListener('close', () => done());
    });
    expect(heardByNewTab).toEqual([]);
    for (const name of ['pushes', 'reached-session', 'reached-preview', 'reached-quota']) expect(host.has(name), name).toBe(false);
    host.write('release-stop');
    expect((await heard).reply).toMatchObject({ result: 'closed' });
    expect(await host.closed).toEqual({ code: 0, signal: null });
  } finally {
    await host.finish();
  }
}, 20_000);

test.concurrent('a line still arriving on ipc.sock is busy, command; once it is whole the text goes through', async () => {
  const host = start();
  try {
    await host.listening();
    const ipc = await ipcClient(host);
    await ipc.next((e) => e.phase === 'ready', 'ready');
    await Bun.sleep(700);
    const line = `${JSON.stringify({ type: 'text', content: `late ${'x'.repeat(200_000)}` })}\n`;
    ipc.write(line.slice(0, 100_000));
    await Bun.sleep(200);
    expect((await ask(host)).reply).toEqual({ v: 1, id: 'req1', result: 'busy', reason: 'command' });
    ipc.write(line.slice(100_000));
    await host.until(() => host.has('pushes') && readFileSync(join(host.dir, 'pushes'), 'utf8').startsWith('late '), 'the whole text');
    expect(host.stopCalls()).toBe(0);
    expect((await askOnceQuiet(host)).reply).toMatchObject({ result: 'closed' });
    expect(await host.closed).toEqual({ code: 0, signal: null });
  } finally {
    await host.finish();
  }
}, 20_000);

test.concurrent('a workspace read over ipc.sock is busy, command, until it is answered, and doesn\'t restart the 500 ms of quiet', async () => {
  const host = start({ FIXTURE_CONFIG: 'webui' });
  try {
    await host.listening();
    const ipc = await ipcClient(host);
    await ipc.next((e) => e.phase === 'ready', 'ready');
    await Bun.sleep(700);
    host.hold('read');
    for (const [read, answer] of [
      ['request-workspace-mounts', 'workspace-mounts-snapshot'], ['request-workspace-tree', 'workspace-tree-snapshot'],
      ['request-workspace-file', 'workspace-file-snapshot'],
    ] as const) {
      ipc.send({ type: read, corrId: read, mount: 'notes', path: 'notes/a.txt' });
      await host.until(() => host.has('reached-read'), read);
      expect((await askOnceQuiet(host)).reply, read).toEqual({ v: 1, id: 'req1', result: 'busy', reason: 'command' });
      unlinkSync(join(host.dir, 'reached-read'));
      host.release('read');
      await ipc.next((e) => e.type === answer, answer);
      if (read !== 'request-workspace-file') host.hold('read');
    }
    expect((await ask(host)).reply).toMatchObject({ result: 'closed' });
    expect(await host.closed).toEqual({ code: 0, signal: null });
  } finally {
    await host.finish();
  }
}, 20_000);

test.concurrent('an armed self-restart is busy for stop-if-idle, and the restart keeps its own exit', async () => {
  const host = start();
  try {
    await host.listening();
    host.write('arm-restart');
    await host.until(() => host.has('restart-armed'), 'the armed restart');
    expect((await ask(host)).reply).toEqual({ v: 1, id: 'req1', result: 'busy', reason: 'restart-armed' });
    expect(await host.closed).toEqual({ code: 75, signal: null });
    expect(host.log()).toContain('shutdown: self-restart');
    expect(host.stopCalls()).toBe(1);
  } finally {
    await host.finish();
  }
}, 20_000);

test.concurrent('a text under way is busy; a text or a command just before the request keeps the host up for 500 ms', async () => {
  const host = start();
  try {
    await host.listening();
    const ipc = await ipcClient(host);
    await ipc.next((e) => e.phase === 'ready', 'ready');
    const pushed = (content: string) => host.has('pushes') && readFileSync(join(host.dir, 'pushes'), 'utf8').includes(`${content}\n`);
    ipc.send({ type: 'text', content: 'slow' });
    await host.until(() => pushed('slow'), 'the slow text');
    await Bun.sleep(700);
    expect((await ask(host)).reply).toEqual({ v: 1, id: 'req1', result: 'busy', reason: 'text' });
    host.write('release-text');
    await Bun.sleep(700);
    ipc.send({ type: 'text', content: 'quick' });
    await host.until(() => pushed('quick'), 'the quick text');
    expect((await ask(host)).reply).toEqual({ v: 1, id: 'req1', result: 'busy', reason: 'not-yet-quiet' });
    await Bun.sleep(700);
    ipc.send({ type: 'command', command: '/no-such-command', corrId: 'c1' });
    await ipc.next((e) => e.type === 'command-done' && e.corrId === 'c1', 'the command\'s end');
    expect((await ask(host)).reply).toEqual({ v: 1, id: 'req1', result: 'busy', reason: 'not-yet-quiet' });
    expect(host.stopCalls()).toBe(0);
    expect((await askOnceQuiet(host)).reply).toMatchObject({ result: 'closed' });
    expect(await host.closed).toEqual({ code: 0, signal: null });
  } finally {
    await host.finish();
  }
}, 20_000);

test.concurrent('after the claim, text and commands are refused, a second request is refused stopping, and the stop finishes once', async () => {
  const host = start({ FIXTURE_STOP: 'slow' });
  try {
    await host.listening();
    const ipc = await ipcClient(host);
    await ipc.next((e) => e.phase === 'ready', 'ready');
    await Bun.sleep(700);
    const first = ask(host, 'first');
    await host.until(() => host.has('stop-entered'), 'the claim');
    await ipc.next((e) => e.phase === 'exiting' && e.reason === 'stop-if-idle', 'exiting');
    ipc.send({ type: 'text', content: 'after the claim' });
    ipc.send({ type: 'command', command: '/help', corrId: 'late' });
    expect(await ipc.next((e) => e.type === 'command-done' && e.corrId === 'late', 'the late command\'s refusal'))
      .toMatchObject({ error: 'the host is stopping', refused: true });
    expect((await ask(host, 'second')).reply).toEqual({ v: 1, id: 'second', result: 'refused', reason: 'stopping' });
    expect(host.has('pushes')).toBe(false);
    host.write('release-stop');
    expect((await first).reply).toMatchObject({ id: 'first', result: 'closed' });
    expect(await host.closed).toEqual({ code: 0, signal: null });
    expect(host.stopCalls()).toBe(1);
    expect(host.log()).toContain('command refused: text; the host is stopping for stop-if-idle');
  } finally {
    await host.finish();
  }
}, 20_000);

test.concurrent('a SIGTERM during the teardown joins it: one stop, exit 0, and the answer is still closed', async () => {
  const host = start({ FIXTURE_STOP: 'slow' });
  try {
    await host.listening();
    await Bun.sleep(700);
    const heard = ask(host);
    await host.until(() => host.has('stop-entered'), 'the claim');
    host.child.kill('SIGTERM');
    await Bun.sleep(200);
    host.write('release-stop');
    expect((await heard).reply).toMatchObject({ result: 'closed' });
    expect(await host.closed).toEqual({ code: 0, signal: null });
    expect(host.stopCalls()).toBe(1);
    expect(host.log()).not.toContain('shutdown: SIGTERM');
  } finally {
    await host.finish();
  }
}, 20_000);

test.concurrent('a request during an ordinary shutdown is refused stopping, and the ordinary shutdown keeps its exit', async () => {
  const host = start({ FIXTURE_STOP: 'slow' });
  try {
    await host.listening();
    await Bun.sleep(700);
    host.child.kill('SIGTERM');
    await host.until(() => host.has('stop-entered'), 'the ordinary stop');
    expect((await ask(host)).reply).toEqual({ v: 1, id: 'req1', result: 'refused', reason: 'stopping' });
    host.write('release-stop');
    expect(await host.closed).toEqual({ code: 0, signal: null });
    expect(host.stopCalls()).toBe(1);
    expect(host.log()).toContain('shutdown: SIGTERM');
    expect(existsSync(join(host.dir, 'idle-stop.sock'))).toBe(false);
  } finally {
    await host.finish();
  }
}, 20_000);

test.concurrent('a trace and a SIGTERM made from inside framework.stop() start no second teardown', async () => {
  const host = start({ FIXTURE_STOP: 'reentrant' });
  try {
    await host.listening();
    expect((await askOnceQuiet(host)).reply).toMatchObject({ result: 'closed' });
    expect(await host.closed).toEqual({ code: 0, signal: null });
    expect(host.stopCalls()).toBe(1);
    expect(host.log()).not.toContain('shutdown: SIGTERM');
  } finally {
    await host.finish();
  }
}, 20_000);

for (const [mode, reason] of [['throws', 'framework-stop'], ['store-open', 'store-open'], ['lost-alert', 'store-held-lost']] as const) {
  test.concurrent(`a teardown that ${mode === 'throws' ? 'throws' : mode === 'store-open' ? 'leaves the store open' : 'loses held writes'} answers failed and exits 1, never closed`, async () => {
    const host = start({ FIXTURE_STOP: mode });
    try {
      await host.listening();
      const heard = await askOnceQuiet(host);
      expect(heard.reply).toMatchObject({ v: 1, id: 'req1', result: 'failed', reason, pid: host.child.pid });
      expect(await host.closed).toEqual({ code: 1, signal: null });
      expect(host.stopCalls()).toBe(1);
      expect(existsSync(join(host.dir, 'ipc.sock'))).toBe(false);
      expect(existsSync(join(host.dir, 'headless.pid'))).toBe(false);
    } finally {
      await host.finish();
    }
  }, 20_000);
}

test.concurrent('a client that disconnects after the claim doesn\'t stop the teardown, which finishes and exits 0', async () => {
  const host = start({ FIXTURE_STOP: 'slow' });
  try {
    await host.listening();
    await Bun.sleep(700);
    const heard = ask(host);
    await host.until(() => host.has('stop-entered'), 'the claim');
    heard.socket.destroy();
    await heard;
    host.write('release-stop');
    expect(await host.closed).toEqual({ code: 0, signal: null });
    expect(host.stopCalls()).toBe(1);
    expect(host.output()).toContain('stop-if-idle req1: closed, but its client had gone');
  } finally {
    await host.finish();
  }
}, 20_000);

test.concurrent('malformed, oversized, wrong-version, wrong-op and silent peers are refused or closed, and never stop the host', async () => {
  const host = start();
  try {
    await host.listening();
    await Bun.sleep(700);
    const cases: Array<[string | Buffer, Record<string, unknown> | null]> = [
      ['not json\n', { v: 1, id: null, result: 'refused', reason: 'malformed' }],
      ['[1]\n', { v: 1, id: null, result: 'refused', reason: 'malformed' }],
      [`${JSON.stringify({ v: 1, id: 'has space', op: 'stop-if-idle' })}\n`, { v: 1, id: null, result: 'refused', reason: 'malformed' }],
      [`${JSON.stringify({ v: 1, id: 'x'.repeat(65), op: 'stop-if-idle' })}\n`, { v: 1, id: null, result: 'refused', reason: 'malformed' }],
      [`${JSON.stringify({ v: 1, id: 'a', op: 'stop-if-idle', force: true })}\n`, { v: 1, id: 'a', result: 'refused', reason: 'malformed' }],
      [`${JSON.stringify({ v: 2, id: 'b', op: 'stop-if-idle' })}\n`, { v: 1, id: 'b', result: 'refused', reason: 'version' }],
      [`${JSON.stringify({ v: 1, id: 'c', op: 'stop' })}\n`, { v: 1, id: 'c', result: 'refused', reason: 'op' }],
      [Buffer.alloc(5000, 0x61), { v: 1, id: null, result: 'refused', reason: 'malformed' }],
      [`${JSON.stringify({ v: 1, id: 'd', op: 'stop-if-idle', pad: 'x'.repeat(5000) })}\n`, { v: 1, id: null, result: 'refused', reason: 'malformed' }],
      ['', null],
    ];
    for (const [line, reply] of cases) {
      expect((await send(host, line, { keepOpen: true })).reply, String(line).slice(0, 60)).toEqual(reply);
    }
    await host.until(() => host.log().includes('idle-stop socket: no request line within 0.3 s; closed'), 'the silent peer\'s log line');
    expect(host.stopCalls()).toBe(0);
    expect(host.child.exitCode).toBeNull();
    const two = await send(host, `${request('one')}${request('two')}`, { keepOpen: true });
    expect(two.raw.split('\n').filter(Boolean).map((line) => JSON.parse(line).id)).toEqual(['one']);
    expect(await host.closed).toEqual({ code: 0, signal: null });
    expect(host.stopCalls()).toBe(1);
  } finally {
    await host.finish();
  }
}, 20_000);

test.concurrent('a request never takes the interactive client\'s place on ipc.sock', async () => {
  const host = start();
  try {
    await host.listening();
    const ipc = await ipcClient(host);
    await ipc.next((e) => e.phase === 'ready', 'ready');
    host.hold('queue');
    expect((await ask(host)).reply).toMatchObject({ result: 'busy', reason: 'queue' });
    await Bun.sleep(100);
    expect(ipc.closed()).toBe(false);
    expect(host.log()).not.toContain('new client connecting');
    expect(ipc.lines.filter((e) => e.phase === 'ready')).toHaveLength(1);
    ipc.close();
  } finally {
    await host.finish();
  }
}, 20_000);

test.concurrent('an extension that reports work is busy, extension, whichever of its functions says so, and its end restarts the 500 ms of quiet', async () => {
  const host = start({ FIXTURE_CONFIG: 'extension-work' });
  try {
    await host.listening();
    for (const kind of ['first-count', 'second-count']) {
      host.hold(kind);
      await Bun.sleep(700);
      expect((await ask(host)).reply, kind).toEqual({ v: 1, id: 'req1', result: 'busy', reason: 'extension' });
      host.release(kind);
      expect((await ask(host)).reply, kind).toEqual({ v: 1, id: 'req1', result: 'busy', reason: 'not-yet-quiet' });
    }
    await host.until(() => host.log().includes('stop-if-idle: extension "worker" reports work under way'), 'the log to name the extension');
    expect(host.stopCalls()).toBe(0);
    expect((await askOnceQuiet(host)).reply).toMatchObject({ result: 'closed' });
    expect(await host.closed).toEqual({ code: 0, signal: null });
    expect(readFileSync(join(host.dir, 'stop-entered'), 'utf8')).toBe('true');
  } finally {
    await host.finish();
  }
}, 20_000);

test.concurrent('work that only a request sees, between two samples, restarts the 500 ms of quiet', async () => {
  const host = start({ FIXTURE_CONFIG: 'extension-work' });
  try {
    await host.listening();
    for (const [kind, result, reason] of [
      ['first-count', 'busy', 'extension'], ['count-threw', 'refused', 'unreadable'], ['script', 'busy', 'script'],
    ] as const) {
      for (let round = 0; round < 3; round++) {
        await Bun.sleep(700);
        host.hold(kind);
        expect((await ask(host)).reply, kind).toEqual({ v: 1, id: 'req1', result, reason });
        host.release(kind);
        expect((await ask(host)).reply, kind).toEqual({ v: 1, id: 'req1', result: 'busy', reason: 'not-yet-quiet' });
      }
    }
    expect(host.stopCalls()).toBe(0);
    expect((await askOnceQuiet(host)).reply).toMatchObject({ result: 'closed' });
    expect(await host.closed).toEqual({ code: 0, signal: null });
  } finally {
    await host.finish();
  }
}, 20_000);

test.concurrent('a session switch under way is busy, switch, rather than refused, extensions, which the switch can change', async () => {
  const host = start({ FIXTURE_CONFIG: 'extension-work' }, (dir) => {
    for (const name of ['silent-extension', 'hold-switching']) writeFileSync(join(dir, name), '');
  });
  try {
    await host.listening();
    await Bun.sleep(700);
    expect((await ask(host)).reply).toEqual({ v: 1, id: 'req1', result: 'busy', reason: 'switch' });
    expect(host.log()).not.toContain('no api.reportWork');
    host.release('switching');
    expect((await ask(host)).reply).toEqual({ v: 1, id: 'req1', result: 'refused', reason: 'extensions' });
    expect(host.stopCalls()).toBe(0);
  } finally {
    await host.finish();
  }
}, 20_000);

for (const [env, reason] of [
  [{ FIXTURE_EXIT_WHEN_IDLE: '1' }, 'exit-when-idle'],
  [{ FIXTURE_CONFIG: 'fleet' }, 'fleet'],
  [{ FIXTURE_CONFIG: 'conversations' }, 'conversations'],
] as const) {
  test.concurrent(`a refusal no session switch can change (${reason}) stays one while a switch is under way`, async () => {
    const host = start(env, (dir) => writeFileSync(join(dir, 'hold-switching'), ''));
    try {
      await host.listening();
      expect((await ask(host)).reply).toEqual({ v: 1, id: 'req1', result: 'refused', reason });
    } finally {
      await host.finish();
    }
  }, 20_000);
}

test.concurrent('an extension whose function throws or returns no count is refused unreadable, also beside one at work, and the host keeps serving', async () => {
  const host = start({ FIXTURE_CONFIG: 'extension-work' });
  try {
    await host.listening();
    await Bun.sleep(700);
    for (const [kind, said] of [
      ['threw', 'threw: the save failed'], ['nan', 'returned NaN'], ['infinite', 'returned Infinity'], ['negative', 'returned -1'],
      ['fraction', 'returned 0.5'], ['text', 'returned a value of type string'], ['false', 'returned a value of type boolean'],
      ['nothing', 'returned a value of type undefined'], ['null', 'returned a value of type object'],
      ['bigint', 'returned a value of type bigint'], ['promise', 'returned a value of type object'],
      ['rejected-promise', 'returned a value of type object'],
    ] as const) {
      host.hold(`count-${kind}`);
      expect((await ask(host)).reply, kind).toEqual({ v: 1, id: 'req1', result: 'refused', reason: 'unreadable' });
      await host.until(() => host.log().includes(`extension "other": its reportWork function ${said}`), `the log to say why, ${kind}`);
      host.hold('first-count');
      expect((await ask(host)).reply, kind).toEqual({ v: 1, id: 'req1', result: 'refused', reason: 'unreadable' });
      host.release('first-count');
      host.release(`count-${kind}`);
    }
    expect(host.stopCalls()).toBe(0);
    expect((await askOnceQuiet(host)).reply).toMatchObject({ result: 'closed' });
    expect(await host.closed).toEqual({ code: 0, signal: null });
  } finally {
    await host.finish();
  }
}, 20_000);

test.concurrent('one extension without a report refuses the host, whatever the others say, and the log names it alone', async () => {
  const host = start({ FIXTURE_CONFIG: 'extension-work' }, (dir) => writeFileSync(join(dir, 'silent-extension'), ''));
  try {
    await host.listening();
    await Bun.sleep(700);
    expect((await ask(host)).reply).toEqual({ v: 1, id: 'req1', result: 'refused', reason: 'extensions' });
    await host.until(() => host.log().includes('stop-if-idle: the host can\'t tell whether extension "silent" is busy: no api.reportWork'), 'the log to name the extension');
    expect(host.stopCalls()).toBe(0);
  } finally {
    await host.finish();
  }
}, 20_000);

for (const [why, env, prepare] of [
  ['its configuration is refused', {}, (dir: string) => writeFileSync(join(dir, 'with-fleet'), '')],
  ['another extension has no report', {}, (dir: string) => writeFileSync(join(dir, 'silent-extension'), '')],
  ['its data directory opens no idle-stop socket', {}, (dir: string) => chmodSync(dir, 0o777)],
  ['its idle-stop socket failed to open', {}, (dir: string) => writeFileSync(join(dir, 'idle-stop.sock'), '')],
  ['it didn\'t opt in', { CONNECTOME_IDLE_STOP: '' }, () => {}],
] as const) {
  test.concurrent(`a host never asks its extensions while ${why}`, async () => {
    const host = start({ FIXTURE_CONFIG: 'extension-work', ...env }, prepare);
    try {
      await host.until(() => host.log().includes(`socket listening at ${join(host.dir, 'ipc.sock')}`), 'ipc.sock');
      await Bun.sleep(700);
      expect(host.has('extension-asked')).toBe(false);
      expect(host.log()).not.toContain('no api.reportWork');
      expect(host.child.exitCode).toBeNull();
    } finally {
      await host.finish();
    }
  }, 20_000);
}

for (const [env, reason] of [
  [{ FIXTURE_EXIT_WHEN_IDLE: '1' }, 'exit-when-idle'],
  [{ FIXTURE_CONFIG: 'fleet' }, 'fleet'],
  [{ FIXTURE_CONFIG: 'extensions' }, 'extensions'],
  [{ FIXTURE_CONFIG: 'conversations' }, 'conversations'],
] as const) {
  test.concurrent(`a host whose configuration this path doesn't cover (${reason}) refuses, and keeps serving`, async () => {
    const host = start(env);
    try {
      await host.listening();
      await Bun.sleep(700);
      expect((await ask(host)).reply).toEqual({ v: 1, id: 'req1', result: 'refused', reason });
      expect(host.stopCalls()).toBe(0);
      expect(host.child.exitCode).toBeNull();
    } finally {
      await host.finish();
    }
  }, 20_000);
}

test.concurrent('without CONNECTOME_IDLE_STOP=1 there is no idle-stop socket, and nothing else about the host changes', async () => {
  const host = start({ CONNECTOME_IDLE_STOP: '' });
  try {
    await host.until(() => host.log().includes('socket listening at'), 'ipc.sock');
    await Bun.sleep(300);
    expect(existsSync(join(host.dir, 'idle-stop.sock'))).toBe(false);
    expect(host.log()).not.toContain('idle-stop socket');
    host.child.kill('SIGTERM');
    expect(await host.closed).toEqual({ code: 0, signal: null });
    expect(host.stopCalls()).toBe(1);
  } finally {
    await host.finish();
  }
}, 20_000);

test.concurrent('a data directory others can write to opens no idle-stop socket', async () => {
  const host = start({}, (dir) => chmodSync(dir, 0o777));
  try {
    await host.until(() => host.log().includes('idle-stop socket not opened'), 'the refusal to open');
    expect(host.log()).toContain('can be written by its group or others');
    expect(existsSync(join(host.dir, 'idle-stop.sock'))).toBe(false);
  } finally {
    await host.finish();
  }
}, 20_000);

test.concurrent('a --socket-path naming the idle-stop path refuses the start, leaving the live idle-stop socket and its client', async () => {
  const host = start();
  const path = join(host.dir, 'idle-stop.sock');
  let second: ReturnType<typeof spawn> | null = null;
  let secondClosed: Promise<number | null> = Promise.resolve(null);
  try {
    await host.listening();
    const ipc = await ipcClient(host);
    await ipc.next((e) => e.phase === 'ready', 'ready');
    const inode = lstatSync(path).ino;
    const { CONNECTOME_IDLE_STOP: _inherited, ...base } = process.env;
    second = spawn(process.execPath, [FIXTURE], {
      cwd: host.dir, env: { ...base, CONNECTOME_IDLE_STOP: '1', DATA_DIR: host.dir, FIXTURE_SOCKET_PATH: path }, stdio: ['ignore', 'pipe', 'pipe'],
    });
    let output = '';
    second.stdout!.on('data', (c) => { output += c; });
    second.stderr!.on('data', (c) => { output += c; });
    secondClosed = new Promise((resolve) => second!.once('close', (code) => resolve(code)));
    const code = await Promise.race([secondClosed, Bun.sleep(8_000).then(() => 'still running' as const)]);
    expect(code).toBe(1);
    expect(output).toContain(`--socket-path ${path} is idle-stop.sock's path`);
    expect(lstatSync(path).ino).toBe(inode);
    host.hold('queue');
    expect((await ask(host)).reply).toMatchObject({ v: 1, id: 'req1', result: 'busy', reason: 'queue' });
    expect(ipc.closed()).toBe(false);
    expect(host.stopCalls()).toBe(0);
    ipc.close();
  } finally {
    second?.kill('SIGKILL');
    await secondClosed;
    await host.finish();
  }
}, 20_000);

test.concurrent('against a real agent-framework: busy while a text is processed, then closed with its store closed, exit 0', async () => {
  const host = start({}, undefined, join(import.meta.dir, 'real-framework-headless-child.ts'));
  try {
    await host.listening();
    const ipc = await ipcClient(host);
    await ipc.next((e) => e.phase === 'ready', 'ready');
    ipc.send({ type: 'text', content: 'hello' });
    await Bun.sleep(100);
    const during = (await ask(host)).reply;
    expect(during).toMatchObject({ v: 1, id: 'req1', result: 'busy' });
    expect(['text', 'command', 'queue', 'turn', 'not-yet-quiet']).toContain(String(during!.reason));
    await host.until(() => host.has('processed-at'), 'the text\'s processing');
    await ipc.next((e) => e.phase === 'idle', 'lifecycle idle');
    const heard = await askOnceQuiet(host);
    expect(heard.reply).toMatchObject({ v: 1, id: 'req1', result: 'closed', pid: host.child.pid, session: null });
    expect(await host.closed).toEqual({ code: 0, signal: null });
    expect(existsSync(join(host.dir, 'ipc.sock'))).toBe(false);
    expect(existsSync(join(host.dir, 'idle-stop.sock'))).toBe(false);
  } finally {
    await host.finish();
  }
}, 30_000);

for (const gated of ['debounce', 'self-wake', 'judge'] as const) {
  test.concurrent(`against a real agent-framework: a ${gated === 'debounce' ? 'text a debounce rule holds' : gated === 'self-wake' ? 'self-wake armed for 120 s' : 'gate with a judge rule'} is busy, gate, and no stop starts`, async () => {
    const host = start({ FIXTURE_GATE: gated }, undefined, join(import.meta.dir, 'real-framework-headless-child.ts'));
    try {
      await host.listening();
      const ipc = await ipcClient(host);
      await ipc.next((e) => e.phase === 'ready', 'ready');
      if (gated === 'debounce') {
        ipc.send({ type: 'text', content: 'hello' });
        await host.until(() => host.has('processed-at'), 'the text\'s processing');
      }
      const heard = await askOnceQuiet(host);
      expect(heard.reply).toEqual({ v: 1, id: 'req1', result: 'busy', reason: 'gate' });
      expect(host.has('turn-started')).toBe(false);
      expect(host.child.exitCode).toBeNull();
      expect(host.log()).not.toContain('shutdown: stop-if-idle');
      ipc.close();
    } finally {
      await host.finish();
    }
  }, 30_000);
}

test.concurrent('against a real agent-framework with the Web UI: busy while its message or its context read is under way, then closed with a tab open', async () => {
  const host = start({ FIXTURE_WEB_UI: '1' }, undefined, join(import.meta.dir, 'real-framework-headless-child.ts'));
  try {
    await host.listening();
    const tab = await openTab(host);
    await Bun.sleep(700);
    const read = fetch(`${tab.origin}/debug/context?injections=1`);
    await host.until(() => host.has('gathering'), 'the read');
    expect((await ask(host)).reply).toEqual({ v: 1, id: 'req1', result: 'busy', reason: 'web-ui' });
    host.write('release-gather');
    expect((await read).status).toBe(200);
    tab.send({ type: 'user-message', content: 'hello' });
    await Bun.sleep(700);
    expect(host.has('processed-at')).toBe(false);
    expect((await ask(host)).reply).toEqual({ v: 1, id: 'req1', result: 'busy', reason: 'processing' });
    await host.until(() => host.has('processed-at'), 'the message\'s processing');
    expect((await askOnceQuiet(host)).reply).toMatchObject({ v: 1, id: 'req1', result: 'closed', pid: host.child.pid });
    expect(await host.closed).toEqual({ code: 0, signal: null });
  } finally {
    await host.finish();
  }
}, 30_000);

test.concurrent('against a real agent-framework with the Web UI: its pages and messages are refused until the host exits, also once its module has stopped', async () => {
  const host = start({ FIXTURE_WEB_UI: '1' }, (dir) => writeFileSync(join(dir, 'hold-module-stop'), ''), join(import.meta.dir, 'real-framework-headless-child.ts'));
  try {
    await host.listening();
    const tab = await openTab(host);
    expect((await fetch(`${tab.origin}/curve`)).status).toBe(200);
    const heard = askOnceQuiet(host);
    await host.until(() => host.has('module-stopping'), 'the teardown of the modules');
    await Bun.sleep(100);
    const error = 'the host is stopping, so nothing was done; try again once it is back';
    for (const path of ['/', '/curve', '/healthz']) {
      const late = await fetch(`${tab.origin}${path}`);
      expect([late.status, await late.json()], path).toEqual([503, { error }]);
    }
    tab.send({ type: 'user-message', content: 'after the module stopped' });
    await host.until(() => tab.frames.some((frame) => frame.type === 'error'), 'the refusal');
    expect(tab.frames.find((frame) => frame.type === 'error')).toEqual({ type: 'error', message: error });
    host.release('module-stop');
    expect((await heard).reply).toMatchObject({ v: 1, id: 'req1', result: 'closed', pid: host.child.pid });
    expect(await host.closed).toEqual({ code: 0, signal: null });
  } finally {
    await host.finish();
  }
}, 30_000);

test.concurrent('against a real agent-framework with a notices home: busy while its connector hasn\'t answered, then closed with every notice sent', async () => {
  const host = start({ FIXTURE_HOME_SERVER: MCP_SERVER }, (dir) => writeFileSync(join(dir, 'hold-send'), ''), join(import.meta.dir, 'real-framework-headless-child.ts'));
  try {
    await host.listening();
    await host.until(() => host.has('send-1'), 'the startup send');
    host.write('raise-alert');
    await Bun.sleep(700);
    expect((await askOnceQuiet(host)).reply).toEqual({ v: 1, id: 'req1', result: 'busy', reason: 'notices' });
    host.release('send');
    await host.until(() => homeRecords(host).length === 5 && homeRecords(host).every((record) => record.outcome.state !== 'intent'), 'the notices');
    expect((await askWhileBusy(host)).reply).toMatchObject({ v: 1, id: 'req1', result: 'closed', pid: host.child.pid });
    expect(await host.closed).toEqual({ code: 0, signal: null });
    const records = homeRecords(host);
    expect(records.map((record) => record.kind)).toEqual(['startup-observation', 'hard-down', 'status-change', 'quota-spent', 'status-change']);
    expect(records.every((record) => record.outcome.state === 'sent')).toBe(true);
  } finally {
    await host.finish();
  }
}, 30_000);

for (const gated of ['open', 'debounce', 'self-wake'] as const) {
  test.concurrent(`against a real agent-framework with a heartbeat server: ${gated === 'open' ? 'closed when nothing else is pending' : `a ${gated} is still busy, gate`}`, async () => {
    const host = start({ FIXTURE_GATE: gated, FIXTURE_HEARTBEAT_SERVER: MCP_SERVER }, undefined, join(import.meta.dir, 'real-framework-headless-child.ts'));
    try {
      await host.listening();
      expect(readFileSync(join(host.dir, 'health-wakes'), 'utf8')).toBe('left out');
      const ipc = await ipcClient(host);
      await ipc.next((e) => e.phase === 'ready', 'ready');
      if (gated === 'debounce') {
        ipc.send({ type: 'text', content: 'hello' });
        await host.until(() => host.has('processed-at'), 'the text\'s processing');
      }
      const heard = await askOnceQuiet(host);
      if (gated === 'open') {
        expect(heard.reply).toMatchObject({ v: 1, id: 'req1', result: 'closed', pid: host.child.pid });
        expect(await host.closed).toEqual({ code: 0, signal: null });
      } else {
        expect(heard.reply).toEqual({ v: 1, id: 'req1', result: 'busy', reason: 'gate' });
        expect(host.child.exitCode).toBeNull();
      }
    } finally {
      await host.finish();
    }
  }, 30_000);
}

for (const boot of ['control', 'overflow'] as const) {
  test.concurrent(`against a real agent-framework: an event still processing at the handover is busy, processing${boot === 'overflow' ? ', also after 510 events overran the boot hold' : ''}, and its turn runs`, async () => {
    const host = start({ FIXTURE_BOOT: boot }, undefined, join(import.meta.dir, 'real-framework-headless-child.ts'));
    try {
      await host.listening();
      const heard = await askOnceQuiet(host);
      expect(heard.reply).toEqual({ v: 1, id: 'req1', result: 'busy', reason: 'processing' });
      expect(host.has('boot-work-done')).toBe(false);
      expect(host.child.exitCode).toBeNull();
      expect(host.log()).not.toContain('shutdown: stop-if-idle');
      const ipc = await ipcClient(host);
      await ipc.next((e) => e.phase === 'ready', 'ready');
      if (boot === 'overflow') expect(Number((await ipc.next((e) => e.phase === 'replay-truncated', 'the replay\'s truncation')).dropped)).toBeGreaterThan(0);
      await host.until(() => host.has('turn-started'), 'the turn the event asked for', 10_000);
      await ipc.next((e) => e.phase === 'idle', 'lifecycle idle');
      if (boot === 'control') expect(ipc.lines.some((e) => e.phase === 'replay-truncated')).toBe(false);
      const after = await askOnceQuiet(host);
      expect(after.reply).toMatchObject({ v: 1, id: 'req1', result: 'closed', pid: host.child.pid });
      expect(await host.closed).toEqual({ code: 0, signal: null });
    } finally {
      await host.finish();
    }
  }, 30_000);
}

for (const boot of ['throws', 'throws-then-later'] as const) {
  test.concurrent(`against a real agent-framework: an event whose handling threw is busy, processing, ${boot === 'throws' ? 'while nothing after it has completed' : 'until a later event completes, then closed'}`, async () => {
    const host = start({ FIXTURE_BOOT: boot }, undefined, join(import.meta.dir, 'real-framework-headless-child.ts'));
    try {
      await host.listening();
      const heard = await askOnceQuiet(host);
      expect(host.output()).toContain('the store refused the event');
      if (boot === 'throws') {
        expect(heard.reply).toEqual({ v: 1, id: 'req1', result: 'busy', reason: 'processing' });
        expect(host.child.exitCode).toBeNull();
        expect(host.log()).not.toContain('shutdown: stop-if-idle');
      } else {
        expect(heard.reply).toMatchObject({ v: 1, id: 'req1', result: 'closed', pid: host.child.pid });
        expect(await host.closed).toEqual({ code: 0, signal: null });
      }
    } finally {
      await host.finish();
    }
  }, 30_000);
}
