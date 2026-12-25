import { afterEach, beforeEach, describe, expect, spyOn, test } from 'bun:test';
import {
  existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, readlinkSync, rmSync, statSync, symlinkSync, truncateSync, writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { JsStore } from '@animalabs/chronicle';
import { handleCommand } from '../src/commands.js';
import { SessionManager, STORE_PAST_FILES, noStoreRefusal, tornStoreReason } from '../src/session-manager.js';

const TORN_REASON = "a MANIFEST is there and records.log, state.bin and branches.bin are not: a copy or a move of a store that didn't finish, which would open as a store with no past; copy the store again from its source, whole";
const BRANCHLESS_REASON = "records.log holds records and state.bin is there, but branches.bin is not: one checkpoint writes both, and Chronicle rebuilds state.bin from the log but not the branches, so a branched resident would come back with main alone and its other branches' turns lost; copy the store again from its source, whole. If this store never branched (a host on chronicle before 0.5, killed during its first save, left this shape), nothing is lost: open it once with context-manager's inspect-store, which writes a main-only branches.bin, and start again";
const NO_BLOBS_REASON = "records.log is there and blobs/ is not: Chronicle makes blobs/ before the MANIFEST, so this is a copy or a move of a store that left its blobs behind; copy the store again from its source, whole; if the source's blobs/ is empty (a copier that skips empty directories leaves it out), make an empty blobs/ here instead";

/** What a copy that didn't finish leaves beside a MANIFEST (#738), as a
 *  change to a real store: the files removed, and an empty shard directory
 *  under blobs/ where the shape keeps one, which is what rsync leaves when
 *  cut between the MANIFEST and branches.bin on a store with a blob (it
 *  makes the directories first). A MANIFEST with an empty blobs/ and nothing
 *  else is not among them: that is what a create Chronicle stopped after its
 *  MANIFEST leaves, which Chronicle completes. */
const TORN_SHAPES: Record<string, { remove: readonly string[]; shard?: true }> = {
  'the MANIFEST and state-indexes.bin': { remove: STORE_PAST_FILES },
  'the MANIFEST and an empty shard directory under blobs/': { remove: [...STORE_PAST_FILES, 'state-indexes.bin'], shard: true },
};
function tear(dir: string, shape: { remove: readonly string[]; shard?: true }): void {
  for (const file of shape.remove) rmSync(join(dir, file));
  if (shape.shard) mkdirSync(join(dir, 'blobs', '55'));
}
import { trackOperatorWork } from '../src/session-switch.js';
import { unstamped } from './unstamped.js';

type App = Parameters<typeof handleCommand>[1];

const REPO = join(import.meta.dir, '..');
const INDEX = join(REPO, 'src', 'index.ts');
const WARMUP = join(REPO, 'scripts', 'warmup-session.ts');
const RECIPE = {
  name: 'p',
  description: 'p',
  agent: { name: 'agent', provider: 'mock', systemPrompt: 'Never asked.' },
  modules: { subagents: false, lessons: false, retrieval: false, wake: false, workspace: false, webui: false },
};

const WITHOUT_A_STORE: Array<[string, (dir: string) => void]> = [
  ['an empty directory', (dir) => mkdirSync(dir, { recursive: true })],
  ['a directory that holds only lost+found', (dir) => mkdirSync(join(dir, 'lost+found'), { recursive: true })],
  ['a directory that a create left with only LOCK and blobs', (dir) => {
    mkdirSync(join(dir, 'blobs'), { recursive: true });
    writeFileSync(join(dir, 'LOCK'), '');
  }],
  ['a directory that holds records.log and no MANIFEST', (dir) => {
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, 'records.log'), 'not a log');
  }],
  ['a link to a directory that is not there', (dir) => {
    mkdirSync(dirname(dir), { recursive: true });
    symlinkSync(join(dirname(dir), 'unmounted', 'store'), dir);
  }],
  ['a regular file', (dir) => {
    mkdirSync(dirname(dir), { recursive: true });
    writeFileSync(dir, 'not a store');
  }],
];

let root: string;
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'no-store-'));
  writeFileSync(join(root, 'recipe.json'), JSON.stringify(RECIPE));
});
afterEach(() => { rmSync(root, { recursive: true, force: true }); });

function contents(dir: string): string[] {
  if (!existsSync(dir)) return [`a link to ${readlinkSync(dir)}`];
  if (statSync(dir).isFile()) return [`a file: ${readFileSync(dir, 'hex')}`];
  return readdirSync(dir, { recursive: true }).map(String).sort().map((entry) => {
    const path = join(dir, entry);
    if (lstatSync(path).isSymbolicLink()) return `${entry} -> ${readlinkSync(path)}`;
    return statSync(path).isFile() ? `${entry}: ${readFileSync(path, 'hex')}` : `${entry}/`;
  });
}

function chronicleReason(dir: string): string {
  try {
    JsStore.open({ path: dir }).close();
  } catch (error) {
    return error instanceof Error ? error.message : String(error);
  }
  throw new Error(`${dir} opened as a store`);
}

function makeRealStore(dir: string): void {
  JsStore.openOrCreate({ path: dir }).close();
}

function makeUsedStore(dir: string): void {
  const store = JsStore.create({ path: dir });
  store.registerState({ id: 'messages', strategy: 'append_log' });
  store.appendToStateJson('messages', { text: 'a message' });
  store.sync();
  store.close();
}

const startWords = (session: { name: string; id: string }, dir: string, reason: string) =>
  `Session "${session.name}" [${session.id}] wasn't started: its store directory, ${dir}, is there, and no store ` +
  `opened in it (${reason}). Nothing was written there. If that directory is on a volume, check that the volume ` +
  'is mounted, and start again. If no store is there and the session is to begin empty, remove that directory, ' +
  'and start again: the resident then begins that session with no past.';

const switchWords = (session: { name: string; id: string }, dir: string, reason: string) =>
  `Session "${session.name}" [${session.id}] wasn't switched to, and the session that runs goes on: its store ` +
  `directory, ${dir}, is there, and no store opened in it (${reason}). Nothing was written there. If that ` +
  'directory is on a volume, check that the volume is mounted, and switch again. If no store is there and the ' +
  'session is to begin empty, remove that directory, and switch again: the resident then begins that session ' +
  'with no past.';

const legacyWords = (dir: string, reason: string) =>
  `The store from before sessions wasn't moved, and nothing was started: ${dir} is there, and no store opened in ` +
  `it (${reason}). Nothing was written there. If that directory is on a volume, check that the volume is ` +
  'mounted, and start again. If no store is there and the resident is to begin empty, remove that directory, ' +
  'and start again: the resident then begins with no past.';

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
  return { exitCode: await child.exited, stderr: unstamped(await stderr), reachedSocket };
}

describe('a start', () => {
  for (const [kind, make] of WITHOUT_A_STORE) {
    test(`on a session whose store directory is ${kind} is refused, and nothing is written there`, async () => {
      const data = join(root, 'data');
      const sessions = new SessionManager(data);
      const session = sessions.createSession();
      const dir = sessions.getStorePath(session.id);
      make(dir);
      const before = contents(dir);
      const reason = chronicleReason(dir);

      const { exitCode, stderr, reachedSocket } = await start(data);

      expect(stderr).toBe(`${startWords(session, dir, reason)}\n`);
      expect(exitCode).toBe(1);
      expect(reachedSocket).toBe(false);
      expect(contents(dir)).toEqual(before);
    }, 60_000);
  }

  for (const [kind, words] of [['lost', 'is missing'], ['emptied', 'is empty']] as const) {
    test(`on a session whose used store has its records.log ${kind} is refused with chronicle's words, and nothing is written there`, async () => {
      const data = join(root, 'data');
      const sessions = new SessionManager(data);
      const session = sessions.createSession();
      const dir = sessions.getStorePath(session.id);
      makeUsedStore(dir);
      if (kind === 'lost') rmSync(join(dir, 'records.log'));
      else writeFileSync(join(dir, 'records.log'), '');
      const before = contents(dir);

      const { exitCode, stderr, reachedSocket } = await start(data);

      expect(stderr).toContain(`${join(dir, 'records.log')} ${words}`);
      expect(exitCode).toBe(1);
      expect(reachedSocket).toBe(false);
      expect(contents(dir)).toEqual(before);
    }, 60_000);
  }

  test('on a new data directory, again on its store, and on an indexed session with no directory, starts', async () => {
    const data = join(root, 'data');
    const first = await start(data);
    expect(first.reachedSocket).toBe(true);
    const sessions = new SessionManager(data);
    const made = sessions.getStorePath(sessions.getActiveSession()!.id);
    expect(existsSync(join(made, 'MANIFEST'))).toBe(true);

    expect((await start(data)).reachedSocket).toBe(true);

    const fresh = sessions.createSession();
    const freshDir = sessions.getStorePath(fresh.id);
    expect(existsSync(freshDir)).toBe(false);
    expect((await start(data)).reachedSocket).toBe(true);
    expect(existsSync(join(freshDir, 'MANIFEST'))).toBe(true);
  }, 120_000);

  test("on a session whose store path can't be looked at, since sessions/ is a file, is refused, and nothing is written there", async () => {
    const data = join(root, 'data');
    const sessions = new SessionManager(data);
    const session = sessions.createSession();
    const dir = sessions.getStorePath(session.id);
    rmSync(join(data, 'sessions'), { recursive: true });
    writeFileSync(join(data, 'sessions'), 'not a directory');
    const reason = chronicleReason(dir);

    const { exitCode, stderr, reachedSocket } = await start(data);

    expect(stderr).toBe(`${startWords(session, dir, reason)}\n`);
    expect(exitCode).toBe(1);
    expect(reachedSocket).toBe(false);
    expect(readFileSync(join(data, 'sessions'), 'utf8')).toBe('not a directory');
  }, 60_000);

  test('with no index and a store from before sessions that is an empty directory, moves nothing and starts nothing', async () => {
    const data = join(root, 'data');
    const legacy = join(data, 'store');
    mkdirSync(legacy, { recursive: true });
    const reason = chronicleReason(legacy);

    const { exitCode, stderr, reachedSocket } = await start(data);

    expect(stderr).toBe(`${legacyWords(legacy, reason)}\n`);
    expect(exitCode).toBe(1);
    expect(reachedSocket).toBe(false);
    expect(contents(legacy)).toEqual([]);
    expect(existsSync(join(data, 'sessions.json'))).toBe(false);
    expect(existsSync(join(data, 'sessions'))).toBe(false);
  }, 60_000);

  test('with no index and a store from before sessions that is a torn copy, moves nothing and starts nothing', async () => {
    const data = join(root, 'data');
    const legacy = join(data, 'store');
    makeRealStore(legacy);
    tear(legacy, TORN_SHAPES['the MANIFEST and state-indexes.bin']!);
    const before = contents(legacy);

    const { exitCode, stderr, reachedSocket } = await start(data);

    expect(stderr).toBe(`${legacyWords(legacy, TORN_REASON)}\n`);
    expect(exitCode).toBe(1);
    expect(reachedSocket).toBe(false);
    expect(contents(legacy)).toEqual(before);
    expect(existsSync(join(data, 'sessions.json'))).toBe(false);
    expect(existsSync(join(data, 'sessions'))).toBe(false);
  }, 60_000);

  test('with no index and a store from before sessions that is a link to a directory that is not there, moves nothing and starts nothing', async () => {
    const data = join(root, 'data');
    const legacy = join(data, 'store');
    mkdirSync(data, { recursive: true });
    symlinkSync(join(root, 'unmounted', 'store'), legacy);
    const reason = chronicleReason(legacy);

    const { exitCode, stderr, reachedSocket } = await start(data);

    expect(stderr).toBe(`${legacyWords(legacy, reason)}\n`);
    expect(exitCode).toBe(1);
    expect(reachedSocket).toBe(false);
    expect(contents(legacy)).toEqual([`a link to ${join(root, 'unmounted', 'store')}`]);
    expect(existsSync(join(data, 'sessions.json'))).toBe(false);
    expect(existsSync(join(data, 'sessions'))).toBe(false);
  }, 60_000);

  test('with no index and a real store from before sessions, moves it into a session and starts on it', async () => {
    const data = join(root, 'data');
    const legacy = join(data, 'store');
    makeRealStore(legacy);

    expect((await start(data)).reachedSocket).toBe(true);

    expect(existsSync(legacy)).toBe(false);
    const sessions = new SessionManager(data);
    const active = sessions.getActiveSession();
    expect(active?.name).toBe('Initial Session');
    expect(existsSync(join(sessions.getStorePath(active!.id), 'MANIFEST'))).toBe(true);
  }, 60_000);
});

describe('/session switch', () => {
  function appFor(sessions: SessionManager): App {
    return {
      framework: { getHostModeStatus: () => ({ quiesced: false, activeTurnAgents: [] }) },
      sessionManager: sessions,
      recipe: { name: 'test' },
      branchState: { checkpoints: new Map([['before', { branchName: 'main' }]]), undoStack: [], redoStack: [] },
      switchSession: async () => {},
    } as unknown as App;
  }

  function appOn(data: string): { app: App; sessions: SessionManager; first: { id: string; name: string }; other: { id: string; name: string } } {
    const sessions = new SessionManager(data);
    const other = sessions.createSession('Other');
    const first = sessions.createSession('First');
    makeRealStore(sessions.getStorePath(first.id));
    return { app: appFor(sessions), sessions, first, other };
  }

  test("to a session whose store path can't be looked at, since sessions/ is a file, is refused, and the session that runs goes on", () => {
    const data = join(root, 'data');
    const sessions = new SessionManager(data);
    const other = sessions.createSession('Other');
    const first = sessions.createSession('First');
    const app = appFor(sessions);
    const dir = sessions.getStorePath(other.id);
    rmSync(join(data, 'sessions'), { recursive: true });
    writeFileSync(join(data, 'sessions'), 'not a directory');
    const reason = chronicleReason(dir);

    let result: ReturnType<typeof handleCommand> | undefined;
    expect(() => { result = handleCommand(`/session switch ${other.id}`, app); }).not.toThrow();

    expect(result?.lines.map((line) => line.text)).toEqual([switchWords(other, dir, reason)]);
    expect(result?.refused).toBe(true);
    expect(result?.switchToSessionId).toBeUndefined();
    expect(sessions.getActiveSession()?.id).toBe(first.id);
    expect(readFileSync(join(data, 'sessions'), 'utf8')).toBe('not a directory');
  });

  for (const [kind, make] of WITHOUT_A_STORE) {
    test(`to a session whose store directory is ${kind} is refused, and the session that runs goes on`, () => {
      const { app, sessions, first, other } = appOn(join(root, 'data'));
      const dir = sessions.getStorePath(other.id);
      make(dir);
      const before = contents(dir);
      const reason = chronicleReason(dir);

      const result = handleCommand(`/session switch ${other.id}`, app);

      expect(result.lines.map((line) => line.text)).toEqual([switchWords(other, dir, reason)]);
      expect(result.refused).toBe(true);
      expect(result.switchToSessionId).toBeUndefined();
      expect(sessions.getActiveSession()?.id).toBe(first.id);
      expect([...app.branchState.checkpoints.keys()]).toEqual(['before']);
      expect(contents(dir)).toEqual(before);
    });
  }

  // A torn copy of a store (#738): a real store with its past removed, as a
  // copy cut before records.log is in place leaves it. Chronicle would open
  // it as a store with no past, so the reason is the host's.
  for (const [shape, torn] of Object.entries(TORN_SHAPES)) {
    test(`/session switch to a session whose store holds ${shape} is refused, and the session that runs goes on`, () => {
      const { app, sessions, first, other } = appOn(join(root, 'data'));
      const dir = sessions.getStorePath(other.id);
      makeRealStore(dir);
      tear(dir, torn);
      const before = contents(dir);

      const result = handleCommand(`/session switch ${other.id}`, app);

      expect(result.lines.map((line) => line.text)).toEqual([switchWords(other, dir, tornStoreReason(dir)!)]);
      expect(result.refused).toBe(true);
      expect(sessions.getActiveSession()?.id).toBe(first.id);
      expect(contents(dir)).toEqual(before);
    });
  }

  /** Shapes Chronicle refuses in its own words, which the host opens for them before the running session is stopped (R1-1, R2-1). */
  const CHRONICLE_SHAPES: Record<string, (dir: string) => void> = {
    'a MANIFEST and branches.bin with no records.log': (dir) => rmSync(join(dir, 'records.log')),
    'a records.log of 0 bytes beside a state.bin that holds heads': (dir) => truncateSync(join(dir, 'records.log'), 0),
    'a branches.bin that is a link to nothing, beside the log': (dir) => {
      rmSync(join(dir, 'branches.bin'));
      symlinkSync(join(root, 'unmounted', 'branches.bin'), join(dir, 'branches.bin'));
    },
  };
  for (const [shape, make] of Object.entries(CHRONICLE_SHAPES)) {
    test(`/session switch to a session whose store holds ${shape} is refused in Chronicle's words, before the session that runs is stopped`, () => {
      const { app, sessions, first, other } = appOn(join(root, 'data'));
      const dir = sessions.getStorePath(other.id);
      makeUsedStore(dir);
      make(dir);
      const reason = chronicleReason(dir);
      const before = contents(dir);

      const result = handleCommand(`/session switch ${other.id}`, app);

      expect(result.lines.map((line) => line.text)).toEqual([switchWords(other, dir, reason)]);
      expect(result.refused).toBe(true);
      expect(sessions.getActiveSession()?.id).toBe(first.id);
      expect(contents(dir)).toEqual(before);
    });
  }

  test('while other work runs, answers that the work runs before it looks at the store directory', async () => {
    const { app, sessions, other } = appOn(join(root, 'data'));
    mkdirSync(sessions.getStorePath(other.id), { recursive: true });
    let finish!: () => void;
    const work = trackOperatorWork(app, '/checkout', new Promise<void>((done) => { finish = done; }));

    const result = handleCommand(`/session switch ${other.id}`, app);

    expect(result.lines.map((line) => line.text)).toEqual([
      "/checkout is still running, so the switch isn't started; try again once it has finished.",
    ]);
    finish();
    await work;
  });

  test('/session new after a refused switch switches to a new session', () => {
    const { app, sessions, other } = appOn(join(root, 'data'));
    mkdirSync(sessions.getStorePath(other.id), { recursive: true });
    expect(handleCommand(`/session switch ${other.id}`, app).refused).toBe(true);

    const result = handleCommand('/session new Fresh', app);

    const fresh = sessions.findSession('Fresh');
    expect(result.switchToSessionId).toBe(fresh!.id);
    expect(existsSync(sessions.getStorePath(fresh!.id))).toBe(false);
  });

  test("to a session whose store holds a MANIFEST and a records.log with records switches, and doesn't open its store first", () => {
    const { app, sessions, other } = appOn(join(root, 'data'));
    makeUsedStore(sessions.getStorePath(other.id));
    const opening = spyOn(JsStore, 'open');
    try {
      expect(handleCommand(`/session switch ${other.id}`, app).switchToSessionId).toBe(other.id);
      expect(opening).not.toHaveBeenCalled();
    } finally {
      opening.mockRestore();
    }
  });

  test('to a directory with no MANIFEST that Chronicle opens all the same switches, and closes what it opened', () => {
    const { app, sessions, other } = appOn(join(root, 'data'));
    const dir = sessions.getStorePath(other.id);
    mkdirSync(dir, { recursive: true });
    let closed = 0;
    const opening = spyOn(JsStore, 'open').mockImplementation(() => ({ close: () => { closed += 1; } }) as unknown as JsStore);
    try {
      expect(handleCommand(`/session switch ${other.id}`, app).switchToSessionId).toBe(other.id);
      expect(opening.mock.calls.map(([config]) => config.path)).toEqual([dir]);
      expect(closed).toBe(1);
    } finally {
      opening.mockRestore();
    }
  });
});

describe('scripts/warmup-session.ts', () => {
  async function warmup(data: string, id: string): Promise<{ exitCode: number; stderr: string }> {
    const child = Bun.spawn([process.execPath, '--no-env-file', WARMUP, id, '--data-dir', data, '--agent', 'agent'], {
      cwd: root,
      env: { ...process.env, ANTHROPIC_API_KEY: 'test-key', ANTHROPIC_BASE_URL: 'http://127.0.0.1:9' },
      stdin: 'ignore', stdout: 'ignore', stderr: 'pipe', timeout: 60_000,
    });
    const [stderr, exitCode] = await Promise.all([new Response(child.stderr).text(), child.exited]);
    return { exitCode, stderr };
  }

  test('on a session whose store directory is empty, absent, or a torn copy, makes no store and says why, with no stack', async () => {
    const data = join(root, 'data');
    const sessions = new SessionManager(data);
    const absent = sessions.createSession('Absent');
    const empty = sessions.createSession('Empty');
    const emptyDir = sessions.getStorePath(empty.id);
    mkdirSync(emptyDir);
    const absentDir = sessions.getStorePath(absent.id);
    // A torn copy (#738): Chronicle would open it, so the reason is the host's.
    const torn = sessions.createSession('Torn');
    const tornDir = sessions.getStorePath(torn.id);
    makeRealStore(tornDir);
    tear(tornDir, TORN_SHAPES['the MANIFEST and state-indexes.bin']!);
    const tornBefore = contents(tornDir);

    for (const [session, dir] of [[empty, emptyDir], [absent, absentDir], [torn, tornDir]] as const) {
      const reason = session === torn ? tornStoreReason(dir)! : chronicleReason(dir);
      const { exitCode, stderr } = await warmup(data, session.id);
      const lines = stderr.trimEnd().split('\n');
      expect(lines.at(-1)).toBe(
        `No store opened at ${dir}: ${reason}. Warmup makes no store: it works on the store that an import or a host made.`,
      );
      expect(lines.filter((line) => /^\s+at /.test(line))).toEqual([]);
      expect(exitCode).toBe(1);
    }
    expect(contents(emptyDir)).toEqual([]);
    expect(existsSync(absentDir)).toBe(false);
    expect(contents(tornDir)).toEqual(tornBefore);
  }, 60_000);
});

describe('a torn copy of a store (#738)', () => {
  // A real store with the files its past is in removed: what a copy cut
  // before records.log is in place leaves (rsync renames each file into
  // place when complete, in name order). Chronicle opens it as a store with
  // no past; with records.log it rebuilds the rest, and without records.log
  // but with state.bin or branches.bin it refuses itself.
  const torn = (dir: string, shape: { remove: readonly string[]; shard?: true }): void => {
    makeRealStore(dir);
    tear(dir, shape);
  };

  for (const [shape, files] of Object.entries(TORN_SHAPES)) {
    test(`a start on a session whose store holds ${shape} is refused, naming the files, and nothing is written there`, async () => {
      const data = join(root, 'data');
      const sessions = new SessionManager(data);
      const session = sessions.createSession();
      const dir = sessions.getStorePath(session.id);
      torn(dir, files);
      const reason = tornStoreReason(dir)!;
      expect(reason).toBe(TORN_REASON);
      // Chronicle opens it all the same, as a store with no past, and writes
      // into it: the host's refusal is the only one. A fresh torn copy for the start.
      expect(() => JsStore.open({ path: dir }).close()).not.toThrow();
      rmSync(dir, { recursive: true, force: true });
      torn(dir, files);
      const before = contents(dir);

      const { exitCode, stderr, reachedSocket } = await start(data);

      expect(stderr).toBe(`${startWords(session, dir, reason)}\n`);
      expect(exitCode).toBe(1);
      expect(reachedSocket).toBe(false);
      expect(contents(dir)).toEqual(before);
    }, 60_000);
  }

  test('what is beside the MANIFEST decides who speaks: a store, Chronicle, or the host', () => {
    const dir = join(root, 'whole');
    const start = { kind: 'start', session: { name: 'W', id: 'w' } } as const;
    makeUsedStore(dir);
    expect(tornStoreReason(dir)).toBeUndefined();
    // Without branches.bin beside a state.bin, Chronicle would open the log with main alone (chronicle#81): the host's refusal.
    rmSync(join(dir, 'branches.bin'));
    expect(tornStoreReason(dir)).toBe(BRANCHLESS_REASON);
    expect(noStoreRefusal(dir, start)).toContain(BRANCHLESS_REASON);
    // Without state.bin as well, nothing says a checkpoint was ever written (a host on chronicle before 0.5, killed
    // before its first sync, left this), and Chronicle rebuilds both from the log with nothing lost.
    rmSync(join(dir, 'state.bin'));
    rmSync(join(dir, 'state-indexes.bin'));
    expect(tornStoreReason(dir)).toBeUndefined();
    expect(() => JsStore.open({ path: dir }).close()).not.toThrow();
    expect(existsSync(join(dir, 'state.bin'))).toBe(true);
    expect(existsSync(join(dir, 'branches.bin'))).toBe(true);
    // A log of 0 bytes beside a state.bin that holds heads is Chronicle's to refuse, with or without branches.bin.
    truncateSync(join(dir, 'records.log'), 0);
    rmSync(join(dir, 'branches.bin'));
    expect(tornStoreReason(dir)).toBeUndefined();
    expect(noStoreRefusal(dir, start)).toMatch(/records\.log is empty, though/);
    writeFileSync(join(dir, 'branches.bin'), '');
    // Without records.log, with state.bin or branches.bin there, Chronicle refuses it itself, before it writes
    // anything: the host opens it to quote that, so a switch is refused before the running session is stopped.
    rmSync(join(dir, 'records.log'));
    expect(tornStoreReason(dir)).toBeUndefined();
    const before = contents(dir);
    expect(noStoreRefusal(dir, start)).toMatch(/records\.log is missing, though/);
    expect(contents(dir)).toEqual(before);
    // With none of the three, and state-indexes.bin, a blob, an empty shard directory, or no blobs/ at all beside
    // the MANIFEST, it is a copy that didn't finish.
    for (const file of STORE_PAST_FILES) rmSync(join(dir, file), { force: true });
    expect(tornStoreReason(dir)).toBe(TORN_REASON);
    rmSync(join(dir, 'state-indexes.bin'));
    writeFileSync(join(dir, 'blobs', 'sha256-0000'), 'a blob');
    expect(tornStoreReason(dir)).toBe(TORN_REASON);
    rmSync(join(dir, 'blobs', 'sha256-0000'));
    mkdirSync(join(dir, 'blobs', '55'));
    expect(tornStoreReason(dir)).toBe(TORN_REASON);
    rmSync(join(dir, 'blobs'), { recursive: true });
    expect(tornStoreReason(dir)).toBe(TORN_REASON);
    // An empty blobs/ and nothing else is what a create stopped after its MANIFEST leaves (and what a cut rsync copy
    // of a store with no blob leaves): Chronicle completes it on the next open, as on main.
    mkdirSync(join(dir, 'blobs'));
    expect(tornStoreReason(dir)).toBeUndefined();
    expect(noStoreRefusal(dir, start)).toBeNull();
    expect(existsSync(join(dir, 'records.log'))).toBe(true);
  });

  test("a log with no blobs/ beside it is a copy that left the blobs; a link to nothing, an empty MANIFEST and a MANIFEST alone are told apart", () => {
    // A records.log with no blobs/ at all: Chronicle makes blobs/ before the MANIFEST, so no store it left looks like this.
    const noBlobs = join(root, 'no-blobs');
    makeUsedStore(noBlobs);
    rmSync(join(noBlobs, 'blobs'), { recursive: true });
    expect(tornStoreReason(noBlobs)).toBe(NO_BLOBS_REASON);
    // A link to nothing at records.log, and nothing else of the past: it counts as there (lstat), so Chronicle names
    // the link and its target, rather than the host calling it a MANIFEST alone.
    const linked = join(root, 'linked');
    makeRealStore(linked);
    for (const file of STORE_PAST_FILES) rmSync(join(linked, file));
    symlinkSync(join(root, 'unmounted', 'records.log'), join(linked, 'records.log'));
    expect(tornStoreReason(linked)).toBeUndefined();
    expect(noStoreRefusal(linked, { kind: 'start', session: { name: 'L', id: 'l' } })?.trimEnd()).toBe(
      startWords({ name: 'L', id: 'l' }, linked, chronicleReason(linked)).trimEnd(),
    );
    // An empty MANIFEST, with nothing else at all, is not a MANIFEST: Chronicle's words.
    const empty = join(root, 'empty-manifest');
    mkdirSync(empty, { recursive: true });
    writeFileSync(join(empty, 'MANIFEST'), '');
    expect(tornStoreReason(empty)).toBeUndefined();
    expect(noStoreRefusal(empty, { kind: 'start', session: { name: 'E', id: 'e' } })?.trimEnd()).toBe(
      startWords({ name: 'E', id: 'e' }, empty, chronicleReason(empty)).trimEnd(),
    );
    // A MANIFEST alone, with no blobs/: a missing blobs/ is not an empty one, so this is the host's torn copy.
    const alone = join(root, 'alone');
    mkdirSync(alone, { recursive: true });
    writeFileSync(join(alone, 'MANIFEST'), readFileSync(join(linked, 'MANIFEST')));
    expect(tornStoreReason(alone)).toBe(TORN_REASON);
  });

  test("where the open for Chronicle's words takes a LOCK that wasn't there, the words say so", () => {
    const dir = join(root, 'unlocked');
    makeRealStore(dir);
    rmSync(join(dir, 'records.log'));
    rmSync(join(dir, 'LOCK'));
    const before = readdirSync(dir).sort();
    const words = noStoreRefusal(dir, { kind: 'start', session: { name: 'U', id: 'u' } });
    expect(words).toMatch(/records\.log is missing, though/);
    expect(words).toContain("Nothing was written there but Chronicle's LOCK file, which its open takes before it refuses.");
    expect(readdirSync(dir).sort()).toEqual([...before, 'LOCK'].sort());
  });
});
