import { constants, closeSync, lstatSync, openSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { dlopen } from 'bun:ffi';
import type { Layout } from './layout.js';
import { component, present, requireSafe, stream } from './files.js';
import { CONTROL, linuxLock } from './guard.js';

const libc = dlopen('libc.so.6', { llistxattr: { args: ['cstring', 'ptr', 'usize'], returns: 'i64' } });

export function metadata(path: string) {
  const stat = lstatSync(path, { bigint: true });
  const dir = stat.isDirectory();
  const mode = Number(stat.mode & 0o7777n);
  requireSafe((dir || (stat.isFile() && stat.nlink === 1n)) && Number(stat.uid) === process.getuid!() &&
    stat.size <= BigInt(Number.MAX_SAFE_INTEGER) && !(mode & 0o7000), 'unsupported entry');
  requireSafe(!dir || !(mode & 0o022), 'shared directory');
  requireSafe(Number(libc.symbols.llistxattr(Buffer.from(path + '\0'), null, 0)) === 0, 'extended attributes');
  return { dir, mode, uid: Number(stat.uid), gid: Number(stat.gid), size: Number(stat.size), mtime: String(stat.mtimeNs) };
}

export type Entry = {
  slot: number;
  path: string;
  mode: number;
  uid: number;
  gid: number;
} & ({ type: 'directory' } | { type: 'file'; size: number; mtime: string; hash: string });

export function names(dir: string) {
  const list = readdirSync(dir).sort();
  for (const name of list) component(name);
  return list;
}

export function inventory(layout: Layout, items?: string, selected?: Set<number>): Entry[] {
  const entries: Entry[] = [];
  for (const [slot, target] of layout.slots.entries()) {
    if (selected && !selected.has(slot)) continue;
    const base = items ? join(items, String(slot)) : target.path;
    if (!target.tree && !present(base)) continue;
    function visit(path: string) {
      const file = join(base, path);
      const { dir, mode, uid, gid, size, mtime } = metadata(file);
      if (!path) requireSafe(dir === target.tree, 'wrong slot type');
      const info = { slot, path, mode, uid, gid };
      if (!dir) {
        requireSafe(!/(^|\/)\.git$|(^|\/)objects\/info\/alternates$|(^|\/)commondir$/.test(path), 'external Git state');
        if (slot === 0 && /^sessions\/[^/]+\/LOCK$/.test(path)) {
          const fd = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW);
          try { linuxLock(fd); } finally { closeSync(fd); }
        }
        entries.push({ ...info, type: 'file', size, mtime, hash: stream(file) });
        return;
      }
      entries.push({ ...info, type: 'directory' });
      for (const name of names(file)) {
        if (!path && name === '.connectome-update') {
          const scratch = join(file, name);
          requireSafe(!items && metadata(scratch).dir, 'unsupported entry');
          for (const area of ['set-aside', 'staging']) {
            const parent = join(scratch, area);
            if (!present(parent)) continue;
            requireSafe(metadata(parent).dir, 'unsupported entry');
            requireSafe(readdirSync(parent).length === 0, 'go back areas');
          }
          continue;
        }
        if (!path && slot === 0) {
          if (!items && name === CONTROL) continue;
          requireSafe(![CONTROL, 'self-restart.json', 'headless.pid', 'fleet-children.json', 'ipc.sock',
            'quarantine.sock', 'idle-stop.sock'].includes(name) && !/^\.[qi]-/.test(name), 'reserved entry');
        }
        const relative = join(path, name);
        requireSafe(!layout.sockets.includes(join(target.path, relative)), 'reserved socket');
        requireSafe(!/(^|\/)\.git\/worktrees$/.test(relative), 'linked Git worktree');
        visit(relative);
      }
    }
    visit('');
  }
  return entries;
}

export function sessions(data: string) {
  requireSafe(!present(join(data, 'store')), 'legacy store');
  const index = JSON.parse(readFileSync(join(data, 'sessions.json'), 'utf8'));
  requireSafe(index.version === 1 && typeof index.activeSessionId === 'string' &&
    index.sessions && typeof index.sessions === 'object' && !Array.isArray(index.sessions) &&
    Object.hasOwn(index.sessions, index.activeSessionId), 'invalid session index');
  const ids = Object.keys(index.sessions).sort();
  const dir = join(data, 'sessions');
  for (const id of ids) {
    component(id);
    const meta = index.sessions[id];
    requireSafe(meta?.id === id && typeof meta.name === 'string' && typeof meta.manuallyNamed === 'boolean' &&
      typeof meta.createdAt === 'string' && typeof meta.lastAccessedAt === 'string', 'invalid session');
    requireSafe(lstatSync(join(dir, id), { throwIfNoEntry: false })?.isDirectory() &&
      lstatSync(join(dir, id, 'MANIFEST'), { throwIfNoEntry: false })?.isFile(), 'missing store');
  }
  for (const name of names(dir)) {
    if (ids.includes(name)) continue;
    const match = /^(.+)\.import-source\.json$/.exec(name);
    requireSafe(match && ids.includes(match[1]!), 'orphan session');
    const source = JSON.parse(readFileSync(join(dir, name), 'utf8'));
    requireSafe(source && typeof source === 'object' && !Array.isArray(source), 'invalid import source');
    for (const [key, value] of Object.entries(source)) {
      requireSafe(key === 'branched' ? typeof value === 'boolean' :
        ['originalMessageCount', 'importedMessageCount'].includes(key) ? Number.isSafeInteger(value) :
        (key === 'summary' && value === null) || typeof value === 'string', 'invalid import field');
    }
  }
  return { ids, active: index.activeSessionId as string };
}
