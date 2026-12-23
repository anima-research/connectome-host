import { isAbsolute, resolve } from 'node:path';
import type { CliContext } from './connectome.js';
import { dataDirOf } from './host-socket.js';
import { maintenanceError } from './maintenance-errors.js';
import { GuardRefusal } from '../backup/guard.js';
import { SafetyError } from '../backup/files.js';
import { offline } from '../backup/offline.js';

export const BACKUP_USAGE = 'connectome backup [--data-dir D] --to NEW';

export const RESTORE_USAGE = 'connectome restore [--data-dir D] (--from GENERATION [--adopt-layout] [--apply] | --rollback [--adopt-layout [--preview]] | --abandon INTENT-ID)';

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
  const flags = new Set<string>();
  for (let i = 0; i < argv.length; i++) {
    const key = argv[i]!;
    if (flags.has(key) || values.has(key)) return null;
    if (op === 'restore' && ['--apply', '--rollback', '--adopt-layout', '--preview'].includes(key)) {
      flags.add(key);
      continue;
    }
    const value = argv[++i];
    if (!value) return null;
    if (op === 'restore' && key === '--abandon') {
      if (!/^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/.test(value)) return null;
    } else if (!['--data-dir', option].includes(key) || !isAbsolute(value) || value !== resolve(value) || value === '/') {
      return null;
    }
    values.set(key, value);
  }
  const path = values.get(option);
  const abandon = values.get('--abandon');
  const rollback = flags.has('--rollback');
  const apply = flags.has('--apply');
  const adopt = flags.has('--adopt-layout');
  const preview = flags.has('--preview');
  if (Number(Boolean(path)) + Number(Boolean(abandon)) + Number(rollback) !== 1) return null;
  if ((apply && !path) || (adopt && abandon) || (preview && !(rollback && adopt))) return null;
  return { path, data: values.get('--data-dir'), apply, rollback, abandon, adopt, preview };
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
    const { adoption, identities, plan, requestLayout } = await import('../backup/layout.js');
    const { capture, generationHeader, PublicationUnknown } = await import('../backup/generation.js');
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
          const result = rollback(ctx.root, data, undefined, args.adopt ? {
            preview: args.preview,
            report: identities => ctx.err('Rollback roots: ' + JSON.stringify(identities)),
          } : undefined);
          return print(0, args.preview ? 'checked' : 'rolled-back', result);
        }
        phase = 'layout';
        if (op === 'backup') requestLayout(data);
        const adopt = args.adopt ? adoption(data, generationHeader(args.path!, 'backup').layout) : undefined;
        const layout = plan(ctx.root, data, args.path!, adopt ?? (op === 'restore'));
        if (op === 'restore') {
          phase = 'verification';
          const report = adopt ? { identities: identities(adopt, layout) } : {};
          if (args.apply) {
            const result = apply(layout, args.path!, step => {
              if (step === 'intent') phase = 'apply';
            }, path => {
              ctx.err('Preimage: ' + path);
              if (adopt) ctx.err('Adopting layout: ' + JSON.stringify(report.identities));
            }, adopt);
            return print(0, 'restored', { ...result, ...report });
          }
          return print(0, 'checked', { ...preview(layout, args.path!, adopt), ...report });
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
    if (reason === 'nothing-pending') {
      ctx.err(remedy);
      return print(1, 'refused', { reason });
    }
    if (op === 'restore' && reason === 'missing-layout') {
      ctx.err('Do not start fresh: that can make the layout mismatch permanent. Verify the trusted generation and preview with --adopt-layout. See docs/OFFLINE.md.');
    } else if (args.rollback && reason === 'identity') {
      ctx.err(error instanceof SafetyError && error.message === 'changed device'
        ? 'Keep stopped. If devices were renumbered, inspect restore --rollback --adopt-layout --preview and independently confirm the mounts before adopting. See docs/OFFLINE.md.'
        : 'Keep stopped. Reinstate the original directories, mounts and ownership or follow manual recovery in docs/OFFLINE.md.');
    } else if (reason === 'identity' && args.adopt) {
      ctx.err('Reinstate the original paths, filesystem types and ownership before previewing again. See docs/OFFLINE.md.');
    } else if (reason === 'identity' && op === 'backup') {
      ctx.err('Check the original paths and ownership. If correct, start normally, stop cleanly and retry backup.');
    } else ctx.err(remedy);
    if (phase === 'apply') ctx.err('Keep stopped. If restore is pending, verify storage and use restore --rollback.');
    const failed = phase === 'apply' || phase === 'rollback' ||
      (phase === 'capture' && ['capture', 'verification', 'space', 'permissions'].includes(reason));
    return print(1, failed ? 'failed' : 'refused', { reason });
  }
}
