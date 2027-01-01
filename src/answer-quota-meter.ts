/**
 * Claude subscription quota from the answers to model calls. Every answer
 * carries the account's windows in `anthropic-ratelimit-unified-*` headers, a
 * 429 included, so this meter reads nothing itself.
 */
import {
  QuotaMeter,
  constrains,
  epochSecondsToMs,
  isSpent,
  type QuotaMissing,
  type QuotaSnapshot,
  type QuotaWindow,
} from './quota-meter.js';

const HEADER = /^anthropic-ratelimit-unified-(\d+)([hd])(?:_([a-z0-9_]+))?-(utilization|reset|status)$/;

const MODEL_FAMILIES = ['opus', 'sonnet', 'haiku', 'fable', 'mythos'];
/** Suffixes that mean a model without naming it: `7d_oi` comes with Fable's answers only. */
const SUFFIX_MODELS: Record<string, string> = { oi: 'fable' };

function headerNumber(value: string | undefined): number | undefined {
  if (value === undefined || !value.trim()) return undefined;
  const n = Number(value);
  return Number.isFinite(n) && n >= 0 ? n : undefined;
}

/**
 * The windows in one answer's rate-limit headers. Utilization is a fraction,
 * reset is epoch seconds. A window whose suffix names no model is advisory:
 * what it limits isn't known. One with neither a usable utilization nor a
 * known status is left out.
 */
export function parseAnthropicRateLimitHeaders(headers: Record<string, string>): QuotaWindow[] {
  const found = new Map<string, { size: string; scope?: string; utilization?: string; reset?: string; status?: string }>();
  for (const [name, value] of Object.entries(headers)) {
    const match = HEADER.exec(name.toLowerCase());
    if (!match) continue;
    const [, count, unit, scope, field] = match;
    const key = `${count}${unit}${scope ? `_${scope}` : ''}`;
    const entry = found.get(key) ?? { size: `${count}${unit}`, ...(scope ? { scope } : {}) };
    entry[field as 'utilization' | 'reset' | 'status'] = value;
    found.set(key, entry);
  }
  const windows: QuotaWindow[] = [];
  for (const [key, entry] of found) {
    const status = entry.status?.trim().toLowerCase();
    const spent = status === 'rejected' ? true : status?.startsWith('allowed') ? false : undefined;
    const fraction = headerNumber(entry.utilization);
    if (fraction === undefined && spent === undefined) continue;
    const resetsAt = epochSecondsToMs(headerNumber(entry.reset) || undefined);
    const weekly = entry.size === '7d';
    const model = entry.scope !== undefined
      ? SUFFIX_MODELS[entry.scope] ?? MODEL_FAMILIES.find((name) => entry.scope!.split('_').includes(name))
      : undefined;
    const scope = model ?? (entry.scope === 'oauth_apps' ? 'apps' : entry.scope?.replaceAll('_', ' '));
    windows.push({
      key,
      // The labels parseAnthropicUsage gives, so both name a window alike.
      label: scope !== undefined ? `${scope} ${weekly ? 'wk' : entry.size}` : weekly ? 'weekly' : entry.size,
      // 0.29 * 100 is 28.999999999999996, which would show as 28%.
      ...(fraction !== undefined ? { utilization: Math.round(fraction * 10_000) / 100 } : {}),
      ...(resetsAt !== undefined ? { resetsAt } : {}),
      ...(model !== undefined ? { model } : scope !== undefined ? { advisory: true } : {}),
      ...(spent !== undefined ? { spent } : {}),
    });
  }
  return windows;
}

/** Whether ANTHROPIC_BASE_URL sends the calls anywhere but Anthropic's API. */
export function behindGateway(baseURL: string | undefined): boolean {
  if (!baseURL) return false;
  try {
    return new URL(baseURL).hostname.replace(/\.$/, '') !== 'api.anthropic.com';
  } catch {
    return true;
  }
}

const MAX_TIMER_MS = 2 ** 31 - 1;
/** A parked agent makes no calls, so nothing tells of a quota that came back
 *  early. A refusal this old holds nobody: each agent parked on it makes one
 *  call at the end of its slice, unless another's 429 has renewed it by then. */
const HOLD_TRUST_MS = 60 * 60_000;
/** Shorter than a hold's slice: a gateway may have another account by then. */
const GATEWAY_HOLD_TRUST_MS = 5 * 60_000;
/** How long a spent window without a reset time counts as spent. */
const UNKNOWN_RESET_TRUST_MS = 30 * 60_000;
/** The usage endpoint and the headers give one reset a fraction of a second apart. */
const RESET_TOLERANCE_MS = 60_000;
/** Answers can arrive out of order. A window doesn't lose use before its reset
 *  unless the provider gives the quota back, so less use this soon after more
 *  (or use no higher than 100% or the refusal's own percent, after a refusal)
 *  is taken for an older answer, and later on for a quota that came back. */
const LATE_ANSWER_MS = 60_000;

type SeenWindow = QuotaWindow & { readAt: number };

function over(w: QuotaWindow, now: number): boolean {
  return w.resetsAt !== undefined && w.resetsAt <= now;
}

/** Whether `b` reads the same run of the window as `a`, not the one after its reset. */
function sameRun(a: QuotaWindow, b: QuotaWindow): boolean {
  return a.resetsAt === undefined || b.resetsAt === undefined || Math.abs(a.resetsAt - b.resetsAt) <= RESET_TOLERANCE_MS;
}

/** Weekly first, then the model-scoped weekly windows, then the shorter ones. */
function rank(w: QuotaWindow): number {
  return w.label === 'weekly' ? 0 : w.label.endsWith(' wk') ? 1 : 2;
}

export interface AnswerQuotaMeterOptions {
  now?: () => number;
  /** Names the credential in use now. */
  credentialTag: () => string | undefined;
  /** The calls go through a gateway, which may answer from several accounts. */
  gateway?: boolean;
}

export class AnswerQuotaMeter extends QuotaMeter {
  private windows: SeenWindow[] = [];
  private seenAt = 0;
  private recheckedAt = 0;
  private missing: QuotaMissing = 'no-answer';
  private endTimer: ReturnType<typeof setTimeout> | null = null;
  private readonly credentialTag: () => string | undefined;
  private readonly gateway: boolean;

  constructor(options: AnswerQuotaMeterOptions) {
    super({ provider: 'anthropic', fetchWindows: async () => [] }, options);
    this.credentialTag = options.credentialTag;
    this.gateway = options.gateway ?? false;
  }

  override getSnapshot(): QuotaSnapshot {
    return {
      provider: this.provider,
      windows: [...this.windows],
      fetchedAt: this.seenAt,
      fromAnswers: true,
      ...(this.gateway ? { gateway: true as const } : {}),
      ...(this.windows.length === 0 ? { missing: this.missing } : {}),
    };
  }

  /** Nothing to read: the last answer's numbers are the newest there are. */
  override refresh(): Promise<QuotaSnapshot> {
    return Promise.resolve(this.getSnapshot());
  }

  override recheck(): Promise<QuotaSnapshot> {
    this.recheckedAt = this.now();
    return this.refresh();
  }

  override watch(): () => void {
    return () => {};
  }

  /**
   * Take what one answer said. `credentialTag` is that of the credential its
   * request was sent with: an answer to a call sent with a token since
   * replaced is another subscription's. `answered` is false for anything but a
   * successful answer: a refusal, or a read of the usage endpoint. `model` is
   * the one the call named; a read of the usage endpoint has none.
   */
  observe(read: QuotaWindow[], credentialTag: string | undefined, answered = true, model?: string): void {
    if (this.disposed || credentialTag !== this.credentialTag()) return;
    if (answered) this.missing = 'not-sent';
    if (read.length === 0 && !(answered && this.gateway)) {
      if (this.windows.length === 0) this.changed();
      return;
    }
    const now = this.now();
    // Behind a gateway this answer may be another account's, so it replaces
    // every window it could have carried: all but other models' own.
    const kept = this.windows.filter((w) => !over(w, now)
      && (!this.gateway || (w.model !== undefined && model !== undefined && !constrains(w, model))));
    const usageRead = !answered && model === undefined;
    const unsaid = !answered ? [] : kept
      .filter((k) => isSpent(k) && constrains(k, model) && !read.some((w) => w.label === k.label))
      .map(({ utilization: _last, ...k }): QuotaWindow => k);
    const said = [...read, ...unsaid];
    const next = said.flatMap((w): SeenWindow[] => {
      const before = kept.find((k) => k.label === w.label && sameRun(k, w));
      const utilization = w.utilization ?? before?.utilization;
      const use = utilization ?? 0;
      const lastUse = before?.utilization ?? 0;
      if (before && answered && now - before.readAt < LATE_ANSWER_MS
        && (before.spent ? use <= Math.max(100, lastUse) : use < lastUse)) return [before];
      if (usageRead && before?.spent && isSpent(w)) return [{ ...w, ...before, utilization: w.utilization }];
      const resetsAt = w.resetsAt ?? before?.resetsAt;
      // The usage endpoint gives no status: calls the headers said go on past 100% still do.
      const allowedPast100 = (answered || usageRead) && before?.spent === false && lastUse >= 100;
      const spent = answered && constrains(w, model) ? false
        : w.spent ?? (allowedPast100 ? false : !usageRead && isSpent(w) ? true : undefined);
      // Only a status, and it says allowed: the percent is still the last one read.
      if (w.utilization === undefined && !spent) return before?.utilization === undefined ? [] : [{ ...before, spent: false }];
      return [{
        ...w,
        ...(utilization !== undefined ? { utilization } : {}),
        ...(resetsAt !== undefined ? { resetsAt } : {}),
        ...(spent !== undefined ? { spent } : {}),
        readAt: now,
      }];
    });
    this.windows = [...kept.filter((k) => !said.some((w) => w.label === k.label)), ...next]
      .sort((a, b) => rank(a) - rank(b));
    if (read.length > 0) this.seenAt = now;
    this.changed();
  }

  /** Another credential took this one's place: its quota says nothing of the new one's. */
  forget(): void {
    this.windows = [];
    this.seenAt = 0;
    this.missing = 'no-answer';
    this.changed();
  }

  override spentWindows(model?: string): QuotaWindow[] {
    const now = this.now();
    return super.spentWindows(model).filter((w) => !over(w, now));
  }

  override spentWithUnknownReset(model?: string): boolean {
    const now = this.now();
    return this.spentWindows(model).some((w) =>
      w.resetsAt === undefined && now - (w.readAt ?? 0) < UNKNOWN_RESET_TRUST_MS);
  }

  override holdWindows(model?: string): QuotaWindow[] {
    const now = this.now();
    const trust = this.gateway ? GATEWAY_HOLD_TRUST_MS : HOLD_TRUST_MS;
    return this.spentWindows(model).filter((w) => {
      const readAt = w.readAt ?? 0;
      return w.spent === true && readAt > this.recheckedAt
        && now - readAt < (w.resetsAt === undefined ? Math.min(trust, UNKNOWN_RESET_TRUST_MS) : trust);
    });
  }

  override dispose(): void {
    super.dispose();
    if (this.endTimer) clearTimeout(this.endTimer);
    this.endTimer = null;
  }

  private changed(): void {
    if (this.disposed) return;
    const snapshot = this.getSnapshot();
    for (const listener of this.listeners) {
      try { listener(snapshot); } catch { }
    }
    this.armEnd();
  }

  /** Tell the listeners when a spent window stops being one: no answer may
   *  come then, and the quota-spent alert would stand. */
  private armEnd(): void {
    if (this.endTimer) clearTimeout(this.endTimer);
    this.endTimer = null;
    const now = this.now();
    const ends = this.windows
      .filter(isSpent)
      .map((w) => w.resetsAt ?? w.readAt + UNKNOWN_RESET_TRUST_MS)
      .filter((at) => at > now);
    if (ends.length === 0) return;
    this.endTimer = setTimeout(() => this.changed(), Math.min(MAX_TIMER_MS, Math.min(...ends) - now));
    this.endTimer.unref?.();
  }
}
