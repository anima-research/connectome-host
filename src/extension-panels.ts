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
  /** Aborts at the snapshot's timeout, with the timeout's error as its
   *  reason. Work that can be cancelled (a fetch, a query) should take it:
   *  the host drops a late result, but doesn't stop the work itself. */
  signal: AbortSignal;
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
  /** Bytes of the serialized `data`. Kept as a running count while the
   *  snapshot is checked: the section, item, row or card that would pass
   *  it is left out, with everything after it, and `truncated` is set. */
  totalBytes: 512 * 1024,
} as const;

export const PANEL_SNAPSHOT_TIMEOUT_MS = 5_000;

/** A snapshot call whose synchronous part, up to the promise it returns,
 *  runs longer than this is logged: the host's event loop was held up. */
export const PANEL_SYNC_WARN_MS = 100;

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

/** Upper bounds on the bytes JSON adds around a value, for the running
 *  count: an object's braces, keys and commas. */
const JSON_BYTES = {
  root: 16, // {"sections":[]}
  section: 64, // {"kind":"key-value","title":,"items":[]},
  item: 24, // {"key":,"value":},
  cardField: 16, // ,"subtitle": / ,"body": / ,"fields":[]
  row: 4, // [],
  cell: 1, // ,
} as const;

/**
 * Checks a snapshot's value against `PanelData` and caps it. Throws
 * `PanelDataError`, naming the path, on a shape it doesn't know; cuts, and
 * reports, what's past a cap.
 *
 * Lists are read by index, so an array's hole is checked like any other
 * entry, and refused. The serialized size is counted as the value is read:
 * once the next section, item, row or card would pass
 * `PANEL_LIMITS.totalBytes`, it and everything after it are left out, and
 * left unchecked, so a value that repeats one large object is never
 * expanded past the cap.
 */
export function normalizePanelData(raw: unknown): { data: PanelData; truncated: boolean } {
  let truncated = false;
  let used: number = JSON_BYTES.root;
  let full = false;
  /** Takes `bytes` from the budget; false, taking nothing, once it's spent. */
  const fits = (bytes: number): boolean => {
    if (!full && used + bytes <= PANEL_LIMITS.totalBytes) {
      used += bytes;
      return true;
    }
    full = true;
    truncated = true;
    return false;
  };
  const bytesOf = (v: PanelValue | undefined): number => {
    if (v === undefined) return 0;
    return typeof v === 'string' ? Buffer.byteLength(JSON.stringify(v), 'utf8') : String(v).length;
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
  /** Reads `list` by index, holes included, up to `max` entries and while
   *  the budget lasts; `one` returns undefined for an entry that didn't fit. */
  const each = <T>(list: unknown[], max: number, where: string, one: (v: unknown, where: string) => T | undefined): T[] => {
    const out: T[] = [];
    if (list.length > max) truncated = true;
    const n = Math.min(list.length, max);
    for (let i = 0; i < n && !full; i++) {
      const got = one(list[i], `${where}[${i}]`);
      if (got === undefined) break;
      out.push(got);
    }
    return out;
  };
  const items = (v: unknown, where: string): Array<{ key: string; value: PanelValue }> =>
    each(array(v, where), PANEL_LIMITS.items, where, (it, at) => {
      const r = record(it, at);
      const item = { key: text(r.key, `${at}.key`), value: value(r.value, `${at}.value`) };
      return fits(JSON_BYTES.item + bytesOf(item.key) + bytesOf(item.value)) ? item : undefined;
    });
  const withTitle = <T extends object>(section: T, title: string | undefined): T & { title?: string } =>
    title === undefined ? section : { ...section, title };

  const root = record(raw, 'snapshot');
  const sections = each(array(root.sections, 'sections'), PANEL_LIMITS.sections, 'sections', (s, where): PanelSection | undefined => {
    const r = record(s, where);
    switch (r.kind) {
      case 'key-value': {
        const title = optionalText(r.title, `${where}.title`);
        if (!fits(JSON_BYTES.section + bytesOf(title))) return undefined;
        return withTitle({ kind: 'key-value' as const, items: items(r.items, `${where}.items`) }, title);
      }
      case 'table': {
        const title = optionalText(r.title, `${where}.title`);
        const columns = each(array(r.columns, `${where}.columns`), PANEL_LIMITS.columns, `${where}.columns`, (c, at) => text(c, at));
        const header = columns.reduce((sum, c) => sum + bytesOf(c) + JSON_BYTES.cell, JSON_BYTES.section + bytesOf(title));
        if (!fits(header)) return undefined;
        const rows = each(array(r.rows, `${where}.rows`), PANEL_LIMITS.rows, `${where}.rows`, (row, at) => {
          const cells = array(row, at);
          if (cells.length > columns.length) truncated = true;
          const kept: PanelValue[] = [];
          let bytes: number = JSON_BYTES.row;
          for (let k = 0; k < Math.min(cells.length, columns.length); k++) {
            const cell = value(cells[k], `${at}[${k}]`);
            bytes += bytesOf(cell) + JSON_BYTES.cell;
            kept.push(cell);
          }
          return fits(bytes) ? kept : undefined;
        });
        return withTitle({ kind: 'table' as const, columns, rows }, title);
      }
      case 'card': {
        const card: PanelCardSection = { kind: 'card', title: text(r.title, `${where}.title`) };
        const subtitle = optionalText(r.subtitle, `${where}.subtitle`);
        const body = optionalText(r.body, `${where}.body`, PANEL_LIMITS.bodyChars);
        const bytes = JSON_BYTES.section + 2 * JSON_BYTES.cardField + bytesOf(card.title) + bytesOf(subtitle) + bytesOf(body);
        if (!fits(bytes)) return undefined;
        if (subtitle !== undefined) card.subtitle = subtitle;
        if (body !== undefined) card.body = body;
        if (r.fields !== undefined) card.fields = items(r.fields, `${where}.fields`);
        return card;
      }
      default:
        throw new PanelDataError(`${where}.kind must be "key-value", "table" or "card"; got ${JSON.stringify(r.kind)}`);
    }
  });
  return { data: { sections }, truncated };
}

/** Each panel's snapshot calls still running, by agent name. A panel is
 *  keyed by its registration, so a session switch, which loads the
 *  extensions again, starts afresh. */
const inFlight = new WeakMap<RegisteredPanel, Map<string, Promise<PanelSnapshotResult>>>();

/**
 * Runs `panel.snapshot` under `timeoutMs` and checks its value. Never throws
 * and never rejects: a throw, a rejection, a timeout or a malformed value
 * comes back as `error`.
 *
 * One call per panel and agent runs at a time. A read that comes while one
 * is running shares its result: before the timeout, it waits for the same
 * call; after it, while the call is still running, it gets the timeout's
 * result at once. The snapshot's `signal` aborts at the timeout; a call
 * that goes on regardless is left to finish, and its result, or its
 * rejection, is dropped.
 *
 * The timeout covers awaited work only. The snapshot runs on the host's
 * event loop, so synchronous work in it holds up the whole host, timer
 * included; a call whose synchronous part passes PANEL_SYNC_WARN_MS is
 * logged.
 */
export function readPanelSnapshot(
  panel: RegisteredPanel,
  ctx: { agentName: string },
  timeoutMs: number = PANEL_SNAPSHOT_TIMEOUT_MS,
): Promise<PanelSnapshotResult> {
  const { agentName } = ctx;
  let byAgent = inFlight.get(panel);
  const pending = byAgent?.get(agentName);
  if (pending) return pending;
  if (!byAgent) {
    byAgent = new Map();
    inFlight.set(panel, byAgent);
  }
  const calls = byAgent;
  const { result, settled } = runSnapshot(panel, agentName, timeoutMs);
  calls.set(agentName, result);
  void settled.then(() => {
    if (calls.get(agentName) === result) calls.delete(agentName);
  });
  return result;
}

/** One snapshot call: `result` is what readPanelSnapshot answers, `settled`
 *  resolves once the call itself has finished, which may be after the
 *  timeout. */
function runSnapshot(
  panel: RegisteredPanel,
  agentName: string,
  timeoutMs: number,
): { result: Promise<PanelSnapshotResult>; settled: Promise<void> } {
  const base = { id: panel.id, label: panel.label, agentName };
  const where = `[webui] extension panel "${panel.id}" (extension "${panel.extensionName}")`;
  const controller = new AbortController();
  const running = Promise.resolve().then(() => {
    const started = performance.now();
    try {
      return panel.snapshot({ agentName, signal: controller.signal });
    } finally {
      const ms = performance.now() - started;
      if (ms > PANEL_SYNC_WARN_MS) {
        console.warn(`${where}: snapshot ran ${Math.round(ms)} ms before its first await, holding up the host; the timeout can't stop synchronous work`);
      }
    }
  });
  const settled = running.then(() => {}, () => {});
  const result = (async (): Promise<PanelSnapshotResult> => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const timedOut = new Promise<never>((_, reject) => {
        timer = setTimeout(() => {
          const err = new PanelTimeoutError(`snapshot timed out after ${timeoutMs} ms`);
          controller.abort(err);
          reject(err);
        }, timeoutMs);
      });
      const raw = await Promise.race([running, timedOut]);
      const { data, truncated } = normalizePanelData(raw);
      return { ...base, data, ...(truncated ? { truncated } : {}) };
    } catch (err) {
      if (!(err instanceof PanelDataError)) {
        try {
          console.error(`${where}: snapshot failed:`, err);
        } catch {
          console.error(`${where}: snapshot failed`);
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
  })();
  return { result, settled };
}
