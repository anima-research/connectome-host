import { lstatSync, readdirSync, unlinkSync } from 'node:fs';
import { join } from 'node:path';

/** As many as the call ledger reads at start. It reads the last changed, which
 *  can be others once a copy has reset the modified times. */
const NEWEST_KEPT = 4;
/** Long enough for a weekend: a restart loop adds logs all the time, and must
 *  not push out the one that shows how it began. */
const DAYS_KEPT = 3;

const gb = (bytes: number): string => `${(bytes / 1e9).toFixed(1)} GB`;

/** Deletes the oldest llm-calls files in `dataDir` until the rest fit in
 *  `keepGb`; `all` deletes none. The newest four always stay, and so does each
 *  one changed in the last three days, this process's own among them. Their
 *  names give the order: going back from a failed update puts copies in their
 *  place, with new modified times. */
export function deleteOldCallLogs(dataDir: string, keepGb = process.env.LLM_CALLS_KEEP_GB?.trim() || '2'): void {
  const limit = keepGb === 'all' ? Infinity : Number(keepGb) * 1e9;
  if (!(limit >= 0)) {
    console.error(`[llm-calls] LLM_CALLS_KEEP_GB=${JSON.stringify(keepGb)} is neither a number of GB nor "all", so no old request log is deleted`);
    return;
  }
  const recent = Date.now() - DAYS_KEPT * 24 * 60 * 60 * 1000;
  let total = 0;
  let deleted = 0;
  let freed = 0;
  let failure: unknown;
  try {
    const logs = readdirSync(dataDir)
      .filter((name) => /^llm-calls\.\d{4}-\d\d-\d\dT[\d-]+Z\.jsonl$/.test(name))
      .sort()
      .reverse()
      .flatMap((name) => {
        const path = join(dataDir, name);
        const stat = lstatSync(path, { throwIfNoEntry: false });
        return stat?.isFile() ? [{ path, stat }] : [];
      });
    for (const [index, { path, stat }] of logs.entries()) {
      total += stat.size;
      if (index < NEWEST_KEPT || stat.mtimeMs > recent || total <= limit) continue;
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
    console.error(`[llm-calls] deleted ${deleted} old request log${deleted === 1 ? '' : 's'} (${gb(freed)}), ${gb(total - freed)} left. ` +
      `The limit is ${keepGb} GB, and the newest ${NEWEST_KEPT} and those of the last ${DAYS_KEPT} days always stay; LLM_CALLS_KEEP_GB=all keeps every one`);
  }
  if (failure) console.error('[llm-calls] not every old request log could be deleted:', failure);
}
