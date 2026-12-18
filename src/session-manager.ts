import { existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { randomBytes } from 'node:crypto';
import { JsStore } from '@animalabs/chronicle';
import { PRIVATE_DIR_MODE } from './update/data-swap.js';
import { StartRefusal } from './update/host.js';
import { installRootFromEnv, writeJsonAtomic } from './update/contract.js';

export interface SessionMeta {
  id: string;
  name: string;
  manuallyNamed: boolean;
  createdAt: string;
  lastAccessedAt: string;
  messageCount?: number;
}

/** The index can't be read as one: the message names the file, what it holds, where the sessions'
 *  stores are and the way out. The start prints it as a refusal (one line, exit 1); /session and an
 *  update's store audit report it as their own error. */
export class SessionsIndexUnreadable extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'SessionsIndexUnreadable';
  }
}

/** Why an entry of the index isn't one the host's readers can use, or undefined when it is. */
function entryFault(entry: unknown): string | undefined {
  if (entry === null || typeof entry !== 'object' || Array.isArray(entry)) return `is ${entry === null ? 'null' : Array.isArray(entry) ? 'an array' : `a ${typeof entry}`}, not an object`;
  const e = entry as Record<string, unknown>;
  // The id may differ from the key: a start finds the store by the id the
  // entry holds, and the audit by both (update-audit-stores' test), so a
  // mismatch is a session the index names twice, not a file the host didn't write.
  for (const field of ['id', 'name', 'createdAt', 'lastAccessedAt'] as const) {
    if (typeof e[field] !== 'string') return `has no string ${JSON.stringify(field)}`;
  }
  return undefined;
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

export function noStoreRefusal(dir: string, look: StoreLook): string | null {
  if (!isThere(dir) || existsSync(join(dir, 'MANIFEST'))) return null;
  let store: JsStore;
  try {
    store = JsStore.open({ path: dir });
  } catch (error) {
    return noStoreWords(dir, look, error instanceof Error ? error.message : String(error));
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

function noStoreWords(dir: string, look: StoreLook, reason: string): string {
  const found = `is there, and no store opened in it (${reason}). Nothing was written there.`;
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
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch (error) {
      // A host or a machine that stopped while the index was being written left it empty or cut
      // short (#740), or a hand edit did. Named with the file: the stack of a parse error names none.
      throw this.unreadable(`${error instanceof Error ? error.message : String(error)}; ${raw.length === 0 ? 'the file is empty' : `${raw.length} characters`}`);
    }
    const sessions = parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed) ? (parsed as { sessions?: unknown }).sessions : undefined;
    if (sessions === null || typeof sessions !== 'object' || Array.isArray(sessions)) {
      const what = parsed === null ? 'null' : Array.isArray(parsed) ? 'an array' : typeof parsed !== 'object' ? `a ${typeof parsed}` : 'an object without a "sessions" object';
      throw this.unreadable(`it parses, but as ${what}`);
    }
    // The fields every reader of an entry uses: a listing sorts on lastAccessedAt, a switch by name finds
    // on name, the store path is built from id. An entry without them would fail later with a stack
    // naming no file, which is what this refusal is for.
    const active = (parsed as { activeSessionId?: unknown }).activeSessionId;
    if (typeof active !== 'string') throw this.unreadable(`it parses, but its "activeSessionId" is ${active === undefined ? 'missing' : `a ${typeof active}`}, not a string`);
    for (const [key, entry] of Object.entries(sessions as Record<string, unknown>)) {
      const fault = entryFault(entry);
      if (fault !== undefined) throw this.unreadable(`it parses, but its entry ${JSON.stringify(key)} ${fault}`);
    }
    return parsed as SessionIndex;
  }

  private unreadable(why: string): SessionsIndexUnreadable {
    let ids: string[] = [];
    try {
      ids = readdirSync(this.sessionsDir, { withFileTypes: true }).filter((d) => d.isDirectory()).map((d) => d.name).sort();
    } catch { /* no sessions directory: nothing to list */ }
    const shown = ids.length > 8 ? `${ids.slice(0, 8).join(', ')}, …` : ids.join(', ');
    const root = installRootFromEnv();
    return new SessionsIndexUnreadable(
      `The sessions index, ${this.indexPath}, isn't the JSON the host wrote (${why}). ` +
      `It is as it was, and the sessions' stores are untouched in ${this.sessionsDir}` +
      (ids.length > 0 ? ` (${ids.length} session director${ids.length === 1 ? 'y' : 'ies'}, named by id: ${shown})` : '') + '. ' +
      'To go on, move the file aside: the next start begins a new session, and those sessions stay unlisted until an index names ' +
      'them (an object with "version": 1, a string "activeSessionId" and a "sessions" object keyed by id, each entry an object ' +
      'with string "id", "name", "createdAt" and "lastAccessedAt"). ' +
      (root !== null
        ? `Where this install has switched releases, an update's copy of the data directory is under ${join(root, 'copy')}, whose copy.json names each copied item's path and which release and time the copy is from; it lists no session made since.`
        : "This host wasn't started through an install's entry point, so it can't name a copy; if it is a fleet child of an install that has switched releases since the child first ran, its data directory is in that install's copy, under <install root>/copy."),
    );
  }

  /** Written whole (writeJsonAtomic), so a stop mid-write leaves the index as it was (#740). */
  save(index: SessionIndex): void {
    mkdirSync(this.dataDir, { recursive: true, mode: PRIVATE_DIR_MODE });
    // An index an operator narrowed keeps its mode, and one that is a link is written through it, as the in-place write did.
    writeJsonAtomic(this.indexPath, index, undefined, { keepMode: true, followLink: true });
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
