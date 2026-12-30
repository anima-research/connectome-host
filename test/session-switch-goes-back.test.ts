import { expect, test } from 'bun:test';
import { existsSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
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
  api.registerModule(() => {
    const number = ++made;
    const fault = (fails[number] ?? '').split(' ');
    let stops = 0;
    return {
      name: 'goes-back-probe',
      getTools() { return []; },
      async start() {},
      async stop() {
        stops++;
        if (fault.includes('slow-stop')) await new Promise((resolve) => setTimeout(resolve, 1_500));
        if (fault.includes('stop') || (fault.includes('stop-once') && stops === 1)) throw new Error('injected stop failure ' + number);
        if (fault.includes('hang')) await new Promise(() => { setInterval(() => {}, 1_000); });
      },
      async handleToolCall() { return { success: false, error: 'no tools' }; },
      async onProcess() { return {}; },
      setFramework(framework) {
        for (const kind of ['stores-gone', 'stores-empty']) {
          if (!fault.includes(kind)) continue;
          for (const id of readdirSync('sessions')) {
            renameSync('sessions/' + id, 'aside-' + id);
            if (kind === 'stores-empty') mkdirSync('sessions/' + id);
          }
        }
        if (fault.includes('make')) throw new Error('injected make failure ' + number);
        if (fault.includes('start')) framework.start = () => { throw new Error('injected start failure ' + number); };
      },
    };
  });
}
`;

type Event = Record<string, unknown> & { type: string };
type Fault = 'make' | 'start' | 'stop' | 'stop-once' | 'slow-stop' | 'hang' | 'stores-gone' | 'stores-empty';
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
  const active = (): string => {
    const index = JSON.parse(readFileSync(join(dir, 'sessions.json'), 'utf8')) as { activeSessionId: string; sessions: Record<string, { name: string }> };
    return index.sessions[index.activeSessionId]!.name;
  };
  const spawn = (args: string[], stdin: 'ignore' | 'pipe') => Bun.spawn([process.execPath, INDEX, join(dir, 'recipe.json'), ...args], {
    cwd: dir, env: { ...process.env, DATA_DIR: dir }, stdin, stdout: 'pipe', stderr: 'pipe',
  });
  const nameOf = (id: string): string =>
    (JSON.parse(readFileSync(join(dir, 'sessions.json'), 'utf8')) as { sessions: Record<string, { name: string }> }).sessions[id]!.name;
  return { dir, active, nameOf, spawn };
}

async function until(check: () => boolean, what: string, seen: () => unknown): Promise<void> {
  for (const deadline = performance.now() + 10_000; !check(); await Bun.sleep(20)) {
    if (performance.now() > deadline) throw new Error(`timed out: ${what}; seen: ${JSON.stringify(seen()).slice(-3000)}`);
  }
}

interface Host {
  dir: string;
  /** Ends the host with SIGTERM, and gives its exit code. */
  end(): Promise<number>;
  printed(): string;
  events: Event[];
  active(): string;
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
  const { dir, active, nameOf, spawn } = setUp(fails, modules);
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
      dir, events, active, write,
      end: () => { child.kill('SIGTERM'); return child.exited; },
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
          `injected ${second} failure 3\\. No session is open: try /session switch, or restart the host\\.$`));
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

test('a switch goes back once a second stop of the earlier framework, whose first had failed, has closed its store', async () => {
  await withHost({ 1: 'stop-once', 2: 'make' }, async (host) => {
    expect((await host.command('/session new later')).error).toMatch(wentBack('make failure 2'));
    expect(host.log()).toContain('injected stop failure 1');
    host.text('sent after it');
    expect(await host.replies('sent after it')).toBe(1);
  });
}, 60_000);

test('a switch doesn\'t go back while the earlier framework can\'t be stopped, since that one may still use the store', async () => {
  await Promise.all(([['stop', 'injected stop failure 1'], ['stop-once hang', 'Shutdown timed out after 5000 ms']] as const).map(([stop, reason]) =>
    withHost({ 1: stop, 2: 'make' }, async (host) => {
      const { error } = await host.command('/session new later');
      expect(error).toMatch(/^injected make failure 2, and going back to session Session 1 \[\w+\] failed too: .*\. No session is open/);
      expect(error).toContain(`failed too: ${reason}`);
      expect(host.active()).toBe('Session 1');
    })));
}, 60_000);

for (const [stores, reason] of [['stores-gone', 'its store directory, .*, is gone'], ['stores-empty', '.*no store opened in it']] as const) {
  test(`a switch doesn't go back to a session whose store is no longer there (${stores}), and writes nothing in its place`, async () => {
    await withHost({ 2: `${stores} make` }, async (host) => {
      expect((await host.command('/session new later')).error).toMatch(new RegExp(`^injected make failure 2, and going back to session .* failed too: ${reason}`));
      const { activeSessionId } = JSON.parse(readFileSync(join(host.dir, 'sessions.json'), 'utf8')) as { activeSessionId: string };
      const store = join(host.dir, 'sessions', activeSessionId);
      expect(existsSync(store) ? readdirSync(store) : null).toEqual(stores === 'stores-gone' ? null : []);
    });
  }, 60_000);
}

test('a framework whose cleanup ran out of time isn\'t stopped again: the next switch goes on, and a stop of the host ends with exit 1', async () => {
  await Promise.all([
    withHost({ 2: 'make', 3: 'start hang' }, async (host) => {
      expect((await host.command('/session new later')).error).toMatch(/failed too: injected start failure 3\. No session is open/);
      expect((await host.command('/session switch later')).said).toContain('Session switched.');
    }),
    withHost({ 2: 'make', 3: 'start hang' }, async (host) => {
      await host.command('/session new later');
      expect(await host.end()).toBe(1);
    }),
  ]);
}, 60_000);

test('a client that gave its /session command no corrId, as a fleet parent\'s agent gives none, hears how the switch failed', async () => {
  await withHost({ 2: 'make' }, async (host) => {
    host.write({ type: 'command', command: '/session new later', from: 'fleet' });
    const failed = (): string[] => host.events.filter((e) => e.type === 'command-output' && String(e.text).startsWith('Session switch failed: ')).map((e) => String(e.text));
    await until(() => failed().length > 0, 'the failure', () => host.events);
    expect(failed()).toEqual([expect.stringMatching(/^Session switch failed: injected make failure 2\. The host went back to session Session 1 /)]);
    expect((await host.command('/session new later')).said).toContain('Session switched.');
    expect(failed()).toHaveLength(1);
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

test('readline mode goes on after a switch that went back, refuses a text while one is under way, and ends with exit 1 when no session is open', async () => {
  const { dir, active } = setUp({ 1: 'slow-stop', 2: 'make', 5: 'make', 6: 'start' }, { lessons: true });
  let screen = '';
  const decoder = new TextDecoder();
  const terminal = new Bun.Terminal({ cols: 200, rows: 50, data: (_t, data) => { screen += decoder.decode(data, { stream: true }); } });
  const child = Bun.spawn([process.execPath, INDEX, join(dir, 'recipe.json'), '--no-tui'], {
    cwd: dir, env: { ...process.env, DATA_DIR: dir, TERM: 'xterm-256color' }, terminal,
  });
  try {
    await until(() => screen.includes('Type /help for commands'), 'the prompt', () => screen);
    terminal.write('/session new later\r');
    await until(() => screen.includes('Switching to new session'), 'the switch to start', () => screen);
    for (const [at, line] of ['a text', 'I quit'].entries()) {
      terminal.write(`${line}\r`);
      await until(() => screen.split('so your message was not sent').length === at + 2, `the refusal of ${line}`, () => screen);
    }
    await until(() => screen.includes('Session switch failed: injected make failure 2. The host went back to session Session 1'), 'the failure', () => screen);
    expect(active()).toBe('Session 1');
    terminal.write('/session switch later\r');
    await until(() => screen.includes('Session switched.'), 'the second switch', () => screen);
    expect(active()).toBe('later');

    terminal.write('/session switch Session 1\r');
    expect(await child.exited).toBe(1);
    expect(active()).toBe('later');
    expect(screen).toContain('No session is open: try /session switch, or restart the host.');
  } finally {
    child.kill('SIGKILL');
    await child.exited;
    if (!terminal.closed) terminal.close();
    rmSync(dir, { recursive: true, force: true });
  }
}, 60_000);
