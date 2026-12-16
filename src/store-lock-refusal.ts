import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { StartRefusal } from './update/host.js';

/** Chronicle's refusal to open a store another process holds: its error carries code "Locked". */
export const isStoreLocked = (err: unknown): err is Error & { code: 'Locked' } =>
  err instanceof Error && (err as { code?: unknown }).code === 'Locked';

/** Who holds the data directory, by the headless.pid a headless host keeps there:
 *  the pid and whether a process still has it; null when there is no such file
 *  or it holds no pid. A pid this user may not signal (EPERM) counts as live. */
export function headlessHolder(dataDir: string): { pid: number; alive: boolean } | null {
  const path = join(dataDir, 'headless.pid');
  if (!existsSync(path)) return null;
  let text: string;
  try { text = readFileSync(path, 'utf8'); } catch { return null; }
  const pid = Number(text.trim());
  if (!Number.isInteger(pid) || pid <= 0) return null;
  let alive = true;
  try { process.kill(pid, 0); } catch (err) { alive = (err as NodeJS.ErrnoException).code === 'EPERM'; }
  return { pid, alive };
}

/** The start refusal for a store another process holds (#822): who holds it,
 *  as far as headless.pid says, and what to do — in place of Chronicle's
 *  error with agent-framework's frames under it. null for any other error. */
export function storeLockedRefusal(err: unknown, dataDir: string): StartRefusal | null {
  if (!isStoreLocked(err)) return null;
  const holder = headlessHolder(dataDir);
  const who = holder?.alive
    ? `A host is already running on ${dataDir} (pid ${holder.pid}, from its headless.pid)`
    : holder
      ? `Another process holds the store under ${dataDir} (its headless.pid names ${holder.pid}, which is gone, so the holder is a TUI host or a host on another machine sharing the directory)`
      : `Another process holds the store under ${dataDir} (there is no headless.pid beside it, so the holder is a TUI host or a host on another machine sharing the directory)`;
  return new StartRefusal(`${who}, so this one stops: ${err.message}.\nStop that host first, or give this one its own DATA_DIR.`);
}
