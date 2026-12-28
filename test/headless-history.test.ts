import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { spawn, type ChildProcess } from 'node:child_process';
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import type { Socket } from 'node:net';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { connectWhenAccepting } from './ipc-connect.js';

const INDEX_PATH = resolve(import.meta.dir, '../src/index.ts');
type Event = Record<string, any>;
const NAMED = { type: 'subscribe', events: ['*', 'record:*'] };

describe("a headless host's record, as its client reads and follows it", () => {
  let dir: string;
  let child: ChildProcess;
  let sock: Socket;
  const events: Event[] = [];
  let seq = 0;

  async function until<T>(what: string, find: () => T | undefined): Promise<T> {
    const deadline = performance.now() + 15_000;
    for (;;) {
      const found = find();
      if (found !== undefined) return found;
      if (performance.now() > deadline) throw new Error(`timed out waiting for ${what}`);
      await new Promise((r) => setTimeout(r, 20));
    }
  }
  const send = (message: Event): void => { sock.write(JSON.stringify(message) + '\n'); };
  const history = async (params?: Event): Promise<Event> => {
    const corrId = `history-${++seq}`;
    send({ type: 'panel-request', op: 'history', corrId, ...(params ? { params } : {}) });
    return until(corrId, () => events.find((e) => e.type === 'panel-response' && e.corrId === corrId));
  };
  const command = async (text: string): Promise<string> => {
    const corrId = `command-${++seq}`;
    send({ type: 'command', command: text, corrId });
    await until(`the end of ${text}`, () => events.find((e) => e.type === 'command-done' && e.corrId === corrId));
    return events.filter((e) => e.type === 'command-output' && e.corrId === corrId).map((e) => e.text).join('\n');
  };
  const rows = (): Event[] => events.filter((e) => e.type === 'record:appended');
  /** The rows but the host's own notes, such as its clock. */
  const spoken = (entries: Event[]): Event[] => entries.filter((e) => !String(e.speaker).startsWith('host · '));
  const changed = (from: number): Promise<Event> =>
    until('record:changed', () => events.slice(from).find((e) => e.type === 'record:changed'));
  const say = async (content: string, corrId?: string): Promise<void> => {
    const before = events.length;
    send({ type: 'text', content, from: 'console', ...(corrId ? { corrId } : {}) });
    await until(`the turn that answers ${content}`, () => events.slice(before).find((e) => e.type === 'lifecycle' && e.phase === 'idle'));
  };

  beforeAll(async () => {
    dir = mkdtempSync(join(tmpdir(), 'headless-history-'));
    writeFileSync(join(dir, 'recipe.json'), JSON.stringify({
      name: 'History Test',
      agent: { name: 'scribe', systemPrompt: 'x', provider: 'mock' },
      modules: { subagents: false, lessons: false, retrieval: false, wake: false, workspace: false },
    }));
    child = spawn('bun', [INDEX_PATH, join(dir, 'recipe.json'), '--headless'], {
      cwd: dir, env: { ...process.env, DATA_DIR: dir }, stdio: 'ignore',
    });
    const socketPath = join(dir, 'ipc.sock');
    await until('the socket', () => existsSync(socketPath) || undefined);
    sock = await connectWhenAccepting(socketPath);
    sock.setEncoding('utf8');
    let buffer = '';
    sock.on('data', (chunk: string) => {
      const lines = (buffer + chunk).split('\n');
      buffer = lines.pop()!;
      for (const line of lines) events.push(JSON.parse(line) as Event);
    });
    await until('ready', () => events.find((e) => e.type === 'lifecycle' && e.phase === 'ready'));
    send(NAMED);
  }, 30_000);

  afterAll(async () => {
    const exited = new Promise((done) => child.once('exit', done));
    send({ type: 'shutdown' });
    await exited;
    sock.destroy();
    rmSync(dir, { recursive: true, force: true });
  });

  test('each stored row reaches the client as it is stored, and the pages of `history` hold the same rows', async () => {
    await say('first question', 'sent-1');
    await say('second question');
    const { ok, data } = await history();
    expect(ok).toBe(true);
    expect(data.agent).toBe('scribe');
    expect(data.totalCount).toBe(data.entries.length);
    const said = spoken(data.entries);
    expect(said.filter((e) => e.participant === 'user').map((e) => e.text)).toEqual(['first question', 'second question']);
    expect(said.filter((e) => e.participant === 'assistant')).toHaveLength(2);
    expect(said.map((e) => e.sentAs)).toEqual(['sent-1', undefined, undefined, undefined]);

    const sent = rows();
    expect(spoken(sent.map((e) => e.entry)).map(({ id, index, sentAs }) => ({ id, index, sentAs })))
      .toEqual(said.map(({ id, index, sentAs }) => ({ id, index, sentAs })));
    expect(new Set(sent.map((e) => `${e.sessionId} ${e.branchId}`))).toEqual(new Set([`${data.sessionId} ${data.branchId}`]));

    const older = (await history({ beforeIndex: data.totalCount - 1, limit: 2 })).data;
    expect(older.entries.map((e: Event) => e.id)).toEqual(data.entries.slice(-3, -1).map((e: Event) => e.id));
    expect(older.startIndex).toBe(data.totalCount - 3);
  }, 40_000);

  test("a reader's scopes leave out what they don't cover, and a malformed request is refused", async () => {
    expect((await history({ scopes: ['health'] })).data.entries).toEqual([]);
    const reader = (await history({ scopes: ['messages'] })).data.entries as Event[];
    expect(reader.length).toBeGreaterThan(0);
    expect(reader.flatMap((e) => e.blocks.map((b: Event) => b.kind)).filter((kind) => kind !== 'text')).toEqual([]);
    for (const params of [{ beforeIndex: -1 }, { beforeIndex: 'x' }, { limit: 0 }, { limit: 1.5 }]) {
      expect(await history(params)).toMatchObject({ ok: false, status: 400 });
    }
  }, 30_000);

  test('an undo and a redo are told, and the pages then say which rows are out', async () => {
    const undone = async (): Promise<string[]> =>
      (await history()).data.entries.filter((e: Event) => e.undone).map((e: Event) => e.id);
    const before = (await history()).data;
    expect(await undone()).toEqual([]);
    let from = events.length;
    await command('/undo');
    await changed(from);
    expect(await undone()).toContain(before.entries.at(-1).id);
    from = events.length;
    await command('/redo');
    await changed(from);
    expect(await undone()).toEqual([]);
  }, 30_000);

  test('a move to another branch or session is said once it is done, with the place its rows then name', async () => {
    const before = (await history()).data;
    let from = events.length;
    await command(`/branchto ${before.entries[0].id}`);
    const branched = await changed(from);
    expect(branched.sessionId).toBe(before.sessionId);
    expect(branched.branchId).not.toBe(before.branchId);
    expect((await history()).data).toMatchObject({ branchId: branched.branchId, sessionId: branched.sessionId });

    from = events.length;
    await command('/session new elsewhere');
    const moved = await changed(from);
    expect(moved.sessionId).not.toBe(before.sessionId);
    const page = (await history()).data;
    expect(page).toMatchObject({ sessionId: moved.sessionId, branchId: moved.branchId });
    expect(spoken(page.entries)).toEqual([]);

    from = events.length;
    await say('in the new session');
    const row = events.slice(from).find((e) => e.type === 'record:appended' && spoken([e.entry]).length > 0);
    expect(row).toMatchObject({ sessionId: page.sessionId, branchId: page.branchId, entry: { participant: 'user', text: 'in the new session' } });
  }, 60_000);

  test("a client that doesn't name the record's events, as an older parent's `*`, is sent none", async () => {
    send({ type: 'subscribe', events: ['*'] });
    const from = events.length;
    await say('for an older parent');
    await command('/undo');
    await new Promise((r) => setTimeout(r, 300));
    const types = events.slice(from).map((e) => e.type);
    expect(types).toContain('inference:completed');
    expect(types.filter((type) => type.startsWith('record:'))).toEqual([]);
    send(NAMED);
  }, 40_000);

  test('a long message, stored as several rows, is told as one change, and read as the one row it is', async () => {
    const from = events.length;
    const long = 'word '.repeat(10_000);
    send({ type: 'text', content: long, from: 'console', corrId: 'sent-long' });
    await changed(from);
    const { data } = await history();
    const own = data.entries.filter((e: Event) => e.sentAs === 'sent-long');
    expect(own.map((e: Event) => e.text)).toEqual([long]);
    expect(events.slice(from).filter((e) => e.type === 'record:changed')).toHaveLength(1);
    expect(rows().some((e) => e.entry.sentAs === 'sent-long')).toBe(false);
  }, 40_000);
});
