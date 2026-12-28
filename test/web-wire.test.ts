import { afterEach, describe, expect, spyOn, test } from 'bun:test';
import { createWireClient, type WireClient } from '../web/src/wire.js';

type Socket = { send(data: string): void; close(code?: number): void };

// Bun has no document, whose cookie a page keeps its session in; this stands
// in for it.
(globalThis as { document?: { cookie: string } }).document ??= { cookie: '' };

const cleanups: Array<() => void> = [];
afterEach(() => { while (cleanups.length > 0) cleanups.pop()!(); });

type Host = { ack: { scopes: string[] } | null; signIn: string | null; quiet: boolean; sockets: Set<Socket> };

/** `quiet`: the host says nothing when a connection opens, until the test
 *  speaks for it. */
function connect(ack: { scopes: string[] } | null, signIn: string | null = null, quiet = false): { host: Host; wire: WireClient } {
  const host: Host = { ack, signIn, quiet, sockets: new Set<Socket>() };
  const server = Bun.serve({
    port: 0,
    fetch: (req, srv) => (srv.upgrade(req) ? undefined : new Response('no', { status: 400 })),
    websocket: {
      open(ws) {
        host.sockets.add(ws);
        if (host.quiet) return;
        if (host.signIn !== null) {
          ws.send(JSON.stringify({ type: 'observer-auth-required', host: host.signIn }));
          return;
        }
        if (host.ack) ws.send(JSON.stringify({ type: 'observer-ack', scopes: host.ack.scopes, sessionToken: 'a'.repeat(64), label: 'probe' }));
        ws.send(JSON.stringify({ type: 'welcome' }));
      },
      message() {},
      close(ws) { host.sockets.delete(ws); },
    },
  });
  const wire = createWireClient({ url: `ws://127.0.0.1:${server.port}/ws`, initialDelayMs: 10, maxDelayMs: 20 });
  cleanups.push(() => server.stop(true), () => wire.close());
  return { host, wire };
}

async function until(what: string, ok: () => boolean): Promise<void> {
  const end = Date.now() + 3000;
  while (!ok()) {
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
    await Bun.sleep(10);
  }
}

describe("the page's wire", () => {
  test("a page that signed in as an observer and reconnects as a full client forgets the observer's grant", async () => {
    const { host, wire } = connect({ scopes: ['messages'] });
    await until('the observer sign-in', () => wire.observerState() === 'observer');
    expect(wire.observer()).toEqual({ label: 'probe', scopes: ['messages'] });

    host.ack = null;
    for (const ws of host.sockets) ws.close();
    await until("the full client's welcome", () => wire.observerState() === 'none');
    expect(wire.observer()).toBeNull();
  });

  test("an observer's session cookie is written before the page is told it's an observer", async () => {
    const doc = (globalThis as { document: { cookie: string } }).document;
    const kept = Object.getOwnPropertyDescriptor(doc, 'cookie')!;
    const statesAtWrite: string[] = [];
    let wire: WireClient | null = null;
    Object.defineProperty(doc, 'cookie', {
      configurable: true,
      get: () => '',
      set: () => { statesAtWrite.push(wire?.observerState() ?? 'no wire yet'); },
    });
    cleanups.push(() => Object.defineProperty(doc, 'cookie', kept));
    wire = connect({ scopes: ['health'] }).wire;
    await until('the observer sign-in', () => wire!.observerState() === 'observer');
    expect(statesAtWrite).toHaveLength(1);
    expect(statesAtWrite[0]).not.toBe('observer');
  });

  test('an observer that reconnects and is acked again stays an observer, with the new grant', async () => {
    const { host, wire } = connect({ scopes: ['messages'] });
    await until('the observer sign-in', () => wire.observerState() === 'observer');

    host.ack = { scopes: ['messages', 'tools'] };
    for (const ws of host.sockets) ws.close();
    await until('the second grant', () => (wire.observer()?.scopes.length ?? 0) === 2);
    expect(wire.observerState()).toBe('observer');
  });

  test("the page is known to be a full-authority client only once the host has welcomed it without an observer's grant", async () => {
    // A page that just loaded: open, but not yet answered. Its observer state
    // is 'none' either way, so only fullAuthority tells a full client apart.
    const { host, wire } = connect(null, null, true);
    await until('the connection', () => wire.status() === 'open');
    await Bun.sleep(20);
    expect(wire.observerState()).toBe('none');
    expect(wire.fullAuthority()).toBe(false);

    for (const ws of host.sockets) ws.send(JSON.stringify({ type: 'welcome' }));
    await until("the full client's welcome", () => wire.fullAuthority());

    // A reconnect is not known again until its own welcome.
    for (const ws of host.sockets) ws.close();
    await until('the reconnect', () => wire.status() === 'reconnecting');
    expect(wire.fullAuthority()).toBe(false);
    await until('the second connection', () => wire.status() === 'open' && host.sockets.size === 1);
    await Bun.sleep(20);
    expect(wire.fullAuthority()).toBe(false);

    // An observer's welcome comes after its grant: it never is.
    for (const ws of host.sockets) {
      ws.send(JSON.stringify({ type: 'observer-ack', scopes: ['health'], sessionToken: 'a'.repeat(64), label: 'probe' }));
      ws.send(JSON.stringify({ type: 'welcome' }));
    }
    // The welcome that follows the grant has been taken in, not just the grant.
    await until("the observer's welcome", () => wire.observerState() === 'observer' && wire.lastMessage()?.type === 'welcome');
    expect(wire.fullAuthority()).toBe(false);
  });

  test('a page the host has detached is not full-authority until the next welcome on the same connection', async () => {
    const { host, wire } = connect(null);
    await until("the full client's welcome", () => wire.fullAuthority());
    for (const ws of host.sockets) ws.send(JSON.stringify({ type: 'host-detached' }));
    await until('the detach', () => !wire.fullAuthority());
    expect(wire.status()).toBe('open');
    expect(wire.observerState()).toBe('none');
    for (const ws of host.sockets) ws.send(JSON.stringify({ type: 'welcome' }));
    await until('the next welcome', () => wire.fullAuthority());
  });

  test('send says whether an open socket took the frame', async () => {
    const warn = spyOn(console, 'warn').mockImplementation(() => {});
    cleanups.push(() => warn.mockRestore());
    const { host, wire } = connect(null);
    expect(wire.send({ type: 'ping' })).toBe(false);
    await until('the connection', () => wire.status() === 'open' && host.sockets.size === 1);
    expect(wire.send({ type: 'ping' })).toBe(true);
    for (const ws of host.sockets) ws.close();
    await until('the drop', () => wire.status() === 'reconnecting');
    expect(wire.send({ type: 'ping' })).toBe(false);
    await until('the reconnect', () => wire.status() === 'open');
    expect(wire.send({ type: 'ping' })).toBe(true);
    wire.close();
    expect(wire.send({ type: 'ping' })).toBe(false);
  });

  test('a page that closes its wire is no longer full-authority, at once', async () => {
    const { wire } = connect(null);
    await until("the full client's welcome", () => wire.fullAuthority());
    wire.close();
    expect(wire.status()).toBe('closed');
    expect(wire.fullAuthority()).toBe(false);
  });

  test('a connection the host refuses (4401) leaves the page with no grant', async () => {
    const { host, wire } = connect({ scopes: ['messages', 'thinking', 'tools', 'health', 'ops'] });
    await until('the observer sign-in', () => wire.observerState() === 'observer');

    for (const ws of host.sockets) ws.close(4401);
    await until('the refusal', () => wire.observerState() === 'denied');
    expect(wire.observer()).toBeNull();
  });

  test("a sign-in that finishes after its connection closed leaves the next connection's state alone", async () => {
    // Bun has no IndexedDB, where the page keeps its device key; this stands in
    // for it.
    const opening: { fail?: () => void } = {};
    const scope = globalThis as { indexedDB?: unknown };
    scope.indexedDB = {
      open() {
        const request: { error?: Error; onerror?: () => void } = {};
        opening.fail = () => { request.error = new Error('no key'); request.onerror?.(); };
        return request;
      },
    };
    const warn = spyOn(console, 'warn').mockImplementation(() => {});
    cleanups.push(() => { delete scope.indexedDB; }, () => warn.mockRestore());

    const { host, wire } = connect(null, 'probe.test');
    await until('the sign-in to begin', () => opening.fail !== undefined);
    expect(wire.observerState()).toBe('authing');

    host.signIn = null;
    for (const ws of host.sockets) ws.close();
    await until("the full client's welcome", () => wire.observerState() === 'none');

    opening.fail!();
    // Promise steps all run before a timer fires.
    await Bun.sleep(10);
    expect(warn).toHaveBeenCalledWith('[observer] device key unavailable:', expect.any(Error));
    expect(wire.observerState()).toBe('none');
  });
});
