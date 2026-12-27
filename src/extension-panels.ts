/**
 * Extension panels: read-only Web UI tabs an extension registers through
 * `api.registerPanel(...)` (src/extensions.ts).
 *
 * A panel is data only. Its `snapshot` returns a `PanelData` — a list of
 * key/value, table and card sections — and the Web UI draws every panel with
 * one generic component (web/src/ExtensionPanel.tsx). No extension code or
 * asset reaches the browser, and every string is drawn as text.
 *
 * The host owns the routes (`GET /panels`, `GET /panels/<id>`, in
 * src/modules/web-ui-module.ts), their authentication, and the tab list. This
 * file holds the types, the registration check, and `readPanelSnapshot`, which
 * runs a snapshot under a timeout and checks and caps what it returns. A
 * snapshot that throws, times out, or returns a malformed value gives an
 * error result; it never throws to the caller.
 */

import type { PanelCardSection, PanelData, PanelSection, PanelSnapshotResult, PanelValue } from './web/protocol.js';

export type {
  PanelValue,
  PanelKeyValueSection,
  PanelTableSection,
  PanelCardSection,
  PanelSection,
  PanelData,
  PanelListing,
  PanelSnapshotResult,
} from './web/protocol.js';

export interface PanelSnapshotContext {
  /** The agent the panel is read for: the request's `?agent=`, else the
   *  host's primary agent. */
  agentName: string;
}

/** A panel is read by the operator only: basic auth, the full session it
 *  mints, or loopback with no basic auth configured. No observer reads one,
 *  whatever its grant. */
export interface PanelRegistration {
  /** Stable id: lowercase letters, digits, `-` and `_`, 1-64 characters. */
  id: string;
  /** Tab label. */
  label: string;
  snapshot(ctx: PanelSnapshotContext): PanelData | Promise<PanelData>;
}

export interface RegisteredPanel extends PanelRegistration {
  /** Name of the extension entry that registered the panel. */
  extensionName: string;
}

export const PANEL_ID_PATTERN = /^[a-z0-9][a-z0-9_-]{0,63}$/;

export const PANEL_LIMITS = {
  labelChars: 40,
  sections: 50,
  items: 200,
  columns: 24,
  rows: 500,
  textChars: 2_000,
  bodyChars: 20_000,
  /** Bytes of the serialized `data`, checked after the other caps. */
  totalBytes: 512 * 1024,
} as const;

export const PANEL_SNAPSHOT_TIMEOUT_MS = 5_000;

/** Throws, naming the extension, on a registration the host can't serve. */
export function checkPanelRegistration(
  extensionName: string,
  panel: unknown,
  taken: ReadonlyMap<string, RegisteredPanel>,
): RegisteredPanel {
  const fail = (why: string): never => {
    throw new Error(`extension "${extensionName}": registerPanel ${why}`);
  };
  if (!panel || typeof panel !== 'object') fail('requires a panel object');
  const p = panel as Partial<PanelRegistration>;
  if (typeof p.id !== 'string' || !PANEL_ID_PATTERN.test(p.id)) {
    fail(`requires an id of lowercase letters, digits, "-" and "_" (1-64 characters); got ${JSON.stringify(p.id)}`);
  }
  const id = p.id as string;
  if (typeof p.label !== 'string' || !p.label.trim()) fail(`("${id}") requires a non-empty label`);
  if (typeof p.snapshot !== 'function') fail(`("${id}") requires a snapshot function`);
  const existing = taken.get(id);
  if (existing) fail(`("${id}"): panel id is already registered by extension "${existing.extensionName}"`);
  return {
    id,
    label: (p.label as string).trim().slice(0, PANEL_LIMITS.labelChars),
    snapshot: p.snapshot as PanelRegistration['snapshot'],
    extensionName,
  };
}

class PanelDataError extends Error {}

/** A thrown value's text, for `error`. Whatever was thrown, this returns a
 *  string: a value `String` can't convert, such as a null-prototype object,
 *  or one whose `message` getter throws, gives `snapshot failed`. */
function errorText(err: unknown): string {
  try {
    const text = err instanceof Error ? err.message : String(err);
    return typeof text === 'string' ? text : 'snapshot failed';
  } catch {
    return 'snapshot failed';
  }
}
class PanelTimeoutError extends PanelDataError {}

/**
 * Checks a snapshot's value against `PanelData` and caps it. Throws
 * `PanelDataError` on a shape it doesn't know; cuts, and reports, what's past
 * a cap.
 */
export function normalizePanelData(raw: unknown): { data: PanelData; truncated: boolean } {
  let truncated = false;
  const cap = <T>(list: T[], max: number): T[] => {
    if (list.length <= max) return list;
    truncated = true;
    return list.slice(0, max);
  };
  const text = (value: unknown, where: string, max: number = PANEL_LIMITS.textChars): string => {
    if (typeof value !== 'string') throw new PanelDataError(`${where} must be a string`);
    if (value.length <= max) return value;
    truncated = true;
    return `${value.slice(0, max)}…`;
  };
  const optionalText = (value: unknown, where: string, max?: number): string | undefined =>
    value === undefined ? undefined : text(value, where, max);
  const value = (v: unknown, where: string): PanelValue => {
    if (v === null || typeof v === 'boolean') return v;
    if (typeof v === 'number') return Number.isFinite(v) ? v : String(v);
    if (typeof v === 'string') return text(v, where);
    throw new PanelDataError(`${where} must be a string, number, boolean or null`);
  };
  const array = (v: unknown, where: string): unknown[] => {
    if (!Array.isArray(v)) throw new PanelDataError(`${where} must be an array`);
    return v;
  };
  const record = (v: unknown, where: string): Record<string, unknown> => {
    if (!v || typeof v !== 'object' || Array.isArray(v)) throw new PanelDataError(`${where} must be an object`);
    return v as Record<string, unknown>;
  };
  const items = (v: unknown, where: string): Array<{ key: string; value: PanelValue }> =>
    cap(array(v, where), PANEL_LIMITS.items).map((it, i) => {
      const r = record(it, `${where}[${i}]`);
      return { key: text(r.key, `${where}[${i}].key`), value: value(r.value, `${where}[${i}].value`) };
    });
  const withTitle = <T extends object>(section: T, title: string | undefined): T & { title?: string } =>
    title === undefined ? section : { ...section, title };

  const root = record(raw, 'snapshot');
  const sections = cap(array(root.sections, 'sections'), PANEL_LIMITS.sections).map((s, i): PanelSection => {
    const where = `sections[${i}]`;
    const r = record(s, where);
    switch (r.kind) {
      case 'key-value':
        return withTitle(
          { kind: 'key-value' as const, items: items(r.items, `${where}.items`) },
          optionalText(r.title, `${where}.title`),
        );
      case 'table': {
        const columns = cap(array(r.columns, `${where}.columns`), PANEL_LIMITS.columns)
          .map((c, j) => text(c, `${where}.columns[${j}]`));
        const rows = cap(array(r.rows, `${where}.rows`), PANEL_LIMITS.rows).map((row, j) => {
          const cells = array(row, `${where}.rows[${j}]`);
          if (cells.length > columns.length) truncated = true;
          return cells.slice(0, columns.length).map((c, k) => value(c, `${where}.rows[${j}][${k}]`));
        });
        return withTitle({ kind: 'table' as const, columns, rows }, optionalText(r.title, `${where}.title`));
      }
      case 'card': {
        const card: PanelCardSection = { kind: 'card', title: text(r.title, `${where}.title`) };
        const subtitle = optionalText(r.subtitle, `${where}.subtitle`);
        const body = optionalText(r.body, `${where}.body`, PANEL_LIMITS.bodyChars);
        if (subtitle !== undefined) card.subtitle = subtitle;
        if (body !== undefined) card.body = body;
        if (r.fields !== undefined) card.fields = items(r.fields, `${where}.fields`);
        return card;
      }
      default:
        throw new PanelDataError(`${where}.kind must be "key-value", "table" or "card"; got ${JSON.stringify(r.kind)}`);
    }
  });
  const data: PanelData = { sections };
  const bytes = Buffer.byteLength(JSON.stringify(data), 'utf8');
  if (bytes > PANEL_LIMITS.totalBytes) {
    throw new PanelDataError(`snapshot is ${bytes} bytes, over the ${PANEL_LIMITS.totalBytes}-byte cap`);
  }
  return { data, truncated };
}

/**
 * Runs `panel.snapshot` under `timeoutMs` and checks its value. Never throws
 * and never rejects: a throw, a rejection, a timeout or a malformed value
 * comes back as `error`. A snapshot still running at the timeout is left to
 * finish; its result, or its rejection, is dropped.
 */
export async function readPanelSnapshot(
  panel: RegisteredPanel,
  ctx: PanelSnapshotContext,
  timeoutMs: number = PANEL_SNAPSHOT_TIMEOUT_MS,
): Promise<PanelSnapshotResult> {
  const base = { id: panel.id, label: panel.label, agentName: ctx.agentName };
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const running = Promise.resolve().then(() => panel.snapshot({ agentName: ctx.agentName }));
    running.catch(() => {});
    const timedOut = new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new PanelTimeoutError(`snapshot timed out after ${timeoutMs} ms`)), timeoutMs);
    });
    const raw = await Promise.race([running, timedOut]);
    const { data, truncated } = normalizePanelData(raw);
    return { ...base, data, ...(truncated ? { truncated } : {}) };
  } catch (err) {
    if (!(err instanceof PanelDataError)) {
      try {
        console.error(`[webui] extension panel "${panel.id}" (extension "${panel.extensionName}"): snapshot failed:`, err);
      } catch {
        console.error(`[webui] extension panel "${panel.id}" (extension "${panel.extensionName}"): snapshot failed`);
      }
    }
    const message = errorText(err);
    return {
      ...base,
      error: message.slice(0, PANEL_LIMITS.textChars) || 'snapshot failed',
      ...(err instanceof PanelTimeoutError ? { timedOut: true } : {}),
    };
  } finally {
    clearTimeout(timer);
  }
}
