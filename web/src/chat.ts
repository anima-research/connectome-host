import { batch, createSignal } from 'solid-js';
import { createStore, produce } from 'solid-js/store';
import {
  HISTORY_PAGE_MAX,
  type ErrorMessage,
  type FleetChildWire,
  type HistoryPageMessage,
  type UndoneMarksMessage,
  type WebUiClientMessage,
  type WelcomeMessageEntry,
} from '@conhost/web/protocol';
import { applyStreamEnded, applyTrace, type TraceViewHooks } from '@conhost/web/agent-streams';
import { STREAM_END_TRACES, traceError } from '@conhost/state/turn-trace';
import { applyUndoneMarksTo } from './undone-marks';
import {
  childRules, commandRow, entryToMessage, hasLive, isPending, keepLocal, nextMessageId, parentRules, sameContent,
  type HistoryInfo, type Message, type RowRules, type UiBlock,
} from './transcript';

const PAGE_WAIT_MS = 10_000;
const PAGE_ROWS = 200;
const BUSY_RETRY_MS = 1_000;
/** On a reply that a lost connection cut. */
export const CUT = 'cut off here';

const hostNote = (entry: WelcomeMessageEntry): boolean => entry.speaker?.startsWith('host · ') ?? false;

let ids = 0;
/** Unique beyond this page: a child's record keeps the one a message went under. */
const newId = (owner: string): string => `${owner}/${Date.now().toString(36)}-${++ids}-${Math.random().toString(36).slice(2)}`;

/** One agent's conversation as a tab shows it: its rows, how far back they
 *  go, and whether something came while another view was open. */
export function createChat(
  ask: (page: { corrId: string; beforeIndex: number; limit: number }) => void,
  { rules = parentRules, owner = '', canAsk = () => true }: { rules?: RowRules; owner?: string; canAsk?: () => boolean } = {},
) {
  // A store, so a streaming token can mutate the last message in place: <For>
  // remounts a row given a new object, even one with the same id, which
  // replays the msg-enter fade on every token.
  const [rows, setRows] = createStore<Message[]>([]);
  const [history, setHistory] = createSignal<HistoryInfo | null>(null);
  const [loading, setLoading] = createSignal(false);
  const [bulkRemaining, setBulkRemaining] = createSignal(0);
  const [bulkLoaded, setBulkLoaded] = createSignal(0);
  const [active, setActive] = createSignal(false);
  const [unread, setUnread] = createSignal(false);
  let known = new Set<string>();
  let pane: HTMLDivElement | undefined;
  /** Whether the reader is at the newest row. Only what they do takes them from
   *  it: scrolling up, or opening or closing a block. What else grows the chat,
   *  such as a picture that loads late, is followed. */
  let atBottom = true;
  /** Where the pane was last seen scrolled to. */
  let top = 0;
  let following = false;
  let pendingPage: string | null = null;
  let pageTimer: ReturnType<typeof setTimeout> | undefined;

  /** Read from where the reader is whether they are at the end. A few px, for
   *  what a zoomed browser rounds: with more room than that, each token would
   *  take back a reader who moves up in small steps. */
  const look = (): void => {
    if (!pane?.clientHeight) return;
    top = pane.scrollTop;
    atBottom = pane.scrollHeight - top - pane.clientHeight < 4;
  };
  /** A reader at the end leaves it by moving up: a lower or narrower pane moves
   *  nothing, a higher one moves the view up to the end itself, and the browser
   *  moves it down when a picture above loads. */
  const moved = (): void => {
    if (!pane?.clientHeight) return;
    if (!atBottom || pane.scrollTop < top) look();
    else top = pane.scrollTop;
  };
  const toEnd = (): void => {
    if (!pane?.clientHeight || !atBottom) return;
    pane.scrollTop = pane.scrollHeight;
    top = pane.scrollTop;
  };
  const scroll = (): void => {
    if (following) return;
    following = true;
    queueMicrotask(() => {
      following = false;
      toEnd();
    });
  };
  /** Before the rows change: the browser tells of a scroll a frame late. */
  const change = (run: (rows: Message[]) => void): void => {
    if (!following) moved();
    setRows(produce(run));
    scroll();
  };
  const arrived = (): void => {
    if (!active()) setUnread(true);
  };
  const append = (row: Omit<Message, 'id'>): void => {
    change((list) => { list.push({ id: nextMessageId(), ...row }); });
    if (row.participant !== 'user') arrived();
  };

  const store = (entry: WelcomeMessageEntry): void => {
    if (entry.id && known.has(entry.id)) return;
    if (entry.id) known.add(entry.id);
    change((list) => rules.settle(list, entryToMessage(entry)));
    setHistory((prev) => prev ? { ...prev, totalCount: Math.max(prev.totalCount, entry.index + 1) } : prev);
    if (!hostNote(entry)) arrived();
  };

  const dropPage = (): void => batch(() => {
    pendingPage = null;
    clearTimeout(pageTimer);
    setLoading(false);
    setBulkRemaining(0);
  });

  /** Show `next` and nothing else. `goesOn`: it's what was shown, brought up to date. */
  const show = (next: Message[], info: HistoryInfo, goesOn: boolean): void => batch(() => {
    if (!following) moved();
    setRows(next);
    known = new Set(rows.flatMap((m) => m.storeId ?? []));
    setHistory(info);
    if (!goesOn) {
      dropPage();
      atBottom = true;
    }
    scroll();
  });

  const requestOlder = (limit = PAGE_ROWS): void => {
    const info = history();
    if (!info || info.startIndex <= 0 || loading() || !canAsk()) return;
    const corrId = newId(owner);
    pendingPage = corrId;
    setLoading(true);
    ask({ corrId, beforeIndex: info.startIndex, limit: Math.min(limit, HISTORY_PAGE_MAX) });
    clearTimeout(pageTimer);
    pageTimer = setTimeout(dropPage, PAGE_WAIT_MS);
  };

  const loadOlder = (n: number): void => {
    const info = history();
    if (!info || info.startIndex <= 0) return;
    const want = Math.min(n, info.startIndex);
    setBulkLoaded(0);
    setBulkRemaining(want);
    requestOlder(want);
  };

  /** Put a page of older rows above the shown ones, when it is the one asked
   *  for. `fits` says whether it is still of the record that is shown. */
  const takePage = (page: HistoryPageMessage, fits: boolean): void => {
    if (page.corrId !== pendingPage) return;
    const left = Math.max(0, bulkRemaining() - page.entries.length);
    dropPage();
    if (!fits) return;
    const fresh = page.entries.filter((e) => !(e.id && known.has(e.id)));
    for (const e of fresh) if (e.id) known.add(e.id);
    const below = pane ? pane.scrollHeight - pane.scrollTop : 0;
    change((list) => { list.unshift(...fresh.map(entryToMessage)); });
    setHistory((prev) => ({ startIndex: page.startIndex, totalCount: page.totalCount || (prev?.totalCount ?? 0) }));
    setBulkLoaded((v) => v + page.entries.length);
    const at = pane;
    if (at) requestAnimationFrame(() => { at.scrollTop = at.scrollHeight - below; });
    if (left > 0 && page.startIndex > 0 && page.entries.length > 0) {
      setBulkRemaining(left);
      requestOlder(left);
    }
  };

  const liveRow = (list: Message[]): Message => {
    if (!rules.live(list)) {
      list.push({ id: nextMessageId(), participant: 'assistant', text: '', blocks: [], streaming: true, timestamp: Date.now() });
    }
    return rules.live(list)!;
  };
  const endBlocks = (m: Message): void => {
    for (const b of m.blocks ?? []) if ('streaming' in b) b.streaming = false;
  };

  const live: Pick<TraceViewHooks, 'appendStreamToken' | 'handleContentBlock' | 'appendToolUseBlocks' | 'updateToolStatus' | 'finishStream'> = {
    appendStreamToken: (token, blockType) => {
      if (blockType === 'tool_result') return;
      const kind = blockType === 'thinking' ? 'thinking' : blockType === 'tool_call' ? 'tool_draft' : 'text';
      change((list) => {
        const row = liveRow(list);
        const blocks = (row.blocks ??= []);
        const last = blocks[blocks.length - 1];
        if (last?.kind !== kind || !last.streaming) blocks.push({ kind, text: '', streaming: true });
        (blocks[blocks.length - 1] as { text: string }).text += token;
        if (kind === 'text') row.text += token;
      });
      arrived();
    },
    handleContentBlock: (phase) => {
      if (phase !== 'block_complete') return;
      change((list) => {
        const open = (rules.live(list)?.blocks ?? []).filter((b) => 'streaming' in b && b.streaming);
        if (open.length > 0) (open[open.length - 1] as { streaming?: boolean }).streaming = false;
      });
    },
    appendToolUseBlocks: (calls) => {
      change((list) => {
        const row = liveRow(list);
        row.blocks = (row.blocks ?? []).filter((b) => b.kind !== 'tool_draft');
        endBlocks(row);
        row.blocks.push(...calls.map((c): UiBlock => {
          let inputJson: string;
          try { inputJson = JSON.stringify(c.input, null, 2) ?? 'null'; } catch { inputJson = '[unserializable]'; }
          return { kind: 'tool_use', id: c.id, name: c.name, inputJson, status: 'running' };
        }));
      });
      arrived();
    },
    updateToolStatus: (callId, status, durationMs) => change((list) => {
      // Answers and errors below the call don't count: any number may stand there.
      for (let i = list.length - 1, left = 12; i >= 0 && left > 0; i--) {
        if (list[i]!.participant !== 'command' && list[i]!.participant !== 'system') left--;
        for (const b of list[i]!.blocks ?? []) {
          if (b.kind === 'tool_use' && b.id === callId) {
            b.status = status;
            if (durationMs !== undefined) b.durationMs = durationMs;
            return;
          }
        }
      }
    }),
    finishStream: () => change((list) => {
      const row = rules.live(list);
      if (!row) return;
      row.streaming = false;
      endBlocks(row);
    }),
  };

  return {
    rows, history, loading, bulkRemaining, bulkLoaded, active, unread, live,
    setRows, change, append, arrived, store, show, scroll, dropPage, requestOlder, loadOlder, takePage,
    streaming: (): boolean => rows.some((m) => m.streaming),
    waitsFor: (corrId: string | undefined): boolean => corrId === pendingPage,
    stopLoadOlder: () => { setBulkRemaining(0); },
    markUndone: (marks: Pick<UndoneMarksMessage, 'fromIndex' | 'undone'>) => change((list) => applyUndoneMarksTo(list, marks)),
    clear: () => {
      known.clear();
      change((list) => { list.length = 0; });
    },
    setShown: (on: boolean) => batch(() => {
      setActive(on);
      if (on) setUnread(false);
    }),
    attachPane: (el: HTMLDivElement) => { pane = el; },
    /** The pane or what is in it has another size. */
    resized: toEnd,
    /** The reader pressed something that may have opened or closed a block,
     *  which scrolls nothing. `later`: it does so after the click's handlers,
     *  as a <details> does. Until then the reader counts as gone, so that a
     *  token in between reads anew where they are. */
    pressed: (later: boolean) => {
      if (!later) return look();
      atBottom = false;
      requestAnimationFrame(look);
    },
    /** Take the reader to the newest row, and keep them there. */
    follow: () => {
      atBottom = true;
      scroll();
    },
    onScroll: () => {
      if (!pane?.clientHeight) return;
      moved();
      if (pane.scrollTop < 400) requestOlder();
    },
  };
}

export type Chat = ReturnType<typeof createChat>;

type LineStyle = NonNullable<Message['lines']>[number]['style'];
type RecordRow = { sessionId: string; branchId: string; entry: WelcomeMessageEntry };

const placeOf = ({ sessionId, branchId }: { sessionId?: string; branchId?: string }): string => JSON.stringify([sessionId, branchId]);

/**
 * A fleet child's conversation. The child's record is what it shows: the
 * newest rows are read when its tab is first opened, and again, in place of
 * all it shows of the record, whenever that may not be the record any more.
 */
export function createChildChat(name: string, send: (message: WebUiClientMessage) => void) {
  const reads = `${name}/read`;
  const chat = createChat((page) => send({ type: 'request-history', scope: name, ...page }), { rules: childRules, owner: reads });
  const [draft, setDraft] = createSignal('');
  const [state, setState] = createSignal<FleetChildWire | null>(null);
  const [opened, setOpened] = createSignal(false);
  const [noted, setNoted] = createSignal<boolean>();
  const [reading, setReading] = createSignal(false);
  const [failure, setFailure] = createSignal<Pick<ErrorMessage, 'code' | 'message'> | null>(null);
  let agent: string | undefined;
  /** The session and branch whose rows are held. */
  let place: string | null = null;
  /** The request for the newest rows that is under way, the rows told since,
   *  and whether the record changed again meanwhile. */
  let newest: string | null = null;
  let held: RecordRow[] = [];
  let again = false;
  let retry: ReturnType<typeof setTimeout> | undefined;
  /** The rows there were when a connection was lost, by their ids, and whether
   *  its host was too old to tell which of them it stored. */
  let earlier = new Set<string>();
  let untold = false;
  /** The failure that is shown of the turn that hasn't ended. */
  let failing: string | undefined;

  const tooOld = (): boolean => failure()?.code === 'unsupported';

  function read(): void {
    if (!opened()) return;
    clearTimeout(retry);
    chat.dropPage();
    held = [];
    again = false;
    newest = newId(reads);
    const shown = chat.history();
    batch(() => {
      setReading(true);
      setFailure(null);
    });
    send({
      type: 'request-history', scope: name, corrId: newest,
      ...(shown && { limit: Math.min(Math.max(shown.totalCount - shown.startIndex, PAGE_ROWS), HISTORY_PAGE_MAX) }),
    });
  }
  const readAgain = (): void => {
    if (reading()) again = true;
    else if (!tooOld()) read();
  };

  /** The reading is over, or there is none to wait for: what is still not
   *  stored of what was sent on an `earlier` connection may be lost. */
  const settle = (): void => {
    newest = null;
    setReading(false);
    for (const row of held) if (place === null || placeOf(row) === place) chat.store(row.entry);
    held = [];
    if (!tooOld()) {
      chat.change((list) => {
        for (const m of list) if (isPending(m) && earlier.has(m.id)) m.note = 'may not have arrived';
      });
      earlier = new Set();
    }
    chat.scroll();
    if (again) read();
  };

  const takeRow = (row: RecordRow): void => {
    if (reading()) {
      held.push(row);
      if (row.entry.participant === 'assistant') chat.live.finishStream();
      return;
    }
    if (place !== null && placeOf(row) !== place) {
      if (opened()) return read();
      chat.clear();
    }
    place = placeOf(row);
    chat.store(row.entry);
  };

  /** A line of a command's answer or its end, for the row that asked, if it
   *  was asked here. */
  const takeAnswer = ({ corrId, type, text, style, error }: { [k: string]: unknown }): void => chat.change((list) => {
    const row = list.find((m) => m.participant === 'command' && m.sentAs === corrId);
    if (!row) return;
    delete row.note;
    if (type === 'command-output') row.lines!.push({ text: String(text), style: (style ?? undefined) as LineStyle });
    else {
      if (error !== undefined) row.lines!.push({ text: `Error: ${String(error)}`, style: 'tool' });
      delete row.sentAs;
    }
    chat.scroll();
  });

  const talksAs = (): string | undefined => agent ?? state()?.agent;
  const nothing = (): void => {};
  const hooks: TraceViewHooks = {
    ...chat.live, onTurnSettled: nothing, onOpsAlert: nothing, onOperatorAction: nothing, requestHostMode: nothing,
  };

  const takeEvent = (event: { type: string; [k: string]: unknown }): void => {
    if (event.replay === true) return;
    if (event.type === 'record:appended') return takeRow(event as unknown as RecordRow);
    if (event.type === 'record:changed') return readAgain();
    if (event.type === 'command-output' || event.type === 'command-done') return takeAnswer(event);
    if (event.type === 'stream-ended') applyStreamEnded(event.agentName, hooks, talksAs());
    else applyTrace(event, hooks, talksAs());
    const own = talksAs() === undefined || event.agentName === talksAs();
    if (!own || !(STREAM_END_TRACES.has(event.type) || event.type === 'stream-ended')) return;
    const text = event.type === 'inference:failed' || event.type === 'inference:exhausted'
      ? `The turn failed: ${traceError(event)}` : undefined;
    if (text !== undefined && text !== failing) chat.append({ participant: 'system', text, timestamp: Date.now() });
    failing = event.type === 'inference:failed' ? text : undefined;
    // The record stores a reply before its turn ends, so one still live was cut.
    if (hasLive(chat.rows)) readAgain();
  };

  const isConnected = (at: FleetChildWire | null): boolean => at?.state === 'running' || at?.state === 'stopping';

  return {
    ...chat, name, draft, setDraft, state, noted, opened, reading, failure, takeEvent, read,

    /** Whether what's written now can reach the child. */
    takes: (): boolean => state()?.state === 'running' || state()?.state === 'unreachable',
    /** Whether an answer with this id is to something this tab asked. */
    asked: (corrId: string | undefined): boolean => corrId?.startsWith(`${name}/`) ?? false,

    /** Choose whether the parent's agent is told what is written to the child. */
    note: (on: boolean) => {
      setNoted(on);
      send({ type: 'note-child-messages', childName: name, on });
    },

    open: () => {
      if (opened()) return;
      setOpened(true);
      read();
    },

    /** The fleet's word on the child, null once it isn't in the fleet.
     *  `rejoined`: the page's own connection to the host is another one. */
    setState: (next: FleetChildWire | null, rejoined = false) => {
      const before = state();
      const connected = isConnected(next);
      setState(next);
      setNoted(next?.noted);
      if (!rejoined && before?.connection === next?.connection && isConnected(before) === connected) return;
      // Events may have been missed: a reply under way may never settle.
      if (!connected) chat.change((list) => { for (const m of list) if (m.streaming) m.note = CUT; });
      chat.live.finishStream();
      for (const m of chat.rows) earlier.add(m.id);
      untold ||= tooOld();
      failing = undefined;
      if (connected && opened()) read();
      else settle();
    },

    takeNewest: (page: HistoryPageMessage) => {
      const sameRecord = place === null || placeOf(page) === place;
      if (page.corrId !== newest) return chat.takePage(page, sameRecord);
      agent = page.agent ?? agent;
      place = placeOf(page);
      const shown = new Map(chat.rows.flatMap((m) => m.storeId ? [[m.storeId, m] as const] : []));
      const next = page.entries.map(entryToMessage).map((row) => {
        const had = shown.get(row.storeId ?? '');
        return had && sameContent(had, row) ? had : row;
      });
      const kept = chat.rows.filter((m, i) => !(untold && earlier.has(m.id))
        // Of another record, what was sent, and a command that moved here, to tell what it did.
        && (sameRecord || isPending(m) || (m.participant === 'command' && i === chat.rows.length - 1)));
      untold = false;
      batch(() => {
        // Older rows asked for above the ones shown until now needn't reach the ones shown next.
        chat.dropPage();
        chat.show(keepLocal(kept, next), { startIndex: page.startIndex, totalCount: page.totalCount }, sameRecord);
        settle();
      });
    },

    takeError: (error: ErrorMessage) => {
      if (error.corrId?.startsWith(reads)) {
        const isNewest = error.corrId === newest;
        // Of a read given up on, nothing is said.
        if (!isNewest && !chat.waitsFor(error.corrId)) return;
        if (isNewest && error.code === 'busy') {
          retry = setTimeout(read, BUSY_RETRY_MS);
          return;
        }
        setFailure(error);
        if (isNewest) settle();
        else chat.dropPage();
        return;
      }
      if (chat.rows.some((m) => m.sentAs === error.corrId)) {
        chat.change((list) => { list.find((m) => m.sentAs === error.corrId)!.note = `not sent: ${error.message}`; });
        return;
      }
      chat.append({ participant: 'system', text: `Error: ${error.message}` });
    },

    takeLines: (lines: NonNullable<Message['lines']>) => chat.append(commandRow(lines)),

    dispose: () => {
      chat.dropPage();
      clearTimeout(retry);
    },

    restart: () => send({ type: 'fleet-restart', name, corrId: newId(name) }),

    say: (text: string) => {
      if (/^\/clear(\s|$)/.test(text)) return chat.clear();
      const corrId = newId(name);
      if (text.startsWith('/')) {
        send({ type: 'command', scope: name, command: text, corrId });
        chat.append({ ...commandRow([{ text, style: 'user' }]), sentAs: corrId });
        return;
      }
      send({ type: 'route-to-child', childName: name, content: text, corrId, note: noted() });
      chat.append({ participant: 'user', text, timestamp: Date.now(), sentAs: corrId });
    },
  };
}

export type ChildChat = ReturnType<typeof createChildChat>;
