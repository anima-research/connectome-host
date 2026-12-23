import {
  closeSync, constants, fsyncSync, lstatSync, openSync, readFileSync, readSync, renameSync, writeFileSync,
} from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { createHash, randomUUID } from 'node:crypto';

export class SafetyError extends Error {}

export class MissingRoot extends SafetyError {
  constructor(readonly path: string) {
    super('missing root');
  }
}

export function requireSafe(ok: unknown, reason: string): asserts ok {
  if (!ok) throw new SafetyError(reason);
}

export function present(path: string) {
  return lstatSync(path, { throwIfNoEntry: false }) !== undefined;
}

export function component(name: string) {
  requireSafe(name && name !== '.' && name !== '..' && !/[\x00-\x1f/\uFFFD]/.test(name), 'unsafe name');
}

export function canonical(path: string) {
  requireSafe(path === resolve(path) && path !== '/', 'absolute canonical path required');
  let parent = '/';
  for (const name of path.slice(1).split('/')) {
    component(name);
    parent = join(parent, name);
    requireSafe(!lstatSync(parent, { throwIfNoEntry: false })?.isSymbolicLink(), 'symbolic link');
  }
  return path;
}

export function inside(path: string, dir: string) {
  return path === dir || path.startsWith(dir + '/');
}

export function overlap(a: string, b: string) {
  return inside(a, b) || inside(b, a);
}

export function identity(path: string, privateDir = false) {
  const stat = lstatSync(canonical(path), { bigint: true });
  requireSafe(stat.isDirectory() && Number(stat.uid) === process.getuid!() &&
    !(Number(stat.mode) & (privateDir ? 0o077 : 0o022)), 'unsafe directory');
  return [stat.dev, stat.ino, stat.uid, stat.gid, stat.mode].join(':');
}

export function sync(path: string) {
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW);
  try { fsyncSync(fd); } finally { closeSync(fd); }
}

export function atomic(path: string, value: unknown) {
  const temp = join(dirname(path), '.write-' + randomUUID());
  writeFileSync(temp, JSON.stringify(value), { flag: 'wx', mode: 0o600 });
  sync(temp);
  renameSync(temp, path);
  sync(dirname(path));
}

export function digest(value: string | Buffer) {
  return createHash('sha256').update(value).digest('hex');
}

export function stream(path: string, put?: (bytes: Buffer) => void) {
  const hash = createHash('sha256');
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW);
  try {
    const buffer = Buffer.allocUnsafe(128 * 1024);
    for (;;) {
      const n = readSync(fd, buffer, 0, buffer.length, null);
      if (!n) return hash.digest('hex');
      const chunk = buffer.subarray(0, n);
      hash.update(chunk);
      put?.(chunk);
    }
  } finally { closeSync(fd); }
}

export function fileHash(path: string) {
  if (!present(canonical(path))) return null;
  requireSafe(lstatSync(path).isFile(), 'not a file');
  return stream(path);
}

export function mounts() {
  const rows = readFileSync('/proc/self/mountinfo', 'utf8').trim().split('\n');
  const decode = (s: string) => s.replace(/\\([0-7]{3})/g, (_, code) => String.fromCharCode(parseInt(code, 8)));
  return rows.map(row => {
    const fields = row.split(' ');
    requireSafe(fields.length >= 10, 'invalid mount table');
    return { root: decode(fields[3]!), path: decode(fields[4]!) };
  });
}
