/**
 * FutureModule — the agent's forecasts and to-dos, in a block of their own
 * (`modules.future`).
 *
 * A forecast is a statement about the future with a probability (0–1), a
 * date to check it on and its basis; a to-do is a thing to do, with an
 * optional due date. One tool, `future--note`, with an `action`:
 *  - `add`     a forecast (text, probability, checkAt, basis) or a to-do (text, due?);
 *  - `update`  an open item's fields. Every update is kept in the item's
 *              revisions: nothing is rewritten silently;
 *  - `drop`    an open item, with a note saying why;
 *  - `resolve` a forecast with its outcome (`yes` | `no` | `partial`), which
 *              is what calibration is computed from, or a to-do as done;
 *  - `list`    everything, closed items and calibration included.
 * Once a forecast's check date has come, `update` and `drop` are refused:
 * the only way on is `resolve` with an outcome, so a forecast can't be
 * quietly rewritten after the fact.
 *
 * Storage: every action is an event appended to the module's log state
 * (`modules/future/events` in the session's Chronicle store), and the items
 * are what those events reduce to. The log follows the conversation's
 * branch, so a rollback takes the future back with it.
 *
 * The block is an `afterUser` injection, which agent-framework stores as a
 * row of the agent's own history, after the last user message, at the
 * start that gathers it (stored-injections.ts): the history before it, and
 * the system prompt, are untouched, so the prompt cache holds. The same
 * text isn't stored again while the agent's current copy has it, so a new
 * row is stored only when the text changes; once compression has folded
 * the last copy, or the window has scrolled past it, it is stored again, at
 * the tail. Its text depends on the items alone (its date is their last
 * change), and on whether a check date has come. It is rebuilt (on no
 * timer) at the first gather:
 *  - after a start (a host restart), and when the log was rewound (a
 *    rollback, an undo, a branch switch);
 *  - after the first change future--note makes in a session (the block shows
 *    it at once; later changes wait for the next rebuild);
 *  - after each generated dream (`dreams--dream` or the dreams trigger:
 *    rebuildAfterDream, wired by the host);
 *  - after compression writes a summary (`compressionMark`, wired by the
 *    host), but only when the block is older than `staleAfterMs` (6 hours by
 *    default);
 *  - after forecasts resolved as misses (missOf) cluster (`missCluster`):
 *    `count` misses (2) resolved within `windowMs` (24 h), or one whose
 *    stated probability for what didn't happen was `confidentAt` (0.8) or
 *    more, mark the block stale at once (logged "stale: miss-cluster").
 * A dream's or compression's rebuild is never sooner than `minRebuildMs`
 * (5 minutes by default) after the last one: a floor against a loop, not a
 * schedule; one asked for sooner waits for it. The tool's answer confirms
 * each change at once.
 */
import type {
  Module,
  ModuleContext,
  ProcessEvent,
  ProcessState,
  EventResponse,
  ToolDefinition,
  ToolCall,
  ToolResult,
  ModuleContextInjection,
} from '@animalabs/agent-framework';
import { unknownToolResult } from './unknown-tool.js';

export type FutureItemType = 'prediction' | 'todo';
export type FutureStatus = 'open' | 'dropped' | 'resolved';
export type FutureOutcome = 'yes' | 'no' | 'partial';

export interface FutureRevision {
  at: string;
  changes: Record<string, { from: unknown; to: unknown }>;
  /** Why (required when the check date is moved). */
  note?: string;
}

export interface FutureItem {
  id: string;
  type: FutureItemType;
  text: string;
  probability?: number;
  /** A forecast's probability as first added: what calibration is computed from. */
  initialProbability?: number;
  checkAt?: string;
  /** A forecast's check date as first added. */
  initialCheckAt?: string;
  basis?: string;
  due?: string;
  status: FutureStatus;
  outcome?: FutureOutcome;
  note?: string;
  createdAt: string;
  updatedAt: string;
  resolvedAt?: string;
  revisions: FutureRevision[];
}

export type FutureEvent =
  | { op: 'add'; at: string; item: Omit<FutureItem, 'status' | 'createdAt' | 'updatedAt' | 'revisions' | 'initialProbability' | 'initialCheckAt'> }
  | { op: 'update'; at: string; id: string; changes: Record<string, { from: unknown; to: unknown }>; note?: string }
  | { op: 'drop'; at: string; id: string; note: string }
  | { op: 'resolve'; at: string; id: string; outcome?: FutureOutcome; note?: string };

/** Why the block was last rebuilt: a start, a rewound log, the session's first note, a dream, compression, clustered misses. */
export type FutureRebuildReason = 'start' | 'rewind' | 'first-note' | 'dream' | 'compression' | 'miss-cluster';
/** What a pending rebuild waits for (the minRebuildMs floor). */
export type FuturePendingReason = 'dream' | 'compression' | 'miss-cluster';

/** The future as the Web UI shows it (FutureModule.snapshot). */
export interface FutureSnapshot {
  running: boolean;
  now: string;
  minRebuildMs: number;
  staleAfterMs: number;
  freezeDays: number;
  /** Clustered misses' settings (missCluster), or null when off. */
  missCluster: MissClusterSettings | null;
  items: FutureItem[];
  calibration: Calibration;
  /** The block as last built, or null before its first gather. */
  block: {
    builtAt: string;
    reason: FutureRebuildReason;
    /** Whether it had anything to show (else no block went out). */
    shown: boolean;
    chars: number;
    logLength: number;
    changesSince: number;
    pending: FuturePendingReason | null;
    firstNotePending: boolean;
    nextRebuildFrom: string;
    staleAt: string;
  } | null;
}

export interface FutureModuleConfig {
  /**
   * Least time between two rebuilds of the block for a dream or for
   * compression, in ms: a floor against a loop, not a schedule (the block is
   * rebuilt on no timer). Default 300 000 (5 minutes).
   */
  minRebuildMs?: number;
  /**
   * How old the block must be, in ms, for compression (a summary written) to
   * rebuild it. Default 21 600 000 (6 hours).
   */
  staleAfterMs?: number;
  /**
   * Something that changes when compression writes a summary (the host's:
   * the primary's strategy's count of summaries). Read at each gather; a
   * change from the last read is compression. Not a recipe option.
   */
  compressionMark?: () => unknown;
  /** The block's heading. Default DEFAULT_FUTURE_HEADER. */
  header?: string;
  /**
   * Days before a forecast's check date from which its probability, its
   * check date and its text can't be changed any more (only its basis):
   * a change then is a new forecast. Default 3.
   */
  freezeDays?: number;
  /**
   * Clustered misses make the block stale at once: when a forecast is
   * resolved as a miss (missOf) and `count` misses were resolved within
   * `windowMs`, or this miss's stated probability for what didn't happen
   * was `confidentAt` or more, the block is rebuilt at the next gather (no
   * sooner than minRebuildMs after its last rebuild), as compression
   * rebuilds a stale one. `false`: off. Defaults DEFAULT_MISS_CLUSTER.
   */
  missCluster?: false | Partial<MissClusterSettings>;
  now?: () => Date;
}

export interface MissClusterSettings {
  /** How many misses within `windowMs` make the block stale. Default 2. */
  count: number;
  /** The window `count` misses are counted in, in ms, up to the latest resolve. Default 86 400 000 (24 hours). */
  windowMs: number;
  /** One miss whose stated probability for what didn't happen was this or more makes the block stale alone. Default 0.8. */
  confidentAt: number;
}

export const DEFAULT_MISS_CLUSTER: MissClusterSettings = { count: 2, windowMs: 24 * 60 * 60 * 1000, confidentAt: 0.8 };

/** `missCluster` as the module runs it: off with `false`, else the given values over DEFAULT_MISS_CLUSTER (an invalid one left to its default). */
export function missClusterSettings(value: FutureModuleConfig['missCluster']): MissClusterSettings | null {
  if (value === false) return null;
  const own = value && typeof value === 'object' ? value : {};
  const d = DEFAULT_MISS_CLUSTER;
  return {
    count: Number.isInteger(own.count) && own.count! >= 1 ? own.count! : d.count,
    windowMs: typeof own.windowMs === 'number' && own.windowMs >= 0 ? own.windowMs : d.windowMs,
    confidentAt: typeof own.confidentAt === 'number' && own.confidentAt >= 0 && own.confidentAt <= 1 ? own.confidentAt : d.confidentAt,
  };
}

/**
 * Whether a resolved forecast is a miss, and how confident it was in what
 * didn't happen (its probability as first stated, as calibration scores
 * it): `no` with a probability over 0.5 (confidence p), `yes` with one
 * under 0.5 (confidence 1 − p), and `partial` from a forecast at
 * `confidentAt` or more either way (confidence max(p, 1 − p)): a confident
 * forecast that came out only in part. Null for anything else.
 */
export function missOf(item: FutureItem, confidentAt: number = DEFAULT_MISS_CLUSTER.confidentAt): { confidence: number } | null {
  if (item.type !== 'prediction' || item.status !== 'resolved' || !item.outcome) return null;
  const p = item.initialProbability ?? item.probability;
  if (typeof p !== 'number') return null;
  if (item.outcome === 'no') return p > 0.5 ? { confidence: p } : null;
  if (item.outcome === 'yes') return p < 0.5 ? { confidence: 1 - p } : null;
  const confidence = Math.max(p, 1 - p);
  return confidence >= confidentAt ? { confidence } : null;
}

/**
 * Whether resolving `item` (a miss or not) clusters the misses: it is a
 * miss, and either it was confident (confidentAt) or `count` misses (it
 * among them) were resolved within `windowMs` up to it. The reason, in
 * words, or null.
 */
export function missClusterReason(items: readonly FutureItem[], item: FutureItem, settings: MissClusterSettings): string | null {
  const miss = missOf(item, settings.confidentAt);
  if (!miss || !item.resolvedAt) return null;
  if (miss.confidence >= settings.confidentAt) {
    return `${item.id} resolved ${item.outcome} at ${Math.round(miss.confidence * 100)}% for what didn't happen ` +
      `(confidentAt ${settings.confidentAt})`;
  }
  const at = Date.parse(item.resolvedAt);
  const recent = items.filter((i) => {
    if (!i.resolvedAt || !missOf(i, settings.confidentAt)) return false;
    const t = Date.parse(i.resolvedAt);
    return t <= at && at - t <= settings.windowMs;
  });
  if (recent.length >= settings.count) {
    return `${recent.length} misses resolved within ${Math.round(settings.windowMs / 60_000)} min ` +
      `(${recent.map((i) => i.id).join(', ')}; count ${settings.count})`;
  }
  return null;
}

export const DEFAULT_FUTURE_HEADER = '# Future: forecasts and to-dos';
export const DEFAULT_MIN_REBUILD_MS = 5 * 60 * 1000;
export const DEFAULT_STALE_AFTER_MS = 6 * 60 * 60 * 1000;
export const DEFAULT_FREEZE_DAYS = 3;
/** What a forecast says: frozen within freezeDays of its check date. */
const FROZEN_FIELDS = ['probability', 'checkAt', 'text'];
const LOG = 'events';
const OUTCOMES: readonly FutureOutcome[] = ['yes', 'no', 'partial'];
const OUTCOME_VALUE: Record<FutureOutcome, number> = { yes: 1, partial: 0.5, no: 0 };

/** A date the tool takes: YYYY-MM-DD (the start of that day, UTC) or a full ISO time. */
export function parseFutureDate(value: unknown): number | null {
  if (typeof value !== 'string' || !value.trim()) return null;
  const v = value.trim();
  const ms = /^\d{4}-\d{2}-\d{2}$/.test(v) ? Date.parse(`${v}T00:00:00Z`) : Date.parse(v);
  return Number.isFinite(ms) ? ms : null;
}

/** Whether a forecast's check date has come: from then on it can only be resolved. */
export function checkDateReached(item: FutureItem, now: Date): boolean {
  if (item.type !== 'prediction' || !item.checkAt) return false;
  const at = parseFutureDate(item.checkAt);
  return at !== null && now.getTime() >= at;
}

/** The items a log of events reduces to, in the order they were added. */
export function reduceFuture(events: readonly FutureEvent[]): FutureItem[] {
  const items = new Map<string, FutureItem>();
  for (const e of events) {
    if (e.op === 'add') {
      items.set(e.item.id, {
        ...e.item,
        ...(e.item.probability !== undefined ? { initialProbability: e.item.probability } : {}),
        ...(e.item.checkAt !== undefined ? { initialCheckAt: e.item.checkAt } : {}),
        status: 'open', createdAt: e.at, updatedAt: e.at, revisions: [],
      });
      continue;
    }
    const item = items.get(e.id);
    if (!item) continue;
    item.updatedAt = e.at;
    if (e.op === 'update') {
      for (const [k, { to }] of Object.entries(e.changes)) (item as unknown as Record<string, unknown>)[k] = to;
      item.revisions.push({ at: e.at, changes: e.changes, ...(e.note ? { note: e.note } : {}) });
    } else if (e.op === 'drop') {
      item.status = 'dropped';
      item.note = e.note;
    } else if (e.op === 'resolve') {
      item.status = 'resolved';
      item.resolvedAt = e.at;
      if (e.outcome) item.outcome = e.outcome;
      if (e.note) item.note = e.note;
    }
  }
  return [...items.values()];
}

export interface Calibration {
  resolved: number;
  /**
   * Mean squared error of the probabilities as first forecast (the `add`)
   * against outcomes (yes 1, partial 0.5, no 0); null with none resolved.
   * Updates don't improve it: a probability moved toward an outcome already
   * plain isn't a forecast.
   */
  brier: number | null;
  /** The same over the probabilities as last updated, for comparison. */
  brierLatest: number | null;
  outcomes: Record<FutureOutcome, number>;
  /** Per probability band (as first forecast): how many, the mean forecast and the mean outcome. */
  bands: Array<{ band: string; count: number; meanProbability: number; meanOutcome: number }>;
  /** Forecasts dropped: not in the Brier score, and counted so they are seen. */
  dropped: number;
  /** Open forecasts whose check date has come, not resolved (with `now`). */
  overdue: number;
}

export function calibrationOf(items: readonly FutureItem[], now?: Date): Calibration {
  const forecasts = items.filter((i) => i.type === 'prediction');
  const resolved = forecasts.filter((i) => i.status === 'resolved' && i.outcome && typeof i.probability === 'number');
  const outcomes: Record<FutureOutcome, number> = { yes: 0, no: 0, partial: 0 };
  let sq = 0;
  let sqLatest = 0;
  const bands = new Map<number, { n: number; p: number; o: number }>();
  for (const i of resolved) {
    const o = OUTCOME_VALUE[i.outcome!];
    const first = i.initialProbability ?? i.probability!;
    outcomes[i.outcome!]++;
    sq += (first - o) ** 2;
    sqLatest += (i.probability! - o) ** 2;
    const b = Math.min(4, Math.floor(first * 5));
    const acc = bands.get(b) ?? { n: 0, p: 0, o: 0 };
    acc.n++; acc.p += first; acc.o += o;
    bands.set(b, acc);
  }
  return {
    resolved: resolved.length,
    brier: resolved.length ? round(sq / resolved.length, 3) : null,
    brierLatest: resolved.length ? round(sqLatest / resolved.length, 3) : null,
    dropped: forecasts.filter((i) => i.status === 'dropped').length,
    overdue: now ? forecasts.filter((i) => i.status === 'open' && checkDateReached(i, now)).length : 0,
    outcomes,
    bands: [...bands.entries()].sort(([a], [b]) => a - b).map(([b, acc]) => ({
      band: `${b * 20}–${b * 20 + 20}%`,
      count: acc.n,
      meanProbability: round(acc.p / acc.n, 3),
      meanOutcome: round(acc.o / acc.n, 3),
    })),
  };
}

function round(v: number, digits: number): number {
  const f = 10 ** digits;
  return Math.round(v * f) / f;
}

/**
 * The block's text, or null when there's nothing to show. It depends on the
 * items (its date is their last change, not `now`) and on which check dates
 * `now` has reached, so a rebuild with nothing changed gives the same text.
 */
export function renderFutureBlock(items: readonly FutureItem[], now: Date, header = DEFAULT_FUTURE_HEADER): string | null {
  const open = items.filter((i) => i.status === 'open');
  const cal = calibrationOf(items, now);
  if (open.length === 0 && cal.resolved === 0 && cal.dropped === 0) return null;
  const forecasts = open.filter((i) => i.type === 'prediction')
    .sort((a, b) => (parseFutureDate(a.checkAt) ?? 0) - (parseFutureDate(b.checkAt) ?? 0));
  const todos = open.filter((i) => i.type === 'todo');
  const changed = items.reduce((at, i) => (i.updatedAt > at ? i.updatedAt : at), '');
  const asOf = changed ? new Date(changed).toISOString().slice(0, 16).replace('T', ' ') : now.toISOString().slice(0, 10);
  const lines = [
    header.trim(),
    `As of ${asOf} UTC (the last change). This block is added to your history again after a dream and with ` +
    'compression, not at each change: future--note answers at once. A forecast whose check date has come can only be ' +
    'resolved, with its outcome.',
  ];
  if (forecasts.length) {
    lines.push('', 'Open forecasts:');
    for (const f of forecasts) {
      const due = checkDateReached(f, now) ? ' — CHECK DATE REACHED: resolve it (yes / no / partial)' : '';
      lines.push(`- ${f.id} · ${Math.round((f.probability ?? 0) * 100)}% · check ${f.checkAt}: ${f.text} (basis: ${f.basis})${due}`);
    }
  }
  if (todos.length) {
    lines.push('', 'Open to-dos:');
    for (const t of todos) lines.push(`- ${t.id}: ${t.text}${t.due ? ` (due ${t.due})` : ''}`);
  }
  if (cal.resolved > 0) {
    lines.push('', `Calibration: ${cal.resolved} forecast${cal.resolved === 1 ? '' : 's'} resolved, Brier ${cal.brier} ` +
      `by the probabilities first forecast (${cal.brierLatest} by the last updated) ` +
      `(yes ${cal.outcomes.yes} · partial ${cal.outcomes.partial} · no ${cal.outcomes.no}; 0 is perfect, 0.25 is always saying 50%).`);
  }
  if (cal.dropped > 0 || cal.overdue > 0) {
    lines.push(`${cal.resolved > 0 ? '' : '\n'}Not in calibration: ${cal.dropped} dropped, ${cal.overdue} past the check date and not resolved.`);
  }
  return lines.join('\n');
}

type Input = Record<string, unknown>;
class Refusal extends Error {}

export class FutureModule implements Module {
  readonly name = 'future';
  private readonly minRebuildMs: number;
  private readonly staleAfterMs: number;
  private readonly compressionMark: (() => unknown) | undefined;
  private readonly header: string;
  private readonly freezeMs: number;
  private readonly missCluster: MissClusterSettings | null;
  private readonly now: () => Date;
  private ctx: ModuleContext | null = null;
  /**
   * The block as last built: its text, when, and the log it was built from
   * (its length, and its last event), so a log that is no longer an
   * extension of that one (a rollback, an undo, another branch) rebuilds it
   * at once.
   */
  private block: { text: string | null; builtAt: number; logLength: number; lastEvent: string | undefined; reason: FutureRebuildReason } | null = null;
  /** Why the block is to be rebuilt at the next gather it may be ('dream', 'compression', 'miss-cluster'), or null. */
  private pending: FuturePendingReason | null = null;
  /** A change future--note made this session not yet in the block: the first rebuilds it at once. */
  private firstNote: 'none' | 'pending' | 'done' = 'none';
  /** compressionMark as last read (undefined: not yet). */
  private seenMark: { value: string } | undefined;

  constructor(config: FutureModuleConfig = {}) {
    this.minRebuildMs = config.minRebuildMs ?? DEFAULT_MIN_REBUILD_MS;
    this.staleAfterMs = config.staleAfterMs ?? DEFAULT_STALE_AFTER_MS;
    this.compressionMark = config.compressionMark;
    this.header = config.header ?? DEFAULT_FUTURE_HEADER;
    this.freezeMs = (config.freezeDays ?? DEFAULT_FREEZE_DAYS) * 24 * 3_600_000;
    this.missCluster = missClusterSettings(config.missCluster);
    this.now = config.now ?? (() => new Date());
  }

  async start(ctx: ModuleContext): Promise<void> {
    this.ctx = ctx;
    ctx.registerLogState(LOG);
    this.block = null;
    this.pending = null;
    this.firstNote = 'none';
    this.seenMark = undefined;
  }

  /**
   * A generated dream was written: the block is rebuilt at the next gather
   * (no sooner than minRebuildMs after its last rebuild).
   */
  rebuildAfterDream(): void {
    this.pending = 'dream';
  }

  /** compressionMark as it reads now: changed from the last read, it is compression. */
  private compressed(): boolean {
    if (!this.compressionMark) return false;
    let value: string;
    try {
      const mark = this.compressionMark();
      if (mark === undefined || mark === null) return false;
      value = JSON.stringify(mark);
    } catch {
      return false;
    }
    const seen = this.seenMark;
    this.seenMark = { value };
    return seen !== undefined && seen.value !== value;
  }

  /**
   * The log as it stands now, read from the store at each use, not kept:
   * it follows the conversation's branch, and a rollback, an undo or a
   * branch switch changes it with no restart of this module.
   */
  private events(): FutureEvent[] {
    return this.ctx ? this.ctx.getLog<FutureEvent>(LOG) : [];
  }

  async stop(): Promise<void> {
    this.ctx = null;
    this.block = null;
    this.pending = null;
  }

  /**
   * The items and the block's rebuilds, for the Web UI: read-only, so it
   * neither rebuilds the block nor reads compressionMark (which would take
   * a change of it from the next gather).
   */
  snapshot(): FutureSnapshot {
    const now = this.now();
    const items = this.ctx ? this.items() : [];
    const built = this.block;
    const nextDue = (from: number) => new Date(from + this.minRebuildMs).toISOString();
    return {
      running: this.ctx !== null,
      now: now.toISOString(),
      minRebuildMs: this.minRebuildMs,
      staleAfterMs: this.staleAfterMs,
      freezeDays: this.freezeMs / 86_400_000,
      missCluster: this.missCluster ? { ...this.missCluster } : null,
      items,
      calibration: calibrationOf(items, now),
      block: built
        ? {
          builtAt: new Date(built.builtAt).toISOString(),
          reason: built.reason,
          shown: built.text !== null,
          chars: built.text?.length ?? 0,
          logLength: built.logLength,
          // Changes made since the rebuild wait for the next one, but for the session's first.
          changesSince: Math.max(0, (this.ctx ? this.events().length : built.logLength) - built.logLength),
          pending: this.pending,
          firstNotePending: this.firstNote === 'pending',
          // A dream's or compression's rebuild is no sooner than this.
          nextRebuildFrom: nextDue(built.builtAt),
          // From this, compression (a summary written) rebuilds it.
          staleAt: new Date(built.builtAt + this.staleAfterMs).toISOString(),
        }
        : null,
    };
  }

  /** The items as they stand now (not as the block last showed them). */
  items(): FutureItem[] {
    return reduceFuture(this.events());
  }

  getTools(): ToolDefinition[] {
    return [{
      name: 'note',
      description:
        'Your forecasts and to-dos, shown in your future block. action "add": a forecast (type "prediction": text, ' +
        'probability 0–1, checkAt date, basis) or a to-do (type "todo": text, due?). "update": change an open ' +
        'item (kept in its revisions). "drop": give up an open item, with a note. "resolve": close a forecast with ' +
        'its outcome — yes, no or partial — and a note saying how you know, or a to-do as done. "list": everything, ' +
        'closed items and calibration included. Calibration scores a forecast by its probability as first added. ' +
        'Within a few days of its check date a forecast\'s probability, check date and text are fixed (add a new ' +
        'forecast instead); a check date can be moved only later, once, with a note. Once a forecast\'s check date ' +
        'has come it can no longer be updated or dropped, only resolved.',
      inputSchema: {
        type: 'object',
        properties: {
          action: { type: 'string', enum: ['add', 'update', 'drop', 'resolve', 'list'] },
          id: { type: 'string', description: 'The item (P1, T1, …), for update, drop and resolve.' },
          type: { type: 'string', enum: ['prediction', 'todo'], description: 'For add.' },
          text: { type: 'string' },
          probability: { type: 'number', description: 'A forecast\'s probability, 0–1.' },
          checkAt: { type: 'string', description: 'A forecast\'s check date: YYYY-MM-DD or an ISO time.' },
          basis: { type: 'string', description: 'What a forecast rests on.' },
          due: { type: 'string', description: 'A to-do\'s due date (optional): YYYY-MM-DD or an ISO time.' },
          outcome: { type: 'string', enum: ['yes', 'no', 'partial'], description: 'For resolving a forecast.' },
          note: { type: 'string', description: 'Why: required for drop, for resolving a forecast (how you know the outcome) and for moving a check date.' },
        },
        required: ['action'],
      },
    }];
  }

  async handleToolCall(call: ToolCall): Promise<ToolResult> {
    if (call.name !== 'note') return unknownToolResult(this, call.name);
    if (!this.ctx) return { success: false, isError: true, error: 'The future module is not running, so nothing changed.' };
    const input = (call.input ?? {}) as Input;
    try {
      switch (input.action) {
        case 'add': return this.ok(this.add(input));
        case 'update': return this.ok(this.update(input));
        case 'drop': return this.ok(this.drop(input));
        case 'resolve': return this.ok(this.resolve(input));
        case 'list': {
          const items = this.items();
          return { success: true, data: { items, calibration: calibrationOf(items, this.now()) } };
        }
        default:
          throw new Refusal('"action" is one of add, update, drop, resolve, list.');
      }
    } catch (error) {
      if (error instanceof Refusal) return { success: false, isError: true, error: `Nothing changed: ${error.message}` };
      throw error;
    }
  }

  async onProcess(_event: ProcessEvent, _state: ProcessState): Promise<EventResponse> {
    return {};
  }

  async gatherContext(_agentName: string): Promise<ModuleContextInjection[]> {
    if (!this.ctx) return [];
    const now = this.now();
    const events = this.events();
    const built = this.block;
    const rewound = !!built && (events.length < built.logLength
      || (built.logLength > 0 && eventKey(events[built.logLength - 1]) !== built.lastEvent));
    const age = built ? now.getTime() - built.builtAt : Infinity;
    // Compression rebuilds a block older than staleAfterMs; a younger one
    // stays as it is (the summary isn't remembered for later).
    if (this.compressed() && age > this.staleAfterMs && this.pending === null) this.pending = 'compression';
    const firstNote = this.firstNote === 'pending';
    const due = this.pending !== null && age >= this.minRebuildMs;
    let block = built;
    if (!block || rewound || firstNote || due) {
      const reason: FutureRebuildReason = !block ? 'start' : rewound ? 'rewind' : firstNote ? 'first-note' : this.pending!;
      block = {
        reason,
        text: renderFutureBlock(reduceFuture(events), now, this.header),
        builtAt: now.getTime(),
        logLength: events.length,
        lastEvent: eventKey(events.at(-1)),
      };
      this.block = block;
      this.pending = null;
      if (firstNote) this.firstNote = 'done';
    }
    if (!block.text) return [];
    return [{ namespace: 'future', position: 'afterUser', content: [{ type: 'text', text: block.text }] }];
  }

  // -------------------------------------------------------------------------

  private ok(item: FutureItem): ToolResult {
    const shown = this.firstNote === 'pending'
      ? 'Saved. Your future block shows it from your next turn.'
      : 'Saved. Your future block shows it from its next rebuild (after a dream, or with compression).';
    return { success: true, data: { item, note: shown } };
  }

  private append(event: FutureEvent): FutureItem {
    this.ctx!.appendToLog(LOG, event);
    // The session's first change is shown at once (the block's next gather).
    if (this.firstNote === 'none') this.firstNote = 'pending';
    const id = event.op === 'add' ? event.item.id : event.id;
    return this.items().find((i) => i.id === id)!;
  }

  /**
   * Clustered misses (missCluster): the block is stale at once, rebuilt at
   * the next gather past the minRebuildMs floor, as a dream's or stale
   * compression's rebuild is. A pending dream's or compression's rebuild
   * stays as it is (it rebuilds the block all the same).
   */
  private checkMissCluster(item: FutureItem): void {
    if (!this.missCluster) return;
    const reason = missClusterReason(this.items(), item, this.missCluster);
    if (!reason) return;
    console.error(`[future] stale: miss-cluster (${reason})`);
    if (this.pending === null) this.pending = 'miss-cluster';
  }

  private openItem(input: Input): FutureItem {
    if (typeof input.id !== 'string' || !input.id.trim()) throw new Refusal('"id" is required.');
    const item = this.items().find((i) => i.id === input.id!.toString().trim());
    if (!item) throw new Refusal(`there's no item ${JSON.stringify(input.id)}; "list" shows them.`);
    if (item.status !== 'open') throw new Refusal(`${item.id} is already ${item.status}.`);
    return item;
  }

  private refuseAfterCheckDate(item: FutureItem, action: string): void {
    if (checkDateReached(item, this.now())) {
      throw new Refusal(
        `${item.id}'s check date (${item.checkAt}) has come, so it can't be ${action} any more: resolve it with its ` +
        'outcome (yes, no or partial), and add a new forecast if you see it differently now.',
      );
    }
  }

  private add(input: Input): FutureItem {
    const at = this.now().toISOString();
    const text = str(input.text);
    if (!text) throw new Refusal('"text" is required.');
    if (input.type === 'prediction') {
      const probability = prob(input.probability);
      const checkAt = str(input.checkAt);
      const checkMs = parseFutureDate(checkAt);
      if (checkMs === null) throw new Refusal('a forecast needs "checkAt", a date (YYYY-MM-DD or an ISO time).');
      if (checkMs <= this.now().getTime()) throw new Refusal('a forecast\'s "checkAt" must be in the future.');
      const basis = str(input.basis);
      if (!basis) throw new Refusal('a forecast needs its "basis".');
      const id = nextId('P', this.events());
      return this.append({ op: 'add', at, item: { id, type: 'prediction', text, probability, checkAt: checkAt!, basis } });
    }
    if (input.type === 'todo') {
      const due = str(input.due);
      if (due !== undefined && parseFutureDate(due) === null) throw new Refusal('"due" is a date (YYYY-MM-DD or an ISO time).');
      const id = nextId('T', this.events());
      return this.append({ op: 'add', at, item: { id, type: 'todo', text, ...(due ? { due } : {}) } });
    }
    throw new Refusal('"type" is "prediction" or "todo".');
  }

  private update(input: Input): FutureItem {
    const item = this.openItem(input);
    this.refuseAfterCheckDate(item, 'updated');
    const allowed = item.type === 'prediction' ? ['text', 'probability', 'checkAt', 'basis'] : ['text', 'due'];
    const stray = ['text', 'probability', 'checkAt', 'basis', 'due'].filter((k) => input[k] !== undefined && !allowed.includes(k));
    if (stray.length) throw new Refusal(`a ${item.type} has no ${stray.map((k) => `"${k}"`).join(', ')}.`);
    const changes: Record<string, { from: unknown; to: unknown }> = {};
    for (const k of allowed) {
      if (input[k] === undefined) continue;
      let to: unknown;
      if (k === 'probability') to = prob(input[k]);
      else {
        to = str(input[k]);
        if (!to) throw new Refusal(`"${k}" can't be blank.`);
        if (k === 'checkAt' || k === 'due') {
          const ms = parseFutureDate(to);
          if (ms === null) throw new Refusal(`"${k}" is a date (YYYY-MM-DD or an ISO time).`);
          if (k === 'checkAt' && ms <= this.now().getTime()) throw new Refusal('"checkAt" must be in the future.');
        }
      }
      const from = (item as unknown as Record<string, unknown>)[k];
      if (from !== to) changes[k] = { from, to };
    }
    if (Object.keys(changes).length === 0) throw new Refusal('the update changes nothing.');
    const note = str(input.note);
    if (item.type === 'prediction') {
      // What a forecast says is fixed near its check date: a change then is a new forecast.
      const frozen = Object.keys(changes).filter((k) => FROZEN_FIELDS.includes(k));
      const checkMs = parseFutureDate(item.checkAt);
      if (frozen.length && checkMs !== null && this.now().getTime() >= checkMs - this.freezeMs) {
        throw new Refusal(
          `${item.id}'s check date (${item.checkAt}) is ${Math.round(this.freezeMs / 86_400_000)} days away or less, so its ` +
          `${frozen.map((k) => `"${k}"`).join(', ')} can't change any more: resolve it when the date comes, and add a new ` +
          'forecast if you see it differently now.',
        );
      }
      if (changes.checkAt) {
        if ((parseFutureDate(changes.checkAt.to) ?? 0) <= (checkMs ?? 0)) {
          throw new Refusal('a check date can only be moved later; add a new forecast for an earlier one.');
        }
        if (item.revisions.some((r) => r.changes.checkAt)) {
          throw new Refusal(`${item.id}'s check date was moved once already; add a new forecast instead.`);
        }
        if (!note) throw new Refusal('moving a check date needs a "note" saying why.');
      }
    }
    return this.append({ op: 'update', at: this.now().toISOString(), id: item.id, changes, ...(note ? { note } : {}) });
  }

  private drop(input: Input): FutureItem {
    const item = this.openItem(input);
    this.refuseAfterCheckDate(item, 'dropped');
    const note = str(input.note);
    if (!note) throw new Refusal('"note" is required: say why it is dropped.');
    return this.append({ op: 'drop', at: this.now().toISOString(), id: item.id, note });
  }

  private resolve(input: Input): FutureItem {
    const item = this.openItem(input);
    const note = str(input.note);
    if (item.type === 'prediction') {
      if (!OUTCOMES.includes(input.outcome as FutureOutcome)) {
        throw new Refusal('resolving a forecast needs its "outcome": yes, no or partial.');
      }
      if (!note) throw new Refusal('resolving a forecast needs a "note": how you know the outcome.');
      const resolved = this.append({ op: 'resolve', at: this.now().toISOString(), id: item.id, outcome: input.outcome as FutureOutcome, ...(note ? { note } : {}) });
      this.checkMissCluster(resolved);
      return resolved;
    }
    if (input.outcome !== undefined) throw new Refusal('a to-do is resolved as done, without an "outcome".');
    return this.append({ op: 'resolve', at: this.now().toISOString(), id: item.id, ...(note ? { note } : {}) });
  }
}

/** An event's identity, to tell whether a log still holds it where it was. */
function eventKey(event: FutureEvent | undefined): string | undefined {
  return event === undefined ? undefined : JSON.stringify(event);
}

/**
 * The next id of a prefix (P for forecasts, T for to-dos): one past the
 * highest any `add` event of the log gave, not the count of items, which a
 * rolled-back id (or a log with a gap in it) would make collide.
 */
export function nextId(prefix: 'P' | 'T', events: readonly FutureEvent[]): string {
  let max = 0;
  for (const e of events) {
    if (e.op !== 'add') continue;
    const m = new RegExp(`^${prefix}(\\d+)$`).exec(e.item.id);
    if (m) max = Math.max(max, Number(m[1]));
  }
  return `${prefix}${max + 1}`;
}

function str(v: unknown): string | undefined {
  return typeof v === 'string' && v.trim() ? v.trim() : undefined;
}

function prob(v: unknown): number {
  if (typeof v !== 'number' || !Number.isFinite(v) || v < 0 || v > 1) throw new Refusal('"probability" is a number from 0 to 1.');
  return v;
}

/**
 * The host's compressionMark: how many summaries the agent's memory strategy
 * holds (context-manager's getProgressSnapshot, L1 to L3; getStats's
 * compressionCount where there's no snapshot), which changes when
 * compression writes one. Undefined with no such strategy (passthrough), or
 * while it can't say (a branch not loaded): no compression then.
 */
export function summaryMark(framework: unknown, agentName: string): number | undefined {
  type Strategy = {
    getProgressSnapshot?: () => { summaryCounts?: { l1?: number; l2?: number; l3?: number } };
    getStats?: () => { compressionCount?: number };
  };
  const fw = framework as { getAllAgents?: () => Array<{ name: string; getContextManager?: () => { getStrategy?: () => Strategy } }> } | null;
  const agent = fw?.getAllAgents?.().find((a) => a.name === agentName);
  const strategy = agent?.getContextManager?.()?.getStrategy?.();
  if (!strategy) return undefined;
  if (strategy.getProgressSnapshot) {
    const c = strategy.getProgressSnapshot().summaryCounts;
    if (c) return (c.l1 ?? 0) + (c.l2 ?? 0) + (c.l3 ?? 0);
  }
  const n = strategy.getStats?.().compressionCount;
  return typeof n === 'number' ? n : undefined;
}
