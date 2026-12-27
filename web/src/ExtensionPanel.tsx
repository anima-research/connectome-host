/**
 * The one component every extension panel is drawn with: key/value, table
 * and card sections from GET /panels/<id>. Every string goes into the page as
 * a text node; nothing here sets markup.
 */
import { For, Match, Show, Switch, createSignal, onMount } from 'solid-js';
import {
  panelValueText,
  readPanelSnapshot,
  type PanelSection,
  type PanelValue,
  type PanelView,
} from './extension-panel-view';

export function ExtensionPanel(props: { id: string; label: string; scope: string }) {
  const [view, setView] = createSignal<PanelView | null>(null);
  const [loading, setLoading] = createSignal(false);
  let asked = 0;

  const load = async (): Promise<void> => {
    const mine = ++asked;
    setLoading(true);
    try {
      const res = await fetch(`/panels/${encodeURIComponent(props.id)}`, { credentials: 'same-origin' });
      const body = await res.json().catch(() => null);
      if (mine === asked) setView(readPanelSnapshot(res.status, body));
    } catch (e) {
      if (mine === asked) setView({ state: 'error', message: e instanceof Error ? e.message : String(e) });
    } finally {
      if (mine === asked) setLoading(false);
    }
  };
  onMount(() => void load());

  return (
    <div class="text-xs">
      <div class="flex items-center gap-2 mb-2">
        <span class="text-neutral-500 uppercase tracking-wider text-[10px] font-semibold truncate">
          {props.label}
        </span>
        <Show when={view()?.state === 'data' && (view() as { agentName?: string }).agentName}>
          {(agent) => <span class="text-neutral-600 text-[10px] font-mono truncate">{agent()}</span>}
        </Show>
        <button
          type="button"
          class="ml-auto px-2 py-0.5 text-[10px] bg-neutral-800 hover:bg-neutral-700 disabled:opacity-50 disabled:hover:bg-neutral-800 text-neutral-300 rounded font-mono"
          disabled={loading()}
          onClick={() => { if (!loading()) void load(); }}
          title="Read the panel again"
        >
          {loading() ? '…' : 'refresh'}
        </button>
      </div>
      <Show when={props.scope !== 'local'}>
        <div class="text-neutral-600 italic mb-2">Extension panels read this host process, not the fleet child selected above.</div>
      </Show>
      <ExtensionPanelBody view={view()} />
    </div>
  );
}

/** What a panel's answer draws as: loading, its error, or its sections.
 *  Every string here is a text child. */
export function ExtensionPanelBody(props: { view: PanelView | null }) {
  const view = () => props.view;
  return (
    <Switch>
      <Match when={view() === null}>
        <div class="text-neutral-600 italic">Loading…</div>
      </Match>
      <Match when={view()?.state === 'error' ? (view() as { message: string }) : null}>
        {(err) => (
          <div class="rounded border border-red-900/60 bg-red-950/30 px-2 py-1.5 text-red-300 whitespace-pre-wrap break-words">
            {err().message}
          </div>
        )}
      </Match>
      <Match when={view()?.state === 'data' ? (view() as Extract<PanelView, { state: 'data' }>) : null}>
        {(data) => (
          <div class="space-y-3">
            <Show when={data().sections.length === 0}>
              <div class="text-neutral-600 italic">Nothing to show.</div>
            </Show>
            <For each={data().sections}>{(section) => <PanelSectionView section={section} />}</For>
            <Show when={data().truncated}>
              <div class="text-amber-500/80 text-[10px]">Some of this panel was cut to the host's size limits.</div>
            </Show>
          </div>
        )}
      </Match>
    </Switch>
  );
}

function SectionTitle(props: { title?: string }) {
  return (
    <Show when={props.title}>
      <div class="text-neutral-500 uppercase tracking-wider text-[10px] font-semibold mb-1 break-words">{props.title}</div>
    </Show>
  );
}

function KeyValueRows(props: { items: Array<{ key: string; value: PanelValue }> }) {
  return (
    <dl class="grid grid-cols-[minmax(0,2fr)_minmax(0,3fr)] gap-x-3 gap-y-0.5">
      <For each={props.items}>{(item) => (
        <>
          <dt class="text-neutral-500 break-words">{String(item.key)}</dt>
          <dd class="text-neutral-200 font-mono break-words whitespace-pre-wrap">{panelValueText(item.value)}</dd>
        </>
      )}</For>
    </dl>
  );
}

function PanelSectionView(props: { section: PanelSection }) {
  return (
    <Switch>
      <Match when={props.section.kind === 'key-value' ? props.section : null}>
        {(s) => (
          <section>
            <SectionTitle title={s().title} />
            <KeyValueRows items={s().items} />
          </section>
        )}
      </Match>
      <Match when={props.section.kind === 'table' ? props.section : null}>
        {(s) => (
          <section>
            <SectionTitle title={s().title} />
            <div class="overflow-x-auto">
              <table class="w-full border-collapse font-mono text-[11px]">
                <thead>
                  <tr>
                    <For each={s().columns}>{(c) => (
                      <th class="text-left font-normal text-neutral-500 border-b border-neutral-800 px-1.5 py-0.5">{String(c)}</th>
                    )}</For>
                  </tr>
                </thead>
                <tbody>
                  <For each={s().rows}>{(row) => (
                    <tr class="border-b border-neutral-900">
                      <For each={s().columns}>{(_, i) => (
                        <td class="text-neutral-200 px-1.5 py-0.5 align-top break-words">{panelValueText(row[i()])}</td>
                      )}</For>
                    </tr>
                  )}</For>
                </tbody>
              </table>
            </div>
          </section>
        )}
      </Match>
      <Match when={props.section.kind === 'card' ? props.section : null}>
        {(s) => (
          <section class="rounded border border-neutral-800 bg-neutral-900/40 px-2 py-1.5">
            <div class="text-neutral-100 font-semibold break-words">{s().title}</div>
            <Show when={s().subtitle}>
              <div class="text-neutral-500 text-[10px] break-words">{s().subtitle}</div>
            </Show>
            <Show when={s().body}>
              <div class="text-neutral-300 mt-1 whitespace-pre-wrap break-words">{s().body}</div>
            </Show>
            <Show when={s().fields && s().fields!.length > 0}>
              <div class="mt-1">
                <KeyValueRows items={s().fields!} />
              </div>
            </Show>
          </section>
        )}
      </Match>
    </Switch>
  );
}
