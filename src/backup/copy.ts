import fs, {
  chmodSync, chownSync, closeSync, constants, fstatSync, fsyncSync, mkdirSync, openSync,
} from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { dlopen } from 'bun:ffi';
import type { Entry } from './inventory.js';
import type { Layout } from './layout.js';
import { requireSafe, stream, sync } from './files.js';

const libc = dlopen('libc.so.6', {
  renameat2: { args: ['i32', 'cstring', 'i32', 'cstring', 'u32'], returns: 'i32' },
  utimensat: { args: ['i32', 'cstring', 'ptr', 'i32'], returns: 'i32' },
});
const cwd = -100;

export function publish(from: string, to: string) {
  const noReplace = 1;
  requireSafe(libc.symbols.renameat2(cwd, Buffer.from(from + '\0'), cwd, Buffer.from(to + '\0'), noReplace) === 0,
    'publication refused');
}

export function space(path: string, entries: Entry[], copies = 1) {
  const { bavail, bsize, files, ffree } = fs.statfsSync(path, { bigint: true });
  const blocks = entries.reduce((sum, e) => sum + 1n + (e.type === 'file' ? BigInt(e.size) / bsize : 0n), 0n);
  requireSafe(bavail > blocks * BigInt(copies) && (files === 0n || ffree > BigInt(entries.length * copies)), 'insufficient space');
}

export function withRoots<T>(layout: Layout, work: (paths: string[]) => T, selected?: Set<number>): T {
  const handles: number[] = [];
  try {
    const paths = layout.slots.map((slot, i) => {
      if (selected && !selected.has(i)) return '';
      const fd = openSync(slot.tree ? slot.path : dirname(slot.path),
        constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
      handles.push(fd);
      const stat = fstatSync(fd, { bigint: true });
      requireSafe([stat.dev, stat.ino, stat.uid, stat.gid, stat.mode].join(':') === slot.identity, 'changed root');
      const path = '/proc/self/fd/' + fd;
      return slot.tree ? path : join(path, basename(slot.path));
    });
    return work(paths);
  } finally {
    for (const handle of handles) closeSync(handle);
  }
}

export function copyFile(source: string, target: string, entry: Entry & { type: 'file' }) {
  const fd = openSync(target, 'wx', 0o600);
  try {
    const hash = stream(source, bytes => {
      requireSafe(fs.writeSync(fd, bytes) === bytes.length, 'short write');
    });
    requireSafe(hash === entry.hash && fstatSync(fd).size === entry.size, 'source changed');
    chownSync(target, entry.uid, entry.gid);
    chmodSync(target, entry.mode);
    const ns = BigInt(entry.mtime);
    const seconds = ns / 1000000000n;
    const times = new BigInt64Array([seconds, ns % 1000000000n, seconds, ns % 1000000000n]);
    requireSafe(libc.symbols.utimensat(cwd, Buffer.from(target + '\0'), times, 0) === 0, 'timestamp unsupported');
    fsyncSync(fd);
  } finally { closeSync(fd); }
}

export function copyEntries(entries: Entry[], source: (entry: Entry) => string, target: (entry: Entry) => string) {
  for (const entry of entries) {
    if (entry.type === 'directory') mkdirSync(target(entry), { mode: 0o700 });
    else copyFile(source(entry), target(entry), entry);
  }
  for (const entry of [...entries].reverse()) {
    if (entry.type !== 'directory') continue;
    const dir = target(entry);
    chownSync(dir, entry.uid, entry.gid);
    chmodSync(dir, entry.mode);
    sync(dir);
  }
}
