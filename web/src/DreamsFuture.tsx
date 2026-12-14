import { createSignal, For, onMount, Show } from 'solid-js';
import { readFigure } from './latest-read';
import {
  audienceLine,
  groupDreams,
  IN_BLOCK_LABELS,
  IN_HISTORY_LABELS,
  localTime,
  nextRebuildLines,
  OUTCOME_LABELS,
  percent,
  REBUILD_REASON_LABELS,
  SOURCE_KIND_LABELS,
  STATUS_LABELS,
  type DreamsFuturePayload,
  type DreamsSnapshot,
  type DreamView,
  type FutureItem,
  type FutureSnapshot,
} from './dreams-future-view';

/**
 * The Dreams tab: the dreams and the future modules as GET
 * /debug/dreams-future gives them (operator-only, this host's own).
 */
export function DreamsFuturePanel(props: { scope?: string }) {
  const [data, setData] = createSignal<DreamsFuturePayload | null>(null);
  const [err, setErr] = createSignal<string | null>(null);
  const [loading, setLoading] = createSignal(false);
  const [view, setView] = createSignal<'dreams' | 'future'>('dreams');

  const load = async () => {
    setLoading(true);
    try {
      setData(await readFigure<DreamsFuturePayload>('/debug/dreams-future'));
      setErr(null);
    } catch (e) {
      setErr(e instanceof Error ? e.message : String(e));
    } finally {
      setLoading(false);
    }
  };
  onMount(() => void load());

  const remote = () => !!props.scope && props.scope !== 'local';

  return (
    <div class="h-full overflow-y-auto p-2 text-[11px] font-mono text-neutral-300 space-y-3">
      <div class="flex items-center gap-2">
        <For each={[['dreams', 'Dreams'], ['future', 'Future']] as const}>
          {([id, label]) => (
            <button
              type="button"
              class={`px-2 py-0.5 rounded border ${view() === id ? 'border-cyan-700 text-neutral-100' : 'border-neutral-800 text-neutral-500 hover:text-neutral-300'}`}
              onClick={() => setView(id)}
            >
              {label}
            </button>
          )}
        </For>
        <button
          type="button"
          class="ml-auto px-2 py-0.5 text-neutral-400 hover:text-neutral-100 border border-neutral-700 rounded"
          onClick={() => void load()}
          disabled={loading()}
          title="Reload"
        >
          {loading() ? '…' : 'reload'}
        </button>
      </div>

      <Show when={remote()}>
        <div class="text-amber-300">Dreams and future are this host's own; a fleet child's aren't read here.</div>
      </Show>
      <Show when={err()}>
        <div class="text-rose-400">error: {err()}</div>
      </Show>
      <Show when={!data() && !err()}>
        <div class="text-neutral-500">loading…</div>
      </Show>

      <Show when={data() && view() === 'dreams'}>
        <Show
          when={data()!.dreams}
          fallback={<div class="text-neutral-500 italic">Dreams are off (modules.dreams in the recipe).</div>}
        >
          {(d) => <DreamsSection dreams={d()} />}
        </Show>
      </Show>

      <Show when={data() && view() === 'future'}>
        <Show
          when={data()!.future}
          fallback={<div class="text-neutral-500 italic">Future is off (modules.future in the recipe).</div>}
        >
          {(f) => <FutureSection future={f()} />}
        </Show>
      </Show>
    </div>
  );
}

function DreamsSection(props: { dreams: DreamsSnapshot }) {
  const d = () => props.dreams;
  const groups = () => groupDreams(d().dreams, d().groupBy, d().noPatternLabel);
  const counts = () => {
    const c = { full: 0, title: 0, omitted: 0 };
    for (const x of d().dreams) c[x.inBlock]++;
    return c;
  };
  // Placement "history": no block; each dream is placed in the history once.
  const inHistory = () => d().placement === 'history';
  const historyCounts = () => {
    const c = { placed: 0, pending: 0, 'kept-out': 0 };
    for (const x of d().dreams) if (x.inHistory) c[x.inHistory]++;
    return c;
  };
  return (
    <div class="space-y-3">
      <div class="text-neutral-500 space-y-0.5">
        <Show when={inHistory()} fallback={
          <div>
            dreams: <span class="text-neutral-200">{d().dreams.length}</span>
            {' · '}in block, full <span class="text-emerald-300">{counts().full}</span>
            {' · '}title only <span class="text-amber-300">{counts().title}</span>
            <Show when={counts().omitted > 0}>{' · '}don't fit <span class="text-rose-300">{counts().omitted}</span></Show>
          </div>
        }>
          <div>
            dreams: <span class="text-neutral-200">{d().dreams.length}</span>
            {' · '}in history <span class="text-emerald-300">{historyCounts().placed}</span>
            {' · '}waiting <span class="text-amber-300">{historyCounts().pending}</span>
            {' · '}written before <span class="text-neutral-400">{historyCounts()['kept-out']}</span>
          </div>
          <Show when={d().history}>
            {(h) => (
              <div>
                labels: <span class="text-neutral-200">{h().labels.dream}</span>, <span class="text-neutral-200">{h().labels.datedDream}</span>
                <Show when={h().seed}>
                  {(seed) => (
                    <span>
                      {' · '}seed: {seed().set ?? seed().file} ({seed().groups} groups)
                      <Show when={seed().error}>{' · '}<span class="text-rose-300">{seed().error}</span></Show>
                    </span>
                  )}
                </Show>
              </div>
            )}
          </Show>
        </Show>
        <div>
          {inHistory() ? 'shown to' : 'block shown to'}: <span class="text-neutral-200">{audienceLine(d())}</span>
          <Show when={d().placement !== 'block'}>{' · '}placement: {d().placement}</Show>
        </div>
        <Show when={d().block}>
          {(b) => (
            <div>
              block: {b().chars.toLocaleString()} / {d().maxBlockChars.toLocaleString()} chars
              <Show when={b().renderedAt}>{' · '}built {localTime(b().renderedAt!)}</Show>
              <Show when={!b().current}>{' · '}<span class="text-amber-300">updates at the next turn</span></Show>
            </div>
          )}
        </Show>
        <Show when={d().dreaming.on ? d().dreaming as Extract<DreamsSnapshot['dreaming'], { on: true }> : null}>
          {(g) => (
            <div>
              dreaming: model {g().model ?? '—'} · at most once per {g().minIntervalMinutes} min
              <Show when={g().lastDreamAt}>{' · '}last dream {localTime(g().lastDreamAt!)}</Show>
              {' · '}today's budget: {g().budgetUsed.toLocaleString()} / {g().maxTokensPerDay.toLocaleString()} tokens
              <Show when={g().includeTunedOut}>{' · '}may draw on tuned-out traffic</Show>
            </div>
          )}
        </Show>
        <Show when={!d().running}><div class="text-amber-300">the dreams module isn't running</div></Show>
        <div class="text-neutral-600">
          The operator sees every dream, sensitive ones included; the sensitivity tags are those the agent's block shows.
        </div>
      </div>

      <Show when={d().dreams.length === 0}>
        <div class="text-neutral-500 italic">No dreams yet.</div>
      </Show>

      <For each={groups()}>
        {(g) => (
          <section class="space-y-1">
            <div class="text-neutral-400 border-b border-neutral-800 pb-0.5">
              {g.label} <span class="text-neutral-600">({g.dreams.length})</span>
            </div>
            <For each={g.dreams}>{(dream) => <DreamRow dream={dream} />}</For>
          </section>
        )}
      </For>
    </div>
  );
}

function DreamRow(props: { dream: DreamView }) {
  const [open, setOpen] = createSignal(false);
  const x = () => props.dream;
  const blockClass = () =>
    x().inHistory ? (x().inHistory === 'placed' ? 'border-l-emerald-500 bg-emerald-950/20' : x().inHistory === 'pending' ? 'border-l-amber-500/70' : 'border-l-neutral-700 opacity-70')
    : x().inBlock === 'full' ? 'border-l-emerald-500 bg-emerald-950/20'
      : x().inBlock === 'title' ? 'border-l-amber-500/70'
        : 'border-l-neutral-700 opacity-70';
  const date = () => x().recordedAt || x().timestamp;
  return (
    <div class={`border-l-2 pl-2 py-1 ${blockClass()}`}>
      <button type="button" class="w-full text-left" onClick={() => setOpen(!open())} title={open() ? 'Collapse' : 'Show the full text'}>
        <div class="flex flex-wrap items-baseline gap-x-2">
          <span class="text-neutral-500">{open() ? '▾' : '▸'}</span>
          <span class="text-cyan-300">{x().id ?? `#${x().sequence}`}</span>
          <span class="text-neutral-100">{x().title ?? <span class="italic text-neutral-500">untitled</span>}</span>
        </div>
        <div class="flex flex-wrap gap-1 mt-0.5 pl-4">
          <Tag class="text-sky-300 border-sky-900" title={`source: ${x().source}`}>{SOURCE_KIND_LABELS[x().sourceKind]}</Tag>
          <Show when={x().sensitive.length > 0} fallback={<Tag class="text-neutral-500 border-neutral-800">{x().sensitivity ?? 'no sensitivity given'}</Tag>}>
            <Tag class="text-rose-300 border-rose-900" title={x().sensitivityNotes.join('; ')}>sensitivity: {x().sensitive.join(', ')}</Tag>
          </Show>
          <Show when={x().periphery}>
            <Tag class="text-violet-300 border-violet-900" title="Drawn in part from a tune-out's traffic">periphery</Tag>
          </Show>
          <Show when={x().inHistory} fallback={
            <Tag class={x().inBlock === 'full' ? 'text-emerald-300 border-emerald-900' : x().inBlock === 'title' ? 'text-amber-300 border-amber-900' : 'text-neutral-500 border-neutral-800'}>
              {IN_BLOCK_LABELS[x().inBlock]}{x().cutInBlock ? ' (cut)' : ''}
            </Tag>
          }>
            {(where) => (
              <Tag class={where() === 'placed' ? 'text-emerald-300 border-emerald-900' : where() === 'pending' ? 'text-amber-300 border-amber-900' : 'text-neutral-500 border-neutral-800'}>
                {IN_HISTORY_LABELS[where()]}
              </Tag>
            )}
          </Show>
          <span class="text-neutral-500">{localTime(date())}</span>
        </div>
      </button>
      <Show when={open()}>
        <div class="pl-4 mt-1 space-y-1">
          <Show when={x().sensitivityNotes.length > 0}>
            <div class="text-rose-300/80">{x().sensitivityNotes.join('; ')}</div>
          </Show>
          <div class="text-neutral-500 space-x-2">
            <Show when={x().patterns.length > 1}><span>patterns: {x().patterns.join(', ')}</span></Show>
            <Show when={x().confidence}><span>confidence: {x().confidence}</span></Show>
            <Show when={x().theme}><span>theme: {x().theme}</span></Show>
            <Show when={x().trigger}><span>trigger: {x().trigger}</span></Show>
            <Show when={x().basedOn}>
              {(b) => (
                <span>
                  from events: {b().events}{b().peripheryEvents ? ` (periphery ${b().peripheryEvents})` : ''}
                  <Show when={b().dreams.length}>{' · '}from dreams: {b().dreams.join(', ')}</Show>
                </span>
              )}
            </Show>
            <span>{x().chars.toLocaleString()} chars</span>
          </div>
          <pre class="whitespace-pre-wrap break-words text-neutral-200 bg-neutral-900/60 rounded p-2 font-sans text-[12px]">{x().text}</pre>
        </div>
      </Show>
    </div>
  );
}

function Tag(props: { class: string; title?: string; children: unknown }) {
  return <span class={`px-1 rounded border text-[10px] ${props.class}`} title={props.title}>{props.children as never}</span>;
}

function FutureSection(props: { future: FutureSnapshot }) {
  const f = () => props.future;
  const open = (type: FutureItem['type']) => f().items.filter((i) => i.status === 'open' && i.type === type);
  const forecasts = () => open('prediction').sort((a, b) => Date.parse(a.checkAt ?? '') - Date.parse(b.checkAt ?? ''));
  const closed = () => f().items.filter((i) => i.status !== 'open')
    .sort((a, b) => Date.parse(b.resolvedAt ?? b.updatedAt) - Date.parse(a.resolvedAt ?? a.updatedAt));
  const now = () => Date.parse(f().now);
  const reached = (i: FutureItem) => i.checkAt !== undefined && Date.parse(i.checkAt.length === 10 ? `${i.checkAt}T00:00:00Z` : i.checkAt) <= now();
  return (
    <div class="space-y-3">
      <section class="text-neutral-500 space-y-0.5 border-b border-neutral-800 pb-2">
        <div class="text-neutral-400">Future block</div>
        <Show when={f().block} fallback={<div>not built yet: the agent's first turn builds it</div>}>
          {(b) => (
            <>
              <div>
                last built: <span class="text-neutral-200">{localTime(b().builtAt)}</span>
                {' · '}reason: <span class="text-neutral-200">{REBUILD_REASON_LABELS[b().reason]}</span>
                <Show when={!b().shown}>{' · '}(empty, not sent)</Show>
              </div>
              <Show when={b().changesSince > 0}>
                <div class="text-amber-300">changes since: {b().changesSince} (the next rebuild shows them)</div>
              </Show>
            </>
          )}
        </Show>
        <div>next possible rebuild:</div>
        <For each={nextRebuildLines(f())}>{(line) => <div class="pl-2">· {line}</div>}</For>
        <Show when={!f().running}><div class="text-amber-300">the future module isn't running</div></Show>
      </section>

      <section class="space-y-1">
        <div class="text-neutral-400">Open forecasts ({forecasts().length})</div>
        <Show when={forecasts().length === 0}><div class="text-neutral-600 italic">none</div></Show>
        <For each={forecasts()}>
          {(i) => (
            <div class={`border-l-2 pl-2 py-0.5 ${reached(i) ? 'border-l-rose-500' : 'border-l-cyan-700'}`}>
              <div>
                <span class="text-cyan-300">{i.id}</span>{' '}
                <span class="text-neutral-100">{i.text}</span>
              </div>
              <div class="text-neutral-500">
                probability <span class="text-neutral-200">{percent(i.probability)}</span>
                <Show when={i.initialProbability !== undefined && i.initialProbability !== i.probability}>
                  {' '}(first {percent(i.initialProbability)})
                </Show>
                {' · '}check <span class={reached(i) ? 'text-rose-300' : 'text-neutral-200'}>{i.checkAt}</span>
                <Show when={reached(i)}> (due)</Show>
              </div>
              <div class="text-neutral-500">basis: {i.basis ?? '—'}</div>
            </div>
          )}
        </For>
      </section>

      <section class="space-y-1">
        <div class="text-neutral-400">To-dos ({open('todo').length})</div>
        <Show when={open('todo').length === 0}><div class="text-neutral-600 italic">none</div></Show>
        <For each={open('todo')}>
          {(i) => (
            <div class="border-l-2 border-l-neutral-600 pl-2 py-0.5">
              <span class="text-cyan-300">{i.id}</span>{' '}
              <span class="text-neutral-100">{i.text}</span>
              <Show when={i.due}><span class="text-neutral-500"> · due {i.due}</span></Show>
            </div>
          )}
        </For>
      </section>

      <section class="space-y-1">
        <div class="text-neutral-400">Closed ({closed().length})</div>
        <div class="text-neutral-500">
          calibration: <Show when={f().calibration.brier !== null} fallback={<span>no resolved forecasts yet</span>}>
            Brier {f().calibration.brier} (latest {f().calibration.brierLatest}) · yes {f().calibration.outcomes.yes} · partial {f().calibration.outcomes.partial} · no {f().calibration.outcomes.no}
          </Show>
          <Show when={f().calibration.dropped > 0 || f().calibration.overdue > 0}>
            {' · '}dropped {f().calibration.dropped} · overdue {f().calibration.overdue}
          </Show>
        </div>
        <For each={closed()}>
          {(i) => (
            <div class="border-l-2 border-l-neutral-800 pl-2 py-0.5">
              <div>
                <span class="text-cyan-300">{i.id}</span>{' '}
                <span class="text-neutral-300">{i.text}</span>
              </div>
              <div class="text-neutral-500">
                {STATUS_LABELS[i.status]}
                <Show when={i.outcome}>
                  {' · '}outcome: <span class={i.outcome === 'yes' ? 'text-emerald-300' : i.outcome === 'no' ? 'text-rose-300' : 'text-amber-300'}>{OUTCOME_LABELS[i.outcome!]}</span>
                </Show>
                <Show when={i.type === 'prediction'}>{' · '}forecast {percent(i.initialProbability ?? i.probability)}</Show>
                <Show when={i.resolvedAt}>{' · '}{localTime(i.resolvedAt!)}</Show>
              </div>
              <Show when={i.note}><div class="text-neutral-500">note: {i.note}</div></Show>
            </div>
          )}
        </For>
      </section>
    </div>
  );
}
