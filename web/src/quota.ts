import { createEffect, createMemo, createSignal, on, onCleanup, onMount, type Accessor } from 'solid-js';
import type { QuotaSnapshotData } from '@conhost/web/protocol';
import { quotaWindowNote, quotaWindowOver, quotaLoad, quotaPercent, quotaWorst } from '@conhost/web/quota-text';

/** How often the page asks its host. The host doesn't ask the provider in
 *  turn, unless it runs on a Codex subscription. */
const POLL_MS = 60_000;
const AGE_MS = 30_000;

/** `poke`: another value of it asks at once, as after a credential action,
 *  which can bring a new reading. */
export function createQuotaPoll(
  scope: Accessor<string | null> = () => 'local',
  poke: Accessor<unknown> = () => undefined,
): Accessor<QuotaSnapshotData | null> {
  const [read, setRead] = createSignal<{ quota: QuotaSnapshotData; at: number } | null>(null);
  const [clock, setClock] = createSignal(Date.now());
  // The host's clock, moved on by the time since its answer: the ages grow
  // while the page asks nothing.
  const quota = createMemo((): QuotaSnapshotData | null => {
    const last = read();
    if (last === null) return null;
    return { ...last.quota, now: (last.quota.now ?? last.at) + Math.max(0, clock() - last.at) };
  });
  const ageTimer = window.setInterval(() => setClock(Date.now()), AGE_MS);
  let timer: number | undefined;
  let stopAsking = false;

  const looking = (): boolean => document.visibilityState === 'visible' && document.hasFocus();

  const load = async (): Promise<void> => {
    const asked = scope();
    if (asked === null) return;
    try {
      const query = asked !== 'local' ? `?scope=${encodeURIComponent(asked)}` : '';
      const res = await fetch(`/quota${query}`, { credentials: 'same-origin' });
      if (asked !== scope()) return;
      if (res.status === 403 || res.status === 404) { stopAsking = true; return; }
      if (!res.ok) return;
      if (!(res.headers.get('content-type') ?? '').includes('json')) { stopAsking = true; return; }
      const data = (await res.json()) as QuotaSnapshotData;
      if (!data.subscription) stopAsking = true;
      setRead({ quota: data, at: Date.now() });
    } catch {
    }
  };

  const sync = (): void => {
    const want = looking() && !stopAsking && scope() !== null;
    if (want && timer === undefined) {
      void load();
      timer = window.setInterval(() => {
        if (stopAsking) sync(); else void load();
      }, POLL_MS);
    } else if (!want && timer !== undefined) {
      window.clearInterval(timer);
      timer = undefined;
    }
  };

  createEffect(on(scope, () => {
    stopAsking = false;
    setRead(null);
    if (timer !== undefined) { window.clearInterval(timer); timer = undefined; }
    sync();
  }, { defer: true }));
  createEffect(on(createMemo(poke), () => { if (timer !== undefined) void load(); }, { defer: true }));

  onMount(() => {
    sync();
    document.addEventListener('visibilitychange', sync);
    window.addEventListener('focus', sync);
    window.addEventListener('blur', sync);
  });
  onCleanup(() => {
    document.removeEventListener('visibilitychange', sync);
    window.removeEventListener('focus', sync);
    window.removeEventListener('blur', sync);
    if (timer !== undefined) window.clearInterval(timer);
    window.clearInterval(ageTimer);
  });

  return quota;
}

/**
 * "Parked" is claimed only when agent-framework says it holds an agent: a
 * spent window parks nothing until a call fails on it.
 */
export function quotaStatus(q: QuotaSnapshotData): string | null {
  if (!q.blockedUntil || (q.fromAnswers && q.blockedUntil <= quotaNow(q))) return q.parked ? 'inference parked on a spent quota window' : null;
  const at = new Date(q.blockedUntil).toLocaleString();
  return q.parked ? `inference parked until ${at}` : `quota window spent — resets ${at}`;
}

export function quotaNow(q: QuotaSnapshotData): number {
  return q.now ?? Date.now();
}

function percentTone(percent: number): string {
  return percent >= 90 ? 'text-rose-400' : percent >= 75 ? 'text-amber-400' : 'text-emerald-300';
}

export function windowTone(w: QuotaSnapshotData['windows'][number], now: number): string {
  return quotaWindowOver(w, now) ? 'text-neutral-500' : percentTone(quotaLoad(w));
}

export function quotaTone(q: QuotaSnapshotData): string {
  const worst = quotaWorst(q);
  if (worst === undefined) return q.fromAnswers ? 'text-neutral-500' : percentTone(0);
  return percentTone(worst);
}

export function quotaUnreadable(q: QuotaSnapshotData | null): boolean {
  return q?.subscription === true && q.windows.length === 0 && q.error !== undefined;
}

export const QUOTA_GATEWAY_NOTE =
  "As the gateway's last answer gave it, for the account that answered. A window of one model is from that model's last answer, maybe another account's.";

export function quotaTitle(q: QuotaSnapshotData): string {
  const now = quotaNow(q);
  const lines = q.windows.map((w) =>
    [`${w.label}: ${quotaPercent(w, now)}${w.utilization === undefined ? '' : ' used'}`, quotaWindowNote(w, now)].filter(Boolean).join(' · '));
  const status = quotaStatus(q);
  if (status) lines.push(status);
  if (q.gateway) lines.push(QUOTA_GATEWAY_NOTE);
  if (q.error !== undefined) lines.push(q.error ? `Last refresh failed: ${q.error}` : 'Last refresh failed');
  return `Subscription quota (${q.provider ?? 'provider'})\n${lines.join('\n')}`;
}
