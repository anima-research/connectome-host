import { lstatSync, readdirSync, unlinkSync } from 'node:fs';
import { join } from 'node:path';

/** As many as the call ledger reads at start. */
const NEWEST_KEPT = 4;

/** Deletes the oldest llm-calls files in `dataDir` until the rest fit in
 *  `keepGb`, and never the newest four. `all`, like any other value that isn't
 *  a number, deletes none. */
export function deleteOldCallLogs(dataDir: string, keepGb = process.env.LLM_CALLS_KEEP_GB?.trim() || '2'): void {
  const limit = Number(keepGb) * 1e9;
  let kept = 0;
  let deleted = 0;
  let freed = 0;
  let failure: unknown;
  try {
    const logs = readdirSync(dataDir)
      .filter((name) => /^llm-calls\..*\.jsonl$/.test(name))
      .map((name) => ({ path: join(dataDir, name), stat: lstatSync(join(dataDir, name)) }))
      .filter(({ stat }) => stat.isFile())
      .sort((a, b) => b.stat.mtimeMs - a.stat.mtimeMs);
    for (const [index, { path, stat }] of logs.entries()) {
      kept += stat.size;
      if (index < NEWEST_KEPT || !(kept > limit)) continue;
      try {
        unlinkSync(path);
        deleted++;
        freed += stat.size;
      } catch (error) {
        failure ??= error;
      }
    }
  } catch (error) {
    failure = error;
  }
  if (deleted > 0) {
    console.error(`[llm-calls] deleted the ${deleted} oldest request logs (${(freed / 1e9).toFixed(1)} GB) to keep ${keepGb} GB; LLM_CALLS_KEEP_GB=all keeps every one`);
  }
  if (failure) console.error('[llm-calls] some old request logs could not be deleted:', failure);
}
