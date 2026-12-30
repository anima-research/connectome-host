import { expect, test } from 'bun:test';
import { mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { connectWhenAccepting } from './ipc-connect.js';

const INDEX = fileURLToPath(new URL('../src/index.ts', import.meta.url));

/** Fails the making, the start or the stop of the frameworks `fails` names by their number: 1 is the boot's. */
const EXTENSION = `
let made = 0;
export function register(api, { fails }) {
  api.registerModule(() => {
    const number = ++made;
    const failure = fails[number];
    return {
      name: 'goes-back-probe',
      getTools() { return []; },
      async start() {},
      async stop() { if (failure === 'stop') throw new Error('injected stop failure ' + number); },
      async handleToolCall() { return { success: false, error: 'no tools' }; },
      async onProcess() { return {}; },
      setFramework(framework) {
        if (failure === 'make') throw new Error('injected make failure ' + number);
        if (failure === 'start') framework.start = () => { throw new Error('injected start failure ' + number); };
      },
    };
  });
}
`;

type Event = Record<string, unknown> & { type: string };
type Fails = Record<number, 'make' | 'start' | 'stop'>;

function setUp(fails: Fails, modules: Record<string, unknown> = {}) {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'switch-back-')));
  writeFileSync(join(dir, 'probe.mjs'), EXTENSION);
  writeFileSync(join(dir, 'recipe.json'), JSON.stringify({
    name: 'Switch goes back',
    agent: { name: 'agent', provider: 'mock', systemPrompt: 'A mock agent.' },
    modules: { subagents: false, lessons: false, retrieval: false, wake: false, workspace: false, ...modules },
    extensions: { probe: { kind: 'module', path: join(dir, 'probe.mjs'), config: { fails } } },
  }));
  const active = (): string => {
    const index = JSON.parse(readFileSync(join(dir, 'sessions.json'), 'utf8')) as { activeSessionId: string; sessions: Record<string, { name: string }> };
    return index.sessions[index.activeSessionId]!.name;
  };
  const spawn = (args: string[], stdin: 'ignore' | 'pipe') => Bun.spawn([process.execPath, INDEX, join(dir, 'recipe.json'), ...args], {
    cwd: dir, env: { ...process.env, DATA_DIR: dir }, stdin, stdout: 'pipe', stderr: 'pipe',
  });
  return { dir, active, spawn };
}

async function until(check: () => boolean, what: string, seen: () => unknown): Promise<void> {
  for (const deadline = performance.now() + 10_000; !check(); await Bun.sleep(20)) {
    if (performance.now() > deadline) throw new Error(`timed out: ${what}; seen: ${JSON.stringify(seen()).slice(-3000)}`);
  }
}

interface Host {
  printed(): string;
  events: Event[];
  active(): string;
  log(): string;
  write(...messages: object[]): void;
  command(text: string): Promise<{ said: string[]; error: unknown }>;
  /** How many times a framework took the text up and then finished a turn. */
  answers(text: string): number;
  answered(text: string): Promise<void>;
}

async function withHost(fails: Fails, body: (host: Host) => Promise<void>, modules?: Record<string, unknown>): Promise<void> {
  const { dir, active, spawn } = setUp(fails, modules);
  const child = spawn(['--headless'], 'ignore');
  let printed = '';
  void (async () => { for await (const chunk of child.stdout) printed += new TextDecoder().decode(chunk); })();
  try {
    const socket = await connectWhenAccepting(join(dir, 'ipc.sock'), { timeoutMs: 15_000 });
    const events: Event[] = [];
    let buffer = '';
    socket.setEncoding('utf8');
    socket.on('data', (chunk: string) => {
      buffer += chunk;
      for (let at = buffer.indexOf('\n'); at >= 0; at = buffer.indexOf('\n')) {
        events.push(JSON.parse(buffer.slice(0, at)) as Event);
        buffer = buffer.slice(at + 1);
      }
    });
    const write = (...messages: object[]): void => { socket.write(messages.map((m) => `${JSON.stringify(m)}\n`).join('')); };
    const answers = (text: string): number =>
      events.filter((e, at) => e.type === 'process:completed' && (e.processEvent as { content?: unknown }).content === text &&
        events.slice(at).some((later) => later.type === 'inference:completed')).length;
    let asked = 0;
    await body({
      events, active, write, answers,
      printed: () => printed,
      log: () => readFileSync(join(dir, 'headless.log'), 'utf8'),
      command: async (command) => {
        const corrId = `c${++asked}`;
        write({ type: 'command', command, corrId });
        const done = (): Event | undefined => events.find((e) => e.type === 'command-done' && e.corrId === corrId);
        await until(() => done() !== undefined, command, () => events);
        return { said: events.filter((e) => e.type === 'command-output' && e.corrId === corrId).map((e) => String(e.text)), error: done()!.error };
      },
      answered: (text) => until(() => answers(text) > 0, `an answer to ${text}`, () => events),
    });
    socket.destroy();
  } finally {
    child.kill('SIGKILL');
    await child.exited;
    rmSync(dir, { recursive: true, force: true });
  }
}

const wentBack = (failure: string): RegExp => new RegExp(`^injected ${failure}\\. The host went back to session Session 1 \\[[0-9a-f]{8}\\]\\.$`);

for (const step of ['make', 'start'] as const) {
  test(`a switch whose new framework fails to ${step} goes back to the earlier session, answers a text sent meanwhile once, and can be asked for again`, async () => {
    await withHost({ 2: step }, async (host) => {
      host.write({ type: 'command', command: '/session new later', corrId: 'new' }, { type: 'text', content: 'sent during the switch' });
      await until(() => host.events.some((e) => e.type === 'command-done' && e.corrId === 'new'), 'the switch', () => host.events);
      expect(host.events.find((e) => e.type === 'command-done' && e.corrId === 'new')!.error).toMatch(wentBack(`${step} failure 2`));
      expect(host.active()).toBe('Session 1');
      await host.answered('sent during the switch');

      host.write({ type: 'text', content: 'sent after it' });
      await host.answered('sent after it');
      expect(host.answers('sent during the switch')).toBe(1);

      expect((await host.command('/session switch later')).said).toContain('Session switched.');
      expect(host.active()).toBe('later');
      host.write({ type: 'text', content: 'sent in later' });
      await host.answered('sent in later');
      expect(host.answers('sent during the switch')).toBe(1);
    });
  }, 60_000);
}

for (const [first, second] of [['make', 'make'], ['make', 'start'], ['start', 'make'], ['start', 'start']] as const) {
  test(`when the new framework fails to ${first} and the earlier session's to ${second}, the switch says both, and either session can be switched to`, async () => {
    for (const next of ['Session 1', 'later']) {
      await withHost({ 2: first, 3: second }, async (host) => {
        const { error } = await host.command('/session new later');
        expect(error).toMatch(new RegExp(`^injected ${first} failure 2, and opening session Session 1 \\[[0-9a-f]{8}\\] again failed too: ` +
          `injected ${second} failure 3\\. No session is open: switch to either one, or restart the host\\.$`));
        expect(host.active()).toBe('Session 1');
        host.write({ type: 'text', content: 'sent with none open' });

        expect(await host.command(`/session switch ${next}`)).toEqual({
          said: [expect.stringContaining(`Switching to session: ${next} [`), 'Session switched.'], error: undefined,
        });
        expect(host.active()).toBe(next);
        await host.answered('sent with none open');
        expect(host.answers('sent with none open')).toBe(1);
        expect((await host.command(`/session switch ${next}`)).said).toEqual([`Already on session "${next}".`]);
      });
    }
  }, 90_000);
}

test('a switch goes back though the earlier framework\'s stop had failed, which leaves its store open', async () => {
  await withHost({ 1: 'stop', 2: 'make' }, async (host) => {
    expect((await host.command('/session new later')).error).toMatch(wentBack('make failure 2'));
    expect(host.log()).toContain('injected stop failure 1');
    host.write({ type: 'text', content: 'sent after it' });
    await host.answered('sent after it');
  });
}, 60_000);

test('the Web UI follows the session a failed switch went back to', async () => {
  await withHost({ 2: 'start' }, async (host) => {
    expect((await host.command('/session new later')).error).toMatch(wentBack('start failure 2'));
    const url = /\[webui\] listening on http:\/\/([^/\s]+)/.exec(host.printed())![1]!;
    const ws = new WebSocket(`ws://${url}/ws`, { headers: { origin: `http://${url}` } } as unknown as string[]);
    const frames: Event[] = [];
    ws.onmessage = ({ data }) => { frames.push(JSON.parse(String(data)) as Event); };
    try {
      await until(() => frames.some((f) => f.type === 'welcome'), 'the welcome', () => frames);
      ws.send(JSON.stringify({ type: 'user-message', content: 'typed in the page' }));
      await host.answered('typed in the page');
    } finally {
      ws.close();
    }
  }, { webui: { port: 0, host: '127.0.0.1' } });
}, 60_000);

test('a batch whose switch fails runs no later line, exits 1, and leaves the earlier session active', async () => {
  const { dir, active, spawn } = setUp({ 2: 'start' });
  const child = spawn(['--no-tui'], 'pipe');
  try {
    child.stdin!.write('/session new later\nmeant for later\n');
    await child.stdin!.end();
    const [out, err] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text()]);
    expect(await child.exited).toBe(1);
    expect(err).toContain('injected start failure 2. The host went back to session Session 1');
    expect(out).not.toContain('> meant for later');
    expect(active()).toBe('Session 1');
  } finally {
    child.kill('SIGKILL');
    await child.exited;
    rmSync(dir, { recursive: true, force: true });
  }
}, 60_000);

test('in readline mode a failed switch is said on the terminal, and the host goes on, also with no session open', async () => {
  const { dir, active } = setUp({ 2: 'make', 5: 'make', 6: 'start' }, { lessons: true });
  let screen = '';
  const decoder = new TextDecoder();
  const terminal = new Bun.Terminal({ cols: 200, rows: 50, data: (_t, data) => { screen += decoder.decode(data, { stream: true }); } });
  const child = Bun.spawn([process.execPath, INDEX, join(dir, 'recipe.json'), '--no-tui'], {
    cwd: dir, env: { ...process.env, DATA_DIR: dir, TERM: 'xterm-256color' }, terminal,
  });
  try {
    await until(() => screen.includes('Type /help for commands'), 'the prompt', () => screen);
    terminal.write('/session new later\r');
    await until(() => screen.includes('Session switch failed: injected make failure 2. The host went back to session Session 1'), 'the failure', () => screen);
    expect(active()).toBe('Session 1');
    terminal.write('/session switch later\r');
    await until(() => screen.includes('Session switched.'), 'the second switch', () => screen);
    expect(active()).toBe('later');

    terminal.write('/session switch Session 1\r');
    await until(() => screen.includes('No session is open: switch to either one, or restart the host.'), 'both failures', () => screen);
    for (const [at, line] of ['a text', '/status'].entries()) {
      terminal.write(`${line}\r`);
      await until(() => screen.split('No session is open, so that did nothing').length === at + 2, `the answer to ${line}`, () => screen);
    }
    terminal.write('/session switch later\r');
    await until(() => screen.split('Session switched.').length === 3, 'the switch from no session', () => screen);
    expect(active()).toBe('later');
    terminal.write('/quit\r');
    expect(await child.exited).toBe(0);
  } finally {
    child.kill('SIGKILL');
    await child.exited;
    if (!terminal.closed) terminal.close();
    rmSync(dir, { recursive: true, force: true });
  }
}, 60_000);
