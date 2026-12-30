import type { WelcomeMessageEntry } from '@conhost/web/protocol';

export type UiBlock =
  | { kind: 'text'; text: string; truncated?: boolean; streaming?: boolean }
  | { kind: 'thinking'; text: string; truncated?: boolean; streaming?: boolean }
  | { kind: 'redacted_thinking'; bytes: number }
  | {
      kind: 'tool_use'; id: string; name: string; inputJson: string; truncated?: boolean;
      status?: 'running' | 'done' | 'failed';
      durationMs?: number;
    }
  | { kind: 'tool_result'; toolUseId: string; text: string; isError?: boolean; truncated?: boolean }
  | { kind: 'media'; mediaType: string; ref?: string; toolUseId?: string }
  | { kind: 'tool_draft'; text: string; streaming?: boolean };

export interface Message {
  id: string;
  storeId?: string;
  participant: 'user' | 'assistant' | 'system' | 'tool' | 'command' | 'trigger';
  speaker?: string;
  text: string;
  blocks?: UiBlock[];
  index?: number;
  timestamp?: number;
  lines?: Array<{ text: string; style?: 'user' | 'agent' | 'tool' | 'system' }>;
  streaming?: boolean;
  /** The id this page sent the row under, which its stored row carries. */
  sentAs?: string;
  /** The fleet child that the noted message went to. */
  toChild?: string;
  /** What became of a message that the record doesn't hold. */
  note?: string;
  /** The row is out of the conversation agent's window as an undone turn's
   *  (agent-framework #291): an undo (which /redo can reverse until the
   *  agent's next turn, a branch move or a restart, as agent-framework keeps
   *  the redo in memory only) or a shed after a refusal or failed inference
   *  (which it can't). The record keeps it,
   *  its next request is built without it. From the welcome, a history page
   *  or an undone-marks frame. */
  undone?: boolean;
  trigger?: {
    origin: string;
    source: string;
    author?: string;
    triggered: boolean;
  };
}

let messageCounter = 0;
export const nextMessageId = () => `m${++messageCounter}`;
export function entryToMessage(e: WelcomeMessageEntry): Message {
  return {
    id: e.id ?? nextMessageId(),
    ...(e.id ? { storeId: e.id } : {}),
    participant: e.participant,
    ...(e.speaker !== undefined ? { speaker: e.speaker } : {}),
    text: e.text,
    blocks: (e.blocks ?? []) as UiBlock[],
    index: e.index,
    timestamp: e.timestamp,
    ...(e.sentAs !== undefined ? { sentAs: e.sentAs } : {}),
    ...(e.toChild !== undefined ? { toChild: e.toChild } : {}),
    ...(e.undone ? { undone: true } : {}),
  };
}

export const commandRow = (lines: NonNullable<Message['lines']>): Omit<Message, 'id'> =>
  ({ participant: 'command', text: lines.map((l) => l.text).join('\n'), lines });

export interface HistoryInfo {
  startIndex: number;
  totalCount: number;
}

/** A record's newest rows, `next`, under the older ones that the page shows of
 *  it. Those stay only where `next` reaches them: with rows missing between,
 *  the two would read as if nothing were. `shown` is null for another record. */
export function joinNewest<T extends { storeId?: string; index?: number }>(
  rows: readonly T[],
  shown: HistoryInfo | null,
  next: T[],
  history: HistoryInfo,
): { rows: T[]; history: HistoryInfo; joined: boolean } {
  const joined = shown !== null && history.startIndex <= shown.totalCount;
  if (!joined) return { rows: next, history: { ...history }, joined };
  const older = rows.filter((m) => m.storeId !== undefined && m.index !== undefined && m.index < history.startIndex);
  return {
    rows: [...older, ...next],
    history: { startIndex: Math.min(shown.startIndex, history.startIndex), totalCount: history.totalCount },
    joined,
  };
}

// What follows changes `rows` in place: the page calls it on a store's draft,
// so that a streamed token doesn't remount its row.

/** How a conversation's live rows meet the ones its record stores. */
export interface RowRules {
  /** The row that the reply under way is shown in. */
  live(rows: Message[]): Message | undefined;
  /** Put in a row that the record has just stored. */
  settle(rows: Message[], incoming: Message): void;
}

function keepToolStatus(from: Message, to: Message): void {
  const shown = new Map((from.blocks ?? []).flatMap((b) => b.kind === 'tool_use' ? [[b.id, b] as const] : []));
  for (const b of to.blocks ?? []) {
    const was = b.kind === 'tool_use' ? shown.get(b.id) : undefined;
    if (b.kind === 'tool_use' && was?.status) { b.status = was.status; b.durationMs = was.durationMs; }
  }
}

export const parentRules: RowRules = {
  live: (rows) => rows[rows.length - 1]?.streaming ? rows[rows.length - 1] : undefined,
  settle(rows, incoming) {
    const last = rows[rows.length - 1];
    if (incoming.participant === 'assistant' && last?.participant === 'assistant' && last.streaming) {
      keepToolStatus(last, incoming);
      rows[rows.length - 1] = incoming;
      return;
    }
    if (incoming.toChild !== undefined && last?.streaming) {
      rows.splice(rows.length - 1, 0, incoming);
      return;
    }
    if (incoming.participant === 'user') {
      for (let i = rows.length - 1; i >= Math.max(0, rows.length - 3); i--) {
        const m = rows[i]!;
        if (m.participant === 'user' && m.storeId === undefined && m.text === incoming.text) {
          rows[i] = incoming;
          return;
        }
      }
    }
    rows.push(incoming);
  },
};

const isLive = (m: Message): boolean => m.participant === 'assistant' && m.storeId === undefined;
/** Sent, and neither in the record yet nor known to have failed. */
export const isPending = (m: Message): boolean => m.storeId === undefined && m.sentAs !== undefined && m.note === undefined;
/** To stand below what the record holds. */
const waits = (m: Message): boolean => isLive(m) || isPending(m);

/** A child's rows stand in its record's order, with what isn't stored yet
 *  below them. A stored reply takes away the live one, whatever it says, and
 *  a stored message the row this page sent it as. */
export const childRules: RowRules = {
  live: (rows) => rows.find((m) => m.streaming),
  settle(rows, incoming) {
    const gone = (m: Message): boolean => m.storeId === undefined
      && (incoming.participant === 'assistant' ? isLive(m) : m.sentAs !== undefined && m.sentAs === incoming.sentAs);
    const at = rows.findIndex(waits);
    for (const m of rows) if (incoming.participant === 'assistant' && isLive(m)) keepToolStatus(m, incoming);
    rows.splice(at < 0 ? rows.length : at, 0, incoming);
    for (let i = rows.length - 1; i >= 0; i--) if (gone(rows[i]!)) rows.splice(i, 1);
  },
};

export const hasLive = (rows: Message[]): boolean => rows.some(isLive);

/** Whether two rows say the same, whatever the page saw a tool call become. */
export const sameContent = (a: Message, b: Message): boolean => {
  const content = (m: Message): string => JSON.stringify(m, (key, value) => key === 'status' || key === 'durationMs' ? undefined : value);
  return content(a) === content(b);
};

/** `next`, a record read again, with what only the page shows of it.
 *  A reply under way and the messages that the record doesn't hold yet stand
 *  at the end; a command's answer or an error under the stored row it stood
 *  under, else over the one it stood over. With neither in `next`, it belongs
 *  to rows that aren't shown, and goes with them. */
export function keepLocal(rows: Message[], next: Message[]): Message[] {
  const at = new Map(next.flatMap((m, i) => [m.storeId, m.sentAs].flatMap((id) => id === undefined ? [] : [[id, i] as const])));
  const before: Message[][] = [...next, null].map(() => []);
  const end: Message[] = [];
  let unplaced: Message[] = [];
  let slot: number | undefined;
  for (const row of rows) {
    const found = at.get(row.storeId ?? '') ?? at.get(row.sentAs ?? '');
    if (found !== undefined) {
      before[found]!.push(...unplaced);
      unplaced = [];
      slot = found + 1;
    } else if (row.storeId !== undefined) {
      if (slot === undefined) unplaced = [];
    } else if (isLive(row)) {
      if (row.streaming) end.push(row);
    } else if (isPending(row)) end.push(row);
    else (slot === undefined ? unplaced : before[slot]!).push(row);
  }
  if (rows.some((m) => m.storeId !== undefined)) unplaced = [];
  return [...next.flatMap((m, i) => [...before[i]!, m]), ...before[next.length]!, ...unplaced, ...end];
}

/** The session and branch whose rows a page shows. */
export interface Place { session: string; branch: string }

/** What the host's chat shows once a welcome to `to` has come, where it showed
 *  `from` (null: nothing yet). Within a session the answers to commands and the
 *  errors, which only the page has, stay. Down to the last stored row that is
 *  shown before and after, they stand as `keepLocal` puts them, though none
 *  goes where all of the branch's rows are shown. Those below it stand over
 *  what came since; after a branch move, or where rows between are missing, at
 *  the end. There the answer of the command that moved is the last thing said,
 *  unless a row that the new branch has too came in before the welcome. What
 *  else isn't stored goes: a message sent here has no id to know its stored
 *  row by, and would show twice. */
export function takeWelcome(
  rows: readonly Message[],
  from: Place | null,
  to: Place,
  shown: HistoryInfo | null,
  newest: Message[],
  history: HistoryInfo,
): { rows: Message[]; history: HistoryInfo; joined: boolean } {
  const sameSession = from?.session === to.session;
  const sameBranch = sameSession && from?.branch === to.branch;
  const next = joinNewest(rows, sameBranch ? shown : null, newest, history);
  if (!sameSession) return next;
  const ids = new Set(next.rows.map((m) => m.storeId));
  const kept = rows.filter((m) => m.storeId === undefined
    ? m.participant === 'command' || m.participant === 'system'
    : ids.has(m.storeId) || next.history.startIndex > 0);
  const split = kept.map((m) => m.storeId !== undefined && ids.has(m.storeId)).lastIndexOf(true) + 1;
  const all = keepLocal(kept.slice(0, split), next.rows);
  const since = next.joined ? all.findIndex((m) => m.index! >= shown!.totalCount) : -1;
  all.splice(since < 0 ? all.length : since, 0, ...kept.slice(split).filter((m) => m.storeId === undefined));
  return { ...next, rows: all };
}
