import { type Stats, existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, statSync, writeFileSync, renameSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { randomBytes } from 'node:crypto';
import { JsStore } from '@animalabs/chronicle';
import { PRIVATE_DIR_MODE } from './update/data-swap.js';
import { StartRefusal } from './update/host.js';

export interface SessionMeta {
  id: string;
  name: string;
  manuallyNamed: boolean;
  createdAt: string;
  lastAccessedAt: string;
  messageCount?: number;
}

export interface SessionIndex {
  version: 1;
  activeSessionId: string;
  sessions: Record<string, SessionMeta>;
}

export interface ImportSource {
  conversationUuid?: string;
  name?: string;
  summary?: string | null;
  createdAt?: string;
  updatedAt?: string;
  agentName?: string;
  originalMessageCount?: number;
  importedMessageCount?: number;
  branched?: boolean;
  importedAt?: string;
}

export type StoreLook =
  | { kind: 'start' | 'switch'; session: Pick<SessionMeta, 'id' | 'name'> }
  | { kind: 'legacy' };

/**
 * What a store's directory holds decides who speaks about it, without the
 * host opening a store that may be open elsewhere (#729):
 *  - a MANIFEST with records.log beside it is a store. Chronicle rebuilds
 *    state.bin and state-indexes.bin from the log; branches.bin it does not
 *    (chronicle#81), so a log beside a state.bin with no branches.bin is
 *    refused as a torn copy: one checkpoint writes both files, so that shape
 *    is a branches.bin lost, and Chronicle would open it with main alone. A
 *    log with neither is left to Chronicle, which rebuilds both: a host from
 *    before chronicle 0.5, killed before its first sync, left that, with
 *    nothing lost. A log with no blobs/ at all is refused too: Chronicle
 *    makes blobs/ before the MANIFEST, so that is a copy that left the blobs;
 *  - a MANIFEST with none of records.log, state.bin and branches.bin, and
 *    beside it a blob, a shard directory under blobs/, state-indexes.bin, or
 *    no blobs/, is a copy or a move that didn't finish; Chronicle would open
 *    it as a store with no past (#738), so the host refuses it first. rsync
 *    makes blobs/ and its shard directories first, renames the files into
 *    place (LOCK, MANIFEST, branches.bin, records.log, state-indexes.bin,
 *    state.bin), and fills blobs/ last, so a copy it cut between the MANIFEST
 *    and branches.bin leaves the MANIFEST and the empty shard directories;
 *    other copiers order as they will;
 *  - a MANIFEST with an empty blobs/ and nothing else is what a create
 *    Chronicle stopped after its MANIFEST leaves (it writes the MANIFEST
 *    before records.log), which Chronicle completes on the next open; a cut
 *    rsync copy of a store with no blob looks the same, and is not told
 *    apart. A MANIFEST beside state.bin or branches.bin with no records.log,
 *    a log of 0 bytes beside a state.bin that holds heads, and a past file
 *    that is a link to nothing, Chronicle refuses in its own words. All of
 *    these go to JsStore.open, as a directory with no MANIFEST does.
 * Files are looked for with lstat, so a link to nothing counts as there and
 * reaches Chronicle, which names the link and its target.
 */
export const STORE_PAST_FILES = ['records.log', 'state.bin', 'branches.bin'] as const;

/** What stat says of `path`, or undefined where there is nothing there, or
 *  no directory on the way to it (a regular file where sessions/ should be). */
function statOf(path: string): Stats | undefined {
  try {
    return statSync(path);
  } catch {
    return undefined;
  }
}

/** Why `dir` is a torn copy of a store, which the host refuses itself; or
 *  undefined where it holds no MANIFEST, or an empty one, or is a store, or
 *  is Chronicle's to open: to refuse in its own words, or to complete. */
export function tornStoreReason(dir: string): string | undefined {
  const manifest = statOf(join(dir, 'MANIFEST'));
  if (manifest === undefined || manifest.size === 0) return undefined;
  const there = (file: string) => isThere(join(dir, file));
  const log = statOf(join(dir, 'records.log'));
  if (log !== undefined) {
    if (!there('blobs')) return NO_BLOBS_REASON;
    return log.size > 0 && there('state.bin') && !there('branches.bin') ? BRANCHLESS_REASON : undefined;
  }
  if (STORE_PAST_FILES.some(there)) return undefined;
  const blobs = statOf(join(dir, 'blobs'));
  const emptyBlobs = blobs?.isDirectory() === true && readdirSync(join(dir, 'blobs')).length === 0;
  if (emptyBlobs && !there('state-indexes.bin')) return undefined;
  return TORN_COPY_REASON;
}

const TORN_COPY_REASON = 'a MANIFEST is there and records.log, state.bin and branches.bin are not: a copy or a move of a store that ' +
  'didn\'t finish, which would open as a store with no past; copy the store again from its source, whole';
const BRANCHLESS_REASON = 'records.log holds records and state.bin is there, but branches.bin is not: one checkpoint writes both, ' +
  'and Chronicle rebuilds state.bin from the log but not the branches, so a branched resident would come back with main ' +
  'alone and its other branches\' turns lost; copy the store again from its source, whole. If this store never branched ' +
  '(a host on chronicle before 0.5, killed during its first save, left this shape), nothing is lost: open it once with ' +
  'context-manager\'s inspect-store, which writes a main-only branches.bin, and start again';
const NO_BLOBS_REASON = 'records.log is there and blobs/ is not: Chronicle makes blobs/ before the MANIFEST, so this is a copy ' +
  'or a move of a store that left its blobs behind; copy the store again from its source, whole; if the source\'s blobs/ ' +
  'is empty (a copier that skips empty directories leaves it out), make an empty blobs/ here instead';

export function noStoreRefusal(dir: string, look: StoreLook): string | null {
  if (!isThere(dir)) return null;
  const torn = tornStoreReason(dir);
  if (torn !== undefined) return noStoreWords(dir, look, torn);
  // A store that is there, and may be open, isn't opened a second time: a
  // MANIFEST, a records.log that holds records, and no past file that is a
  // link to nothing. Anything else with a MANIFEST is Chronicle's to speak
  // about or to complete (tornStoreReason): a log of 0 bytes beside a
  // state.bin that holds heads, a link to nothing, no records.log, an empty
  // MANIFEST. Nothing healthy holds such a directory open, so it is opened
  // here, as a directory with no MANIFEST is: at a switch that refusal has
  // to come before the running session is stopped. An empty store's log is
  // 0 bytes too, so it is opened; there is nothing in it to scan.
  const reachable = (file: string) => !isThere(join(dir, file)) || statOf(join(dir, file)) !== undefined;
  const log = statOf(join(dir, 'records.log'));
  if ((statOf(join(dir, 'MANIFEST'))?.size ?? 0) > 0 && log !== undefined && log.size > 0
    && reachable('state.bin') && reachable('branches.bin')) return null;
  // Chronicle takes its LOCK before it refuses, and makes the file where it
  // is missing: the words say so, so that "nothing was written" stays true.
  const hadLock = isThere(join(dir, 'LOCK'));
  let store: JsStore;
  try {
    store = JsStore.open({ path: dir });
  } catch (error) {
    return noStoreWords(dir, look, error instanceof Error ? error.message : String(error), !hadLock && isThere(join(dir, 'LOCK')));
  }
  store.close();
  return null;
}

function isThere(path: string): boolean {
  try {
    return lstatSync(path, { throwIfNoEntry: false }) !== undefined;
  } catch {
    return true;
  }
}

function noStoreWords(dir: string, look: StoreLook, reason: string, lockMade = false): string {
  const found = `is there, and no store opened in it (${reason}). Nothing was written there` +
    `${lockMade ? " but Chronicle's LOCK file, which its open takes before it refuses" : ''}.`;
  const ways = (again: string, empty: string, begins: string) =>
    `If that directory is on a volume, check that the volume is mounted, and ${again}. If no store is there and ` +
    `${empty}, remove that directory, and ${again}: the resident then ${begins}.`;
  switch (look.kind) {
    case 'start':
      return `Session "${look.session.name}" [${look.session.id}] wasn't started: its store directory, ${dir}, ` +
        `${found} ${ways('start again', 'the session is to begin empty', 'begins that session with no past')}`;
    case 'switch':
      return `Session "${look.session.name}" [${look.session.id}] wasn't switched to, and the session that runs goes ` +
        `on: its store directory, ${dir}, ${found} ` +
        ways('switch again', 'the session is to begin empty', 'begins that session with no past');
    case 'legacy':
      return `The store from before sessions wasn't moved, and nothing was started: ${dir} ${found} ` +
        ways('start again', 'the resident is to begin empty', 'begins with no past');
    default: {
      const _exhaustive: never = look;
      return _exhaustive;
    }
  }
}

export class SessionManager {
  private readonly dataDir: string;
  private readonly indexPath: string;
  private readonly sessionsDir: string;

  constructor(dataDir: string) {
    this.dataDir = dataDir;
    this.indexPath = join(dataDir, 'sessions.json');
    this.sessionsDir = join(dataDir, 'sessions');
  }

  load(): SessionIndex {
    if (!existsSync(this.indexPath)) {
      return { version: 1, activeSessionId: '', sessions: {} };
    }
    const raw = readFileSync(this.indexPath, 'utf-8');
    return JSON.parse(raw) as SessionIndex;
  }

  save(index: SessionIndex): void {
    mkdirSync(this.dataDir, { recursive: true, mode: PRIVATE_DIR_MODE });
    writeFileSync(this.indexPath, JSON.stringify(index, null, 2) + '\n');
  }

  private generateId(): string {
    return randomBytes(4).toString('hex');
  }

  createSession(name?: string): SessionMeta {
    const index = this.load();
    const id = this.generateId();
    const now = new Date().toISOString();

    const session: SessionMeta = {
      id,
      name: name ?? `Session ${Object.keys(index.sessions).length + 1}`,
      manuallyNamed: !!name,
      createdAt: now,
      lastAccessedAt: now,
    };

    // Not the store directory itself: a start refuses a store directory that
    // is there and holds no store (noStoreRefusal).
    mkdirSync(this.sessionsDir, { recursive: true, mode: PRIVATE_DIR_MODE });

    index.sessions[id] = session;
    index.activeSessionId = id;
    this.save(index);

    return session;
  }

  deleteSession(id: string): void {
    const index = this.load();
    if (!index.sessions[id]) {
      throw new Error(`Session "${id}" not found`);
    }
    if (index.activeSessionId === id) {
      throw new Error('Cannot delete the active session');
    }

    const storePath = this.getStorePath(id);
    if (existsSync(storePath)) {
      rmSync(storePath, { recursive: true, force: true });
    }

    delete index.sessions[id];
    this.save(index);
  }

  renameSession(id: string, name: string, manual = true): void {
    const index = this.load();
    const session = index.sessions[id];
    if (!session) {
      throw new Error(`Session "${id}" not found`);
    }

    session.name = name;
    if (manual) session.manuallyNamed = true;
    this.save(index);
  }

  getStorePath(id: string): string {
    return join(this.sessionsDir, id);
  }

  getImportSource(id: string): ImportSource | null {
    const path = join(this.sessionsDir, `${id}.import-source.json`);
    if (!existsSync(path)) return null;
    try {
      const parsed: unknown = JSON.parse(readFileSync(path, 'utf-8'));
      if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
        return null;
      }
      return parsed as ImportSource;
    } catch {
      return null;
    }
  }

  getActiveSession(): SessionMeta | null {
    const index = this.load();
    if (!index.activeSessionId) return null;
    return index.sessions[index.activeSessionId] ?? null;
  }

  setActiveSession(id: string): void {
    const index = this.load();
    if (!index.sessions[id]) {
      throw new Error(`Session "${id}" not found`);
    }
    index.activeSessionId = id;
    index.sessions[id]!.lastAccessedAt = new Date().toISOString();
    this.save(index);
  }

  findSession(nameOrId: string): SessionMeta | null {
    const index = this.load();
    if (index.sessions[nameOrId]) return index.sessions[nameOrId]!;
    for (const session of Object.values(index.sessions)) {
      if (session.name.toLowerCase() === nameOrId.toLowerCase()) return session;
    }
    for (const session of Object.values(index.sessions)) {
      if (session.id.startsWith(nameOrId)) return session;
    }
    return null;
  }

  listSessions(): SessionMeta[] {
    const index = this.load();
    return Object.values(index.sessions)
      .sort((a, b) => b.lastAccessedAt.localeCompare(a.lastAccessedAt));
  }

  migrateIfNeeded(): void {
    if (existsSync(this.indexPath)) return;

    const legacyStorePath = join(this.dataDir, 'store');
    if (!isThere(legacyStorePath)) return;
    const refused = noStoreRefusal(legacyStorePath, { kind: 'legacy' });
    if (refused !== null) throw new StartRefusal(refused);

    const id = this.generateId();
    const now = new Date().toISOString();

    mkdirSync(this.sessionsDir, { recursive: true, mode: PRIVATE_DIR_MODE });
    const newPath = join(this.sessionsDir, id);
    renameSync(legacyStorePath, newPath);

    const index: SessionIndex = {
      version: 1,
      activeSessionId: id,
      sessions: {
        [id]: {
          id,
          name: 'Initial Session',
          manuallyNamed: false,
          createdAt: now,
          lastAccessedAt: now,
        },
      },
    };

    this.save(index);
    console.log(`Migrated legacy store to session "${id}" (Initial Session)`);
  }

  updateMessageCount(id: string, count: number): void {
    const index = this.load();
    const session = index.sessions[id];
    if (session) {
      session.messageCount = count;
      this.save(index);
    }
  }
}
