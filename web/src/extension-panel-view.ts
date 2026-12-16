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
    sections: sections.filter(isDrawable),
    truncated: b.truncated === true,
    ...(typeof b.agentName === 'string' ? { agentName: b.agentName } : {}),
  };
}

function isDrawable(s: unknown): s is PanelSection {
  const r = s as Record<string, unknown> | null;
  if (!r || typeof r !== 'object') return false;
  if (r.kind === 'key-value') return Array.isArray(r.items);
  if (r.kind === 'table') return Array.isArray(r.columns) && Array.isArray(r.rows);
  if (r.kind === 'card') return typeof r.title === 'string';
  return false;
}
