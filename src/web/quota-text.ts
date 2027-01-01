/**
 * What the TUI and the page say of a quota snapshot. On a meter fed by model
 * answers each window has its own age, and a window whose reset has passed
 * has no known percent until the next answer.
 */
import type { QuotaSnapshotData } from './protocol.js';

type Quota = Pick<QuotaSnapshotData, 'windows' | 'now' | 'gateway'>;
type Window = QuotaSnapshotData['windows'][number];

/** Numbers this old are shown with their age: other uses of the account may
 *  have spent more since. */
export const QUOTA_OLD_MS = 10 * 60_000;

const clock = (q: Quota): number => q.now ?? Date.now();

export function quotaWindowOver(w: Window, now: number): boolean {
  return w.readAt !== undefined && w.resetsAt !== undefined && w.resetsAt <= now;
}

function quotaWindowOld(w: Window, now: number): boolean {
  return w.readAt !== undefined && now - w.readAt >= QUOTA_OLD_MS;
}

export function quotaAge(ms: number): string {
  const minutes = Math.floor(ms / 60_000);
  if (minutes < 1) return 'just now';
  if (minutes < 60) return `${minutes} min ago`;
  const hours = Math.floor(minutes / 60);
  return hours < 48 ? `${hours} h ago` : `${Math.floor(hours / 24)} d ago`;
}

export function quotaPercent(w: Window, now: number): string {
  if (quotaWindowOver(w, now)) return '–';
  return w.utilization === undefined ? 'refused' : `${Math.floor(w.utilization)}%`;
}

export function quotaLoad(w: Window): number {
  return w.spent ? Math.max(100, w.utilization ?? 0) : w.utilization ?? 0;
}

/** `13% weekly | 20% 5h`. An old window says how old: once at the end when
 *  every window shown with a percent has the same age, else each its own. */
export function quotaReadout(q: Quota): string {
  const now = clock(q);
  const known = q.windows.filter((w) => !quotaWindowOver(w, now));
  const ages = new Set(known.map((w) => (quotaWindowOld(w, now) ? quotaAge(now - w.readAt!) : '')));
  const shared = ages.size === 1 ? [...ages][0]! : '';
  const parts = q.windows.map((w) => {
    const own = !shared && known.includes(w) && quotaWindowOld(w, now) ? ` (${quotaAge(now - w.readAt!)})` : '';
    return `${quotaPercent(w, now)} ${w.label}${own}`;
  });
  return parts.join(' | ') + (shared ? ` · ${shared}` : '') + (q.gateway ? " · gateway's last account" : '');
}

/** Every percent shown is old. */
export function quotaOld(q: Quota): boolean {
  const now = clock(q);
  const known = q.windows.filter((w) => !quotaWindowOver(w, now));
  return known.length > 0 && known.every((w) => quotaWindowOld(w, now));
}

/** The highest load that is still known, among the windows that count. */
export function quotaWorst(q: Quota): number | undefined {
  const now = clock(q);
  const known = q.windows.filter((w) => !w.advisory && !quotaWindowOver(w, now));
  return known.length > 0 ? Math.max(...known.map(quotaLoad)) : undefined;
}

/** One line on a window's reset, and on its age when it is known. */
export function quotaWindowNote(w: Window, now: number): string {
  const parts: string[] = [];
  if (w.resetsAt) {
    const at = new Date(w.resetsAt).toLocaleString();
    parts.push(quotaWindowOver(w, now) ? `reset ${at}, use since then not known yet` : `resets ${at}`);
  }
  if (w.readAt !== undefined && !quotaWindowOver(w, now)) parts.push(`read ${quotaAge(now - w.readAt)}`);
  return parts.join(' · ');
}

export function quotaMissingText(missing: NonNullable<QuotaSnapshotData['missing']>): string {
  return missing === 'no-answer' ? 'quota: with the next answer' : 'quota: not reported';
}

export function quotaMissingWhy(missing: NonNullable<QuotaSnapshotData['missing']>): string {
  return missing === 'no-answer'
    ? 'The provider sends the quota with each model answer, and none has come yet since the host started or its token was replaced.'
    : 'The model answers carry no quota. A gateway may leave it out.';
}
