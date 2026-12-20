// https://github.com/anima-research/connectome-host/issues/836
// https://nodejs.org/api/console.html
// https://nodejs.org/api/util.html#utilformatwithoptionsinspectoptions-format-args
import { StringDecoder } from 'node:string_decoder';
import { formatWithOptions, inspect, type InspectOptions } from 'node:util';

export type ConsoleStream = 'stdout' | 'stderr';

export interface ConsoleSaid { method: string; stream: ConsoleStream; text: string; at: string; printed: number; whole: boolean }

export type ConsolePrint = (stream: ConsoleStream, said: string | Uint8Array, at: string, whole: boolean) => number | void;

export const CONSOLE_INSPECT: InspectOptions = {
  depth: 2,
  colors: false,
};

const watchers = new Set<(said: ConsoleSaid) => void>();

export function watchConsole(watch: (said: ConsoleSaid) => void): () => void {
  watchers.add(watch);
  return () => { watchers.delete(watch); };
}

const OWN_FILE = `${import.meta.path}:`;
const FRAME_INDENT = '      ';

function internalFrame(line: string): boolean {
  const at = /\(([^()]*)\)$/.exec(line)?.[1] ?? line.trim().replace(/^at /, '');
  return /^(?:internal:|node:|native(?::|$)|\[native code\]$|\d+:\d+$)/.test(at);
}

export function callerFrames(stack: string, limit: number): string[] {
  const kept: string[] = [];
  let between: string[] = [];
  for (const line of stack.split('\n')) {
    if (!/^\s+at /.test(line)) continue;
    if (line.includes(OWN_FILE)) { between = []; continue; }
    if (internalFrame(line)) { between.push(line); continue; }
    kept.push(...between, line);
    between = [];
  }
  return kept.slice(0, Math.max(0, limit)).map((line) => `${FRAME_INDENT}${line.trimStart()}`);
}

function width(text: string): number {
  return typeof Bun !== 'undefined' ? Bun.stringWidth(text) : text.length;
}

function cell(value: unknown): string {
  return typeof value === 'string' ? value : inspect(value, { ...CONSOLE_INSPECT, breakLength: Infinity });
}

type TableColumn = { prop: string } | 'Key' | 'Values';
type TableRow = { index: string; props: Map<string, string>; key?: string; value?: string };

function tableCell(row: TableRow, column: TableColumn): string {
  if (column === 'Key') return row.key ?? '';
  if (column === 'Values') return row.value ?? '';
  return row.props.get(column.prop) ?? '';
}

export function renderTable(data: object, only?: readonly unknown[]): string {
  const rows: TableRow[] = [];
  const keys: string[] = [];
  let values = false;
  const add = (index: number | string, value: unknown): void => {
    const row: TableRow = { index: String(index), props: new Map() };
    if (value !== null && typeof value === 'object') {
      for (const key of Object.keys(value)) {
        if (!keys.includes(key)) keys.push(key);
        row.props.set(key, cell((value as Record<string, unknown>)[key]));
      }
    } else {
      values = true;
      row.value = cell(value);
    }
    rows.push(row);
  };
  const named = (names: readonly unknown[]): TableColumn[] => names.map((name) => ({ prop: String(name) }));
  let columns: TableColumn[];
  if (data instanceof Map) {
    let i = 0;
    for (const [key, value] of data) rows.push({ index: String(i++), props: new Map(), key: cell(key), value: cell(value) });
    columns = ['Key', ...named(only ?? []), ...(rows.length > 0 ? ['Values' as const] : [])];
  } else {
    if (data instanceof Set) {
      let i = 0;
      for (const value of data) add(i++, value);
    } else {
      for (const key of Object.keys(data)) add(key, (data as Record<string, unknown>)[key]);
    }
    columns = only ? named(only) : [...named(keys), ...(values ? ['Values' as const] : [])];
  }
  const header = ['', ...columns.map((column) => (typeof column === 'string' ? column : column.prop))];
  const body = rows.map((row) => [row.index, ...columns.map((column) => tableCell(row, column))]);
  const widths = header.map((title, i) => Math.max(1, width(title), ...body.map((row) => width(row[i]!))) + 2);
  const rule = (left: string, middle: string, right: string): string =>
    `${left}${widths.map((w) => '─'.repeat(w)).join(middle)}${right}`;
  const line = (row: string[]): string =>
    `│${row.map((text, i) => ` ${text}${' '.repeat(widths[i]! - 2 - width(text))} `).join('│')}│`;
  return [rule('┌', '┬', '┐'), line(header), rule('├', '┼', '┤'), ...body.map(line), rule('└', '┴', '┘')].join('\n');
}

function writable(data: unknown): Uint8Array {
  if (typeof data === 'string') return Buffer.from(data);
  if (ArrayBuffer.isView(data)) return new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
  if (data instanceof ArrayBuffer) return new Uint8Array(data);
  throw Object.assign(new TypeError('write() expects a string, ArrayBufferView, or ArrayBuffer'), { code: 'ERR_INVALID_ARG_TYPE' });
}

export type ConsoleAdapter = Record<string, (...args: unknown[]) => unknown>;

export function consoleAdapter(print: ConsolePrint): ConsoleAdapter {
  let indent = '';
  const counts = new Map<string, number>();
  const timers = new Map<string, number>();
  const written = new StringDecoder('utf8');
  const render = (args: unknown[]): string => formatWithOptions(CONSOLE_INSPECT, ...args);
  const tell = (method: string, stream: ConsoleStream, said: string | Uint8Array, whole: boolean): void => {
    const at = new Date().toISOString();
    const printed = print(stream, said, at, whole) ?? (typeof said === 'string' ? Buffer.byteLength(said) : said.byteLength);
    const text = typeof said === 'string' ? said : written.write(Buffer.from(said.buffer, said.byteOffset, said.byteLength));
    if (watchers.size === 0) return;
    for (const watch of watchers) watch({ method, stream, text, at, printed, whole });
  };
  const say = (method: string, stream: ConsoleStream, text: string): void => {
    tell(method, stream, `${indent === '' ? text : `${indent}${text.replaceAll('\n', `\n${indent}`)}`}\n`, true);
  };
  const elapsed = (label: string): string | null => {
    const start = timers.get(label);
    return start === undefined ? null : `[${(performance.now() - start).toFixed(2)}ms] ${label}`;
  };
  const methods: ConsoleAdapter = {
    log(...args) { say('log', 'stdout', render(args)); },
    info(...args) { say('info', 'stdout', render(args)); },
    debug(...args) { say('debug', 'stdout', render(args)); },
    dirxml(...args) { say('dirxml', 'stdout', render(args)); },
    warn(...args) { say('warn', 'stderr', render(args)); },
    error(...args) { say('error', 'stderr', render(args)); },
    dir(value, options) {
      say('dir', 'stdout', inspect(value, { ...CONSOLE_INSPECT, ...(options as InspectOptions | undefined) }));
    },
    trace(...args) {
      const limit = typeof Error.stackTraceLimit === 'number' ? Error.stackTraceLimit : 10;
      const holder: { stack?: string } = {};
      Error.stackTraceLimit = limit + 64;
      try {
        Error.captureStackTrace(holder, methods.trace);
      } finally {
        Error.stackTraceLimit = limit;
      }
      const frames = callerFrames(holder.stack ?? '', limit);
      say('trace', 'stdout', (args.length > 0 ? [render(args), ...frames] : frames).join('\n'));
    },
    table(data, only) {
      if (data === null || typeof data !== 'object') { say('table', 'stdout', render([data])); return; }
      say('table', 'stdout', renderTable(data, Array.isArray(only) ? only : undefined));
    },
    group(...label) {
      if (label.length > 0) say('group', 'stdout', render(label));
      indent += '  ';
    },
    groupCollapsed(...label) {
      if (label.length > 0) say('groupCollapsed', 'stdout', render(label));
      indent += '  ';
    },
    groupEnd() { indent = indent.slice(2); },
    count(label = 'default') {
      const name = `${label}`;
      const n = (counts.get(name) ?? 0) + 1;
      counts.set(name, n);
      say('count', 'stdout', `${name}: ${n}`);
    },
    countReset(label = 'default') { counts.delete(`${label}`); },
    assert(condition, ...args) {
      if (!condition) say('assert', 'stderr', args.length > 0 ? render(args) : 'Assertion failed');
    },
    time(label = 'default') {
      const name = `${label}`;
      if (!timers.has(name)) timers.set(name, performance.now());
    },
    timeLog(label = 'default', ...args) {
      const took = elapsed(`${label}`);
      if (took !== null) say('timeLog', 'stderr', args.length > 0 ? `${took} ${render(args)}` : took);
    },
    timeEnd(label = 'default') {
      const took = elapsed(`${label}`);
      if (took === null) return;
      timers.delete(`${label}`);
      say('timeEnd', 'stderr', took);
    },
    write(...data) {
      if (data.length === 0) writable(undefined);
      const bytes = Buffer.concat(data.map(writable));
      tell('write', 'stdout', bytes, false);
      return bytes.byteLength;
    },
  };
  return methods;
}
