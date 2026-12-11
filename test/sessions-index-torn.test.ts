/**
 * The sessions index, <data>/sessions.json (#740): written whole, so a stop
 * mid-write leaves it as it was; and refused by name where it isn't JSON or isn't an index,
 * since a parse error's stack names no file.
 */
import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { SessionManager, SessionsIndexUnreadable } from '../src/session-manager.js';
import { StartRefusal } from '../src/update/host.js';

const INDEX = join(import.meta.dir, '..', 'src', 'index.ts');
const RECIPE = {
  name: 'p',
  description: 'p',
  agent: { name: 'agent', provider: 'mock', systemPrompt: 'Never asked.' },
  modules: { subagents: false, lessons: false, retrieval: false, wake: false, workspace: false, webui: false },
};

let root: string;
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'sessions-index-'));
  writeFileSync(join(root, 'recipe.json'), JSON.stringify(RECIPE));
});
afterEach(() => { rmSync(root, { recursive: true, force: true }); });

const words = (data: string, why: string, found = '', copy = "A host that isn't an install keeps no copy of the index.") =>
  `The sessions index, ${join(data, 'sessions.json')}, isn't the JSON the host wrote (${why}). It is as it was, and the ` +
  `sessions' stores are untouched in ${join(data, 'sessions')}${found}. To go on, move the file aside: the host then begins ` +
  'a new session, and those sessions stay unlisted until an index names them (an object with "version": 1, "activeSessionId" ' +
  `and a "sessions" object keyed by id, each entry as the host writes it). ${copy}`;

async function start(data: string): Promise<{ exitCode: number; stderr: string; reachedSocket: boolean }> {
  const socket = join(data, 'ipc.sock');
  rmSync(socket, { force: true });
  const child = Bun.spawn([process.execPath, '--no-env-file', INDEX, join(root, 'recipe.json'), '--headless'], {
    cwd: root,
    env: {
      PATH: process.env.PATH, HOME: root, XDG_CONFIG_HOME: root, DATA_DIR: data, CONNECTOME_UPDATE_CHECK: '0',
      ...(process.env.TMPDIR !== undefined ? { TMPDIR: process.env.TMPDIR } : {}),
    },
    stdin: 'ignore', stdout: 'ignore', stderr: 'pipe', timeout: 60_000,
  });
  const stderr = new Response(child.stderr).text();
  let reachedSocket = false;
  while (child.exitCode === null && child.signalCode === null) {
    if (existsSync(socket)) {
      reachedSocket = true;
      child.kill('SIGTERM');
      break;
    }
    await Bun.sleep(20);
  }
  return { exitCode: await child.exited, stderr: await stderr, reachedSocket };
}

const TORN: Array<[string, string]> = [
  ['empty', ''],
  ['cut mid-write', '{\n  "sessions": {\n    "abc": {\n      "id": "abc",\n'],
];
const sizeOf = (text: string) => (text.length === 0 ? 'the file is empty' : `${text.length} characters`);

describe('a torn sessions index', () => {
  for (const [kind, text] of TORN) {
    test(`load refuses one that is ${kind} by name, and a start says that and nothing else, leaving the index as it was`, async () => {
      const data = join(root, 'data');
      mkdirSync(data);
      writeFileSync(join(data, 'sessions.json'), text);
      const sessions = new SessionManager(data);
      let reason = '';
      try { JSON.parse(text); } catch (error) { reason = (error as Error).message; }
      expect(reason).not.toBe('');
      let refusal: unknown;
      try { sessions.load(); } catch (error) { refusal = error; }
      // A plain error naming the file: /session and an update's audit report it as their own; the start prints it as a refusal.
      expect(refusal).toBeInstanceOf(SessionsIndexUnreadable);
      expect(refusal).not.toBeInstanceOf(StartRefusal);
      expect((refusal as Error).message).toBe(words(data, `${reason}; ${sizeOf(text)}`));

      const { exitCode, stderr, reachedSocket } = await start(data);

      expect(stderr).toBe(`${words(data, `${reason}; ${sizeOf(text)}`)}\n`);
      expect(exitCode).toBe(1);
      expect(reachedSocket).toBe(false);
      expect(readFileSync(join(data, 'sessions.json'), 'utf-8')).toBe(text);
      // The recipe's copy is written before the index is read, as before; no session, no temporary index.
      expect(readdirSync(data).filter((entry) => entry !== '.recipe.json').sort()).toEqual(['sessions.json']);
    }, 60_000);
  }

  test('one that parses but is no index is refused the same way, naming what it is, the session directories found, and the copy where there is one', () => {
    const data = join(root, 'data');
    mkdirSync(join(data, 'sessions', 'id-b'), { recursive: true });
    mkdirSync(join(data, 'sessions', 'id-a'));
    writeFileSync(join(data, 'sessions', 'stray.txt'), '');
    const found = ' (2 session directories, named by id: id-a, id-b)';
    const sessions = new SessionManager(data);
    const refusalOf = (text: string): Error => {
      writeFileSync(join(data, 'sessions.json'), text);
      try { sessions.load(); } catch (error) { return error as Error; }
      throw new Error('loaded');
    };
    for (const [text, what] of [['null', 'null'], ['[]', 'an array'], ['{}', 'an object without a "sessions" object'], ['{"sessions":[]}', 'an object without a "sessions" object'], ['5', 'a number']]) {
      const refusal = refusalOf(text!);
      expect(refusal).toBeInstanceOf(SessionsIndexUnreadable);
      expect(refusal.message).toBe(words(data, `it parses, but as ${what}`, found));
    }
    const had = process.env.CONNECTOME_INSTALL_ROOT;
    process.env.CONNECTOME_INSTALL_ROOT = join(root, 'install');
    try {
      expect(refusalOf('[]').message).toBe(words(data, 'it parses, but as an array', found,
        `Where this install has switched releases, an update's copy of the data directory is under ${join(root, 'install', 'copy')} and dates from that switch, so it lists no session made since.`));
    } finally {
      if (had === undefined) delete process.env.CONNECTOME_INSTALL_ROOT; else process.env.CONNECTOME_INSTALL_ROOT = had;
    }
    // A real index, with the two listed, loads.
    writeFileSync(join(data, 'sessions.json'), JSON.stringify({ version: 1, activeSessionId: 'id-a', sessions: { 'id-a': { id: 'id-a' }, 'id-b': { id: 'id-b' } } }));
    expect(Object.keys(sessions.load().sessions)).toEqual(['id-a', 'id-b']);
  });
});

describe('the sessions index is written whole', () => {
  test('save leaves the index and nothing beside it, parseable, after each write', () => {
    const data = join(root, 'data');
    const sessions = new SessionManager(data);
    const first = sessions.createSession('First');
    const second = sessions.createSession('Second');
    sessions.setActiveSession(first.id);
    expect(readdirSync(data).filter((entry) => entry.startsWith('sessions.json'))).toEqual(['sessions.json']);
    const index = JSON.parse(readFileSync(join(data, 'sessions.json'), 'utf-8')) as { activeSessionId: string; sessions: Record<string, unknown> };
    expect(index.activeSessionId).toBe(first.id);
    expect(Object.keys(index.sessions).sort()).toEqual([first.id, second.id].sort());
  });
});
