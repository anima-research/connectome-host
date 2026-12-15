import { afterEach, describe, expect, test } from 'bun:test';
import { spawn, type ChildProcess } from 'node:child_process';
import { once } from 'node:events';
import { mkdtempSync, readFileSync, realpathSync } from 'node:fs';
import { connect, createServer, type Socket } from 'node:net';
import { createHash } from 'node:crypto';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { sleepUntil, throughSleeper } from '../src/sleep.js';

const running: Array<() => void> = [];
afterEach(() => { for (const end of running.splice(0)) end(); });

async function until<T>(what: string, read: () => T | undefined | false, ms = 15_000): Promise<T> {
  for (const deadline = performance.now() + ms; performance.now() < deadline; await Bun.sleep(10)) {
    const value = read();
    if (value) return value;
  }
  throw new Error(`timed out waiting for ${what}`);
}

/** A WebSocket server at the level of its frames, so that a test sees what reaches it. */
async function frameServer() {
  const links: Array<{ socket: Socket; head: string; frames: Buffer[]; closed: boolean }> = [];
  const server = createServer((socket) => {
    socket.once('data', (head: Buffer) => {
      const link = { socket, head: head.toString('latin1'), frames: [] as Buffer[], closed: false };
      const accept = createHash('sha1').update(`${/^sec-websocket-key: (.*)$/im.exec(link.head)![1]!.trim()}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`).digest('base64');
      socket.write(`HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`);
      socket.on('data', (frame: Buffer) => { link.frames.push(frame); if (frame[0] === 0x88) socket.end(); }).on('error', () => {}).on('close', () => { link.closed = true; });
      links.push(link);
    });
  }).listen(0, '127.0.0.1');
  await once(server, 'listening');
  running.push(() => { server.close(); for (const { socket } of links) socket.destroy(); });
  return { links, url: `ws://127.0.0.1:${(server.address() as { port: number }).port}/sock?v=2` };
}

async function freePort(): Promise<number> {
  const server = createServer().listen(0, '127.0.0.1');
  await once(server, 'listening');
  const { port } = server.address() as { port: number };
  await new Promise((closed) => server.close(closed));
  return port;
}

async function sleeper(fixture: { mode?: string; wakeInMs?: number } = {}) {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'sleeper-')));
  const server = await frameServer();
  const webPort = await freePort();
  const child: ChildProcess = spawn(process.execPath, [join(import.meta.dir, '..', 'src', 'sleeper.ts')], {
    cwd: dir, stdio: ['ignore', 'pipe', 'inherit'],
    env: { ...process.env, DATA_DIR: dir, CONNECTOME_SLEEPER_HOST: join(import.meta.dir, 'mock-sleeper-host.ts'), FIXTURE: JSON.stringify({ url: server.url, webPort, ...fixture }) },
  });
  let out = '';
  child.stdout!.on('data', (chunk) => { out += chunk; });
  running.push(() => child.kill('SIGKILL'));
  const said = (): string[] => { try { return readFileSync(join(dir, 'said'), 'utf8').trim().split('\n'); } catch { return []; } };
  const asleep = (times = 1) => until('the host to sleep', () => out.split('the host sleeps').length > times);
  const ups = (): number => said().filter((line) => line.startsWith('up ')).length;
  return { dir, server, webPort, child, said, asleep, ups, out: () => out };
}

describe.concurrent('src/sleeper.ts', () => {
  test('a sleeping host is gone, its link stays, a ping is answered, and what the server sends starts it again', async () => {
    const s = await sleeper();
    await s.asleep();
    const [first] = s.server.links;
    expect(first!.head).toStartWith('GET /sock?v=2 HTTP/1.1\r\n');
    expect(first!.head).toMatch(new RegExp(`^host: ${new URL(s.server.url).host}\r$`, 'im'));
    expect(first!.head).toMatch(/^authorization: Bearer fixture\r$/im);
    expect(() => process.kill(Number(s.said()[0]!.slice(3)), 0)).toThrow();
    expect({ closed: first!.closed, frames: first!.frames }).toEqual({ closed: false, frames: [] });

    first!.socket.write(Buffer.from([0x89, 2, 7, 9]));
    const pong = await until('a pong', () => first!.frames[0]);
    expect([...pong]).toEqual([0x8a, 0x82, 0, 0, 0, 0, 7, 9]);
    await Bun.sleep(200);
    expect(s.ups()).toBe(1);

    first!.socket.write(Buffer.from([0x81, 2, 0x7b, 0x7d]));
    await until('a second link', () => s.server.links.length === 2);
    await until('the first link to end', () => first!.closed);
    expect(first!.frames).toHaveLength(1);
    expect(s.out()).toContain('waking the host: mail sent something');
    await s.asleep(2);
  }, 30_000);

  test('the web port and the socket answer through the sleeper, and /healthz does without waking the host', async () => {
    const s = await sleeper();
    await s.asleep();
    const health = await fetch(`http://127.0.0.1:${s.webPort}/healthz`);
    expect(await health.json()).toEqual({ asleep: true });
    expect(s.ups()).toBe(1);

    const answer = await fetch(`http://127.0.0.1:${s.webPort}/`, { method: 'POST', body: 'hello' }).then((r) => r.text());
    const up = s.said().filter((line) => line.startsWith('up '));
    expect(up).toHaveLength(2);
    expect(answer).toBe(`${up[1]!.slice(3)} hello`);

    await s.asleep(2);
    const client = connect(join(s.dir, 'ipc.sock'));
    let heard = '';
    client.on('data', (chunk) => { heard += chunk; });
    await once(client, 'close');
    expect(heard).toBe(`ready ${s.said().filter((line) => line.startsWith('up '))[2]!.slice(3)}\n`);
  }, 30_000);

  test('a scheduled wake starts the host before it is due', async () => {
    const s = await sleeper({ wakeInMs: 21_000 });
    await s.asleep();
    const slept = Date.now();
    await until('the host to start', () => s.ups() === 2);
    expect(Date.now() - slept).toBeLessThan(15_000);
    expect(s.out()).toContain('its next scheduled wake is due');
  }, 30_000);

  test('work that shows itself as the links are taken keeps the host up, and it dials its server again', async () => {
    const s = await sleeper({ mode: 'late-work' });
    await until('the link to end', () => s.server.links[0]?.closed);
    expect(s.ups()).toBe(1);
    expect(s.said()).not.toContain('stopped');
  }, 30_000);

  test('a host whose link does not run through the sleeper stays awake and says so', async () => {
    const s = await sleeper({ mode: 'direct' });
    expect(await until('the reason', () => s.said().find((line) => line.startsWith('[sleep]')))).toBe('[sleep] staying awake: no link through the sleeper to mail');
  }, 30_000);

  test("the host's exit code is the sleeper's, and a SIGTERM stops both, awake or asleep", async () => {
    const [restart, awake, asleep] = await Promise.all([sleeper({ mode: 'restart' }), sleeper({ mode: 'direct' }), sleeper()]);
    const code = async (s: { child: ChildProcess }) => (await once(s.child, 'exit'))[0];
    await restart.asleep();
    const ended = code(restart);
    restart.server.links[0]!.socket.write(Buffer.from([0x81, 0]));
    expect(await ended).toBe(75);

    await until('the host to be up', () => awake.ups() === 1);
    const [a, b] = [code(awake), asleep.asleep().then(() => { const c = code(asleep); asleep.child.kill('SIGTERM'); return c; })];
    awake.child.kill('SIGTERM');
    expect(await a).toBe(0);
    expect(awake.said()).toContain('stopped');
    expect(await b).toBe(0);
  }, 30_000);
});

describe('sleepUntil', () => {
  const now = 1_000_000;
  const server = (over: object) => ({ id: 's', connected: true, retrying: false, effectiveGrant: [], ...over });
  const ask = (servers: object[], agent: object = {}, wakeBy = ['mail']) => sleepUntil({
    listMcplServers: () => servers,
    healthSnapshot: () => ({ agents: [{ name: 'a', providerAdmission: { auxiliaryInFlight: 0 }, upcomingWakes: [], ...agent }] }),
  } as never, wakeBy, now);

  test('sleeps with only tool servers and named ones, until the next heartbeat or reminder', () => {
    expect(ask([server({}), server({ id: 'mail', effectiveGrant: ['pushEvents', 'channels.publish'] })])).toEqual({ wakeAt: null });
    expect(ask([], { upcomingWakes: [{ at: now + 900_000, kind: 'reminder' }, { at: now + 600_000, kind: 'heartbeat' }] })).toEqual({ wakeAt: now + 600_000 });
  });

  test.each([
    ['a server that can push and is not named', [server({ effectiveGrant: ['channels'] })], {}, 's can send events'],
    ['a server being dialed', [server({ id: 'mail', connected: false, retrying: true })], {}, 'mail is being dialed'],
    ['a wake only memory holds', [], { upcomingWakes: [{ at: now + 900_000, kind: 'self-wake' }] }, 'self-wake wake that is only in memory'],
    ['a queued wake', [], { upcomingWakes: [{ kind: 'queued' }] }, 'only in memory'],
    ['a wake due soon', [], { upcomingWakes: [{ at: now + 60_000, kind: 'heartbeat' }] }, 'its next wake is near'],
    ['wakes that cannot be read', [], { upcomingWakes: undefined }, "can't all be read"],
    ['a full list, which may be cut short', [], { upcomingWakes: Array(8).fill({ at: now + 900_000, kind: 'reminder' }) }, "can't all be read"],
    ['a memory being written', [], { providerAdmission: { auxiliaryInFlight: 1 } }, 'memory is being written'],
  ])('stays awake for %s', (_what, servers, agent, why) => {
    expect((ask(servers, agent) as { awake: string }).awake).toContain(why);
  });
});

test('only a WebSocket server the recipe names is dialed through the sleeper', () => {
  const via = (server: { id: string; url?: string }, relay: string | undefined = 'ws://127.0.0.1:1/x/') =>
    (throughSleeper(server, { afterMinutes: 1, wakeBy: ['a b', 'tools', 'user'] }, relay) as { relay?: string }).relay;
  expect(via({ id: 'a b', url: 'wss://h.example/p' })).toBe('ws://127.0.0.1:1/x/a%20b/');
  expect(via({ id: 'other', url: 'wss://h.example/p' })).toBeUndefined();
  expect(via({ id: 'tools' })).toBeUndefined();
  expect(via({ id: 'user', url: 'wss://u:p@h.example/p' })).toBeUndefined();
  expect((throughSleeper({ id: 'a b', url: 'wss://h.example' }, undefined, 'ws://127.0.0.1:1/x/') as { relay?: string }).relay).toBeUndefined();
});
