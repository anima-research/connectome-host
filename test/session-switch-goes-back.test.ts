import { expect, test } from 'bun:test';
import { chmodSync, existsSync, mkdtempSync, readFileSync, readdirSync, realpathSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { connectWhenAccepting } from './ipc-connect.js';

const INDEX = fileURLToPath(new URL('../src/index.ts', import.meta.url));

/** What goes wrong with the frameworks `fails` names by their number, 1 being the boot's: words of `Fault`. The index
 *  goes or turns read-only while the framework is made: after the check before the switch, and before the start.
 *  A `kept` framework stays referenced for good, as by an extension's timer; the others can be collected, which each
 *  load of the extension asks for. */
const EXTENSION = `
import { chmodSync, mkdirSync, readdirSync, renameSync } from 'node:fs';
let made = 0;
const kept = [];
export function register(api, { fails }) {
  Bun.gc(true);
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
        if (fault.includes('kept')) kept.push(framework);
        if (fault.includes('index-gone')) renameSync('sessions.json', 'aside.json');
        if (fault.includes('index-readonly')) chmodSync('sessions.json', 0o444);
        if (fault.includes('make')) throw new Error('injected make failure ' + number);
        if (fault.includes('start')) framework.start = () => { throw new Error('injected start failure ' + number); };
      },
    };
  });
}
`;

type Event = Record<string, unknown> & { type: string };
type Fault = 'make' | 'start' | 'stop-once' | 'late-stop' | 'stores-gone' | 'stores-empty' | 'index-gone' | 'index-readonly' | 'kept';
type Fails = Record<number, Fault | `${Fault} ${Fault}` | `${Fault} ${Fault} ${Fault}`>;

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

const unwritable = test.skipIf(process.getuid?.() === 0);
const WARNING = /^Warning: session later \[[0-9a-f]{8}\] is open, but that choice wasn't saved \(the host logged why\)\. A restart would open the earlier session, Session 1 \[[0-9a-f]{8}\]\.$/;

unwritable('a switch is refused while the index can\'t be written, and the session that runs goes on', async () => {
  await withHost({}, async (host) => {
    expect((await host.command('/session new later')).error).toBeUndefined();
    await host.command('/checkpoint kept');
    const before = readFileSync(join(host.dir, 'sessions.json'), 'utf8');
    chmodSync(join(host.dir, 'sessions.json'), 0o444);
    expect((await host.command('/session switch Session 1')).error).toMatch(/^the session index can't be written, so the switch isn't started: EACCES/);
    expect((await host.command('/session new third')).error).toMatch(/^the session index can't be written, so the switch isn't started: EACCES/);
    expect(readFileSync(join(host.dir, 'sessions.json'), 'utf8')).toBe(before);
    expect((await host.command('/session switch later')).said).toEqual(['Already on session "later".']);
    expect((await host.command('/checkpoint')).said.join()).toContain('kept');
    host.text('sent after it');
    expect(await host.replies('sent after it')).toBe(1);
    expect(host.stored('sent after it')).toEqual(['later']);
    expect(host.log()).not.toContain('went back');
  });
}, 60_000);

unwritable('a session that has started stays open when the index can\'t name it: it is the active one here, its texts are answered once, and the switch warns', async () => {
  await withHost({ 2: 'index-readonly' }, async (host) => {
    const first = host.activeId();
    const during = 'sent during the switch';
    host.write({ type: 'command', command: '/session new later', corrId: 'new' }, { type: 'text', content: during, corrId: during });
    expect(await host.replies(during)).toBe(1);
    expect(host.stored(during)).toEqual(['later']);
    const of = (type: string) => host.events.filter((e) => e.type === type && e.corrId === 'new');
    expect(of('command-output').map((e) => e.text)).toEqual([expect.stringMatching(/^Switching/), 'Session switched.', expect.stringMatching(WARNING)]);
    expect(of('command-done')[0]!.error).toBeUndefined();
    expect(host.active()).toBe('Session 1');
    expect(host.log()).toMatch(/Warning: session later .* The reason: EACCES/);

    const later = (await host.command('/session')).said.find((line) => line.startsWith('  ID: '))!.slice(6);
    expect(later).not.toBe(first);
    expect((await host.command('/session')).said.at(-1)!.trim()).toMatch(WARNING);
    expect((await host.command('/session switch later')).said).toEqual(['Already on session "later".']);
    expect((await host.command(`/session delete ${later} --confirm`)).said).toEqual(['Delete failed: Cannot delete the active session']);
    // The next start would open it, so it goes only once the index names the other.
    expect((await host.command(`/session delete ${first} --confirm`)).said).toEqual([expect.stringMatching(/^Delete failed: EACCES/)]);
    expect(existsSync(join(host.dir, 'sessions', first))).toBe(true);

    chmodSync(join(host.dir, 'sessions.json'), 0o644);
    expect((await host.command(`/session delete ${first} --confirm`)).said).toEqual([expect.stringMatching(/^Deleted session/)]);
    expect(host.active()).toBe('later');
    expect((await host.command('/session')).said.join()).not.toContain('Warning');
  });
}, 60_000);

test('a session that has started stays open when the index is gone, and is the active one once the index is back', async () => {
  await withHost({ 2: 'index-gone' }, async (host) => {
    const { said, error } = await host.command('/session new later');
    expect(error).toBeUndefined();
    expect(said.at(-1)).toEndWith("A restart wouldn't open this session.");
    expect((await host.command('/session')).said).toContain('  Name: later');
    renameSync(join(host.dir, 'aside.json'), join(host.dir, 'sessions.json'));
    expect((await host.command('/session switch later')).said).toEqual(['Already on session "later".']);
    expect((await host.command('/session switch Session 1')).said).toContain('Session switched.');
    expect(host.active()).toBe('Session 1');
  });
}, 60_000);

unwritable('with no session open, a switch goes on without a writable index, and warns only when the index names another session', async () => {
  for (const next of ['Session 1', 'later']) {
    await withHost({ 2: 'make', 3: 'make index-readonly' }, async (host) => {
      expect((await host.command('/session new later')).error).toContain('No session is open');
      expect((await host.command(`/session switch ${next}`)).said.slice(1)).toEqual(
        next === 'later' ? ['Session switched.', expect.stringMatching(WARNING)] : ['Session switched.']);
      expect((await host.command(`/session switch ${next}`)).said).toEqual([`Already on session "${next}".`]);
      host.text('sent after it');
      expect(await host.replies('sent after it')).toBe(1);
      expect(host.stored('sent after it')).toEqual([next]);
    });
  }
}, 90_000);

interface BatchPage {
  dir: string;
  active(): string;
  frames: Event[];
  send(message: object): void;
  command(text: string): void;
  said(corrId: string): string[];
  /** Gives the batch its lines and ends its input; resolves once it has stopped its framework, with what it printed
   *  and its exit code, or 'up' when the stop succeeded and its Web UI keeps it running. */
  finish(lines: string): Promise<{ out: string; end: number | 'up' }>;
}

/** A batch host whose input is held open, with a Web UI page connected. */
async function withBatchPage(fails: Fails, body: (page: BatchPage) => Promise<void>): Promise<void> {
  const { dir, active, spawn } = setUp(fails, { webui: { port: 0, host: '127.0.0.1' } });
  const child = spawn(['--no-tui'], 'pipe');
  let out = '';
  const read = Promise.all([child.stdout, child.stderr].map(async (stream) => {
    for await (const chunk of stream) out += new TextDecoder().decode(chunk);
  }));
  try {
    const listening = (): string | undefined => /\[webui\] listening on http:\/\/([^/\s]+)/.exec(out)?.[1];
    await until(() => listening() !== undefined, 'the web UI', () => out);
    const ws = new WebSocket(`ws://${listening()}/ws`, { headers: { origin: `http://${listening()}` } } as unknown as string[]);
    const frames: Event[] = [];
    ws.onmessage = ({ data }) => { frames.push(JSON.parse(String(data)) as Event); };
    const send = (message: object): void => { ws.send(JSON.stringify(message)); };
    await until(() => frames.some((f) => f.type === 'welcome'), 'the welcome', () => frames);
    await body({
      dir, active, frames, send,
      command: (text) => { send({ type: 'command', command: text, corrId: text }); },
      said: (corrId) => frames.filter((f) => f.type === 'command-result' && f.corrId === corrId)
        .flatMap((f) => (f.lines as { text: string }[]).map((l) => l.text)),
      finish: async (lines) => {
        child.stdin!.write(lines);
        await child.stdin!.end();
        const up = (): boolean => out.includes('[batch] webui stays up');
        await until(() => child.exitCode !== null || up(), 'the end of the batch', () => out);
        if (!up()) await read;
        return { out, end: child.exitCode ?? 'up' };
      },
    });
    ws.close();
  } finally {
    child.kill('SIGKILL');
    await child.exited;
    rmSync(dir, { recursive: true, force: true });
  }
}

unwritable('on a batch host, a Web UI page is warned after the welcome of a session the index can\'t name, and that session answers it', async () => {
  await withBatchPage({ 2: 'index-readonly' }, async ({ active, frames, send, command, said }) => {
    command('/session new later');
    await until(() => said('/session new later').length === 2, 'the warning', () => frames);
    expect(said('/session new later')[1]).toMatch(WARNING);
    const welcome = frames.findLast((f) => f.type === 'welcome')!;
    expect(welcome.session).toMatchObject({ name: 'later' });
    expect(frames.indexOf(welcome)).toBeLessThan(frames.findIndex((f) => JSON.stringify(f).includes('Warning: ')));

    command('/session delete later --confirm');
    await until(() => said('/session delete later --confirm').length === 1, 'the refusal', () => frames);
    expect(said('/session delete later --confirm')).toEqual(['Delete failed: Cannot delete the active session']);
    send({ type: 'user-message', content: 'typed in the page' });
    await until(() => frames.filter((f) => f.type === 'message-appended').length === 2, 'the message and its answer', () => frames);
    command('/session switch Session 1');
    await until(() => frames.some((f) => f.type === 'error'), 'the refused switch', () => frames);
    expect(frames.find((f) => f.type === 'error')!.message).toStartWith("the session index can't be written");
    expect(active()).toBe('Session 1');
  });
}, 60_000);

const STILL_OPEN = 'Delete failed: Cannot delete a session whose store this host still has open; try again after a restart';

for (const [fault, ends] of [['start', 'up'], ['start stop-once', 1]] as const) {
  test(`a batch doesn't delete the session that a failed switch from the Web UI left its framework on (${fault})`, async () => {
    await withBatchPage({ 2: fault }, async ({ dir, frames, command, finish }) => {
      command('/session new later');
      const failed = (): Event | undefined => frames.find((f) => f.type === 'error' && f.corrId === '/session new later');
      await until(() => failed() !== undefined, 'the failed switch', () => frames);
      expect(failed()!.message).toBe('session switch failed: injected start failure 2');
      const { out, end } = await finish('/session rm later --confirm\n');
      expect(end).toBe(ends);
      expect(out.includes('injected stop failure 2')).toBe(ends === 1);
      expect(out).toContain(STILL_OPEN);
      expect(out).not.toContain('Final sync error');
      expect(readdirSync(join(dir, 'sessions'))).toHaveLength(2);
    });
  }, 60_000);
}

test('a session whose framework didn\'t stop can\'t be deleted while something holds its open store, whether the switch from it or to it left it so', async () => {
  for (const [fails, held] of [[{ 1: 'stop-once kept' }, 'Session 1'], [{ 2: 'start stop-once kept' }, 'later']] as const) {
    await withHost(fails, async (host) => {
      await host.command('/session new later');
      expect(host.active()).not.toBe(held);
      for (const next of ['third', 'fourth']) expect((await host.command(`/session new ${next}`)).error).toBeUndefined();
      expect((await host.command(`/session delete ${held} --confirm`)).said).toEqual([STILL_OPEN]);
      expect(readdirSync(join(host.dir, 'sessions'))).toHaveLength(4);
    });
  }
}, 60_000);

for (const [which, fault, failure] of [['a switch left', 'stop-once', null], ['didn\'t start', 'start stop-once', 'start failure 2']] as const) {
  test(`the host doesn't itself keep the store of a framework that ${which} and that didn't stop: once nothing else holds it, its session opens and can be deleted`, async () => {
    await withHost({ 2: fault }, async (host) => {
      const { error } = await host.command('/session new later');
      if (failure === null) expect(error).toBeUndefined();
      else expect(error).toMatch(wentBack(failure));
      expect((await host.command('/session new other')).error).toBeUndefined();
      let opened: string[] = [];
      for (let turn = 0; turn < 10 && !opened.includes('Session switched.'); turn++) {
        await host.command(`/session switch ${turn % 2 === 0 ? 'Session 1' : 'other'}`);
        opened = (await host.command('/session switch later')).said;
      }
      expect(opened).toContain('Session switched.');
      expect((await host.command('/session switch other')).said).toContain('Session switched.');
      expect((await host.command('/session delete later --confirm')).said).toEqual([expect.stringMatching(/^Deleted session/)]);
    });
  }, 60_000);
}

unwritable('a batch goes on in a session the index can\'t name, and ends with exit 1 at a switch it refuses', async () => {
  const { dir, active, spawn } = setUp({ 2: 'index-readonly' });
  const child = spawn(['--no-tui'], 'pipe');
  try {
    child.stdin!.write('/session new later\n/session\n/session switch Session 1\n/help\n');
    await child.stdin!.end();
    const [out, err] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text()]);
    expect(await child.exited).toBe(1);
    expect(out).toContain('Session switched.');
    expect(out).toContain('  Name: later');
    expect(out).not.toContain('> /help');
    expect(err.split('Warning: session later')).toHaveLength(2);
    expect(err).toContain("the session index can't be written, so the switch isn't started");
    expect(active()).toBe('Session 1');
  } finally {
    child.kill('SIGKILL');
    await child.exited;
    rmSync(dir, { recursive: true, force: true });
  }
}, 60_000);

unwritable('readline mode goes on after a switch refused for an index that can\'t be written, and shows the warning of one that wasn\'t saved', async () => {
  const { dir } = setUp({ 2: 'index-readonly' });
  let screen = '';
  const decoder = new TextDecoder();
  const terminal = new Bun.Terminal({ cols: 300, rows: 50, data: (_t, data) => { screen += decoder.decode(data, { stream: true }); } });
  const child = Bun.spawn([process.execPath, INDEX, join(dir, 'recipe.json'), '--no-tui'], {
    cwd: dir, env: { ...process.env, DATA_DIR: dir, TERM: 'xterm-256color' }, terminal,
  });
  const says = async (line: string, answer: string): Promise<void> => {
    screen = '';
    terminal.write(`${line}\r`);
    await until(() => screen.includes(answer), answer, () => screen);
  };
  try {
    await until(() => screen.includes('Type /help for commands'), 'the prompt', () => screen);
    const index = join(dir, 'sessions.json');
    chmodSync(index, 0o444);
    await says('/session new early', "/session failed: the session index can't be written");
    chmodSync(index, 0o644);
    await says('/session new later', 'Warning: session later');
    await says('/session switch Session 1', "/session failed: the session index can't be written");
    await says('/session', '  Name: later');
    terminal.write('/quit\r');
    expect(await child.exited).toBe(0);
  } finally {
    child.kill('SIGKILL');
    await child.exited;
    if (!terminal.closed) terminal.close();
    rmSync(dir, { recursive: true, force: true });
  }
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
