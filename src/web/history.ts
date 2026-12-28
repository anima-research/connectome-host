import { audienceOf, storedInjectionMarkOf } from '@animalabs/agent-framework';
import { continuesBody } from '@animalabs/context-manager';
import { filterEntryForScopes, type ObserverScope } from '../modules/web-ui-observers.js';
import { speakerOf } from '../speaker.js';
import { storedInjectionLabel } from '../stored-injection.js';
import type { MessageBlock, WelcomeMessageEntry } from './protocol.js';

export const HISTORY_PAGE_DEFAULT = 200;
const HISTORY_READ_BACK_WINDOWS = 10;

export interface WindowCapableCm {
  getMessageCount(): number;
  getMessageWindow(
    offset: number,
    limit: number,
    opts?: { resolveBlobs?: boolean; alignToBodyGroups?: boolean },
  ): { messages: unknown[]; startIndex: number; totalCount: number };
  onMessage?(listener: (event: { type: string; message?: unknown }) => void): () => void;
  /** Where a row stands in the agent's window (#291): 'in', 'out', 'undone' or 'absent'. */
  windowStatusOf?(id: string): string;
}

export function sliceUtf8(s: string, maxBytes: number): string {
  const buf = Buffer.from(s, 'utf-8');
  if (buf.length <= maxBytes) return s;
  let end = maxBytes;
  // Continuation bytes match 10xxxxxx (0x80..0xbf). Step back until we land
  // on either ASCII (0x00..0x7f) or a lead byte (0xc0..0xff).
  while (end > 0 && (buf[end] !== undefined && (buf[end]! & 0xc0) === 0x80)) end--;
  return buf.subarray(0, end).toString('utf-8');
}

export interface MessageLike {
  id?: string;
  participant: string;
  content: ReadonlyArray<unknown>;
  metadata?: unknown;
  timestamp?: number | Date;
  bodyGroupId?: string;
  shardIndex?: number;
}

const TEXT_CAP = 64 * 1024;
const THINKING_CAP = 32 * 1024;
const TOOL_INPUT_CAP = 16 * 1024;
const TOOL_RESULT_CAP = 16 * 1024;

function capText(s: string, cap: number): { text: string; truncated?: boolean } {
  const sliced = sliceUtf8(s, cap);
  return sliced === s ? { text: s } : { text: sliced, truncated: true };
}

export function toWireEntry(
  msg: MessageLike,
  index: number,
  opts: { storedBlockIndices?: boolean } = {},
): WelcomeMessageEntry {
  const blocks: MessageBlock[] = [];
  const textParts: string[] = [];
  let toolResults = 0;
  let conversational = 0;
  const mediaRef = (blockPath: string, mediaType: string): string | undefined =>
    opts.storedBlockIndices !== false && typeof msg.id === 'string' && msg.id.length > 0 && mediaType.startsWith('image/')
      ? `${encodeURIComponent(msg.id)}/${blockPath}`
      : undefined;

  for (const [bi, block] of msg.content.entries()) {
    const b = block as {
      type?: string; text?: unknown; thinking?: unknown; data?: unknown;
      id?: unknown; name?: unknown; input?: unknown;
      toolUseId?: unknown; content?: unknown; isError?: unknown;
      source?: { mediaType?: unknown }; mediaType?: unknown;
      ref?: { mediaType?: unknown };
    };
    switch (b.type) {
      case 'text':
        if (typeof b.text === 'string') {
          const capped = capText(b.text, TEXT_CAP);
          blocks.push({ kind: 'text', ...capped });
          textParts.push(capped.text);
          conversational++;
        }
        break;
      case 'thinking':
        if (typeof b.thinking === 'string') {
          blocks.push({ kind: 'thinking', ...capText(b.thinking, THINKING_CAP) });
          conversational++;
        }
        break;
      case 'redacted_thinking':
        blocks.push({
          kind: 'redacted_thinking',
          bytes: typeof b.data === 'string' ? b.data.length : 0,
        });
        conversational++;
        break;
      case 'tool_use':
        if (typeof b.id === 'string' && typeof b.name === 'string') {
          let inputJson: string;
          try {
            inputJson = JSON.stringify(b.input, null, 2) ?? 'null';
          } catch {
            inputJson = '[unserializable input]';
          }
          const capped = capText(inputJson, TOOL_INPUT_CAP);
          blocks.push({
            kind: 'tool_use', id: b.id, name: b.name,
            inputJson: capped.text,
            ...(capped.truncated ? { truncated: true } : {}),
          });
        }
        break;
      case 'tool_result':
        if (typeof b.toolUseId === 'string') {
          blocks.push({
            kind: 'tool_result',
            toolUseId: b.toolUseId,
            ...capText(flattenToolResultContent(b.content), TOOL_RESULT_CAP),
            ...(b.isError === true ? { isError: true } : {}),
          });
          toolResults++;
          if (Array.isArray(b.content)) {
            for (const [ii, inner] of b.content.entries()) {
              const ib = inner as { type?: string; source?: { mediaType?: unknown }; ref?: { mediaType?: unknown } } | null;
              const mt = ib?.type === 'image' && typeof ib.source?.mediaType === 'string' ? ib.source.mediaType
                : ib?.type === 'blob_ref' && typeof ib.ref?.mediaType === 'string' ? ib.ref.mediaType
                : null;
              if (!mt || !mt.startsWith('image/')) continue;
              const ref = mediaRef(`${bi}.${ii}`, mt);
              blocks.push({ kind: 'media', mediaType: mt, ...(ref ? { ref } : {}), toolUseId: b.toolUseId });
            }
          }
        }
        break;
      case 'image':
      case 'document':
      case 'audio':
      case 'video': {
        const mediaType =
          typeof b.source?.mediaType === 'string' ? b.source.mediaType
          : typeof b.mediaType === 'string' ? b.mediaType
          : b.type;
        const ref = b.type === 'image' ? mediaRef(String(bi), mediaType) : undefined;
        blocks.push({ kind: 'media', mediaType, ...(ref ? { ref } : {}) });
        break;
      }
      case 'blob_ref': {
        const mediaType = typeof b.ref?.mediaType === 'string' ? b.ref.mediaType : 'blob';
        const ref = mediaRef(String(bi), mediaType);
        blocks.push({ kind: 'media', mediaType, ...(ref ? { ref } : {}) });
        break;
      }
      default:
        break;
    }
  }

  const injection = storedInjectionMarkOf(msg.metadata);
  if (injection) {
    const label = storedInjectionLabel(injection);
    blocks.unshift({ kind: 'text', text: label });
    textParts.unshift(label);
  }

  const participant = injection ? 'system'
    : toolResults > 0 && conversational === 0 ? 'tool'
    : normalizeParticipant(msg.participant);

  const entry: WelcomeMessageEntry = {
    index,
    participant,
    blocks,
    text: textParts.join('\n'),
  };
  if (participant === 'user') entry.speaker = speakerOf(msg.participant, msg.metadata).label;
  if (msg.id) entry.id = msg.id;
  const { sentAs, toChild } = (msg.metadata ?? {}) as { sentAs?: unknown; toChild?: unknown };
  if (typeof sentAs === 'string') entry.sentAs = sentAs;
  if (typeof toChild === 'string' && entry.speaker === 'host · message to child') entry.toChild = toChild;
  const ts = msg.timestamp instanceof Date ? msg.timestamp.getTime() : msg.timestamp;
  if (ts) entry.timestamp = ts;
  return entry;
}

function flattenToolResultContent(content: unknown): string {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return content == null ? '' : String(content);
  const parts: string[] = [];
  for (const block of content) {
    const b = block as { type?: string; text?: unknown };
    if (b.type === 'text' && typeof b.text === 'string') parts.push(b.text);
    else if (b.type === 'image') parts.push('[image]');
    else if (typeof b.type === 'string') parts.push(`[${b.type}]`);
  }
  return parts.join('\n');
}

export function coalesceAndFlatten(messages: readonly MessageLike[], startIndex: number): WelcomeMessageEntry[] {
  const out: WelcomeMessageEntry[] = [];
  let i = 0;
  while (i < messages.length) {
    const m = messages[i]!;
    if (!m.bodyGroupId) {
      out.push(toWireEntry(m, startIndex + i));
      i++;
      continue;
    }
    // One body's shards, read as context-manager reads them (continuesBody):
    // the same text ingested again carries the same bodyGroupId, and starts
    // its shards again, as another message.
    const runStart = i;
    i++;
    while (i < messages.length && continuesBody(messages[i - 1], messages[i])) i++;
    const shards = messages.slice(runStart, i);
    // context-manager's shards are substrings of one body that join back with
    // no separator, so their text is merged without one.
    const mergedContent: unknown[] = [];
    for (const blk of shards.flatMap((s) => [...s.content])) {
      const prev = mergedContent[mergedContent.length - 1] as { type?: string; text?: string } | undefined;
      const cur = blk as { type?: string; text?: unknown };
      if (prev?.type === 'text' && cur.type === 'text'
          && typeof prev.text === 'string' && typeof cur.text === 'string') {
        mergedContent[mergedContent.length - 1] = { type: 'text', text: prev.text + cur.text };
      } else {
        mergedContent.push(blk);
      }
    }
    const merged: MessageLike = { ...shards[0]!, content: mergedContent };
    out.push(toWireEntry(merged, startIndex + runStart, { storedBlockIndices: false }));
  }
  return out;
}

/** What undoneRowIds reads of a context manager. */
export interface UndoneReadableCm {
  /** The record, in order: the store's listing, kept while it is unchanged. */
  getAllMessages(): ReadonlyArray<{ id?: unknown; metadata?: unknown }>;
  /** Undefined for a row not in the window (and for every row in legacy mode). */
  ordinalOf(id: string): number | undefined;
  windowStatusOf(id: string): string;
}

/**
 * The record's rows, from index 0, out of the agent's window as undone
 * (windowStatusOf 'undone'), by each row's id, a shard's too: a page's
 * entry for a sharded body carries its first shard's. An undone row is out
 * of the window, and a row in it has an ordinal, so only the rows with
 * none are asked their status: one map lookup a row, where a status read
 * of every row took 0.4 to 0.7 s of the event loop at 50,000 rows. A row
 * stamped for other residents only (a co-resident's, in the store the
 * residents share, which the listing holds whole) never enters the agent's
 * window, so it isn't asked either.
 */
export function undoneRowIds(cm: UndoneReadableCm, agentName: string): string[] {
  const undone: string[] = [];
  for (const { id, metadata } of cm.getAllMessages()) {
    if (typeof id !== 'string' || cm.ordinalOf(id) !== undefined) continue;
    const stamp = audienceOf(metadata);
    if (stamp && !stamp.audience.includes(agentName)) continue;
    if (cm.windowStatusOf(id) === 'undone') undone.push(id);
  }
  return undone;
}

/**
 * Mark each entry whose row is out of the transcript agent's window as
 * undone (agent-framework #291: windowStatusOf 'undone'), in place. A
 * coalesced shard run goes by its first shard, whose id it carries. A
 * context-manager without window reads marks none.
 */
export function markUndone(entries: WelcomeMessageEntry[], cmw: WindowCapableCm | undefined): WelcomeMessageEntry[] {
  if (typeof cmw?.windowStatusOf !== 'function') return entries;
  for (const entry of entries) {
    if (entry.id && cmw.windowStatusOf(entry.id) === 'undone') entry.undone = true;
  }
  return entries;
}

export function readHistory(
  cmw: WindowCapableCm,
  beforeIndex: number,
  limit: number,
  scopes: Set<ObserverScope> | null,
): { entries: WelcomeMessageEntry[]; startIndex: number; totalCount: number } {
  for (let windows = 1; ; windows++) {
    const offset = Math.max(0, beforeIndex - limit);
    const win = cmw.getMessageWindow(offset, beforeIndex - offset, {
      resolveBlobs: false,
      alignToBodyGroups: true,
    });
    let entries = markUndone(coalesceAndFlatten(win.messages as unknown as MessageLike[], win.startIndex), cmw);
    if (scopes !== null) {
      entries = entries
        .map((e) => filterEntryForScopes(e, scopes))
        .filter((e): e is WelcomeMessageEntry => e !== null);
    }
    if (entries.length > 0 || win.startIndex === 0 || windows === HISTORY_READ_BACK_WINDOWS) {
      return { entries, startIndex: win.startIndex, totalCount: win.totalCount };
    }
    beforeIndex = win.startIndex;
  }
}

/** agent-framework stores an agent's turns under the agent's name, not
 *  'assistant'. */
function normalizeParticipant(raw: string): WelcomeMessageEntry['participant'] {
  if (raw === 'user' || raw === 'system' || raw === 'tool') return raw;
  return 'assistant';
}
