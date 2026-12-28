import { createEffect, For, on, Show, type JSX } from 'solid-js';
import type { FleetChildWire } from '@conhost/web/protocol';
import { CUT, type Chat, type ChildChat } from './chat';

export type View = 'chat' | 'context' | 'dry';

const TAB = 'px-3 py-1.5 max-md:py-2.5 whitespace-nowrap flex items-center gap-1.5';
const tabClass = (selected: boolean): string =>
  `${TAB} ${selected ? 'text-neutral-100 bg-neutral-900 border-b border-cyan-700' : 'text-neutral-500 hover:text-neutral-300'}`;

const STATE_DOT: Record<FleetChildWire['state'], string> = {
  running: 'bg-emerald-500',
  starting: 'bg-amber-400 animate-pulse',
  stopping: 'bg-amber-400 animate-pulse',
  unreachable: 'bg-amber-500',
  stopped: 'bg-neutral-600',
  crashed: 'bg-rose-500',
};
const stateDot = (state: FleetChildWire | null): string => state ? STATE_DOT[state.state] : 'bg-neutral-700';
const stateWord = (state: FleetChildWire | null): string => state?.state ?? 'removed';

/** The main column's views: the parent's chat, one for each fleet child, and
 *  the context views. */
export function ViewTabs(props: {
  view: View;
  parent: Chat;
  parentName: string;
  /** The child whose chat is the shown one, null for the parent's. */
  chat: string | null;
  childChats: ChildChat[];
  dry: boolean;
  onChat(child: string | null): void;
  onView(view: View): void;
  onClose(child: string): void;
}) {
  const shows = (child: string | null): boolean => props.view === 'chat' && props.chat === child;
  let strip!: HTMLDivElement;
  createEffect(on(() => [props.view, props.chat], () => {
    strip.querySelector('[aria-current="true"]')?.scrollIntoView({ block: 'nearest', inline: 'nearest' });
  }, { defer: true }));
  return (
    <div ref={strip} class="flex border-b border-neutral-800 bg-neutral-900/40 text-[11px] font-mono overflow-x-auto shrink-0">
      <button type="button" class={tabClass(shows(null))} aria-current={shows(null)} onClick={() => props.onChat(null)}>
        {props.childChats.length > 0 ? props.parentName : 'Chat'}
        <Show when={props.childChats.length > 0}><News chat={props.parent} /></Show>
      </button>
      <For each={props.childChats}>{(child) => (
        <div class={`flex border-l border-neutral-800/60 ${shows(child.name) ? 'bg-neutral-900' : ''}`}>
          <button
            type="button"
            class={tabClass(shows(child.name))}
            aria-current={shows(child.name)}
            title={`${child.name}: ${stateWord(child.state())}`}
            onClick={() => props.onChat(child.name)}
          >
            <span class={`w-1.5 h-1.5 rounded-full ${stateDot(child.state())}`} />
            <span class={`max-md:max-w-36 max-md:truncate ${child.state() ? '' : 'line-through'}`}>{child.name}</span>
            <News chat={child} />
          </button>
          <Show when={child.state() === null}>
            <button
              type="button"
              class="pr-2 max-md:px-3 text-neutral-600 hover:text-neutral-200"
              title={`close ${child.name}'s tab`}
              onClick={() => props.onClose(child.name)}
            >×</button>
          </Show>
        </div>
      )}</For>
      <button
        type="button"
        class={`${tabClass(props.view === 'context')} ${props.childChats.length > 0 ? 'border-l border-l-neutral-800/60' : ''}`}
        aria-current={props.view === 'context'}
        onClick={() => props.onView('context')}
      >Context</button>
      <Show when={props.dry}>
        <button type="button" class={`px-3 py-1.5 max-md:py-2.5 whitespace-nowrap ${props.view === 'dry' ? 'text-amber-200 bg-neutral-900 border-b border-amber-600' : 'text-amber-500/70 hover:text-amber-300'}`} aria-current={props.view === 'dry'} onClick={() => props.onView('dry')}>Dry run</button>
      </Show>
    </div>
  );
}

function News(props: { chat: Chat }) {
  return (
    <>
      <Show when={props.chat.streaming()}>
        <span class="text-cyan-400 animate-pulse" title="replying">▍</span>
      </Show>
      <Show when={props.chat.unread() && !props.chat.streaming()}>
        <span class="w-2 h-2 rounded-full bg-cyan-400" title="something new" />
      </Show>
    </>
  );
}

/** How the child is, above its conversation. */
export function ChildBar(props: {
  child: ChildChat;
  readOnly: boolean;
  onStart(): void;
  /** Open its event stream; none where the page has no agent tree. */
  onEvents?(): void;
}) {
  const state = (): FleetChildWire | null => props.child.state();
  const down = (): boolean => ['stopped', 'crashed', 'unreachable'].includes(state()?.state ?? '');
  const wasCut = (): boolean => props.child.rows.some((m) => m.note === CUT);
  const words = (): string => {
    const { name } = props.child;
    const at = state();
    switch (at?.state) {
      case undefined: return `${name} isn't in the fleet any more. What it said stays here until you close the tab.`;
      case 'starting': return `${name} is starting…`;
      case 'stopping': return `${name} is stopping…`;
      case 'stopped': return `${name} is stopped.`;
      case 'crashed': return `${name} has crashed${at?.detail ? ` (${at.detail})` : ''}.${wasCut() ? ' It was in the middle of a reply.' : ''}`;
      case 'unreachable': return `${name} may be running, but this host has no connection to it${at?.detail ? ` (${at.detail})` : ''}.`;
      default: return `${name} is running${at?.agent && at.agent !== name ? ` · ${at.agent}` : ''}`;
    }
  };
  return (
    <div class="border-b border-neutral-800 bg-neutral-900/30 text-[11px] font-mono shrink-0">
      <div class="flex items-center gap-2 px-4 py-1.5">
        <span class={`w-1.5 h-1.5 rounded-full shrink-0 ${stateDot(state())}`} />
        <span class={state()?.state === 'running' ? 'text-neutral-500' : 'text-amber-200/90'}>{words()}</span>
        <span class="ml-auto flex gap-1 shrink-0">
          <Show when={down() && !props.readOnly}>
            <BarButton onClick={() => props.onStart()} title={`start ${props.child.name} again`}>↻ start</BarButton>
          </Show>
          <Show when={props.onEvents}>
            <BarButton onClick={() => props.onEvents?.()} title={`${props.child.name}'s events as they come`}>events</BarButton>
          </Show>
        </span>
      </div>
      <Show when={state()?.state === 'running' && props.child.failure()}>
        {(why) => (
          <div class="px-4 pb-1.5 text-amber-200/90 flex items-center gap-2">
            <span>
              {why().code === 'unsupported'
                ? `${props.child.name}'s host is older than this page needs, so its earlier messages can't show here. ` +
                  'You see what is said from now on; restart it to see the rest.'
                : `${why().message}. What shows here may be incomplete or out of date.`}
            </span>
            <Show when={why().code !== 'unsupported'}>
              <BarButton onClick={() => props.child.read()} title="read its messages again">try again</BarButton>
            </Show>
          </div>
        )}
      </Show>
    </div>
  );
}

function BarButton(props: { onClick(): void; title: string; children: JSX.Element }) {
  return (
    <button
      type="button"
      class="px-1.5 py-0.5 max-md:px-3 max-md:py-1.5 rounded border border-neutral-700 text-neutral-400 hover:border-neutral-500 hover:text-neutral-100"
      title={props.title}
      onClick={() => props.onClick()}
    >{props.children}</button>
  );
}

/** Below the message box: whether the parent's agent is told what is written
 *  to the child. Nothing where the host can't tell it. */
export function NoteChoice(props: { child: ChildChat; parentName: string; disabled: boolean }) {
  return (
    <Show when={props.child.noted() !== undefined}>
      <label
        class="mt-1 -mb-2 py-1 max-md:-mb-3 max-md:py-3 w-fit flex items-center gap-2 text-xs text-neutral-400 hover:text-neutral-200 cursor-pointer"
        title={`${props.parentName} gets a note of each message that anyone sends ${props.child.name} in the Web UI, and reads it when it next runs. Switching this off leaves the notes it already has.`}
      >
        <input
          type="checkbox"
          class="shrink-0"
          checked={props.child.noted()}
          disabled={props.disabled}
          onChange={(e) => props.child.note(e.currentTarget.checked)}
        />
        Let {props.parentName} know what you write to {props.child.name}
      </label>
    </Show>
  );
}

export function ChildEmpty(props: { child: ChildChat }) {
  const words = (): string => {
    const { name } = props.child;
    if (props.child.state()?.state !== 'running') return `${name}'s messages show here once it runs.`;
    if (props.child.reading()) return `Reading ${name}'s messages…`;
    if (props.child.failure()) return '';
    return `No messages yet. Write to ${name} below.`;
  };
  return <div class="text-neutral-500 text-sm italic">{words()}</div>;
}
