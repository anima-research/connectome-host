/**
 * Reading the extension panel routes' JSON (GET /panels, GET /panels/<id>)
 * for web/src/ExtensionPanel.tsx. The host already checks and caps a
 * snapshot (src/extension-panels.ts); this keeps the page to the shapes it
 * draws, whatever arrives, and turns every value into the text it shows.
 * Nothing here, nor in the component, is drawn as markup.
 */
import type {
  PanelListing,
  PanelSection,
  PanelSnapshotResult,
  PanelValue,
} from '../../src/web/protocol.js';

export type { PanelListing, PanelSection, PanelSnapshotResult, PanelValue };

/** A main-area tab id for a panel; it can't collide with a built-in view's (chat, context, dry). */
export function panelTabId(panelId: string): `panel:${string}` {
  return `panel:${panelId}`;
}

export function panelIdOfTab(tab: string): string | null {
  return tab.startsWith('panel:') ? tab.slice('panel:'.length) : null;
}

/** GET /panels' body, or no panels on anything else. */
export function readPanelListing(body: unknown): PanelListing[] {
  const panels = (body as { panels?: unknown } | null)?.panels;
  if (!Array.isArray(panels)) return [];
  const seen = new Set<string>();
  const out: PanelListing[] = [];
  for (const p of panels) {
    const { id, label } = (p ?? {}) as { id?: unknown; label?: unknown };
    if (typeof id !== 'string' || !id || typeof label !== 'string' || seen.has(id)) continue;
    seen.add(id);
    out.push({ id, label });
  }
  return out;
}

/** The text a value is drawn as. */
export function panelValueText(value: PanelValue | undefined): string {
  if (value === null || value === undefined) return '—';
  if (typeof value === 'boolean') return value ? 'yes' : 'no';
  if (typeof value === 'number') return Number.isInteger(value) ? value.toLocaleString('en-US') : String(value);
  return String(value);
}

export type PanelView =
  | { state: 'data'; sections: PanelSection[]; truncated: boolean; agentName?: string }
  | { state: 'error'; message: string };

/** GET /panels/<id>'s answer, as the component draws it. */
export function readPanelSnapshot(status: number, body: unknown): PanelView {
  const b = (body ?? {}) as Partial<PanelSnapshotResult> & { error?: unknown };
  if (typeof b.error === 'string' && b.error) {
    return { state: 'error', message: b.timedOut ? `Timed out: ${b.error}` : b.error };
  }
  if (status < 200 || status >= 300) return { state: 'error', message: `HTTP ${status}` };
  const sections = (b.data as { sections?: unknown } | undefined)?.sections;
  if (!Array.isArray(sections)) return { state: 'error', message: 'The panel returned no sections.' };
  return {
    state: 'data',
    sections: sections.flatMap((s) => {
      const drawable = drawableSection(s);
      return drawable ? [drawable] : [];
    }),
    truncated: b.truncated === true,
    ...(typeof b.agentName === 'string' ? { agentName: b.agentName } : {}),
  };
}

const isObject = (v: unknown): v is Record<string, unknown> =>
  v !== null && typeof v === 'object' && !Array.isArray(v);

/** Items the component can draw: objects only, whatever else a list holds
 *  (a `null`, from an array's hole, among them). */
function drawableItems(list: unknown[]): Array<{ key: string; value: PanelValue }> {
  return list.filter(isObject) as Array<{ key: string; value: PanelValue }>;
}

/** A section as the component draws it, or null for one it can't: an
 *  unknown kind, or a list where a list belongs that isn't one. Items that
 *  aren't objects and rows that aren't arrays are left out. */
function drawableSection(s: unknown): PanelSection | null {
  if (!isObject(s)) return null;
  if (s.kind === 'key-value') {
    if (!Array.isArray(s.items)) return null;
    return { ...(s as unknown as PanelSection), items: drawableItems(s.items) } as PanelSection;
  }
  if (s.kind === 'table') {
    if (!Array.isArray(s.columns) || !Array.isArray(s.rows)) return null;
    return { ...(s as unknown as PanelSection), rows: s.rows.filter((r): r is PanelValue[] => Array.isArray(r)) } as PanelSection;
  }
  if (s.kind === 'card') {
    if (typeof s.title !== 'string') return null;
    const card = { ...(s as unknown as PanelSection) } as PanelSection & { fields?: unknown };
    if (card.fields !== undefined) {
      if (Array.isArray(card.fields)) card.fields = drawableItems(card.fields);
      else delete card.fields;
    }
    return card as PanelSection;
  }
  return null;
}
