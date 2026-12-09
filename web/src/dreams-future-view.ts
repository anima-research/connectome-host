/**
 * The Dreams tab's reading of GET /debug/dreams-future: its shapes (as
 * src/modules/dreams-module.ts and future-module.ts give them) and the pure
 * parts of the view (grouping, labels, times), kept apart from the
 * Solid component so bun test reads them.
 */

export interface DreamView {
  messageId: string;
  sequence: number;
  id: string | null;
  title: string | null;
  source: string;
  sourceKind: 'seed' | 'simulation' | 'record';
  pattern: string | null;
  patterns: string[];
  sensitivity: string | null;
  sensitive: string[];
  sensitivityNotes: string[];
  confidence: string | null;
  periphery: boolean;
  recordedAt: string | null;
  timestamp: string;
  trigger: string | null;
  theme: string | null;
  basedOn: { events: number; peripheryEvents: number; dreams: string[] } | null;
  text: string;
  chars: number;
  inBlock: 'full' | 'title' | 'omitted';
  cutInBlock: boolean;
  /** Placement "history": placed in the agent's history, waiting for its next turn, or kept out (written before); null otherwise. Absent from an older host. */
  inHistory?: 'placed' | 'pending' | 'kept-out' | null;
}

export interface DreamsSnapshot {
  running: boolean;
  placement: string;
  groupBy: 'pattern' | 'none';
  agents: string[] | null;
  primaryAgent: string | null;
  maxBlockChars: number;
  maxDreamChars: number;
  generalSensitivities: string[];
  sourceLabels: Record<string, string>;
  noPatternLabel: string;
  dreaming:
    | { on: false }
    | {
      on: true;
      model: string | null;
      minIntervalMinutes: number;
      maxTokensPerDay: number;
      trigger: Record<string, unknown> | null;
      includeTunedOut: boolean;
      lastDreamAt: string | null;
      budgetDay: string | null;
      budgetUsed: number;
    };
  /** Placement "history": its labels and the categorised seed. Absent from an older host. */
  history?: {
    labels: { dream: string; datedDream: string };
    timeZone: string | null;
    seed: { file: string; set: string | null; groups: number; written: number; error: string | null } | null;
  } | null;
  dreams: DreamView[];
  block: { chars: number; full: number; titleOnly: number; omitted: number; renderedAt: string | null; current: boolean } | null;
}

export interface FutureItem {
  id: string;
  type: 'prediction' | 'todo';
  text: string;
  probability?: number;
  initialProbability?: number;
  checkAt?: string;
  initialCheckAt?: string;
  basis?: string;
  due?: string;
  status: 'open' | 'dropped' | 'resolved';
  outcome?: 'yes' | 'no' | 'partial';
  note?: string;
  createdAt: string;
  updatedAt: string;
  resolvedAt?: string;
  revisions: Array<{ at: string; changes: Record<string, { from: unknown; to: unknown }>; note?: string }>;
}

export interface FutureSnapshot {
  running: boolean;
  now: string;
  minRebuildMs: number;
  staleAfterMs: number;
  freezeDays: number;
  items: FutureItem[];
  calibration: {
    resolved: number;
    brier: number | null;
    brierLatest: number | null;
    outcomes: { yes: number; no: number; partial: number };
    dropped: number;
    overdue: number;
  };
  block: {
    builtAt: string;
    reason: 'start' | 'rewind' | 'first-note' | 'dream' | 'compression';
    shown: boolean;
    chars: number;
    logLength: number;
    changesSince: number;
    pending: 'dream' | 'compression' | null;
    firstNotePending: boolean;
    nextRebuildFrom: string;
    staleAt: string;
  } | null;
}

export interface DreamsFuturePayload {
  generatedAt: string;
  dreams: DreamsSnapshot | null;
  future: FutureSnapshot | null;
}

export const SOURCE_KIND_LABELS: Record<DreamView['sourceKind'], string> = {
  seed: 'seed',
  simulation: 'simulation',
  record: 'recorded',
};

export const IN_HISTORY_LABELS: Record<NonNullable<DreamView['inHistory']>, string> = {
  placed: 'in history',
  pending: 'placed at the next turn',
  'kept-out': 'not in history (written before)',
};

export const IN_BLOCK_LABELS: Record<DreamView['inBlock'], string> = {
  full: 'in block, full',
  title: 'in block, title only',
  omitted: "doesn't fit the block",
};

export const REBUILD_REASON_LABELS: Record<NonNullable<FutureSnapshot['block']>['reason'], string> = {
  start: 'start',
  rewind: 'record rewound',
  'first-note': 'first note',
  dream: 'dream',
  compression: 'compression',
};

export const OUTCOME_LABELS: Record<'yes' | 'no' | 'partial', string> = { yes: 'yes', no: 'no', partial: 'partial' };
export const STATUS_LABELS: Record<FutureItem['status'], string> = { open: 'open', dropped: 'dropped', resolved: 'resolved' };

/** The dreams under a heading per pattern (named ones by name, then those without), newest first in each. */
export function groupDreams(
  dreams: readonly DreamView[],
  groupBy: 'pattern' | 'none',
  noPatternLabel = 'No pattern',
): Array<{ key: string; label: string; dreams: DreamView[] }> {
  const newestFirst = (a: DreamView, b: DreamView) => b.sequence - a.sequence;
  if (groupBy === 'none') return [{ key: '*', label: 'All dreams', dreams: [...dreams].sort(newestFirst) }];
  const groups = new Map<string | null, DreamView[]>();
  for (const d of dreams) groups.set(d.pattern, [...(groups.get(d.pattern) ?? []), d]);
  const named = [...groups.keys()].filter((k): k is string => k !== null)
    .sort((a, b) => a.localeCompare(b, undefined, { numeric: true, sensitivity: 'base' }));
  return [...named, ...(groups.has(null) ? [null] : [])].map((key) => ({
    key: key ?? '',
    label: key === null ? noPatternLabel : `Pattern: ${key}`,
    dreams: groups.get(key)!.sort(newestFirst),
  }));
}

/** Who is shown the dreams block. */
export function audienceLine(d: Pick<DreamsSnapshot, 'agents' | 'primaryAgent'>): string {
  if (d.agents === null) return 'every agent';
  if (d.agents.length === 0) return 'no agent';
  return d.agents.join(', ');
}

/** A span of milliseconds, short: "5 min", "6 h", "1 h 30 min". */
export function formatSpan(ms: number): string {
  const minutes = Math.round(ms / 60_000);
  if (minutes < 60) return `${minutes} min`;
  const h = Math.floor(minutes / 60);
  const m = minutes % 60;
  return m ? `${h} h ${m} min` : `${h} h`;
}

/**
 * When the future block can next be rebuilt, in words: a dream or
 * compression rebuilds it no sooner than minRebuildMs after the last
 * rebuild, and compression only once it is older than staleAfterMs.
 */
export function nextRebuildLines(f: FutureSnapshot, now: number = Date.parse(f.now)): string[] {
  const b = f.block;
  if (!b) return ["not built yet: the agent's first turn builds it"];
  const from = Date.parse(b.nextRebuildFrom);
  const stale = Date.parse(b.staleAt);
  const at = (t: number) => (t <= now ? 'now' : `from ${localTime(t)} (in ${formatSpan(t - now)})`);
  const lines = [
    `after a dream: ${at(from)} (minRebuildMs ${formatSpan(f.minRebuildMs)})`,
    `with compression: ${at(Math.max(from, stale + 1))} (once the block is older than staleAfterMs ${formatSpan(f.staleAfterMs)})`,
  ];
  if (b.firstNotePending) lines.unshift("the session's first note isn't in the block yet: the next turn shows it");
  if (b.pending) lines.unshift(`rebuild pending (${REBUILD_REASON_LABELS[b.pending]}): at the next turn, ${at(from)}`);
  return lines;
}

export function localTime(t: number | string): string {
  const d = new Date(t);
  if (Number.isNaN(d.getTime())) return String(t);
  return d.toLocaleString([], { dateStyle: 'short', timeStyle: 'short' });
}

export function percent(p: number | undefined): string {
  return typeof p === 'number' ? `${Math.round(p * 100)}%` : '—';
}
