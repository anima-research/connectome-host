import { quotaMissingText, quotaReadout } from './web/quota-text.js';

/** One utilization window, provider-neutral. */
export interface QuotaWindow {
  /** Stable id: `five_hour`, `seven_day`, `seven_day_opus`, `weekly:<model>`, ... */
  key: string;
  /** Short label for a status line: `5h`, `weekly`, `opus wk`. */
  label: string;
  /** Percent of the window used, 0–100 (may exceed 100 on overage). Absent
   *  when the provider refused calls on the window and never gave a percent. */
  utilization?: number;
  /** Epoch ms at which the window resets, when the provider says. */
  resetsAt?: number;
  /** Set on a model-scoped window (`opus`, `sonnet`, ...): it constrains only
   *  agents running a model whose id contains this token. */
  model?: string;
  /** Shown, but never grounds for a hold: whether it constrains this
   *  credential is not known. */
  advisory?: boolean;
  /** Whether calls are refused on this window, by the provider's own status or
   *  by its having answered one. It wins over the percent: a plan with extra
   *  usage goes on past 100%. */
  spent?: boolean;
  /** Epoch ms this window was reported, on a meter fed by model answers: an
   *  answer needn't report every window, so each has its own age. */
  readAt?: number;
}

/** Why a meter fed by model answers has no windows to show. */
export type QuotaMissing = 'no-answer' | 'not-sent';

export interface QuotaSnapshot {
  provider: string;
  windows: QuotaWindow[];
  /** Epoch ms of the last successful read. */
  fetchedAt: number;
  /** Last refresh failure since then, if any. The windows are then stale. */
  error?: string;
  /** The windows come with the answers to model calls; nothing reads them on
   *  a schedule. */
  fromAnswers?: true;
  /** The answers come through a gateway (ANTHROPIC_BASE_URL), so the windows
   *  are those of whichever account answered, a model's own window maybe of
   *  another one than the rest. */
  gateway?: true;
  missing?: QuotaMissing;
}

export interface QuotaSource {
  readonly provider: string;
  fetchWindows(): Promise<QuotaWindow[]>;
}

const EXHAUSTED_PCT = 100;
const MAX_DATE_MS = 8.64e15;
const MIN_REFRESH_INTERVAL_MS = 30_000;
const WATCH_INTERVAL_MS = 60_000;
const BLOCKED_INTERVAL_MS = 5 * 60_000;
const MAX_ERROR_BACKOFF_MS = 15 * 60_000;
const UNKNOWN_RESET_TRUST_MS = 30 * 60_000;

export interface QuotaMeterOptions {
  now?: () => number;
  minRefreshIntervalMs?: number;
  watchIntervalMs?: number;
  blockedIntervalMs?: number;
}

export function isSpent(w: QuotaWindow): boolean {
  return w.spent ?? (w.utilization ?? 0) >= EXHAUSTED_PCT;
}

export function constrains(w: QuotaWindow, model: string | undefined): boolean {
  return !w.advisory && (w.model === undefined || (model !== undefined && model.toLowerCase().includes(w.model)));
}

export class QuotaMeter {
  private snapshot: QuotaSnapshot | null = null;
  private inFlight: Promise<QuotaSnapshot | null> | null = null;
  private lastAttemptAt = 0;
  private consecutiveErrors = 0;
  private watchers = 0;
  private timer: ReturnType<typeof setTimeout> | null = null;
  protected readonly listeners = new Set<(snapshot: QuotaSnapshot) => void>();
  protected disposed = false;
  protected readonly now: () => number;
  private readonly minRefreshIntervalMs: number;
  private readonly watchIntervalMs: number;
  private readonly blockedIntervalMs: number;

  constructor(private readonly source: QuotaSource, options: QuotaMeterOptions = {}) {
    this.now = options.now ?? Date.now;
    this.minRefreshIntervalMs = options.minRefreshIntervalMs ?? MIN_REFRESH_INTERVAL_MS;
    this.watchIntervalMs = options.watchIntervalMs ?? WATCH_INTERVAL_MS;
    this.blockedIntervalMs = options.blockedIntervalMs ?? BLOCKED_INTERVAL_MS;
  }

  get provider(): string {
    return this.source.provider;
  }

  getSnapshot(): QuotaSnapshot | null {
    return this.snapshot;
  }

  onChange(listener: (snapshot: QuotaSnapshot) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  refresh(): Promise<QuotaSnapshot | null> {
    if (this.disposed) return Promise.resolve(this.snapshot);
    if (this.inFlight) return this.inFlight;
    if (this.floorRemainingMs() > 0) {
      this.schedule();
      return Promise.resolve(this.snapshot);
    }
    this.lastAttemptAt = this.now();
    this.inFlight = this.source.fetchWindows()
      .then((windows) => {
        this.consecutiveErrors = 0;
        this.snapshot = { provider: this.source.provider, windows, fetchedAt: this.now() };
      })
      .catch((err: unknown) => {
        this.consecutiveErrors++;
        const error = err instanceof Error ? err.message : String(err);
        this.snapshot = this.snapshot
          ? { ...this.snapshot, error }
          : { provider: this.source.provider, windows: [], fetchedAt: 0, error };
      })
      .then(() => {
        this.inFlight = null;
        const snapshot = this.snapshot!;
        for (const listener of this.listeners) {
          try { listener(snapshot); } catch { }
        }
        this.schedule();
        return snapshot;
      });
    return this.inFlight;
  }

  recheck(): Promise<QuotaSnapshot | null> {
    return this.refresh();
  }

  watch(): () => void {
    this.watchers++;
    void this.refresh();
    this.schedule();
    let released = false;
    return () => {
      if (released) return;
      released = true;
      this.watchers = Math.max(0, this.watchers - 1);
      this.schedule();
    };
  }

  blockedUntil(model?: string): number | undefined {
    const now = this.now();
    let until: number | undefined;
    for (const w of this.spentWindows(model)) {
      if (w.resetsAt === undefined || w.resetsAt <= now) continue;
      until = until === undefined ? w.resetsAt : Math.max(until, w.resetsAt);
    }
    return until;
  }

  spentWindows(model?: string): QuotaWindow[] {
    return (this.getSnapshot()?.windows ?? []).filter((w) => isSpent(w) && constrains(w, model));
  }

  holdWindows(model?: string): QuotaWindow[] {
    const now = this.now();
    return this.spentWindows(model).filter((w) =>
      w.resetsAt === undefined ? this.spentWithUnknownReset(model) : w.resetsAt > now);
  }

  private floorRemainingMs(): number {
    if (this.lastAttemptAt === 0) return 0;
    const floor = this.consecutiveErrors > 0
      ? Math.min(MAX_ERROR_BACKOFF_MS, this.minRefreshIntervalMs * 2 ** this.consecutiveErrors)
      : this.minRefreshIntervalMs;
    return Math.max(0, floor - (this.now() - this.lastAttemptAt));
  }

  spentWithUnknownReset(model?: string): boolean {
    if (!this.snapshot || this.now() - this.snapshot.fetchedAt > UNKNOWN_RESET_TRUST_MS) return false;
    return this.spentWindows(model).some((w) => w.resetsAt === undefined);
  }

  dispose(): void {
    this.disposed = true;
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
    this.listeners.clear();
  }

  private schedule(): void {
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
    if (this.disposed) return;
    const now = this.now();
    const spent = (this.snapshot?.windows ?? []).some((w) =>
      isSpent(w) && !w.advisory && (w.resetsAt === undefined || w.resetsAt > now));
    const interval = this.watchers > 0 ? this.watchIntervalMs : spent ? this.blockedIntervalMs : 0;
    if (interval <= 0) return;
    this.timer = setTimeout(() => void this.refresh(), Math.max(interval, this.floorRemainingMs()));
    this.timer.unref?.();
  }
}

export function formatQuotaReadout(snapshot: QuotaSnapshot | null, now: number = Date.now()): string | null {
  if (!snapshot) return null;
  if (snapshot.missing) return quotaMissingText(snapshot.missing);
  if (snapshot.windows.length === 0) return null;
  return quotaReadout({ ...snapshot, now }) + (snapshot.error ? ' (stale)' : '');
}

export interface ProviderHold {
  holdMs: number;
  reason: string;
}

/** The framework re-consults the hook when a hold expires, so a long wait is
 *  served in slices: an early reset (plan change, manual reset) is noticed
 *  within one slice instead of after days. */
const MAX_HOLD_SLICE_MS = 10 * 60_000;

export function quotaProviderHold(
  meter: QuotaMeter,
  modelFor: (agentName: string) => string | undefined = () => undefined,
  now: () => number = Date.now,
): (error: Error, agentName: string, context?: { model?: string }) => ProviderHold | undefined {
  return (error, agentName, context) => {
    if ((error as { type?: unknown }).type !== 'rate_limit') return undefined;
    void meter.refresh();
    // The framework names the failing agent's own model when it can (a
    // subconscious may run a different one than the recipe's agent).
    const model = context?.model ?? modelFor(agentName);
    const windows = meter.holdWindows(model);
    if (windows.length === 0) return undefined;
    const spent = windows.map((w) => w.label);
    const resets = windows.flatMap((w) => w.resetsAt ?? []);
    if (resets.length === 0) {
      return {
        holdMs: MAX_HOLD_SLICE_MS,
        reason: `${meter.provider} subscription quota spent (${spent.join(', ')}); reset time not reported`,
      };
    }
    const until = Math.max(...resets);
    return {
      holdMs: Math.max(1_000, Math.min(MAX_HOLD_SLICE_MS, until - now())),
      reason: `${meter.provider} subscription quota spent (${spent.join(', ')}); resets ${new Date(until).toISOString()}`,
    };
  };
}

function num(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined;
}

export function epochSecondsToMs(seconds: number | undefined): number | undefined {
  return seconds !== undefined && Math.abs(seconds * 1000) <= MAX_DATE_MS ? seconds * 1000 : undefined;
}

function isoToMs(value: unknown): number | undefined {
  if (typeof value === 'number') return value > 0 ? epochSecondsToMs(value) : undefined;
  if (typeof value !== 'string') return undefined;
  const ms = Date.parse(value);
  return Number.isFinite(ms) ? ms : undefined;
}

const ANTHROPIC_WINDOWS: Array<[key: string, label: string, model?: string]> = [
  ['seven_day', 'weekly'],
  ['seven_day_opus', 'opus wk', 'opus'],
  ['seven_day_sonnet', 'sonnet wk', 'sonnet'],
  ['seven_day_oauth_apps', 'apps wk'],
  ['five_hour', '5h'],
];

/**
 * Parse the Claude subscription usage document: one `{utilization (0–100),
 * resets_at (ISO 8601)}` object per window, null/absent when the plan has no
 * such window, plus a `limits[]` array of model-scoped weekly windows.
 */
export function parseAnthropicUsage(body: unknown): QuotaWindow[] {
  if (!body || typeof body !== 'object' || Array.isArray(body)) return [];
  const doc = body as Record<string, unknown>;
  const windows: QuotaWindow[] = [];
  const push = (key: string, label: string, utilization: unknown, resetsAt: unknown, model?: string): void => {
    const pct = num(utilization);
    // The same model window can appear both as a named key and in limits[].
    if (pct === undefined || windows.some((w) => w.label === label)) return;
    const at = isoToMs(resetsAt);
    windows.push({
      key, label, utilization: pct,
      ...(at !== undefined ? { resetsAt: at } : {}),
      ...(model !== undefined ? { model } : {}),
      ...(key === 'seven_day_oauth_apps' ? { advisory: true } : {}),
    });
  };
  for (const [key, label, scope] of ANTHROPIC_WINDOWS) {
    const w = doc[key];
    if (!w || typeof w !== 'object') continue;
    push(key, label, (w as Record<string, unknown>).utilization, (w as Record<string, unknown>).resets_at, scope);
    if (key !== 'seven_day') continue;
    for (const raw of Array.isArray(doc.limits) ? doc.limits : []) {
      if (!raw || typeof raw !== 'object') continue;
      const limit = raw as Record<string, unknown>;
      const model = (limit.scope as { model?: { display_name?: unknown } } | undefined)?.model?.display_name;
      if (typeof model !== 'string' || !model) continue;
      const token = model.toLowerCase();
      push(`weekly:${token}`, `${token} wk`, limit.percent ?? limit.utilization, limit.resets_at, token);
    }
  }
  return windows;
}

function codexWindowLabel(minutes: number | undefined, fallback: string): string {
  if (minutes === undefined) return fallback;
  if (minutes === 7 * 24 * 60) return 'weekly';
  if (minutes === 24 * 60) return 'day';
  if (minutes % (24 * 60) === 0) return `${minutes / (24 * 60)}d`;
  if (minutes % 60 === 0) return `${minutes / 60}h`;
  return `${minutes}m`;
}

/**
 * Parse a Codex app-server `account/rateLimits/read` result: `rateLimits`
 * (or, preferred when present, `rateLimitsByLimitId.codex`) carries up to two windows, each `{usedPercent, windowDurationMins,
 * resetsAt (epoch seconds)}`.
 */
export function parseCodexRateLimits(result: unknown): QuotaWindow[] {
  const doc = (result ?? {}) as { rateLimits?: unknown; rateLimitsByLimitId?: unknown };
  // Newer servers key the buckets by limit id; `rateLimits` is the legacy
  // single bucket, which is only ours when it is unlabelled or says `codex`.
  const keyed = (doc.rateLimitsByLimitId as Record<string, unknown> | null | undefined)?.codex;
  const legacy = doc.rateLimits as { limitId?: unknown; limitName?: unknown } | null | undefined;
  const legacyIsCodex = !!legacy && typeof legacy === 'object'
    && (legacy.limitId === 'codex' || (legacy.limitId == null && (legacy.limitName == null || legacy.limitName === 'codex')));
  const limits = keyed && typeof keyed === 'object' ? keyed : legacyIsCodex ? legacy : null;
  if (!limits) return [];
  const windows: QuotaWindow[] = [];
  for (const slot of ['primary', 'secondary'] as const) {
    const w = (limits as Record<string, unknown>)[slot];
    if (!w || typeof w !== 'object') continue;
    const rec = w as Record<string, unknown>;
    const pct = num(rec.usedPercent);
    if (pct === undefined) continue;
    const minutes = num(rec.windowDurationMins);
    const resetsAt = epochSecondsToMs(num(rec.resetsAt));
    windows.push({
      key: minutes !== undefined ? `${minutes}m` : slot,
      label: codexWindowLabel(minutes, slot),
      utilization: pct,
      ...(resetsAt !== undefined ? { resetsAt } : {}),
    });
  }
  return windows.sort((a, b) => (parseInt(b.key, 10) || 0) - (parseInt(a.key, 10) || 0));
}

export class CodexQuotaSource implements QuotaSource {
  readonly provider = 'openai-codex';
  constructor(private readonly readRateLimits: () => Promise<unknown>) {}

  async fetchWindows(): Promise<QuotaWindow[]> {
    return parseCodexRateLimits(await this.readRateLimits());
  }
}
