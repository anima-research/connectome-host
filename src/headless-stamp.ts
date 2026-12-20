// https://github.com/anima-research/connectome-host/issues/836
import { fstatSync, writeSync } from 'node:fs';
import { consoleAdapter, type ConsoleStream } from './headless-console.js';

export const LINE_STAMP = /^\[\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,9})?Z\] /;

const STAMP_HEAD = '[dddd-dd-ddTdd:dd:dd';
const STAMP_LONGEST = STAMP_HEAD.length + 10 + 3;

export function couldOpenStamp(text: string): boolean {
  const digit = (c: string | undefined): boolean => c !== undefined && c >= '0' && c <= '9';
  let i = 0;
  for (; i < STAMP_HEAD.length; i++) {
    if (i >= text.length) return true;
    if (STAMP_HEAD[i] === 'd' ? !digit(text[i]) : text[i] !== STAMP_HEAD[i]) return false;
  }
  if (i >= text.length) return true;
  if (text[i] === '.') {
    i++;
    let digits = 0;
    while (i < text.length && digit(text[i]) && digits < 9) { i++; digits++; }
    if (i >= text.length) return true;
    if (digits === 0) return false;
  }
  for (const c of 'Z] ') {
    if (i >= text.length) return true;
    if (text[i] !== c) return false;
    i++;
  }
  return false;
}

export function toBytes(chunk: string | Uint8Array, encoding?: string): Buffer {
  if (typeof chunk !== 'string') return Buffer.from(chunk.buffer, chunk.byteOffset, chunk.byteLength);
  return Buffer.from(chunk, encoding !== undefined && Buffer.isEncoding(encoding) ? encoding : 'utf8');
}

export class LineStamper {
  private atLineStart = true;
  private held: { bytes: Buffer; at: string } | null = null;

  get holding(): boolean { return this.held !== null; }

  get midLine(): boolean { return !this.atLineStart; }

  take(chunk: Uint8Array, at: string = new Date().toISOString()): Buffer {
    let bytes = Buffer.from(chunk.buffer, chunk.byteOffset, chunk.byteLength);
    let lineAt = at;
    if (this.held) {
      bytes = Buffer.concat([this.held.bytes, bytes]);
      lineAt = this.held.at;
      this.held = null;
    }
    const parts: Buffer[] = [];
    for (let from = 0; from < bytes.length;) {
      const newline = bytes.indexOf(0x0a, from);
      const end = newline === -1 ? bytes.length : newline + 1;
      const line = bytes.subarray(from, end);
      if (this.atLineStart) {
        const head = line.subarray(0, STAMP_LONGEST).toString('latin1');
        if (!LINE_STAMP.test(head)) {
          if (newline === -1 && couldOpenStamp(head)) {
            this.held = { bytes: Buffer.from(line), at: lineAt };
            break;
          }
          parts.push(Buffer.from(`[${lineAt}] `));
        }
      }
      parts.push(line);
      this.atLineStart = newline !== -1;
      lineAt = at;
      from = end;
    }
    return Buffer.concat(parts);
  }

  takeLines(chunk: Uint8Array, at: string = new Date().toISOString()): Buffer {
    const ended = this.held ? Buffer.concat([this.flush(), NEWLINE]) : this.atLineStart ? EMPTY : NEWLINE;
    this.atLineStart = true;
    const own = this.take(chunk, at);
    return ended.length === 0 ? own : Buffer.concat([ended, own]);
  }

  flush(): Buffer {
    const held = this.held;
    if (!held) return Buffer.alloc(0);
    this.held = null;
    this.atLineStart = false;
    return Buffer.concat([Buffer.from(`[${held.at}] `), held.bytes]);
  }

  passed(bytes: Uint8Array): void {
    if (bytes.byteLength > 0) this.atLineStart = bytes[bytes.byteLength - 1] === 0x0a;
  }
}

const NEWLINE = Buffer.from('\n');
const EMPTY = Buffer.alloc(0);

export const HOLD_MS = 250;

export const STALL_WAIT_MS = 10_000;

const pause = new Int32Array(new SharedArrayBuffer(4));

const dropped = new Map<number, number>();

function writeOut(fd: number, bytes: Uint8Array, firstWaitMs: number, waitMs: number): number {
  let from = 0;
  let waited = 0;
  while (from < bytes.byteLength) {
    try {
      const wrote = writeSync(fd, bytes, from, bytes.byteLength - from);
      if (wrote > 0) waited = 0;
      from += wrote;
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'EAGAIN') return bytes.byteLength;
      if (waited >= (from === 0 ? firstWaitMs : waitMs)) return from;
      Atomics.wait(pause, 0, 0, 1);
      waited++;
    }
  }
  return from;
}

export function droppedWrites(fd: number): number {
  return dropped.get(fd) ?? 0;
}

export function droppedNotice(count: number, fd: number, waitMs: number, at: string = new Date().toISOString()): string {
  const name = fd === 1 ? 'stdout' : fd === 2 ? 'stderr' : `descriptor ${fd}`;
  return `[${at}] ${count} console write${count === 1 ? ' was' : 's were'} dropped or cut short here: ${name} took nothing for ${waitMs / 1000} s\n`;
}

export function writeAll(fd: number, bytes: Uint8Array, midLine = false, waitMs = STALL_WAIT_MS): void {
  const lost = dropped.get(fd) ?? 0;
  if (lost === 0) {
    if (writeOut(fd, bytes, waitMs, waitMs) < bytes.byteLength) dropped.set(fd, 1);
    return;
  }
  const notice = Buffer.from(`${midLine ? '\n' : ''}${droppedNotice(lost, fd, waitMs)}`);
  const own = midLine && bytes[0] === 0x0a ? bytes.subarray(1) : bytes;
  const told = Buffer.concat([notice, own]);
  const wrote = writeOut(fd, told, 0, waitMs);
  if (wrote < notice.byteLength) dropped.set(fd, lost + 1);
  else if (wrote < told.byteLength) dropped.set(fd, 1);
  else dropped.delete(fd);
}

interface Line { stamper: LineStamper; timer: ReturnType<typeof setTimeout> | null; fd: number }

function sameFile(a: number, b: number): boolean {
  try {
    const one = fstatSync(a);
    const two = fstatSync(b);
    return one.dev === two.dev && one.ino === two.ino;
  } catch {
    return false;
  }
}

function flushLine(line: Line): void {
  if (line.timer) { clearTimeout(line.timer); line.timer = null; }
  const midLine = line.stamper.midLine;
  const held = line.stamper.flush();
  if (held.length > 0) writeAll(line.fd, held, midLine);
}

function scheduleFlush(line: Line): void {
  if (!line.stamper.holding || line.timer) return;
  line.timer = setTimeout(() => { line.timer = null; flushLine(line); }, HOLD_MS);
  line.timer.unref?.();
}

let installed = false;

let writeStamped: ((name: ConsoleStream, bytes: Buffer, at: string, whole: boolean, rest: unknown[]) => StampedWrite) | null = null;

export interface StampedWrite { ok: boolean; length: number }

export function stamping(): boolean {
  return installed;
}

export function stampedWrite(name: ConsoleStream, bytes: Buffer, whole: boolean, at: string = new Date().toISOString(), ...rest: unknown[]): StampedWrite {
  if (writeStamped) return writeStamped(name, bytes, at, whole, rest);
  const write = process[name].write as (...args: unknown[]) => boolean;
  return { ok: write.call(process[name], bytes, ...rest), length: bytes.byteLength };
}

export function stampHeadlessOutput(): void {
  if (installed) return;
  installed = true;
  const stdoutLine: Line = { stamper: new LineStamper(), timer: null, fd: 1 };
  const lines: Record<ConsoleStream, Line> = {
    stdout: stdoutLine,
    stderr: sameFile(1, 2) ? stdoutLine : { stamper: new LineStamper(), timer: null, fd: 2 },
  };
  const fdOf: Record<ConsoleStream, number> = { stdout: 1, stderr: 2 };
  const put = (name: ConsoleStream, bytes: Buffer, at: string, whole: boolean): Buffer => {
    const line = lines[name];
    line.fd = fdOf[name];
    const stamped = whole ? line.stamper.takeLines(bytes, at) : line.stamper.take(bytes, at);
    scheduleFlush(line);
    return stamped;
  };

  const originals = {
    stdout: process.stdout.write as (...args: unknown[]) => boolean,
    stderr: process.stderr.write as (...args: unknown[]) => boolean,
  };
  writeStamped = (name, bytes, at, whole, rest) => {
    const stamped = put(name, bytes, at, whole);
    return { ok: originals[name].call(process[name], stamped, ...rest), length: stamped.byteLength };
  };
  for (const name of ['stdout', 'stderr'] as const) {
    const stream = process[name];
    const original = originals[name];
    stream.write = function (this: unknown, chunk: unknown, ...rest: unknown[]): boolean {
      if (typeof chunk !== 'string' && !(chunk instanceof Uint8Array)) return original.call(this, chunk, ...rest);
      const encoding = typeof rest[0] === 'string' ? rest[0] : undefined;
      return original.call(this, put(name, toBytes(chunk, encoding), new Date().toISOString(), false), ...rest);
    } as typeof stream.write;
  }
  process.once('exit', () => { flushLine(lines.stdout); flushLine(lines.stderr); });

  const adapter = consoleAdapter((name, said, at, whole) => {
    const midLine = lines[name].stamper.midLine;
    const stamped = put(name, toBytes(said), at, whole);
    writeAll(fdOf[name], stamped, midLine);
    return stamped.byteLength;
  });
  const methods = console as unknown as Record<string, unknown>;
  for (const [name, method] of Object.entries(adapter)) if (typeof methods[name] === 'function') methods[name] = method;
}
