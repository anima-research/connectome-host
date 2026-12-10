import { closeSync, fchmodSync, fsyncSync, lstatSync, mkdirSync, openSync, realpathSync, renameSync, statSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';

/**
 * Writes `value` as JSON to `path` whole: to a file beside it, then renamed
 * over it, so a host or a machine that stops mid-write leaves what was
 * there, and a reader never sees half a write (#740). A link is followed to
 * its target, which the rename replaces. `mode` is the file's on creation (and, with `existing: 'set'`, on every write);
 * otherwise a file that exists keeps its own mode (an operator may have
* widened it on purpose), set on the new file before the rename. `replacer` is
 * JSON.stringify's. Every JSON file the host rewrites goes through here, by
 * test (test/json-written-whole.test.ts).
 */
export function writeJsonWhole(
  path: string,
  value: unknown,
  options: { mode?: number; existing?: 'keep' | 'set'; replacer?: (key: string, value: unknown) => unknown } = {},
): void {
  const target = isLink(path) ? realpathSync(path) : path;
  mkdirSync(dirname(target), { recursive: true });
  const tmp = `${target}.tmp-${process.pid}`;
  // `existing: 'keep'` (the default) gives a file that exists its own mode, which an operator may have
  // widened; `'set'` holds it to `mode` on every write, as a file that carries secrets is.
  const kept = options.existing === 'set' ? undefined : modeOf(target);
  const fd = openSync(tmp, 'w', kept ?? options.mode ?? 0o666);
  try {
    // The umask shapes a creation mode; a mode to keep or to hold is set exactly.
    if (kept !== undefined) fchmodSync(fd, kept);
    else if (options.existing === 'set' && options.mode !== undefined) fchmodSync(fd, options.mode);
    writeFileSync(fd, JSON.stringify(value, options.replacer, 2) + '\n');
    // Synced before the rename, as lessons' writeShared does, so a machine
    // that goes down finds the old file or this one, whole.
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
  renameSync(tmp, target);
}

function modeOf(path: string): number | undefined {
  try {
    return statSync(path).mode & 0o777;
  } catch {
    return undefined;
  }
}

function isLink(path: string): boolean {
  try {
    return lstatSync(path).isSymbolicLink();
  } catch {
    return false;
  }
}
