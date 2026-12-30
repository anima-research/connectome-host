import { expect, test } from 'bun:test';
import { existsSync, mkdtempSync, readFileSync, readdirSync, realpathSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { connectWhenAccepting } from './ipc-connect.js';

const INDEX = fileURLToPath(new URL('../src/index.ts', import.meta.url));

/** What goes wrong with the frameworks `fails` names by their number, 1 being the boot's: words of `Fails`. */
const EXTENSION = `
import { mkdirSync, readdirSync, renameSync } from 'node:fs';
let made = 0;
export function register(api, { fails }) {
  for (const kind of ['stores-gone', 'stores-empty']) {
    if (fails[made + 1] !== kind) continue;
    for (const id of readdirSync('sessions')) {
      renameSync('sessions/' + id, 'aside-' + id);
      if (kind === 'stores-empty') mkdirSync('sessions/' + id);
    }
  }
  api.registerModule(() => {
    const number = ++made;
    const fault = (fails[number] ?? '').split(' ');
    let stops = 0;
    let store;
    return {
      name: 'goes-back-probe',
      getTools() { return []; },
      async start() {},
      async stop() {
        stops++;
        if (fault.includes('late-stop')) {
          await new Promise((resolve) => setTimeout(resolve, 5_500));
          console.error('late stop ' + number + ' found its store ' + (store.isClosed() ? 'closed' : 'open'));
        }
        if (fault.includes('stop-once') && stops === 1) throw new Error('injected stop failure ' + number);
      },
      async handleToolCall() { return { success: false, error: 'no tools' }; },
      async onProcess() { return {}; },
      setFramework(framework) {
        store = framework.getStore();
        if (fault.includes('index-gone')) renameSync('sessions.json', 'aside.json');
        if (fault.includes('make')) throw new Error('injected make failure ' + number);
        if (fault.includes('start')) framework.start = () => { throw new Error('injected start failure ' + number); };
      },
    };
  });
}
`;

type Event = Record<string, unknown> & { type: string };
type Fault = 'make' | 'start' | 'stop-once' | 'late-stop' | 'stores-gone' | 'stores-empty' | 'index-gone';
type Fails = Record<number, Fault | `${Fault} ${Fault}`>;

function setUp(fails: Fails, modules: Record<string, unknown> = {}) {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'switch-back-')));
  writeFileSync(join(dir, 'probe.mjs'), EXTENSION);
  writeFileSync(join(dir, 'recipe.json'), JSON.stringify({
    name: 'Switch goes back',
    agent: { name: 'agent', provider: 'mock', systemPrompt: 'A mock agent.' },
    modules: { subagents: false, lessons: false, retrieval: false, wake: false, workspace: false, ...modules },
    extensions: { probe: { kind: 'module', path: join(dir, 'probe.mjs'), config: { fails } } },
  }));
  const index = () => JSON.parse(readFileSync(join(dir, 'sessions.json'), 'utf8')) as { activeSessionId: string; sessions: Record<string, { name: string }> };
  const nameOf = (id: string): string => index().sessions[id]!.name;
  const activeId = (): string => index().activeSessionId;
  const active = (): string => nameOf(activeId());
  const spawn = (args: string[], stdin: 'ignore' | 'pipe') => Bun.spawn([process.execPath, INDEX, join(dir, 'recipe.json'), ...args], {
    cwd: dir, env: { ...process.env, DATA_DIR: dir }, stdin, stdout: 'pipe', stderr: 'pipe',
  });
  return { dir, active, activeId, nameOf, spawn };
}

async function until(check: () => boolean, what: string, seen: () => unknown): Promise<void> {
  for (const deadline = performance.now() + 10_000; !check(); await Bun.sleep(20)) {
    if (performance.now() > deadline) throw new Error(`timed out: ${what}; seen: ${JSON.stringify(seen()).slice(-3000)}`);
  }
}

interface Host {
  dir: string;
  printed(): string;
  events: Event[];
  active(): string;
  activeId(): string;
  log(): string;
  write(...messages: object[]): void;
  command(text: string): Promise<{ said: string[]; error: unknown }>;
  text(content: string): void;
  /** The sessions the text was stored in, once per row. */
  stored(content: string): string[];
  /** Waits for the text to be stored and for the quiet after it, and gives how many replies came from then on. */
  replies(content: string): Promise<number>;
}

async function withHost(fails: Fails, body: (host: Host) => Promise<void>, modules?: Record<string, unknown>): Promise<void> {
  const { dir, active, activeId, nameOf, spawn } = setUp(fails, modules);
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
    write({ type: 'subscribe', events: ['*', 'record:appended'] });
    const rows = (content: string): Event[] => events.filter((e) => e.type === 'record:appended' && (e.entry as { sentAs?: string }).sentAs === content);
    let asked = 0;
    await body({
      dir, events, active, activeId, write,
      text: (content) => { write({ type: 'text', content, corrId: content }); },
      stored: (content) => rows(content).map((row) => nameOf(String(row.sessionId))),
      replies: async (content) => {
        const after = (): Event[] => rows(content).length === 0 ? [] : events.slice(events.indexOf(rows(content)[0]!));
        await until(() => after().some((e) => e.type === 'lifecycle' && e.phase === 'idle'), `quiet after ${content}`, () => events);
        return after().filter((e) => e.type === 'inference:speech').length;
      },
      printed: () => printed,
      log: () => readFileSync(join(dir, 'headless.log'), 'utf8'),
      command: async (command) => {
        const corrId = `c${++asked}`;
        write({ type: 'command', command, corrId });
        const done = (): Event | undefined => events.find((e) => e.type === 'command-done' && e.corrId === corrId);
        await until(() => done() !== undefined, command, () => events);
        return { said: events.filter((e) => e.type === 'command-output' && e.corrId === corrId).map((e) => String(e.text)), error: done()!.error };
      },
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
  test(`a switch whose new framework fails to ${step} goes back to the earlier session, answers a text sent meanwhile there once, and can be asked for again`, async () => {
    await withHost({ 2: step }, async (host) => {
      const during = 'sent during the switch';
      host.write({ type: 'command', command: '/session new later', corrId: 'new' }, { type: 'text', content: during, corrId: during });
      await until(() => host.events.some((e) => e.type === 'command-done' && e.corrId === 'new'), 'the switch', () => host.events);
      expect(host.events.find((e) => e.type === 'command-done' && e.corrId === 'new')!.error).toMatch(wentBack(`${step} failure 2`));
      expect(host.active()).toBe('Session 1');
      expect(await host.replies(during)).toBe(1);

      expect((await host.command('/session switch later')).said).toContain('Session switched.');
      expect(host.active()).toBe('later');
      host.text('sent in later');
      expect(await host.replies('sent in later')).toBe(1);
      expect(host.stored('sent in later')).toEqual(['later']);
      expect(host.stored(during)).toEqual(['Session 1']);
    });
  }, 60_000);
}

for (const [first, second] of [['make', 'make'], ['make', 'start'], ['start', 'make'], ['start', 'start']] as const) {
  test(`when the new framework fails to ${first} and the earlier session's to ${second}, the switch says both, and either session can be switched to`, async () => {
    for (const next of ['Session 1', 'later']) {
      await withHost({ 2: first, 3: second }, async (host) => {
        const { error } = await host.command('/session new later');
        expect(error).toMatch(new RegExp(`^injected ${first} failure 2, and going back to session Session 1 \\[[0-9a-f]{8}\\] failed too: ` +
          `injected ${second} failure 3\\. No session is open; /session switch can try again\\.$`));
        expect(host.active()).toBe('Session 1');
        host.text('sent with none open');

        expect(await host.command(`/session switch ${next}`)).toEqual({
          said: [expect.stringContaining(`Switching to session: ${next} [`), 'Session switched.'], error: undefined,
        });
        expect(host.active()).toBe(next);
        expect(await host.replies('sent with none open')).toBe(1);
        expect(host.stored('sent with none open')).toEqual([next]);
        expect((await host.command(`/session switch ${next}`)).said).toEqual([`Already on session "${next}".`]);
      });
    }
  }, 90_000);
}

test('a switch doesn\'t go back while the earlier framework, whose stop failed, still holds its store; the next switch stops it again and opens it', async () => {
  await withHost({ 1: 'stop-once', 2: 'make' }, async (host) => {
    expect((await host.command('/session new later')).error).toMatch(
      /^injected make failure 2, and going back to session Session 1 \[\w+\] failed too: .*locked.*\. No session is open; \/session switch can try again\.$/);
    expect(host.active()).toBe('Session 1');
    expect((await host.command('/session switch Session 1')).said).toContain('Session switched.');
    host.text('sent after it');
    expect(await host.replies('sent after it')).toBe(1);
  });
}, 60_000);

test('a framework that didn\'t start keeps its store open until its stop has finished, however long that takes', async () => {
  await withHost({ 2: 'start late-stop' }, async (host) => {
    expect((await host.command('/session new later')).error).toMatch(wentBack('start failure 2'));
    expect(host.log()).toContain('late stop 2 found its store open');
    expect((await host.command('/session switch later')).said).toContain('Session switched.');
  });
}, 60_000);

for (const [stores, reason] of [['stores-gone', 'its store directory, .*, is gone\\. Put it back before switching'], ['stores-empty', '.*no store opened in it']] as const) {
  test(`a switch doesn't go back to a session whose store goes while the extensions load again (${stores}), and writes nothing in its place`, async () => {
    await withHost({ 2: 'make', 3: stores }, async (host) => {
      const store = join(host.dir, 'sessions', host.activeId());
      const { error } = await host.command('/session new later');
      expect(error).toMatch(new RegExp(`^injected make failure 2, and going back to session .* failed too: ${reason}`));
      expect(existsSync(store) ? readdirSync(store) : null).toEqual(stores === 'stores-gone' ? null : []);
    });
  }, 60_000);
}

test('when the index can\'t name the session that has started, the switch goes back, and the session that runs is the current one and can\'t be deleted', async () => {
  await withHost({ 2: 'index-gone' }, async (host) => {
    const first = host.activeId();
    expect((await host.command('/session new later')).error).toMatch(/^Session "\w+" not found\. The host went back to session Session 1 \[/);
    renameSync(join(host.dir, 'aside.json'), join(host.dir, 'sessions.json'));
    expect((await host.command('/session')).said).toContain(`  ID: ${first}`);
    expect((await host.command(`/session delete ${first} --confirm`)).said).toEqual(['Delete failed: Cannot delete the active session']);
    host.text('sent after it');
    expect(await host.replies('sent after it')).toBe(1);
    expect(host.stored('sent after it')).toEqual(['Session 1']);
    expect((await host.command('/session switch later')).said).toContain('Session switched.');
    expect(host.active()).toBe('later');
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
      const rows = (): unknown[] => frames.filter((f) => f.type === 'message-appended').map((f) => (f.entry as { participant: string }).participant);
      await until(() => rows().length === 2, 'the message and its answer in the page', () => frames);
      expect(rows()).toEqual(['user', 'assistant']);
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
    expect(err).toContain('injected start failure 2');
    expect(err).not.toContain('went back');
    expect(out).not.toContain('> meant for later');
    expect(active()).toBe('Session 1');
  } finally {
    child.kill('SIGKILL');
    await child.exited;
    rmSync(dir, { recursive: true, force: true });
  }
}, 60_000);

test('readline mode goes on after a switch that went back, and ends with exit 1 when no session is open', async () => {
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
    expect(await child.exited).toBe(1);
    expect(active()).toBe('later');
    expect(screen).toContain('No session is open; /session switch can try again.');
  } finally {
    child.kill('SIGKILL');
    await child.exited;
    if (!terminal.closed) terminal.close();
    rmSync(dir, { recursive: true, force: true });
  }
}, 60_000);
