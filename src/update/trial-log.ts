/**
 * A trial writes to the service's stdout and stderr, which the launcher's
 * execve leaves it, and headless.log opens only once a start has committed,
 * so none of the install's own files would hold what a trial that ends
 * before its commit wrote.
 *
 * While a host runs on trial, armTrialLog keeps the end of what it writes
 * through the console and through process.stdout's and process.stderr's
 * write, each passed on unchanged.
 *
 * A headless host's console is its own (headless-console.ts): each call is
 * rendered once and printed with the time it was said. The trial log takes
 * that printed text and time from watchConsole, for every console method,
 * console.write included (kept as a write, which continues a partial line
 * as it does on the descriptor), and keeps each line with its time as the
 * descriptors got it, so a call is never rendered a second time here. A
 * host in a terminal has Bun's console, which writes to the descriptors
 * itself, past those write
 * methods: there console's log, info, warn, error and debug are wrapped and
 * a call is kept as node:util's format renders its arguments, untimed.
 *
 * What doesn't pass through those isn't kept: in a terminal, console's
 * other methods, such as dir, table and trace; Bun's own report of an error
 * nothing caught, which its printer writes past console; everything, if a
 * signal ends the process, such as a stop's SIGTERM or the OOM killer's
 * SIGKILL, since a signal nothing handles runs no exit handler; and what a
 * child process writes to the descriptors it inherits, such as an MCPL
 * server's stderr. Only the service's log, or the terminal the host was
 * started in, has those.
 */
import { writeSync } from 'node:fs';
import { format } from 'node:util';
import { watchConsole } from '../headless-console.js';
import { LINE_STAMP, LineStamper, stamping, toBytes } from '../headless-stamp.js';
import {
  installPaths, readCurrent, readJournal, readRecord, unfinishedTrial, writeJsonAtomic, type JournalLine,
} from './contract.js';
import type { ReleaseHere } from './host.js';

export const TRIAL_LOG_LINES = 40;
export const TRIAL_LOG_CHARS = 64 * 1024;

export interface TrialLog {
  v: 1;
  release: string;
  mark: string;
  lines: string[];
}

const CONSOLE_METHODS = ['log', 'info', 'warn', 'error', 'debug'] as const;

let armed: { root: string; release: string; mark: string; tail: string; line: LineStamper | null } | null = null;

function keep(text: string): void {
  if (armed !== null) armed.tail = (armed.tail + text).slice(-TRIAL_LOG_CHARS);
}

function bytesOf(chunk: unknown, encoding?: unknown): Buffer {
  return typeof chunk === 'string' || chunk instanceof Uint8Array
    ? toBytes(chunk, typeof encoding === 'string' ? encoding : undefined)
    : Buffer.from(String(chunk), 'utf-8');
}

export function armTrialLog(here: ReleaseHere): void {
  let trial: JournalLine | null;
  try {
    trial = unfinishedTrial(readJournal(here.root), readCurrent(here.root));
  } catch {
    return;
  }
  if (trial === null || trial.to !== here.release || typeof trial.mark !== 'string') return;
  const line = stamping() ? new LineStamper() : null;
  armed = { root: here.root, release: here.release, mark: trial.mark, tail: '', line };
  if (line !== null) {
    watchConsole(({ text, at, whole }) => {
      if (armed === null) return;
      const bytes = Buffer.from(text, 'utf-8');
      keep((whole ? line.takeLines(bytes, at) : line.take(bytes, at)).toString('utf-8'));
    });
  } else {
    for (const method of CONSOLE_METHODS) {
      const original = console[method];
      console[method] = function (this: unknown, ...args: unknown[]): void {
        if (armed !== null) {
          const onItsOwnLine = `\n${format(...args)}\n`;
          keep(onItsOwnLine);
        }
        original.apply(this, args);
      };
    }
  }
  for (const stream of [process.stdout, process.stderr]) {
    const original = stream.write as (...args: unknown[]) => boolean;
    stream.write = function (this: unknown, chunk: unknown, ...rest: unknown[]): boolean {
      if (armed !== null) {
        keep(line !== null ? line.take(bytesOf(chunk, rest[0])).toString('utf-8')
          : typeof chunk === 'string' ? chunk : bytesOf(chunk).toString('utf-8'));
      }
      return original.call(this, chunk, ...rest);
    } as typeof stream.write;
  }
  process.on('exit', writeTrialLog);
}

export function disarmTrialLog(): void {
  armed = null;
}

function writeTrialLog(): void {
  const state = armed;
  if (state === null) return;
  if (state.line !== null) keep(state.line.flush().toString('utf-8'));
  const lines = state.tail.split('\n').filter((line) => line.replace(LINE_STAMP, '').trim() !== '').slice(-TRIAL_LOG_LINES);
  const log: TrialLog = { v: 1, release: state.release, mark: state.mark, lines };
  try {
    writeJsonAtomic(installPaths(state.root).trialLog, log, 0o600);
  } catch (error) {
    writeSync(2, `[update] ${state.release}'s last lines couldn't be kept for the release that falls back from it ` +
      `(${installPaths(state.root).trialLog}): ${error instanceof Error ? error.message : String(error)}\n`);
  }
}

export function readTrialLog(root: string, fallback: JournalLine): string[] | null {
  const log = readRecord<TrialLog>(installPaths(root).trialLog, 'trial log');
  if (log === null || log.mark !== fallback.mark || log.release !== fallback.from) return null;
  if (!Array.isArray(log.lines)) return null;
  return log.lines.filter((line): line is string => typeof line === 'string');
}
