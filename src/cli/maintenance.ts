import { isAbsolute, resolve } from 'node:path';
import type { CliContext } from './connectome.js';
import { dataDirOf } from './host-socket.js';
import { maintenanceError } from './maintenance-errors.js';
import { offline } from '../backup/offline.js';

export const BACKUP_USAGE = 'connectome backup [--data-dir D] --to NEW';

function parse(argv: string[]) {
  const values = new Map<string, string>();
  for (let i = 0; i < argv.length; i += 2) {
    const key = argv[i]!;
    const path = argv[i + 1];
    if (!['--data-dir', '--to'].includes(key) || values.has(key) || !path ||
        !isAbsolute(path) || path !== resolve(path) || path === '/') return null;
    values.set(key, path);
  }
  const path = values.get('--to');
  return path ? { path, data: values.get('--data-dir') } : null;
}

export async function backup(ctx: CliContext): Promise<number> {
  const print = (status: number, result: string, fields: object) => {
    ctx.out(JSON.stringify({ op: 'backup', result, ...fields }));
    return status;
  };
  const args = parse(ctx.argv);
  if (!args || (!ctx.root && !args.data)) {
    ctx.err('Usage: ' + BACKUP_USAGE + ' (canonical absolute paths; --data-dir required outside an install)');
    return print(2, 'refused', { reason: 'usage' });
  }
  let phase = 'installation';
  try {
    const data = ctx.root ? dataDirOf(ctx.root) : args.data!;
    if (args.data && data !== args.data) throw new Error('conflicting data directory');
    phase = 'platform';
    if (process.platform !== 'linux') throw new Error('unsupported platform');
    const { plan } = await import('../backup/layout.js');
    const { capture, PublicationUnknown } = await import('../backup/generation.js');
    phase = 'exclusion';
    try {
      const { manifest, hash } = offline(ctx.root, data, () => {
        phase = 'layout';
        const layout = plan(ctx.root, data, args.path);
        phase = 'capture';
        return capture(layout, args.path);
      });
      return print(0, 'backed-up', {
        generation: manifest.generation, digest: hash, sessions: manifest.index.ids.length, entries: manifest.entries.length,
      });
    } catch (error) {
      if (error instanceof PublicationUnknown) {
        ctx.err('Publication uncertain. Check the destination and storage before use.');
        return print(1, 'unknown', { reason: 'publication' });
      }
      throw error;
    }
  } catch (error) {
    const { reason, remedy } = maintenanceError(error, phase);
    ctx.err(remedy);
    const failed = phase === 'capture' && ['capture', 'verification', 'space', 'permissions'].includes(reason);
    return print(1, failed ? 'failed' : 'refused', { reason });
  }
}
