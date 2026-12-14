/**
 * Dreams in the agent's history (`modules.dreams.placement: 'history'`, the
 * default).
 *
 * A dream is placed once, as a row of the agent's own history, where its
 * time puts it, and from then on it is history like any other row: the
 * strategy compresses it with what surrounds it, so old dreams fade as old
 * events do, and nothing about it is re-rendered into the system prompt
 * (whose every change misses the prompt cache for the whole conversation).
 *
 * The row is an `afterUser` context injection of the dreams module's
 * (namespace `dreams`), which agent-framework stores in the agent's own
 * window at its next start, after the last user message, and keeps there
 * (agent-framework's stored-injections.ts). Being the agent's own stored
 * injection, no other agent reading the same slot is shown it. The dream's
 * own row (src/dreams/contract.ts) stays the record of it: kept out of the
 * conversation by the strategy's viewFilter, as with `placement: 'block'`,
 * and what history searches, the Web UI and the dreamer read. A dream row
 * is placed when its fields say so (`history: true`, written by the module
 * in this placement), and only once: a stored row of the agent's with the
 * same text says it was (placedDreamTexts).
 *
 * Its text starts with a label the summariser sees too, so a memory of it
 * says it was dreamt (with context-manager's dreamRecallRule): [dream]
 * for the dreams the agent was given to start with, `[dream · DD.MM]` for
 * those it dreamt since, dated in the agent's time zone. Both are the
 * recipe's to word (`dreaming.labels.dream`, `dreaming.labels.datedDream`).
 * Where a dream came from (`source`) is kept in its metadata alone.
 *
 * The dreams the agent starts with are a categorised set (a seed file:
 * DreamSeedSet), one row per group of dreams, written once to the record
 * (keyed by the set's and the group's ids, so a restart doesn't write them
 * again) and placed as the oldest history after the head: at the first
 * start whose history has grown past the strategy's head window, so a new
 * agent's opening stays its head and the seed is the first history to be
 * compressed. The record is append-only, and an agent's window is in the
 * order its rows were presented, so an agent whose history is already
 * past the head has them placed at its next start, after what it holds.
 */
import { readFileSync } from 'node:fs';
import type { ContentBlock } from '@animalabs/membrane';
import type { DreamFields, DreamRow } from './contract.js';

/** The namespace of the dreams module's stored injections (the participant `system_context:dreams`). */
export const DREAMS_NAMESPACE = 'dreams';
/** The metadata key a stored injection's mark is under (agent-framework's STORED_INJECTION_KEY). */
const STORED_INJECTION_KEY = 'contextInjection';

/** The labels a dream's text starts with in the agent's history. */
export interface DreamHistoryLabels {
  /** A dream the agent was given to start with, undated. Default [dream]. */
  dream: string;
  /** A dream the agent dreamt; `{date}` is its day as DD.MM. Default "[dream · {date}]". */
  datedDream: string;
  /**
   * After the text of a dream cut off at its output limit and kept as
   * generated (`metadata.dream.cut`), wherever it is shown (history, the
   * block). Default "[the dream broke off]".
   */
  cut: string;
}

/** The word of the default labels. (Built into them rather than written as a bracketed literal, which reads as a log line's tag: bug-report.ts's HOST_LOG_TAGS.) */
const DREAM_WORD = 'dream';
export const DEFAULT_DREAM_HISTORY_LABELS: DreamHistoryLabels = {
  dream: `[${DREAM_WORD}]`,
  datedDream: `[${DREAM_WORD} · {date}]`,
  cut: `[the ${DREAM_WORD} broke off]`,
};

export function dreamHistoryLabels(labels: Partial<DreamHistoryLabels> | undefined): DreamHistoryLabels {
  const own = (v: unknown) => (typeof v === 'string' && v.trim() ? v.trim() : undefined);
  return {
    dream: own(labels?.dream) ?? DEFAULT_DREAM_HISTORY_LABELS.dream,
    datedDream: own(labels?.datedDream) ?? DEFAULT_DREAM_HISTORY_LABELS.datedDream,
    cut: own(labels?.cut) ?? DEFAULT_DREAM_HISTORY_LABELS.cut,
  };
}

/** A dream's text with the cut marker after it when it was cut off at its output limit (`fields.cut`), else as it is. */
export function withCutMarker(text: string, fields: Pick<DreamFields, 'cut'>, labels: Pick<DreamHistoryLabels, 'cut'>): string {
  return fields.cut ? `${text} ${labels.cut}` : text;
}

/** A day as DD.MM in a time zone (UTC without one, or with one Intl doesn't know). */
export function dreamDate(at: Date | string, timeZone?: string): string {
  const date = typeof at === 'string' ? new Date(at) : at;
  if (Number.isNaN(date.getTime())) return '??.??';
  const format = (zone: string | undefined) => {
    const parts = new Intl.DateTimeFormat('en-GB', { day: '2-digit', month: '2-digit', ...(zone ? { timeZone: zone } : {}) })
      .formatToParts(date);
    const part = (type: string) => parts.find((p) => p.type === type)?.value ?? '??';
    return `${part('day')}.${part('month')}`;
  };
  try {
    return format(timeZone ?? 'UTC');
  } catch {
    return format('UTC');
  }
}

/**
 * A dream's text as its history row carries it. A row whose text was
 * written labelled (a seed group's) is given as it is; any other dream gets
 * the dated label, from when it was written, and a dream cut off at its
 * output limit the cut marker after its text (withCutMarker).
 */
export function historyText(row: Pick<DreamRow, 'text' | 'timestamp' | 'fields'>, labels: DreamHistoryLabels, timeZone?: string): string {
  const text = row.text.trim();
  if (row.fields.labelled) return text;
  const at = row.fields.recordedAt || row.timestamp;
  return withCutMarker(`${labels.datedDream.replace('{date}', dreamDate(at, timeZone))} ${text}`, row.fields, labels);
}

/** The injection a dream is placed with. */
export function historyInjection(text: string): { namespace: string; position: 'afterUser'; content: ContentBlock[] } {
  return { namespace: DREAMS_NAMESPACE, position: 'afterUser', content: [{ type: 'text', text }] };
}

/** Whether a stored row is a dream placed in an agent's history (one of the dreams module's stored injections). */
export function isPlacedDream(metadata: unknown): boolean {
  const mark = (metadata as Record<string, unknown> | undefined)?.[STORED_INJECTION_KEY] as Record<string, unknown> | undefined;
  return !!mark && typeof mark === 'object' && mark.namespace === DREAMS_NAMESPACE;
}

type TextRow = { content: ReadonlyArray<{ type: string; text?: string }> };
const rowText = (m: TextRow) => m.content.map((b) => (b.type === 'text' ? b.text ?? '' : '')).join('\n').trim();

/**
 * Whether a dream is among those placed (placedDreamTexts): a row with its
 * text, or, for a dream labelled when placed (not a seed group, whose text
 * is written labelled), a row ending with its own text, whatever label it
 * was given then (and, for a dream cut off, its own text followed by a
 * cut marker, as worded now or, reworded since, in brackets). So a recipe that rewords the
 * labels, or an agent moved to another time zone, doesn't have every dream
 * placed again.
 */
export function isPlaced(placed: ReadonlySet<string>, dream: Pick<DreamRow, 'text' | 'fields'>, text: string): boolean {
  if (placed.has(text)) return true;
  if (dream.fields.labelled) return false;
  const own = ` ${dream.text.trim()}`;
  for (const p of placed) {
    if (p.endsWith(own)) return true;
    // A cut dream: its own text, then a space and the marker, as worded now
    // (the end of `text`) or, reworded since, one bracketed line.
    if (dream.fields.cut) {
      const at = p.lastIndexOf(`${own} `);
      if (at < 0) continue;
      const marker = p.slice(at + own.length + 1);
      if (text.endsWith(`${own} ${marker}`) || /^[[(][^\n]*[\])]$/.test(marker)) return true;
    }
  }
  return false;
}

/** The texts of the dreams placed in an agent's history: its stored injections of the dreams namespace. */
export function placedDreamTexts(
  query: (q: { metadata: Record<string, unknown> }) => { messages: TextRow[] },
  agentName: string,
): Set<string> {
  const { messages } = query({
    metadata: { [`${STORED_INJECTION_KEY}.namespace`]: DREAMS_NAMESPACE, [`${STORED_INJECTION_KEY}.agent`]: agentName },
  });
  return new Set(messages.map(rowText));
}

// ---------------------------------------------------------------------------
// The categorised seed (modules.dreams.seedFile)

export interface DreamSeedDream {
  id: string;
  title?: string;
  text: string;
  sensitivity?: string;
  confidence?: string;
}

export interface DreamSeedGroup {
  /** The group's id within the set: with the set's, the key its row is written once by. */
  key: string;
  name?: string;
  /** The patterns the group gathers. */
  patterns?: string[];
  /** One line on what repeats in the group's dreams, placed after them. */
  description?: string;
  dreams: DreamSeedDream[];
}

/**
 * A categorised seed: dreams grouped by pattern, a few per group, each group
 * with a line on what repeats in it. The file is the agent's own (its
 * language included); the host reads only these fields.
 */
export interface DreamSeedSet {
  /** The set's id: a new id is a new set, written beside an older one. */
  set: string;
  groups: DreamSeedGroup[];
}

const str = (v: unknown) => (typeof v === 'string' && v.trim() ? v.trim() : undefined);

/** A seed set from parsed JSON, or an Error naming what is wrong with it. */
export function parseSeedSet(input: unknown): DreamSeedSet {
  const o = input as Record<string, unknown> | null;
  if (!o || typeof o !== 'object' || Array.isArray(o)) throw new Error('a seed file is a JSON object');
  const set = str(o.set);
  if (!set) throw new Error('a seed file needs "set", the set\'s id');
  if (!Array.isArray(o.groups) || o.groups.length === 0) throw new Error('a seed file needs "groups", a non-empty list');
  const keys = new Set<string>();
  const groups = o.groups.map((g, i): DreamSeedGroup => {
    const r = g as Record<string, unknown> | null;
    const key = str(r?.key);
    if (!r || !key) throw new Error(`group ${i + 1} needs "key"`);
    if (keys.has(key)) throw new Error(`group key "${key}" is used twice`);
    keys.add(key);
    if (!Array.isArray(r.dreams) || r.dreams.length === 0) throw new Error(`group "${key}" needs "dreams", a non-empty list`);
    const dreams = r.dreams.map((d, j): DreamSeedDream => {
      const x = d as Record<string, unknown> | null;
      const text = str(x?.text);
      if (!x || !text) throw new Error(`group "${key}", dream ${j + 1} needs "text"`);
      return {
        id: str(x.id) ?? `${key}.${j + 1}`,
        ...(str(x.title) ? { title: str(x.title) } : {}),
        text,
        ...(str(x.sensitivity) ? { sensitivity: str(x.sensitivity) } : {}),
        ...(str(x.confidence) ? { confidence: str(x.confidence) } : {}),
      };
    });
    const patterns = Array.isArray(r.patterns) ? r.patterns.map(str).filter((p): p is string => !!p) : undefined;
    return {
      key,
      ...(str(r.name) ? { name: str(r.name) } : {}),
      ...(patterns?.length ? { patterns } : {}),
      ...(str(r.description) ? { description: str(r.description) } : {}),
      dreams,
    };
  });
  return { set, groups };
}

export function loadSeedSet(path: string): DreamSeedSet {
  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(path, 'utf8'));
  } catch (error) {
    throw new Error(`can't read ${path}: ${error instanceof Error ? error.message : String(error)}`);
  }
  return parseSeedSet(parsed);
}

/** A group's text in history: each dream with the undated label, then the group's line. */
export function seedGroupText(group: DreamSeedGroup, labels: DreamHistoryLabels): string {
  const dreams = group.dreams.map((d) => `${labels.dream} ${d.text}`);
  return [...dreams, ...(group.description ? [group.description] : [])].join('\n\n');
}

/** A group's own id, its row's `dream.id` (and, with seedSourceId, its `sourceId`). */
export function seedGroupId(set: string, key: string): string {
  return `${set}/${key}`;
}

/** The fields a group's dream row is written with: a placed, labelled seed. */
export function seedGroupFields(set: string, group: DreamSeedGroup): Omit<DreamFields, 'recordedAt'> {
  const sensitivities = [...new Set(group.dreams.flatMap((d) => (d.sensitivity ?? '').split(/[;,]/).map((s) => s.trim())).filter(Boolean))];
  return {
    source: 'seed',
    id: seedGroupId(set, group.key),
    ...(group.name ? { title: group.name } : {}),
    ...(group.patterns?.length ? { pattern: group.patterns } : {}),
    ...(sensitivities.length ? { sensitivity: sensitivities.join('; ') } : {}),
    extra: {
      set,
      group: group.key,
      dreams: group.dreams.map((d) => d.id),
      ...(group.description ? { description: group.description } : {}),
    },
    history: true,
    labelled: true,
  };
}


/**
 * The host's historyPastHead: whether the agent's history has grown past
 * its strategy's head window, as the strategy's last compile rendered it
 * (context-manager's getLastSelectStats: more messages than the head's).
 * False before the framework, the agent or a compile is there to say (a
 * seed then waits for a later start); undefined for a strategy with no
 * head to wait for (no render stats, such as passthrough).
 */
export function historyPastHead(framework: unknown, agentName: string): boolean | undefined {
  type Stats = { head?: { messages?: number }; total?: { messages?: number } } | null;
  type Strategy = { getLastSelectStats?: () => Stats };
  const fw = framework as { getAllAgents?: () => Array<{ name: string; getContextManager?: () => { getStrategy?: () => Strategy } }> } | null;
  const agent = fw?.getAllAgents?.().find((a) => a.name === agentName);
  const strategy = agent?.getContextManager?.()?.getStrategy?.();
  if (!strategy) return false;
  if (typeof strategy.getLastSelectStats !== 'function') return undefined;
  const stats = strategy.getLastSelectStats();
  if (!stats?.total || !stats.head) return false;
  return (stats.total.messages ?? 0) > (stats.head.messages ?? 0);
}
