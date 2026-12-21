// https://github.com/anima-research/connectome-host/issues/827
import { randomBytes } from 'node:crypto';
import { lstatSync, statSync } from 'node:fs';
import { connect } from 'node:net';
import { isAbsolute, resolve } from 'node:path';
import type { CliContext } from './connectome.js';
import { dataDirOf } from './host-socket.js';
import {
  IDLE_STOP_ENV, IDLE_STOP_MAX_LINE_BYTES, IDLE_STOP_OP, IDLE_STOP_VERSION, idleStopSocketOf, type IdleStopReply,
} from '../idle-stop.js';
import { installCommandAt } from '../update/install-command-name.js';

export const STOP_IF_IDLE_USAGE = 'connectome stop-if-idle [--data-dir <absolute path>]';

/** The package's connectome-host looks for no install, so --data-dir isn't optional there. */
export const STOP_IF_IDLE_PACKAGE_USAGE = 'connectome-host stop-if-idle --data-dir <absolute path>';

export const STOP_IF_IDLE_EXIT = { stopped: 0, other: 1, usage: 2, busy: 3 } as const;

export const STOP_IF_IDLE_WAIT_MS = 180_000;

const EXIT_POLL_MS = 50;

type CliResult =
  | { result: 'closed'; pid: number; boot: string; session: string | null }
  | { result: 'busy'; reason: string }
  | { result: 'refused'; reason: string; pid?: number }
  | { result: 'failed'; reason: string; pid: number; boot: string; session: string | null }
  | { result: 'unknown'; reason: string; pid?: number };

function parse(argv: string[]): { dataDir?: string } | string {
  if (argv.length === 0) return {};
  if (argv.length === 2 && argv[0] === '--data-dir') {
    return isAbsolute(argv[1]!) ? { dataDir: argv[1]! } : '--data-dir takes an absolute path';
  }
  return 'those words aren\'t one of its forms';
}

export async function stopIfIdle(ctx: CliContext, waitMs = STOP_IF_IDLE_WAIT_MS): Promise<number> {
  const typed = ctx.root === null ? 'connectome-host' : installCommandAt(ctx.root);
  const asked = parse(ctx.argv);
  if (typeof asked === 'string' || (ctx.root === null && asked.dataDir === undefined)) {
    const why = typeof asked === 'string' ? asked : 'the package\'s connectome-host looks for no install, so name the host\'s data directory with --data-dir';
    ctx.err(`connectome: ${why}. usage: ${ctx.root === null ? STOP_IF_IDLE_PACKAGE_USAGE : STOP_IF_IDLE_USAGE.replace(/^connectome/, () => typed)}`);
    return STOP_IF_IDLE_EXIT.usage;
  }
  const print = (result: CliResult): number => {
    ctx.out(JSON.stringify({ op: IDLE_STOP_OP, ...result }));
    return result.result === 'closed' ? STOP_IF_IDLE_EXIT.stopped
      : result.result === 'busy' ? STOP_IF_IDLE_EXIT.busy : STOP_IF_IDLE_EXIT.other;
  };

  let dataDir: string;
  if (ctx.root === null) {
    dataDir = asked.dataDir!;
  } else {
    try {
      dataDir = dataDirOf(ctx.root);
    } catch (error) {
      ctx.err(`connectome: ${error instanceof Error ? error.message : String(error)}`);
      return print({ result: 'refused', reason: 'install-record' });
    }
    if (asked.dataDir !== undefined && resolve(asked.dataDir) !== resolve(dataDir)) {
      ctx.err(`connectome: this install's host keeps its data in ${dataDir}, not ${asked.dataDir}. Nothing was asked.`);
      return print({ result: 'refused', reason: 'data-dir-conflict' });
    }
  }

  const notPrivate = privateDirectoryProblem(dataDir);
  if (notPrivate !== null) {
    ctx.err(`connectome: ${notPrivate}, so its idle-stop socket isn't trusted. Nothing was asked.`);
    return print({ result: 'refused', reason: 'data-dir-not-private' });
  }
  const socketPath = idleStopSocketOf(dataDir);
  const at = lstatSync(socketPath, { throwIfNoEntry: false });
  if (at === undefined) {
    ctx.err(`connectome: there's no ${socketPath}: no host is running there, or it was started without ` +
      `${IDLE_STOP_ENV}=1, or it is an older release. Nothing was asked.`);
    return print({ result: 'refused', reason: 'no-host' });
  }
  if (!at.isSocket() || at.uid !== process.getuid?.()) {
    ctx.err(`connectome: ${socketPath} isn't a socket of this user's. Nothing was asked.`);
    return print({ result: 'refused', reason: 'socket-not-private' });
  }

  const deadline = performance.now() + waitMs;
  const id = randomBytes(6).toString('hex');
  const heard = await askOnce(socketPath, id, waitMs);
  if (heard.kind === 'unreached') {
    ctx.err(`connectome: nothing answers on ${socketPath} (${heard.why}). Nothing was asked.`);
    return print({ result: 'refused', reason: 'no-host' });
  }
  if (heard.kind === 'lost') {
    ctx.err(`connectome: the request was sent and ${heard.why}, so whether the host is stopping isn't known here. ` +
      'Nothing was retried. Ask its supervisor whether it is still running, and how it exited if it isn\'t.');
    return print({ result: 'unknown', reason: 'no-answer' });
  }
  const reply = heard.reply;
  if (reply.result === 'busy') {
    ctx.err(`connectome: the host is busy (${reply.reason}), and keeps serving. Nothing was stopped.`);
    return print({ result: 'busy', reason: reply.reason });
  }
  if (reply.result === 'refused') {
    ctx.err(`connectome: the host refused (${reply.reason}). Nothing was stopped.`);
    return print({ result: 'refused', reason: reply.reason });
  }
  if (reply.result === 'failed') {
    ctx.err(`connectome: the host stopped, but its teardown failed (${reply.reason}); it exits nonzero. Its ` +
      'headless.log says why. Check the store before copying it.');
    return print({ result: 'failed', reason: reply.reason, pid: reply.pid, boot: reply.boot, session: reply.session });
  }
  const gone = await processGone(reply.pid, deadline);
  if (gone !== 'gone') {
    ctx.err(gone === 'not-ours'
      ? `connectome: the host answered closed, but pid ${reply.pid} is now another user's process, so this can't ` +
        'tell whether the host exited. Ask its supervisor.'
      : `connectome: the host answered closed, but pid ${reply.pid} was still running after ${waitMs / 1000} s. ` +
        'Nothing was killed. Ask its supervisor.');
    return print({ result: 'unknown', reason: gone === 'not-ours' ? 'pid-not-ours' : 'still-running', pid: reply.pid });
  }
  return print({ result: 'closed', pid: reply.pid, boot: reply.boot, session: reply.session });
}

function privateDirectoryProblem(dataDir: string): string | null {
  let found;
  try {
    found = statSync(dataDir);
  } catch (error) {
    return `${dataDir} can't be read (${(error as NodeJS.ErrnoException).code ?? String(error)})`;
  }
  if (!found.isDirectory()) return `${dataDir} isn't a directory`;
  if (found.uid !== process.getuid?.()) return `${dataDir} isn't this user's`;
  if ((found.mode & 0o022) !== 0) return `${dataDir} can be written by its group or others`;
  return null;
}

type Heard =
  | { kind: 'unreached'; why: string }
  | { kind: 'lost'; why: string }
  | { kind: 'answered'; reply: IdleStopReply & { id: string } };

function askOnce(socketPath: string, id: string, waitMs: number): Promise<Heard> {
  return new Promise((done) => {
    const socket = connect({ path: socketPath });
    let sent = false;
    let settled = false;
    let buffer = Buffer.alloc(0);
    const settle = (heard: Heard): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      socket.destroy();
      done(heard);
    };
    const timer = setTimeout(() => settle(sent
      ? { kind: 'lost', why: `no answer came within ${waitMs / 1000} s` }
      : { kind: 'unreached', why: 'the connection didn\'t open in time' }), waitMs);
    socket.on('connect', () => {
      sent = true;
      socket.write(`${JSON.stringify({ v: IDLE_STOP_VERSION, id, op: IDLE_STOP_OP })}\n`);
    });
    socket.on('data', (chunk: Buffer) => {
      buffer = Buffer.concat([buffer, chunk]);
      const newline = buffer.indexOf(0x0a);
      if (newline < 0) {
        if (buffer.length > IDLE_STOP_MAX_LINE_BYTES) settle({ kind: 'lost', why: 'the answer was too long to be one' });
        return;
      }
      const reply = readReply(buffer.subarray(0, newline).toString('utf8'), id);
      settle(reply === null ? { kind: 'lost', why: 'the answer wasn\'t one this command reads' } : { kind: 'answered', reply });
    });
    socket.on('error', (error: NodeJS.ErrnoException) => settle(sent
      ? { kind: 'lost', why: `the connection failed (${error.code ?? error.message})` }
      : { kind: 'unreached', why: error.code ?? error.message }));
    socket.on('close', () => settle(sent
      ? { kind: 'lost', why: 'the connection closed before an answer' }
      : { kind: 'unreached', why: 'the connection closed' }));
  });
}

function readReply(line: string, id: string): (IdleStopReply & { id: string }) | null {
  let parsed: Record<string, unknown>;
  try {
    parsed = JSON.parse(line) as Record<string, unknown>;
  } catch {
    return null;
  }
  if (typeof parsed !== 'object' || parsed === null || parsed.v !== IDLE_STOP_VERSION || parsed.id !== id) return null;
  const word = (value: unknown): value is string => typeof value === 'string' && /^[a-z-]{1,40}$/.test(value);
  const pid = (value: unknown): value is number => Number.isSafeInteger(value) && (value as number) > 1;
  const identity = pid(parsed.pid) && typeof parsed.boot === 'string' &&
    (parsed.session === null || typeof parsed.session === 'string');
  switch (parsed.result) {
    case 'busy':
    case 'refused':
      return word(parsed.reason) ? { v: IDLE_STOP_VERSION, id, result: parsed.result, reason: parsed.reason } as IdleStopReply & { id: string } : null;
    case 'closed':
      return identity && parsed.pid !== process.pid ? parsed as unknown as IdleStopReply & { id: string } : null;
    case 'failed':
      return identity && word(parsed.reason) ? parsed as unknown as IdleStopReply & { id: string } : null;
    default:
      return null;
  }
}

async function processGone(pid: number, deadline: number): Promise<'gone' | 'not-ours' | 'running'> {
  for (;;) {
    try {
      process.kill(pid, 0);
    } catch (error) {
      return (error as NodeJS.ErrnoException).code === 'ESRCH' ? 'gone' : 'not-ours';
    }
    if (performance.now() >= deadline) return 'running';
    await new Promise((wait) => setTimeout(wait, EXIT_POLL_MS));
  }
}
