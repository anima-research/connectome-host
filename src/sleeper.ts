/**
 * Runs a headless host as its child, and stands in for it while it sleeps.
 *
 *   bun src/sleeper.ts <recipe> --headless     (in place of `bun src/index.ts …`)
 *
 * A host whose recipe sets `sleep` stops once it has been idle for a while
 * (src/sleep.ts), and its memory and its tool servers' go with it. This
 * process, one per agent and with none of the host's packages loaded, keeps
 * what can wake it: the links to its WebSocket MCPL servers, which run through
 * here so that the server sees one unbroken link, its web port, its ipc.sock,
 * and the time of its next heartbeat or reminder. Any of them starts the host.
 *
 * It answers no server and keeps no message. A server that sends something
 * gets no answer, then its link ends and the host dials it again, as after a
 * crash, so `sleep.wakeBy` names only servers that send again what went
 * unanswered. Every other exit of the host's is this process's own, so what
 * supervises it sees the host's codes.
 *
 * CONNECTOME_SLEEPER_HOST names another program to run as the host (tests).
 */
import { spawn, type ChildProcess } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { connect, createServer, isIP, type AddressInfo, type Server, type Socket } from 'node:net';
import { fileURLToPath } from 'node:url';
import { connect as connectTls } from 'node:tls';
import { SLEEPER_ENV, type Door, type FromHost, type SleepPlan } from './sleep.js';

/** The host is started this long before a scheduled wake, so it is up when the wake is due. */
const LEAD_MS = 20_000;
/** The clock is read this often: a timer doesn't count the time a laptop is suspended. */
const CLOCK_MS = 5_000;
/** A server that restarts ends every sleeping agent's link at once: the hosts start spread over this long. */
const LINK_LOST_SPREAD_MS = 60_000;
/** The host's side of a held link is closed by then, if its close frame wasn't seen. */
const HOST_CLOSE_MS = 5_000;
const ASLEEP = '{"asleep":true}';

const secret = randomUUID();
const links = new Map<string, { client: Socket; server: Socket; held: boolean }>();
/** Connections that came while the host slept, handed to it once it is up. */
const waiting: Array<{ client: Socket; door: Door }> = [];
let doors: Server[] = [];
let host: ChildProcess | null = null;
let plan: SleepPlan | null = null;
let rung = false;
let stopping = false;
let clock: ReturnType<typeof setInterval> | undefined;

const log = (line: string): void => console.log(`[${new Date().toISOString()}] [sleeper] ${line}`);
const dial = (door: Door): Socket => 'path' in door ? connect(door.path) : connect(door.port, door.host);

/** Carry each side's bytes to the other. A side that closes ends the other once what it sent is written, unless `apart()`. */
function splice(a: Socket, b: Socket, apart = (): boolean => false): void {
  for (const [from, to] of [[a, b], [b, a]] as const) {
    from.on('error', () => {}).on('close', () => { if (!apart()) to.end(); });
    from.pipe(to);
  }
}

/** One of the host's dials: `GET /<secret>/<server id>/<url> HTTP/1.1`, the url percent-encoded. */
function openLink(client: Socket, head: string): void {
  const [line, given, id, url] = /^GET \/([^/ ]+)\/([^/ ]+)\/([^/ ]+) HTTP\/1\.1\r\n/.exec(head) ?? [];
  if (given !== secret) return void client.destroy();
  const to = new URL(decodeURIComponent(url!));
  const secure = to.protocol === 'wss:';
  const name = to.hostname.replace(/^\[|\]$/g, '');
  const at = { host: name, port: Number(to.port) || (secure ? 443 : 80) };
  const server = secure ? connectTls({ ...at, servername: isIP(name) ? '' : name }) : connect(at);
  server.setKeepAlive(true, 60_000);
  server.write(`GET ${to.pathname}${to.search} HTTP/1.1\r\n${head.slice(line!.length).replace(/^host:.*$/im, `Host: ${to.host}`)}`, 'latin1');
  const link = { client, server, held: false };
  links.set(id!, link);
  splice(client, server, () => link.held);
  server.on('close', () => {
    if (links.get(id!) !== link) return;
    links.delete(id!);
    if (plan) setTimeout(ring, Math.random() * LINK_LOST_SPREAD_MS, `${id} ended its link`);
  });
}

const relay = createServer((client) => {
  let head = '';
  const read = (chunk: Buffer): void => {
    head += chunk.toString('latin1');
    if (!head.includes('\r\n\r\n')) return;
    client.off('data', read);
    openLink(client, head);
  };
  client.on('data', read).on('error', () => {});
});

/** Take the host's links from it. What a server sends from here on is a wake, except a ping, which is answered. */
function hold(next: SleepPlan): void {
  plan = next;
  for (const [id, link] of links) {
    const { client, server } = link;
    link.held = true;
    client.unpipe(server);
    server.unpipe(client);
    // The host's stop waits for each link to close: its close frame is answered here, and never reaches the server.
    client.on('data', (data: Buffer) => { if (data[0] === 0x88) client.destroy(); }).resume();
    setTimeout(() => client.destroy(), HOST_CLOSE_MS);
    server.on('data', (data: Buffer) => {
      const ping = data[0] === 0x89 && data.length === 2 + data[1]!;
      if (ping) server.write(Buffer.concat([Buffer.from([0x8a, 0x80 | data[1]!, 0, 0, 0, 0]), data.subarray(2)]));
      else ring(`${id} sent something`);
    }).resume();
  }
}

function openDoor(door: Door): void {
  const server = createServer((client) => {
    client.on('error', () => {});
    const enter = (first?: Buffer): void => {
      if (first && /^GET \/healthz[ ?]/.test(first.toString('latin1'))) {
        client.end(`HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: ${ASLEEP.length}\r\nConnection: close\r\n\r\n${ASLEEP}`);
        return;
      }
      client.pause();
      if (first) client.unshift(first);
      waiting.push({ client, door });
      ring('path' in door ? 'a client connected to its socket' : 'a client connected to its web port');
    };
    // A client of the socket waits for the host to speak first.
    if ('path' in door) enter();
    else client.once('data', enter);
  });
  server.on('error', (error) => ring(`it can't be stood in for: ${error.message}`));
  if ('path' in door) server.listen(door.path);
  else server.listen(door.port, door.host);
  doors.push(server);
}

function ring(why: string): void {
  if (!plan || rung || stopping) return;
  rung = true;
  log(`waking the host: ${why}`);
  if (!host) start();
}

function dropLinks(): void {
  for (const { client, server } of links.values()) {
    client.destroy();
    server.destroy();
  }
  links.clear();
}

function start(): void {
  clearInterval(clock);
  for (const door of doors) door.close();
  doors = [];
  plan = null;
  rung = false;
  dropLinks();
  const { port } = relay.address() as AddressInfo;
  host = spawn(process.execPath, [process.env.CONNECTOME_SLEEPER_HOST ?? fileURLToPath(new URL('./index.ts', import.meta.url)), ...process.argv.slice(2)], {
    stdio: ['inherit', 'inherit', 'inherit', 'ipc'],
    env: { ...process.env, [SLEEPER_ENV]: `ws://127.0.0.1:${port}/${secret}/` },
  });
  host.on('message', (message) => {
    const said = message as FromHost;
    if (said.type === 'ready') {
      for (const { client, door } of waiting.splice(0)) splice(client, dial(door));
    } else if (said.type === 'sleep') {
      const missing = said.plan.wakeBy.filter((id) => !links.has(id));
      if (missing.length === 0) hold(said.plan);
      host?.send({ missing });
    } else {
      // Work came as the links were taken: the host dials its servers again, as after any lost link.
      plan = null;
      rung = false;
      dropLinks();
    }
  });
  host.on('error', (error) => { log(`the host couldn't be started: ${error.message}`); process.exit(1); });
  host.on('exit', (code) => {
    host = null;
    if (code !== 0 || !plan || stopping) process.exit(code ?? 1);
    if (rung) return start();
    const { wakeAt } = plan;
    for (const door of plan.doors) openDoor(door);
    if (wakeAt !== null) clock = setInterval(() => { if (Date.now() >= wakeAt - LEAD_MS) ring('its next scheduled wake is due'); }, CLOCK_MS);
    log(`the host sleeps${wakeAt === null ? '' : `, until ${new Date(wakeAt).toISOString()} at the latest`}`);
  });
}

for (const signal of ['SIGTERM', 'SIGINT'] as const) {
  process.on(signal, () => {
    stopping = true;
    if (host) host.kill(signal);
    else process.exit(0);
  });
}
relay.listen(0, '127.0.0.1', start);
