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
export const isSyntheticId = (id: string): boolean => /^m\d+$/.test(id);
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
    ...(e.undone ? { undone: true } : {}),
  };
}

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
