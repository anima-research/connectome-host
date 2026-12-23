import { closeSync, constants, lstatSync, openSync, statSync } from 'node:fs';
import { constants as os } from 'node:os';
import { join, resolve } from 'node:path';

export const CONTROL = '.host-backup';
export const PENDING = 'pending.json';
export const PENDING_REMEDY = 'Keep stopped. Check storage and use restore --rollback for an intact preimage. For changed mounts, missing or replaced roots, invalid pending.json or lost or damaged evidence see docs/OFFLINE.md. Never delete the guard.';

export class GuardRefusal extends Error {
  constructor(readonly reason: 'control' | 'pending' | 'busy' | 'unsupported', message: string) {
    super(message);
  }
}

export function checkPending(data: string): void {
  const dir = join(data, CONTROL);
  const control = lstatSync(dir, { throwIfNoEntry: false });
  if (control && !control.isDirectory()) throw new GuardRefusal('control', `Inspect the invalid backup control directory at ${dir}.`);
  if (lstatSync(join(dir, PENDING), { throwIfNoEntry: false })) {
    throw new GuardRefusal('pending', `restore pending in ${dir}. ${PENDING_REMEDY}`);
  }
}

function flock(fd: number): number {
  const { dlopen, read } = require('bun:ffi') as typeof import('bun:ffi');
  const libc = dlopen('libc.so.6', {
    flock: { args: ['i32', 'i32'], returns: 'i32' },
    __errno_location: { args: [], returns: 'ptr' },
  });
  try {
    const errno = libc.symbols.__errno_location()!;
    const exclusiveNonblocking = 2 | 4;
    return libc.symbols.flock(fd, exclusiveNonblocking) === 0 ? 0 : read.i32(errno);
  } finally {
    libc.close();
  }
}

export function linuxLock(fd: number, acquire = flock, path = 'store'): void {
  let errno: number;
  try {
    errno = acquire(fd);
  } catch {
    throw new GuardRefusal('unsupported', 'Directory locking requires Linux with glibc.');
  }
  if (errno === os.errno.EWOULDBLOCK) {
    throw new GuardRefusal('busy', `data directory busy (${path}); wait for the other process to finish.`);
  }
  if (errno !== 0) throw new GuardRefusal('unsupported', 'Check filesystem support for flock.');
}

export function lockData(data: string, operation: 'start' | 'offline' | 'rollback' = 'start', acquire = flock): () => void {
  let fd: number | undefined;
  try {
    if (process.platform !== 'linux') throw new GuardRefusal('unsupported', 'Offline operations require Linux.');
    fd = openSync(data, constants.O_RDONLY | constants.O_DIRECTORY);
    linuxLock(fd, acquire, resolve(data));
  } catch (error) {
    if (fd !== undefined) closeSync(fd);
    if (operation !== 'start' || !(error instanceof GuardRefusal) || error.reason !== 'unsupported') throw error;
    checkPending(data);
    return () => {};
  }
  try {
    if (operation !== 'rollback') checkPending(data);
    return () => closeSync(fd);
  } catch (error) {
    closeSync(fd);
    throw error;
  }
}

export function lockExisting(data: string): (() => void) | undefined {
  return statSync(data, { throwIfNoEntry: false })?.isDirectory() ? lockData(data) : undefined;
}
