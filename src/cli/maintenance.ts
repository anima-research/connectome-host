import { isAbsolute, resolve } from 'node:path';
import type { CliContext } from './connectome.js';
import { dataDirOf } from './host-socket.js';
import { maintenanceError } from './maintenance-errors.js';
import { GuardRefusal } from '../backup/guard.js';
import { offline } from '../backup/offline.js';

export const BACKUP_USAGE = 'connectome backup [--data-dir D] --to NEW';

export const RESTORE_USAGE = 'connectome restore [--data-dir D] (--from GENERATION [--apply] | --rollback | --abandon INTENT-ID)';

type Operation = 'backup' | 'restore';

function glibcVersion() {
  const { dlopen } = require('bun:ffi') as typeof import('bun:ffi');
  const libc = dlopen('libc.so.6', { gnu_get_libc_version: { args: [], returns: 'cstring' } });
  try { return String(libc.symbols.gnu_get_libc_version()); }
  finally { libc.close(); }
}

export function checkPlatform(version = glibcVersion()) {
  const [major, minor] = version.split('.').map(Number);
  if (!(major > 2 || (major === 2 && minor >= 28))) {
    throw new GuardRefusal('unsupported', 'Offline maintenance requires glibc 2.28 or newer.');
  }
}

function parse(op: Operation, argv: string[]) {
  const option = op === 'backup' ? '--to' : '--from';
  const values = new Map<string, string>();
  let apply = false;
  let rollback = false;
  let abandon: string | undefined;
  for (let i = 0; i < argv.length; i++) {
    const key = argv[i]!;
    if (op === 'restore' && key === '--abandon') {
      if (abandon) return null;
      abandon = argv[++i];
      if (rollback || apply || !abandon || !/^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/.test(abandon)) return null;
      continue;
    }
    if (op === 'restore' && !apply && !rollback && ['--apply', '--rollback'].includes(key)) {
      apply = key === '--apply';
      rollback = key === '--rollback';
      continue;
    }
    const path = argv[++i];
    if (!['--data-dir', option].includes(key) || values.has(key) || !path ||
        !isAbsolute(path) || path !== resolve(path) || path === '/') return null;
    values.set(key, path);
  }
  const path = values.get(option);
  if (abandon ? (apply || rollback || path) : rollback === Boolean(path)) return null;
  return { path, data: values.get('--data-dir'), apply, rollback, abandon };
}

export const backup = (ctx: CliContext) => maintenance('backup', ctx);
export const restore = (ctx: CliContext) => maintenance('restore', ctx);

async function maintenance(op: Operation, ctx: CliContext): Promise<number> {
  const print = (status: number, result: string, fields: object) => {
    ctx.out(JSON.stringify({ op, result, ...fields }));
    return status;
  };
  const args = parse(op, ctx.argv);
  if (!args || (!ctx.root && !args.data)) {
    ctx.err('Usage: ' + (op === 'backup' ? BACKUP_USAGE : RESTORE_USAGE) + ' (canonical absolute paths; --data-dir required outside an install)');
    return print(2, 'refused', { reason: 'usage' });
  }
  let phase = 'installation';
  try {
    const data = ctx.root ? dataDirOf(ctx.root) : args.data!;
    if (args.data && data !== args.data) throw new Error('conflicting data directory');
    phase = 'platform';
    if (process.platform !== 'linux') throw new Error('unsupported platform');
    checkPlatform();
    const { plan, requestLayout } = await import('../backup/layout.js');
    const { capture, PublicationUnknown } = await import('../backup/generation.js');
    const { preview } = await import('../backup/preview.js');
    const { apply, rollback, abandon, CommitUnknown } = await import('../backup/restore.js');
    phase = 'exclusion';
    try {
      return offline(ctx.root, data, () => {
        if (args.abandon) {
          phase = 'abandon';
          const result = abandon(ctx.root, data, args.abandon);
          ctx.err('Guard cleared WITHOUT rollback. Keep stopped: listed paths may be inconsistent. Recover manually before starting.');
          return print(0, 'abandoned', result);
        }
        if (args.rollback) {
          phase = 'rollback';
          return print(0, 'rolled-back', rollback(ctx.root, data));
        }
        phase = 'layout';
        if (op === 'backup') requestLayout(data);
        const layout = plan(ctx.root, data, args.path!, op === 'restore');
        if (op === 'restore') {
          phase = 'verification';
          if (args.apply) {
            return print(0, 'restored', apply(layout, args.path!, step => {
              if (step === 'intent') phase = 'apply';
            }, path => ctx.err('Preimage: ' + path)));
          }
          return print(0, 'checked', preview(layout, args.path!));
        }
        phase = 'capture';
        const { manifest, hash } = capture(layout, args.path!);
        return print(0, 'backed-up', {
          generation: manifest.generation, digest: hash, sessions: manifest.index.ids.length, entries: manifest.entries.length,
        });
      }, args.rollback || Boolean(args.abandon));
    } catch (error) {
      if (error instanceof CommitUnknown) {
        ctx.err('Restore commit uncertain. Keep stopped and reconcile the intent and both inventories.');
        return print(1, 'unknown', { reason: 'commit' });
      }
      if (error instanceof PublicationUnknown) {
        ctx.err('Publication uncertain. Check the destination and storage before use.');
        return print(1, 'unknown', { reason: 'publication' });
      }
      throw error;
    }
  } catch (error) {
    const { reason, remedy } = maintenanceError(error, phase);
    ctx.err(remedy);
    if (phase === 'apply' || phase === 'rollback') ctx.err('Keep stopped. If restore is pending, verify storage and use restore --rollback.');
    const failed = phase === 'apply' || phase === 'rollback' ||
      (phase === 'capture' && ['capture', 'verification', 'space', 'permissions'].includes(reason));
    return print(1, failed ? 'failed' : 'refused', { reason });
  }
}
