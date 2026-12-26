/**
 * The Web UI composer's Send over the page's own wire, against a host that
 * stops, comes back and only then welcomes the page, or switches sessions.
 */
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { AgentFramework } from '@animalabs/agent-framework';
import { Membrane, MockAdapter } from '@animalabs/membrane';
import { afterEach, beforeEach, describe, expect, spyOn, test } from 'bun:test';
import { WebUiModule, __getSharedServerPortForTests, stopWebUiServer } from '../src/modules/web-ui-module.js';
import { stopForSessionSwitch } from '../src/session-switch-stop.js';
import { operatorFrame, sendFromComposer, unsentNote } from '../web/src/composer-send.js';
import { createWireClient, type WireClient } from '../web/src/wire.js';
import { startObservedHost } from './web-ui-observed-host.js';

(globalThis as { document?: { cookie: string } }).document ??= { cookie: '' };

const cleanups: Array<() => void | Promise<void>> = [];
beforeEach(() => {
  const warn = spyOn(console, 'warn').mockImplementation(() => {});
  cleanups.push(() => warn.mockRestore());
});
afterEach(async () => { while (cleanups.length > 0) await cleanups.pop()!(); });

function composer(wire: WireClient) {
  const state = { draft: '', unsent: null as string | null };
  const send = (): boolean => sendFromComposer(wire, {
    setDraft: (text) => { state.draft = text; },
    setUnsent: (text) => { state.unsent = text; },
  }, state.draft, operatorFrame(state.draft).frame);
  return {
    state, send,
    type(text: string): boolean { state.draft = text; return send(); },
    note: () => unsentNote(wire, state.unsent, state.draft),
  };
}

type HostFrame = { type: 'welcome' | 'host-detached' | 'observer-ack'; [key: string]: unknown };

function startHost(port: number, first: HostFrame[] = [{ type: 'welcome' }]) {
  const frames: unknown[] = [];
  const server = Bun.serve({
    port,
    fetch: (req, srv) => (srv.upgrade(req) ? undefined : new Response('no', { status: 400 })),
    websocket: {
      open(ws) {
        ws.subscribe('pages');
        for (const frame of first) ws.send(JSON.stringify(frame));
      },
      message(_ws, data) { frames.push(JSON.parse(String(data))); },
    },
  });
  cleanups.push(() => server.stop(true));
  return {
    frames, port: server.port!,
    stop: () => server.stop(true),
    say: (type: HostFrame['type']) => server.publish('pages', JSON.stringify({ type })),
  };
}

function openPage(port: number): WireClient {
  const wire = createWireClient({ url: `ws://127.0.0.1:${port}/ws`, initialDelayMs: 10, maxDelayMs: 20 });
  cleanups.push(() => wire.close());
  return wire;
}

async function until(what: string, ok: () => boolean): Promise<void> {
  const end = Date.now() + 3000;
  while (!ok()) {
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
    await Bun.sleep(10);
  }
}

const SENDS = [
  ['a message', 'hello there', { type: 'user-message', content: 'hello there' }],
  ['a command', '/status', { type: 'command', command: '/status' }],
  ['an @child route', '@miner dig here', { type: 'route-to-child', childName: 'miner', content: 'dig here' }],
] as const;

describe("the composer's Send", () => {
  for (const [what, text, frame] of SENDS) {
    test(`${what} goes out once and clears the composer while the host is connected`, async () => {
      const host = startHost(0);
      const wire = openPage(host.port);
      await until('the welcome', () => wire.fullAuthority());
      const page = composer(wire);
      expect(page.type(text)).toBe(true);
      expect(page.state).toEqual({ draft: '', unsent: null });
      expect(page.note()).toBeNull();
      await until('the frame', () => host.frames.length > 0);
      expect(host.frames).toEqual([frame]);
    });

    test(`${what} sent while the host is down stays in the composer, and goes out once when sent again`, async () => {
      const first = startHost(0);
      const wire = openPage(first.port);
      await until('the welcome', () => wire.fullAuthority());
      first.stop();
      await until('the drop', () => wire.status() === 'reconnecting');
      const page = composer(wire);
      expect(page.type(text)).toBe(false);
      expect(page.send()).toBe(false);
      expect(page.state).toEqual({ draft: text, unsent: text });
      expect(page.note()).toContain('send it again');

      const second = startHost(first.port);
      await until('the second welcome', () => wire.fullAuthority());
      await Bun.sleep(20);
      expect(second.frames).toEqual([]);
      expect(page.send()).toBe(true);
      expect(page.state).toEqual({ draft: '', unsent: null });
      await until('the frame', () => second.frames.length > 0);
      await Bun.sleep(20);
      expect(second.frames).toEqual([frame]);
      expect(first.frames).toEqual([]);
    });

    test(`${what} sent on an open socket the host hasn't welcomed yet stays in the composer`, async () => {
      const host = startHost(0, []);
      const wire = openPage(host.port);
      await until('the connection', () => wire.status() === 'open');
      const page = composer(wire);
      expect(page.type(text)).toBe(false);
      expect(page.state).toEqual({ draft: text, unsent: text });

      host.say('welcome');
      await until('the welcome', () => wire.fullAuthority());
      expect(page.send()).toBe(true);
      await until('the frame', () => host.frames.length > 0);
      expect(host.frames).toEqual([frame]);
    });

    test(`${what} sent during a session switch stays in the composer, and goes to the new session once when sent again`, async () => {
      const pushed: unknown[] = [];
      const host = await startObservedHost({ grants: {}, framework: { pushEvent: (event: unknown) => { pushed.push(event); } }, config: { basicAuth: undefined } });
      cleanups.push(() => host.stop());
      const wire = openPage(host.port);
      const errors: unknown[] = [];
      wire.onMessage((msg) => { if (msg.type === 'error') errors.push(msg); });
      await until('the welcome', () => wire.fullAuthority());

      await host.module.stop();
      await until('the detach', () => !wire.fullAuthority());
      expect(wire.status()).toBe('open');
      const page = composer(wire);
      expect(page.type(text)).toBe(false);
      expect(page.state).toEqual({ draft: text, unsent: text });

      host.rebind();
      await until("the new session's welcome", () => wire.fullAuthority());
      expect(pushed).toEqual([]);
      expect(errors).toEqual([]);
      expect(page.send()).toBe(true);
      expect(page.state).toEqual({ draft: '', unsent: null });
      if (frame.type === 'user-message') {
        await until('the message', () => pushed.length > 0);
        await Bun.sleep(20);
        expect(pushed).toEqual([expect.objectContaining({ type: 'external-message', content: text })]);
      }
    });
  }

  test("no page is welcomed while a switch's old framework is still stopping, so a text sent then stays, and goes to the new session once", async () => {
    const dir = mkdtempSync(join(tmpdir(), 'composer-switch-'));
    cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
    cleanups.push(() => stopWebUiServer());
    const open = async (id: string) => {
      const webui = new WebUiModule({ port: 0, host: '127.0.0.1' });
      const framework = await AgentFramework.create({
        storePath: join(dir, id),
        membrane: new Membrane(new MockAdapter()),
        agents: [{ name: 'main', model: 'mock', systemPrompt: 'synthetic only', maxTokens: 64, allowedTools: [] }],
        modules: [webui],
      });
      cleanups.push(() => framework.stop());
      const serve = () => webui.setApp({
        framework, frameworkSessionId: id, recipe: { name: 'recipe', agent: {} },
        sessionManager: { findSession: () => ({ id, name: id, manuallyNamed: true }) },
      } as never);
      return { webui, framework, serve, pushed: spyOn(framework, 'pushEvent').mockImplementation(() => {}) };
    };
    const old = await open('s1');
    old.serve();
    const port = __getSharedServerPortForTests()!;
    const follow = (wire: WireClient) => {
      const types: string[] = [];
      wire.onMessage((msg) => types.push(msg.type));
      return types;
    };
    const before = openPage(port);
    await until('the welcome', () => before.fullAuthority());

    let release!: () => void;
    const held = new Promise<void>((resolve) => { release = resolve; });
    cleanups.push(() => release());
    void (old.framework as unknown as { trackOperatorOperation(label: string, run: () => Promise<void>): Promise<void> })
      .trackOperatorOperation('held', () => held);
    const rewelcome = () => (old.webui as unknown as { refreshAllWelcomes(): void }).refreshAllWelcomes();
    const beforeTypes = follow(before);
    // This welcome is under way as the switch begins.
    rewelcome();
    let stopped = false;
    const stopping = stopForSessionSwitch(old.framework, 's2').then(() => { stopped = true; });
    const during = openPage(port);
    const duringTypes = follow(during);
    await until('the second page', () => during.status() === 'open');
    rewelcome();
    // The answer to a malformed frame comes after any welcome begun before it.
    for (const wire of [before, during]) wire.send({ type: 'fence' } as never);
    await until('both answers', () => beforeTypes.includes('error') && duringTypes.includes('error'));
    expect(stopped).toBe(false);
    expect(beforeTypes).toEqual(['host-detached', 'error']);
    expect(duringTypes).toEqual(['error']);
    const page = composer(during);
    expect(page.type('hello there')).toBe(false);
    expect(page.state).toEqual({ draft: 'hello there', unsent: 'hello there' });

    release();
    await stopping;
    const next = await open('s2');
    next.serve();
    await until("the new session's welcome", () => before.fullAuthority() && during.fullAuthority());
    expect(page.send()).toBe(true);
    await until('the message', () => next.pushed.mock.calls.length > 0);
    await Bun.sleep(20);
    expect(next.pushed.mock.calls.map(([event]) => event)).toEqual([expect.objectContaining({ type: 'external-message', content: 'hello there' })]);
    expect(old.pushed).not.toHaveBeenCalled();
  }, 20_000);

  test("an observer's text stays, isn't sent, and its note doesn't ask to send it again, connected or not", async () => {
    const host = startHost(0, [{ type: 'observer-ack', scopes: ['messages'], sessionToken: 'a'.repeat(64), label: 'probe' }, { type: 'welcome' }]);
    const wire = openPage(host.port);
    await until('the grant', () => wire.observerState() === 'observer' && wire.lastMessage()?.type === 'welcome');
    const page = composer(wire);
    expect(page.type('hello there')).toBe(false);
    expect(page.state.draft).toBe('hello there');
    expect(page.note()).toContain('read-only');
    expect(page.note()).not.toContain('again');
    host.stop();
    await until('the drop', () => wire.status() === 'reconnecting');
    expect(page.send()).toBe(false);
    expect(page.note()).toContain('read-only');
    expect(page.note()).not.toContain('again');
    expect(host.frames).toEqual([]);
  });

  test('the note goes once the unsent text is edited', async () => {
    const wire = openPage(startHost(0, []).port);
    const page = composer(wire);
    page.type('hello');
    expect(page.note()).not.toBeNull();
    page.state.draft = 'hello ';
    expect(page.note()).not.toBeNull();
    page.state.draft = 'hello you';
    expect(page.note()).toBeNull();
  });
});

test("the host's own chat shows a message and a route as rows, and a command as none", () => {
  expect(operatorFrame('hello')).toEqual({ frame: { type: 'user-message', content: 'hello' }, row: 'hello' });
  expect(operatorFrame('/status')).toEqual({ frame: { type: 'command', command: '/status' }, row: null });
  expect(operatorFrame('@miner: dig\nhere')).toEqual({ frame: { type: 'route-to-child', childName: 'miner', content: 'dig\nhere' }, row: '→ @miner: dig\nhere' });
  for (const text of ['@miner', '@@miner dig', '@ dig']) expect(operatorFrame(text)).toEqual({ frame: { type: 'user-message', content: text }, row: text });
});
