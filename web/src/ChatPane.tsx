import { createMemo, createSignal, For, Show, type JSX, onCleanup, onMount } from 'solid-js';
import { marked } from 'marked';
import DOMPurify from 'dompurify';
import { HISTORY_PAGE_MAX } from '@conhost/web/protocol';
import { toolCallState } from '@conhost/web/agent-streams';
import type { Chat } from './chat';
import type { Message, UiBlock } from './transcript';
import { MediaView } from './Surgery';

type ToolResultInfo = { text: string; isError?: boolean; truncated?: boolean };

export interface RowActions {
  canRollback: boolean;
  canSuppress: boolean;
  selecting: boolean;
  selected: Set<string>;
  onRollback(storeId: string): void;
  onSelect(storeId: string): void;
}

/** One agent's conversation. The pane stays mounted while another view is
 *  shown, so the browser keeps where it is scrolled to. */
export function ChatPane(props: {
  chat: Chat;
  scope?: string;
  actions?: RowActions;
  /** What stands in place of the rows while there are none. */
  empty: JSX.Element;
  children?: JSX.Element;
}) {
  const toolResults = createMemo(() => {
    const map = new Map<string, ToolResultInfo>();
    for (const m of props.chat.rows) {
      for (const b of m.blocks ?? []) {
        if (b.kind === 'tool_result') map.set(b.toolUseId, b);
      }
    }
    return map;
  });

  const toolUseIds = createMemo(() => {
    const set = new Set<string>();
    for (const m of props.chat.rows) {
      for (const b of m.blocks ?? []) {
        if (b.kind === 'tool_use') set.add(b.id);
      }
    }
    return set;
  });

  return (
    <Scroller chat={props.chat}>
      <OlderBar chat={props.chat} />
      <Show when={props.chat.rows.length === 0}>{props.empty}</Show>
      <For each={props.chat.rows}>{(m) => (
        <MessageRow
          storeId={m.storeId}
          undone={!!m.undone}
          canRollback={!!props.actions?.canRollback && !!m.storeId}
          canSuppress={!!props.actions?.canSuppress && !!m.storeId}
          selecting={!!props.actions?.selecting}
          selected={!!m.storeId && !!props.actions?.selected.has(m.storeId)}
          onRollback={() => m.storeId && props.actions?.onRollback(m.storeId)}
          onSelect={() => m.storeId && props.actions?.onSelect(m.storeId)}
        >
          <Show
            when={m.toChild === undefined}
            fallback={<ChildNote msg={m} />}
          >
            <MessageView msg={m} results={toolResults()} toolUseIds={toolUseIds()} scope={props.scope} />
          </Show>
        </MessageRow>
      )}</For>
      {props.children}
    </Scroller>
  );
}

/** What scrolls: it tells the chat when it, or what is in it, changes size. */
function Scroller(props: { chat: Chat; children: JSX.Element }) {
  let pane!: HTMLDivElement;
  let content!: HTMLDivElement;
  const sizes = new ResizeObserver(() => props.chat.resized());
  onMount(() => {
    sizes.observe(pane);
    sizes.observe(content);
  });
  onCleanup(() => sizes.disconnect());
  /** Only these open a block: a click on text or a link leaves the reader at the end. */
  const clicked = (e: MouseEvent): void => {
    const on = (e.target as Element).closest('button, summary');
    if (on) props.chat.pressed(on.localName === 'summary');
  };
  return (
    <div
      ref={(el) => { pane = el; props.chat.attachPane(el); }}
      class={`absolute inset-0 overflow-y-auto px-4 py-3 ${props.chat.active() ? '' : 'invisible'}`}
      onScroll={() => props.chat.onScroll()}
      onClick={clicked}
    >
      <div ref={content} class="space-y-3">{props.children}</div>
    </div>
  );
}

function OlderBar(props: { chat: Chat }) {
  const older = (): number => props.chat.history()?.startIndex ?? 0;
  return (
    <Show when={older() > 0}>
      <div class="flex items-center gap-1 text-xs font-mono text-neutral-500 py-1 px-2 border border-dashed border-neutral-800 rounded">
        <button
          type="button"
          class="flex-1 text-left hover:text-neutral-300 disabled:text-neutral-600"
          onClick={() => props.chat.requestOlder(200)}
          disabled={props.chat.loading()}
          title="scroll to the top or click to load 200 older messages"
        >
          {props.chat.bulkRemaining() > 0
            ? `loading older… ${props.chat.bulkLoaded().toLocaleString()} / ${(props.chat.bulkLoaded() + props.chat.bulkRemaining()).toLocaleString()}`
            : props.chat.loading()
              ? 'loading…'
              : `▲ ${older().toLocaleString()} older message${older() === 1 ? '' : 's'} — scroll or click to load`}
        </button>
        <Show when={props.chat.bulkRemaining() > 0} fallback={
          <>
            <span class="text-neutral-700">load</span>
            <For each={[200, 1000, 5000].filter((n) => n <= older() || n === 200)}>{(n) => (
              <button
                type="button"
                class="px-1.5 py-0.5 rounded border border-neutral-800 hover:border-neutral-600 hover:text-neutral-200 disabled:text-neutral-700"
                disabled={props.chat.loading()}
                title={`load the ${Math.min(n, older()).toLocaleString()} older messages just above (${HISTORY_PAGE_MAX} per request)`}
                onClick={() => props.chat.loadOlder(n)}
              >{n >= 1000 ? `${n / 1000}k` : n}</button>
            )}</For>
            <button
              type="button"
              class="px-1.5 py-0.5 rounded border border-neutral-800 hover:border-amber-800 hover:text-amber-200 disabled:text-neutral-700"
              disabled={props.chat.loading()}
              title={`load ALL ${older().toLocaleString()} older messages — heavy for large stores`}
              onClick={() => props.chat.loadOlder(older())}
            >all</button>
          </>
        }>
          <button
            type="button"
            class="px-1.5 py-0.5 rounded border border-rose-900/60 text-rose-300 hover:bg-rose-950/40"
            onClick={() => props.chat.stopLoadOlder()}
            title="stop after the current page"
          >stop</button>
        </Show>
      </div>
    </Show>
  );
}

function MessageRow(props: {
  storeId?: string;
  /** The row is out of the conversation agent's window as an undone turn's: dimmed and labelled. */
  undone?: boolean;
  canRollback: boolean;
  canSuppress: boolean;
  selecting: boolean;
  selected: boolean;
  onRollback(): void;
  onSelect(): void;
  children: JSX.Element;
}) {
  const actionable = (): boolean => !!props.storeId && (props.canRollback || props.canSuppress);
  return (
    <div class={`group relative ${actionable() ? 'pr-2' : ''} ${props.selected ? 'ring-1 ring-rose-800/70 rounded bg-rose-950/10' : ''} ${props.undone ? 'opacity-50' : ''}`}>
      <Show when={props.undone}>
        <div
          class="text-[10px] font-mono text-amber-300/80 mb-0.5"
          title="Out of the agent's context as an undone turn's: an undo (which /redo can reverse until the agent's next turn, a branch move or a restart, as agent-framework keeps the redo in memory only) or a shed after a refusal or failed inference (which it can't). Its next request is built without it; the record keeps it."
        >undone · not in the agent's context</div>
      </Show>
      <Show when={actionable()}>
        <div class={`absolute right-0 top-0 z-10 flex gap-1 ${props.selecting ? '' : 'opacity-0 group-hover:opacity-100 focus-within:opacity-100'} transition-opacity`}>
          <Show when={props.canRollback && !props.selecting}>
            <button
              type="button"
              class="px-1.5 py-0.5 rounded border bg-neutral-900/95 border-neutral-700 text-neutral-400 hover:border-amber-700 hover:text-amber-200 text-[10px] font-mono leading-tight shadow"
              title="roll back: fork the chronicle at this message, or, on a presented window, at the write that showed it to the agent, and make the fork the live branch (the current branch keeps everything after it; rows shown to the agent in the same write as this message stay in its context, and rows stored before it was shown re-enter it at its next turn — the result says how many; a row another resident stored before that write stays on the fork too, in neither count)"
              onClick={props.onRollback}
            >⏪ roll back</button>
          </Show>
          <Show when={props.canSuppress}>
            <button
              type="button"
              class={`px-1.5 py-0.5 rounded border text-[10px] font-mono leading-tight shadow ${props.selected ? 'bg-rose-900/70 border-rose-700 text-rose-100' : 'bg-neutral-900/95 border-neutral-700 text-neutral-400 hover:border-rose-700 hover:text-rose-200'}`}
              title={props.selecting ? (props.selected ? 'deselect' : 'select for suppression') : 'suppress: select this message (and more), then confirm in the bar below'}
              onClick={props.onSelect}
            >{props.selected ? '✓ selected' : props.selecting ? '⊘ select' : '⊘ suppress'}</button>
          </Show>
        </div>
      </Show>
      {props.children}
    </div>
  );
}

/** The host's note to its agent of what was written to a fleet child. */
function ChildNote(props: { msg: Message }) {
  const said = (): string => (props.msg.blocks?.[1] as { text?: string } | undefined)?.text ?? props.msg.text;
  return (
    <details class="msg-enter text-xs text-neutral-500" title="What was written to this child, which its parent's agent has been told.">
      <summary class="cursor-pointer truncate hover:text-neutral-300">→ {props.msg.toChild}: {said()}</summary>
      <div class="mt-1 ml-4 font-mono whitespace-pre-wrap">{props.msg.text}</div>
    </details>
  );
}

function MessageView(props: {
  msg: Message;
  results: Map<string, ToolResultInfo>;
  toolUseIds: Set<string>;
  /** The fleet child whose rows these are; none for this process's own. */
  scope?: string;
}) {
  // Access fields via props.msg.X directly (not a destructured local) so Solid
  // tracks reactive reads against the store. Otherwise the message would
  // capture a snapshot at render time and never update mid-stream.

  if (props.msg.participant === 'user') {
    return (
      <div class="msg-enter">
        <div class="text-xs text-neutral-500 mb-1">{props.msg.speaker ?? 'you'}<TimeChip ts={props.msg.timestamp} /></div>
        <div class="font-mono text-sm whitespace-pre-wrap text-neutral-200">{props.msg.text}</div>
        <MediaChips blocks={props.msg.blocks} scope={props.scope} />
        <RowNote note={props.msg.note} />
      </div>
    );
  }

  if (props.msg.participant === 'assistant') {
    return (
      <div class="msg-enter">
        <div class="text-xs text-neutral-500 mb-1">
          assistant
          <TimeChip ts={props.msg.timestamp} />
          <Show when={props.msg.streaming}>
            <span class="animate-pulse ml-2">▍</span>
          </Show>
        </div>
        <Show
          when={(props.msg.blocks?.length ?? 0) > 0}
          fallback={<div class="prose-mini text-neutral-100" innerHTML={renderMarkdown(props.msg.text)} />}
        >
          <For each={props.msg.blocks}>{(block, idx) => (
            <BlockView block={block} msgId={props.msg.id} idx={idx()} results={props.results} scope={props.scope} />
          )}</For>
        </Show>
        <RowNote note={props.msg.note} />
      </div>
    );
  }

  if (props.msg.participant === 'tool') {
    const allPaired = (): boolean => {
      const blocks = props.msg.blocks ?? [];
      if (blocks.length === 0) return false;
      return blocks.every((b) =>
        b.kind === 'tool_result' ? props.toolUseIds.has(b.toolUseId) : b.kind === 'media',
      );
    };
    return (
      <Show when={!allPaired()}>
        <div class="msg-enter">
          <div class="text-xs text-neutral-500 mb-1">tool<TimeChip ts={props.msg.timestamp} /></div>
          <For each={props.msg.blocks ?? []}>{(block, idx) => (
            <BlockView block={block} msgId={props.msg.id} idx={idx()} results={props.results} scope={props.scope} />
          )}</For>
        </div>
      </Show>
    );
  }

  if (props.msg.participant === 'command') {
    return (
      <div class="msg-enter font-mono text-xs bg-neutral-900/60 border border-neutral-800 rounded px-3 py-2 whitespace-pre-wrap">
        <For each={props.msg.lines ?? [{ text: props.msg.text }]}>{(line) => (
          <div class={lineStyleClass(line.style)}>{line.text || ' '}</div>
        )}</For>
        <RowNote note={props.msg.note} />
      </div>
    );
  }

  if (props.msg.participant === 'trigger') {
    const t = props.msg.trigger!;
    const tone = t.triggered
      ? 'border-amber-700/60 bg-amber-950/20'
      : 'border-neutral-800 bg-neutral-900/40';
    return (
      <div class={`msg-enter rounded border px-3 py-2 ${tone}`}>
        <div class="flex items-center gap-2 text-[10px] uppercase tracking-wider mb-1">
          <span class="text-amber-300 font-semibold">incoming</span>
          <span class="font-mono text-neutral-300">{t.origin}</span>
          <Show when={t.author}>
            <span class="text-neutral-500">· {t.author}</span>
          </Show>
          <TimeChip ts={props.msg.timestamp} />
          <Show when={!t.triggered}>
            <span class="ml-auto text-neutral-600 italic">(gated, no wake)</span>
          </Show>
        </div>
        <div class="font-mono text-sm whitespace-pre-wrap text-neutral-200">{props.msg.text}</div>
      </div>
    );
  }

  return (
    <div class="msg-enter text-xs text-neutral-500 font-mono whitespace-pre-wrap">
      {props.msg.text}
    </div>
  );
}

function RowNote(props: { note?: string }) {
  return (
    <Show when={props.note}>
      <div class="text-[11px] font-mono text-amber-300/80 mt-0.5">{props.note}</div>
    </Show>
  );
}

const mediaScope = (scope?: string): string | undefined => scope === undefined ? undefined : `?scope=${encodeURIComponent(scope)}`;

function TimeChip(props: { ts?: number }) {
  const label = (): string => {
    const d = new Date(props.ts!);
    const now = new Date();
    const hms = d.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: false });
    return d.toDateString() === now.toDateString()
      ? hms
      : `${d.toLocaleDateString([], { month: 'short', day: 'numeric' })} ${hms}`;
  };
  return (
    <Show when={props.ts}>
      <span
        class="ml-2 text-[10px] font-mono text-neutral-600"
        title={new Date(props.ts!).toISOString()}
      >{label()}</span>
    </Show>
  );
}

function ToolPayload(props: { raw: string; isError?: boolean }) {
  const parsed = createMemo<
    | { kind: 'fields'; entries: Array<[string, unknown]> }
    | { kind: 'text'; text: string }
    | { kind: 'raw'; text: string }
  >(() => {
    const t = props.raw.trim();
    if (!t) return { kind: 'raw', text: props.raw };
    let v: unknown;
    try { v = JSON.parse(t); } catch { return { kind: 'raw', text: props.raw }; }
    if (typeof v === 'string') {
      const s: string = v;
      const inner = s.trim();
      if (/^[[{]/.test(inner)) {
        try { v = JSON.parse(inner); } catch { return { kind: 'text', text: s }; }
      } else {
        return { kind: 'text', text: s };
      }
    }
    if (v && typeof v === 'object' && !Array.isArray(v)) {
      return { kind: 'fields', entries: Object.entries(v as Record<string, unknown>) };
    }
    try { return { kind: 'raw', text: JSON.stringify(v, null, 2) }; }
    catch { return { kind: 'raw', text: props.raw }; }
  });

  const tone = (): string => props.isError
    ? 'text-rose-300 bg-rose-950/20 border-rose-900/40'
    : 'text-neutral-300 bg-neutral-900/70 border-neutral-800';

  const fieldIsBlock = (val: unknown): boolean =>
    typeof val === 'string' && (val.includes('\n') || val.length > 80);

  const inlineValue = (val: unknown): string => {
    if (typeof val === 'string') return val;
    try { return JSON.stringify(val); } catch { return String(val); }
  };

  return (
    <div class={`font-mono text-[11px] rounded px-2 py-1.5 overflow-x-auto border ${tone()}`}>
      <Show when={parsed().kind === 'fields'} fallback={
        <div class="whitespace-pre-wrap">{(parsed() as { text: string }).text}</div>
      }>
        <For each={(parsed() as { entries: Array<[string, unknown]> }).entries}>{([k, val]) => (
          <Show when={fieldIsBlock(val)} fallback={
            <div class="leading-relaxed">
              <span class="text-neutral-500">{k}:</span> <span class="whitespace-pre-wrap">{inlineValue(val)}</span>
            </div>
          }>
            <div class="mt-1 first:mt-0">
              <div class="text-[10px] uppercase tracking-wider text-neutral-500">{k}</div>
              <div class="whitespace-pre-wrap">{val as string}</div>
            </div>
          </Show>
        )}</For>
      </Show>
    </div>
  );
}

const [expandedBlocks, setExpandedBlocks] = createSignal<Set<string>>(new Set());
const [expandedKinds, setExpandedKinds] = createSignal<Set<string>>(new Set());
const [collapsedOverrides, setCollapsedOverrides] = createSignal<Set<string>>(new Set());
const blockKinds = new Map<string, string>();
const isBlockOpen = (key: string, kind: string): boolean =>
  expandedBlocks().has(key) || (expandedKinds().has(kind) && !collapsedOverrides().has(key));
const toggleBlock = (key: string, kind = ''): void => {
  blockKinds.set(key, kind);
  if (isBlockOpen(key, kind)) {
    if (expandedBlocks().has(key)) {
      setExpandedBlocks((prev) => { const next = new Set(prev); next.delete(key); return next; });
    }
    if (kind && expandedKinds().has(kind)) {
      setCollapsedOverrides((prev) => new Set(prev).add(key));
    }
  } else {
    setCollapsedOverrides((prev) => { if (!prev.has(key)) return prev; const next = new Set(prev); next.delete(key); return next; });
    setExpandedBlocks((prev) => new Set(prev).add(key));
  }
};
const toggleKind = (kind: string): void => {
  const opening = !expandedKinds().has(kind);
  setExpandedKinds((prev) => { const next = new Set(prev); if (opening) next.add(kind); else next.delete(kind); return next; });
  setCollapsedOverrides((prev) => { const next = new Set(prev); for (const [k, kd] of blockKinds) if (kd === kind) next.delete(k); return next; });
  if (!opening) {
    setExpandedBlocks((prev) => { const next = new Set(prev); for (const [k, kd] of blockKinds) if (kd === kind) next.delete(k); return next; });
  }
};

function BlockView(props: {
  block: UiBlock;
  msgId: string;
  idx: number;
  results: Map<string, ToolResultInfo>;
  scope?: string;
}) {
  const key = (): string => `${props.scope === undefined ? '' : `${props.scope}/`}${props.msgId}:${props.idx}`;
  const b = props.block;

  if (b.kind === 'text') {
    return <TextBlockView block={b} />;
  }
  if (b.kind === 'thinking') {
    return <ThinkingBlockView block={b} blockKey={key()} />;
  }
  if (b.kind === 'redacted_thinking') {
    return (
      <div class="my-1 inline-block text-[11px] font-mono text-violet-400/70 bg-violet-950/20 border border-violet-900/40 rounded px-2 py-0.5">
        🔒 redacted thinking ({b.bytes.toLocaleString()} bytes)
      </div>
    );
  }
  if (b.kind === 'tool_use') {
    return <ToolBlockView block={b} blockKey={key()} result={props.results.get(b.id)} />;
  }
  if (b.kind === 'tool_result') {
    return (
      <div class="my-1">
        <div class="text-[10px] uppercase tracking-wider mb-0.5 text-neutral-600">
          tool result{b.isError ? ' · error' : ''}{b.truncated ? ' · truncated' : ''}
        </div>
        <ToolPayload raw={b.text} isError={b.isError} />
      </div>
    );
  }
  if (b.kind === 'tool_draft') {
    return (
      <div class="my-1 border-l-2 border-amber-800/60 pl-2">
        <div class="text-[11px] font-mono text-amber-400/80 flex items-center gap-1.5">
          <span class="w-1.5 h-1.5 rounded-full bg-amber-400 animate-pulse" />
          <span>writing tool call…</span>
        </div>
        <div class="mt-0.5 font-mono text-[11px] text-amber-200/50 whitespace-pre-wrap">{b.text}</div>
      </div>
    );
  }
  return <MediaView mediaType={b.mediaType} mediaRef={b.ref} scopeQuery={mediaScope(props.scope)} />;
}

function TextBlockView(props: { block: Extract<UiBlock, { kind: 'text' }> }) {
  const html = createMemo(() => renderMarkdown(props.block.text));
  return (
    <Show
      when={!props.block.streaming}
      fallback={
        <div class="font-mono text-sm whitespace-pre-wrap text-neutral-100">{props.block.text}</div>
      }
    >
      <div class="prose-mini text-neutral-100" innerHTML={html()} />
      <Show when={props.block.truncated}>
        <div class="text-[10px] font-mono text-neutral-600 italic">· truncated for display ·</div>
      </Show>
    </Show>
  );
}

function ThinkingBlockView(props: {
  block: Extract<UiBlock, { kind: 'thinking' }>;
  blockKey: string;
}) {
  const KIND = 'thinking';
  const open = (): boolean => props.block.streaming === true || isBlockOpen(props.blockKey, KIND);
  const allOpen = (): boolean => expandedKinds().has(KIND);
  return (
    <div class="my-1.5 border-l-2 border-violet-800/60 pl-2">
      <div class="group/hdr flex items-center gap-2">
        <button
          type="button"
          class="text-[11px] font-mono text-violet-400/80 hover:text-violet-300 flex items-center gap-1.5"
          onClick={() => toggleBlock(props.blockKey, KIND)}
        >
          <span>{open() ? '▾' : '▸'}</span>
          <span>💭 thinking · {props.block.text.length.toLocaleString()} chars</span>
          <Show when={props.block.streaming}>
            <span class="animate-pulse text-violet-300">▍</span>
          </Show>
          <Show when={props.block.truncated}>
            <span class="text-neutral-600 italic">truncated</span>
          </Show>
        </button>
        <button
          type="button"
          class={`text-[10px] font-mono px-1 rounded border transition-opacity ${allOpen() ? 'border-violet-800 text-violet-300 opacity-100' : 'border-neutral-800 text-neutral-500 opacity-0 group-hover/hdr:opacity-100 hover:text-violet-300'}`}
          title={allOpen() ? 'collapse every thinking block in the loaded history' : 'expand every thinking block in the loaded history'}
          onClick={() => toggleKind(KIND)}
        >{allOpen() ? '⤡ all thinking' : '⤢ all thinking'}</button>
      </div>
      <Show when={open()}>
        <div class="mt-1 text-[13px] leading-relaxed text-violet-200/60 italic whitespace-pre-wrap">
          {props.block.text}
        </div>
      </Show>
    </div>
  );
}

function ToolBlockView(props: {
  block: Extract<UiBlock, { kind: 'tool_use' }>;
  blockKey: string;
  result?: ToolResultInfo;
}) {
  const kind = (): string => `tool:${props.block.name}`;
  const open = (): boolean => isBlockOpen(props.blockKey, kind());
  const allOpen = (): boolean => expandedKinds().has(kind());
  const dot = (): string => ({
    running: 'bg-amber-400 animate-pulse',
    failed: 'bg-rose-500',
    done: 'bg-emerald-500',
    unknown: 'bg-neutral-600',
  })[toolCallState(props.block.status, props.result)];
  const duration = (): string => {
    const ms = props.block.durationMs;
    if (ms === undefined) return '';
    return ms < 1000 ? ` · ${ms}ms` : ` · ${(ms / 1000).toFixed(1)}s`;
  };
  return (
    <div class="my-1">
      <div class="group/hdr flex items-center gap-2">
        <button
          type="button"
          class="font-mono text-xs text-amber-400 bg-amber-950/20 hover:bg-amber-950/40 border border-amber-900/30 px-2 py-1 rounded flex items-center gap-2"
          onClick={() => toggleBlock(props.blockKey, kind())}
        >
          <span class={`w-1.5 h-1.5 rounded-full ${dot()}`} />
          <span>{open() ? '▾' : '▸'} {props.block.name}{duration()}</span>
          <Show when={props.result?.isError}>
            <span class="text-rose-400">error</span>
          </Show>
        </button>
        <button
          type="button"
          class={`text-[10px] font-mono px-1.5 py-0.5 rounded border transition-opacity ${allOpen() ? 'border-amber-800 text-amber-300 opacity-100' : 'border-neutral-800 text-neutral-500 opacity-0 group-hover/hdr:opacity-100 hover:text-amber-300'}`}
          title={allOpen() ? `collapse every ${props.block.name} call in the loaded history` : `expand every ${props.block.name} call in the loaded history (input + result)`}
          onClick={() => toggleKind(kind())}
        >{allOpen() ? `⤡ all ${props.block.name}` : `⤢ all ${props.block.name}`}</button>
      </div>
      <Show when={open()}>
        <div class="mt-1 ml-3 space-y-1">
          <div class="text-[10px] uppercase tracking-wider text-neutral-600">
            input{props.block.truncated ? ' · truncated' : ''}
          </div>
          <ToolPayload raw={props.block.inputJson} />
          <Show when={props.result} fallback={
            <div class="text-[11px] font-mono text-neutral-600 italic">
              {props.block.status === 'running' ? 'running…' : 'no result loaded'}
            </div>
          }>
            <div class="text-[10px] uppercase tracking-wider text-neutral-600">
              result{props.result!.isError ? ' · error' : ''}{props.result!.truncated ? ' · truncated' : ''}
            </div>
            <ToolPayload raw={props.result!.text} isError={props.result!.isError} />
          </Show>
        </div>
      </Show>
    </div>
  );
}

function MediaChips(props: { blocks?: UiBlock[]; scope?: string }) {
  return (
    <For each={(props.blocks ?? []).filter((b): b is Extract<UiBlock, { kind: 'media' }> => b.kind === 'media')}>{(b) => (
      <MediaView mediaType={b.mediaType} mediaRef={b.ref} scopeQuery={mediaScope(props.scope)} />
    )}</For>
  );
}

interface CommandHint {
  name: string;
  blurb: string;
}

const COMMANDS: CommandHint[] = [
  { name: '/help', blurb: 'list commands' },
  { name: '/status', blurb: 'agent + branch status' },
  { name: '/recipe', blurb: 'current recipe info' },
  { name: '/usage', blurb: 'session token usage' },
  { name: '/budget', blurb: 'show or set stream token budget' },
  { name: '/branches', blurb: 'list Chronicle branches' },
  { name: '/checkout', blurb: 'switch to named branch' },
  { name: '/checkpoint', blurb: "save the record's position (its last row, an undone one included)" },
  { name: '/restore', blurb: 'roll back to checkpoint, or to its branch head' },
  { name: '/undo', blurb: "take the agent's last turn out of its window" },
  { name: '/redo', blurb: 'put the undone turn back in its window' },
  { name: '/nudge', blurb: 'run inference on current context, no new events' },
  { name: '/history', blurb: 'recent messages' },
  { name: '/lessons', blurb: 'list active lessons' },
  { name: '/export', blurb: 'export lessons to ./output/' },
  { name: '/session', blurb: 'list/new/switch/rename/delete sessions' },
  { name: '/newtopic', blurb: 'reset head window with summary' },
  { name: '/mcp', blurb: 'list/add/remove/env MCPL servers' },
  { name: '/tools', blurb: 'each tool\'s effective class and its source' },
  { name: '/fleet', blurb: 'list/peek/stop/restart fleet children' },
  { name: '/release-provider-wait', blurb: 'lift a provider\'s stated retry-after wait: [agent] [model|*]' },
  { name: '/clear', blurb: 'clear conversation display' },
  { name: '/quit', blurb: 'export lessons + exit' },
];

export function CommandSuggestions(props: { draft: string; onPick: (cmd: string) => void }) {
  const filtered = (): CommandHint[] => {
    const d = props.draft.trim();
    if (!d.startsWith('/')) return [];
    const head = d.split(/\s/)[0]!.toLowerCase();
    if (d.includes(' ')) return [];
    return COMMANDS.filter(c => c.name.startsWith(head)).slice(0, 8);
  };

  return (
    <Show when={filtered().length > 0}>
      <div class="absolute bottom-full left-0 right-0 mx-4 mb-1 bg-neutral-900 border border-neutral-800 rounded shadow-lg max-h-60 overflow-y-auto">
        <For each={filtered()}>{(c) => (
          <button
            type="button"
            class="w-full text-left px-3 py-1.5 hover:bg-neutral-800 flex items-center gap-3 text-xs"
            onClick={() => props.onPick(c.name)}
          >
            <span class="font-mono text-neutral-200 w-24">{c.name}</span>
            <span class="text-neutral-500">{c.blurb}</span>
          </button>
        )}</For>
      </div>
    </Show>
  );
}

function lineStyleClass(style?: string): string {
  switch (style) {
    case 'user': return 'text-emerald-400';
    case 'agent': return 'text-neutral-100';
    case 'tool': return 'text-amber-400';
    case 'system': return 'text-neutral-300';
    default: return 'text-neutral-300';
  }
}

marked.setOptions({ async: false, breaks: false, gfm: true });

// marked 14 has no built-in sanitizer, and the default DOMPurify config
// drops <script>, on* handlers and dangerous URL schemes.
function renderMarkdown(src: string): string {
  if (!src) return '';
  try {
    const html = marked.parse(src) as string;
    return DOMPurify.sanitize(html, { USE_PROFILES: { html: true } });
  } catch {
    return escapeHtml(src);
  }
}

function escapeHtml(s: string): string {
  return s.replace(/[&<>"']/g, (c) => ({
    '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
  })[c]!);
}
