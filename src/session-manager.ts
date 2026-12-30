import { closeSync, existsSync, lstatSync, mkdirSync, openSync, readFileSync, writeFileSync, renameSync, rmSync } from 'node:fs';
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

const reasonOf = (error: unknown): string => (error instanceof Error ? error.message : String(error)).replace(/\.$/, '');

export class SessionManager {
  private readonly dataDir: string;
  private readonly indexPath: string;
  private readonly sessionsDir: string;
  /** The session a switch opened that the index couldn't be given: the active one in this process until a save holds it. */
  private unsaved: SessionMeta | null = null;
  /** The store last opened for each session. One stays open past its session when its framework didn't stop. Held
   *  weakly: such a store is unlocked only once it is collected, which this record mustn't prevent. */
  private readonly stores = new Map<string, WeakRef<{ isClosed(): boolean }>>();

  constructor(dataDir: string) {
    this.dataDir = dataDir;
    this.indexPath = join(dataDir, 'sessions.json');
    this.sessionsDir = join(dataDir, 'sessions');
  }

  load(): SessionIndex {
    const index = this.read();
    const open = this.unsaved && index.sessions[this.unsaved.id];
    if (open) {
      index.activeSessionId = open.id;
      open.lastAccessedAt = this.unsaved!.lastAccessedAt;
    }
    return index;
  }

  /** The index as it is on disk, which the next start reads. */
  private read(): SessionIndex {
    if (!existsSync(this.indexPath)) {
      return { version: 1, activeSessionId: '', sessions: {} };
    }
    const raw = readFileSync(this.indexPath, 'utf-8');
    return JSON.parse(raw) as SessionIndex;
  }

  save(index: SessionIndex): void {
    mkdirSync(this.dataDir, { recursive: true, mode: PRIVATE_DIR_MODE });
    writeFileSync(this.indexPath, JSON.stringify(index, null, 2) + '\n');
    if (index.activeSessionId === this.unsaved?.id) this.unsaved = null;
  }

  /** Throws unless the index is there and opens for writing, before a switch touches the session that runs. It
   *  doesn't ask whether the disk has room. */
  checkWritable(): void {
    try {
      closeSync(openSync(this.indexPath, 'r+'));
      if (this.unsaved) this.save(this.load());
    } catch (error) {
      throw new Error(`the session index can't be written, so the switch isn't started: ${reasonOf(error)}`, { cause: error });
    }
  }

  private generateId(): string {
    return randomBytes(4).toString('hex');
  }

  /** `markActive` false leaves the index's active session as it is, for a session a switch has yet to open. */
  createSession(name?: string, markActive = true): SessionMeta {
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
    if (markActive) index.activeSessionId = id;
    this.save(index);

    return session;
  }

  /** Told of each store the host opens, so that its session isn't deleted while it is open. */
  storeOpened(id: string, store: { isClosed(): boolean }): void {
    for (const known of [...this.stores.keys()]) this.storeIsOpen(known);
    this.stores.set(id, new WeakRef(store));
  }

  /** Forgets the store of `id` once it is closed or collected. */
  private storeIsOpen(id: string): boolean {
    if (this.stores.get(id)?.deref()?.isClosed() === false) return true;
    this.stores.delete(id);
    return false;
  }

  deleteSession(id: string): void {
    const index = this.load();
    if (!index.sessions[id]) {
      throw new Error(`Session "${id}" not found`);
    }
    if (index.activeSessionId === id) {
      throw new Error('Cannot delete the active session');
    }
    if (this.storeIsOpen(id)) {
      throw new Error('Cannot delete a session whose store this host still has open; try again after a restart');
    }

    // Until the choice of the open session is saved, `id` may be the session the next start opens.
    if (this.unsaved) this.save(index);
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
    if (this.unsaved) {
      try {
        return this.load().sessions[this.unsaved.id] ?? this.unsaved;
      } catch {
        return this.unsaved;
      }
    }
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

  /** Makes `session`, which a switch has opened, the active one, whether or not the index can be written. Gives why
   *  the index doesn't name it, for the log, or null when it does. */
  activateOpened(session: SessionMeta): string | null {
    this.unsaved = null;
    try {
      this.setActiveSession(session.id);
    } catch (error) {
      if (this.nextStartOpens()?.id === session.id) return null;
      this.unsaved = { ...session, lastAccessedAt: new Date().toISOString() };
      return reasonOf(error);
    }
    return null;
  }

  private nextStartOpens(): SessionMeta | undefined {
    try {
      const index = this.read();
      return index.sessions[index.activeSessionId];
    } catch {
      return undefined;
    }
  }

  /** What to say while the index doesn't name the session a switch opened, or null. The log has the reason: it can
   *  hold a path, and a fleet child's answers reach its parent's agent. */
  unsavedWarning(): string | null {
    if (!this.unsaved) return null;
    const { name, id } = this.unsaved;
    const next = this.nextStartOpens();
    return `Warning: session ${name} [${id}] is open, but that choice wasn't saved (the host logged why). A restart ` +
      (next ? `would open the earlier session, ${next.name} [${next.id}].` : "wouldn't open this session.");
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
