/**
 * Headless daemon runtime.
 *
 * IPC: Unix domain socket at {DATA_DIR}/ipc.sock (override with --socket-path).
 *      Wire format: JSON Lines, one envelope per line, both directions.
 *
 * Output:  WireEvents (fleet-types.ts): framework TraceEvents and lifecycle
 *          events, each sent when the client's subscription matches it, and
 *          command-output and every command's response, always sent.
 * Input:   IncomingCommands (fleet-types.ts).
 *
 * process.stdout.write and process.stderr.write are redirected to
 * {DATA_DIR}/headless.log so the IPC channel is the only structured output
 * path (parent uses the socket, not pipes).  console.*, which in headless
 * mode is the host's own (headless-console.ts), writes to file descriptors 1
 * and 2 itself, not through those methods, so console lines go wherever
 * those descriptors point: for a fleet child, the startup.log
 * its parent opened.  console.error and console.warn lines are written to
 * headless.log as well, from the moment the data directory is set up (main() buffers them until the log is
 * open), since /bug reads a headless host's errors from that file; log,
 * info and debug go to the descriptors only.  headless.log is rolled over
 * to headless.log.1 past HEADLESS_LOG_MAX_BYTES, one generation kept.  PID
 * lives at {DATA_DIR}/headless.pid for parent-side liveness.
 *
 * One client at a time.  `connectome quarantine` uses a socket of its own,
 * {DATA_DIR}/quarantine.sock (src/quarantine-operator.ts), and never takes
 * the client's place.  Client disconnect does NOT exit the process —
 * children stay up across parent restarts and accept the next connection.
 *
 * See docs/fleet-protocol.md for the protocol reference.
 */

// Keep this module's imports light: the headless tests start a host per test, many at once.
import { createServer, type Socket, type Server } from 'node:net';
import { createWriteStream, mkdirSync, existsSync, unlinkSync, writeFileSync, renameSync, statSync, fstatSync, openSync, type WriteStream } from 'node:fs';
import { takeBootConsole } from './headless-boot-console.js';
import { HOLD_MS, LineStamper, stampHeadlessOutput, stampedWrite, toBytes } from './headless-stamp.js';
import { watchConsole } from './headless-console.js';
import { sessionMarker, rolloverNotice } from './session-marker.js';
import { stopFramework } from './stop-framework.js';
import { stopBeacon } from './beacon.js';
import { join, resolve } from 'node:path';
import type { AppContext } from './index.js';
import { ExtensionHolds, extensionAtWork, extensionsWithoutReport, newExtensionWork } from './extensions.js';
import { TOOL_CANCEL, holdNames, type ExtensionHold } from './web/update-text.js';
import type { TraceEvent } from '@animalabs/agent-framework';
import { type IncomingCommand, matchesSubscription } from './modules/fleet-types.js';
import { AgentTreeReducer } from './state/agent-tree-reducer.js';
import { takeRecipeWarnings } from './recipe-warnings.js';
import { workspaceReadFields } from './workspace-read-result.js';
import { VIEWER_SHOWS_MOUNTS, namesOutsideMounts } from './workspace-mounts.js';
import { SELF_RESTART_EXIT_CODE, selfRestart } from './self-restart.js';
import { RESTART_EXIT_CODE } from './update/contract.js';
import { hostUpdate } from './update/update.js';
import { traceFollower } from './piped-turns.js';
import {
  PANEL_OPS_THAT_CHANGE_THE_SESSION, operatorWorkRunning, refusedWhileSwitchQuiesced, refusedWhileSwitching, switchLeftForStop,
  trackOperatorWork,
} from './session-switch.js';
import { STOPPED_READING_MS, watchForStall } from './client-stall.js';
import { RELEASE_STOP_WAIT_MS, releasesSettled, releasesSettledWithin, serveQuarantineRequests } from './quarantine-operator.js';
import { quarantineSocketOf } from './quarantine-socket-path.js';
import {
  IDLE_STOP_QUIET_MS, IDLE_STOP_SAMPLE_GAP_MS, followProcessing, frameworkIdleStopBlocker, idleStopOptedIn, idleStopSocketOf,
  serveIdleStopRequests, type IdleStopBusy, type IdleStopDecision, type IdleStopFailure, type IdleStopFramework,
  type IdleStopNotNow, type IdleStopRefusal, type IdleStopServer, type ProcessingFollow,
} from './idle-stop.js';
import { noticeHomeFailedInThisProcess } from './modules/notice-home.js';
import { NoticesModule } from './modules/notices-module.js';
import type { WebUiModule } from './modules/web-ui-module.js';
import { TtsRelayModule } from './modules/tts-relay-module.js';
import { StartRefusal } from './update/host.js';
import type { RecordFeed } from './web/record-feed.js';

interface HeadlessOptions {
  socketPath?: string;
  exitWhenIdle?: boolean;
}

export function parseHeadlessArgs(argv: string[]): HeadlessOptions {
  const opts: HeadlessOptions = {};
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === '--socket-path' && i + 1 < argv.length) {
      opts.socketPath = argv[i + 1];
      i++;
    } else if (argv[i] === '--exit-when-idle') {
      opts.exitWhenIdle = true;
    }
  }
  return opts;
}

const LOG_FLUSH_LIMIT_MS = 2_000;
const EXITING_FLUSH_MS = 50;
const EXTENSION_WAIT_LOG_MS = 60_000;
const EXTENSION_WAIT_REPEAT_MS = 3_600_000;

const READS_THAT_LEAVE_THE_HOST_QUIET = new Set<unknown>([
  'subscribe', 'describe', 'request-lessons', 'request-workspace-mounts', 'request-workspace-tree', 'request-workspace-file',
]);
const ADMITTED_WHILE_IDLE_STOPPING = new Set<unknown>(['subscribe', 'describe']);

let activeLog: WriteStream | null = null;
let releaseHeldLog: (() => void) | null = null;

/** headless.log is rolled over to headless.log.1 past this, at a start and
 *  live: nothing else rotates it, and /bug reads the last 4 MiB of it and,
 *  after a live rollover, of headless.log.1. */
export const HEADLESS_LOG_MAX_BYTES = 64 * 1024 * 1024;

/** Move a headless.log at or past the cap aside as headless.log.1 (replacing
 *  the one before), so the file the stream opens starts near empty. ENOENT
 *  means the file is already gone (an operator deleted it while the host
 *  ran): nothing to move, and the caller opens a fresh one. Any other error
 *  is returned for the caller to say once and back off from. */
function rollOverIfLarge(logPath: string, size?: number): 'moved' | 'gone' | 'below' | Error {
  try {
    const bytes = size ?? statSync(logPath).size;
    if (bytes < HEADLESS_LOG_MAX_BYTES) return 'below';
    renameSync(logPath, `${logPath}.1`);
    return 'moved';
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return size === undefined ? 'below' : 'gone';
    return err instanceof Error ? err : new Error(String(err));
  }
}

/** Streams a live rollover retired, each settled when closed or failed:
 *  endHeadlessLog waits for them too, since process.exit would drop the
 *  lines still queued for headless.log.1. */
const retiring = new Set<Promise<void>>();

/** Wait for a stream's lines to be written, under `limitMs`; false on the limit. */
function settled(stream: WriteStream, limitMs: number): Promise<boolean> {
  return new Promise((done) => {
    const limit = setTimeout(() => done(false), limitMs);
    stream.end(() => { clearTimeout(limit); done(true); });
  });
}

/** process.exit drops a stream's pending writes, so the exits made while
 *  headless.log is open wait for this first. */
export async function endHeadlessLog(): Promise<void> {
  releaseHeldLog?.();
  const stream = activeLog;
  if (!stream && retiring.size === 0) return;
  const limit = new Promise<false>((r) => setTimeout(() => r(false), LOG_FLUSH_LIMIT_MS));
  // The active stream and any a live rollover retired, all under one limit.
  const all = Promise.all([...retiring, ...(stream ? [settled(stream, LOG_FLUSH_LIMIT_MS)] : [])]).then(() => true as const);
  if (!(await Promise.race([all, limit]))) {
    console.error(`[host] headless.log hadn't taken its last lines after ${LOG_FLUSH_LIMIT_MS / 1000} s, so this exit goes ahead without them`);
  }
}

export async function runHeadless(
  app: AppContext, argv: string[] = [], testing: { stoppedReadingMs?: number; releaseStopWaitMs?: number; idleStopReadLimitMs?: number; extensionWaitLogMs?: number; extensionWaitRepeatMs?: number } = {},
): Promise<void> {
  const opts = parseHeadlessArgs(argv);
  const dataDir = resolve(process.env.DATA_DIR || './data');
  const socketPath = opts.socketPath ?? join(dataDir, 'ipc.sock');
  const logPath = join(dataDir, 'headless.log');
  const pidPath = join(dataDir, 'headless.pid');

  mkdirSync(dataDir, { recursive: true });
  selfRestart.attachHeadless();

  // The host's console.* bypasses these methods and writes to descriptors 1 and 2,
  // which for a fleet child are its startup.log; console.error and
  // console.warn are routed here as well, below.
  //
  // Match the real process.stdout.write overload signature so libraries
  // passing (chunk, cb) or (chunk, encoding, cb) for backpressure /
  // flush confirmation don't have their callbacks silently swallowed.
  const atStart = rollOverIfLarge(logPath);
  // The file is opened here, synchronously, so the stream has its fd before
  // anything can rename the path: a stream still opening when a start's own
  // first lines crossed the cap would open the new headless.log instead and
  // put this run's marker in the file the rollover moved aside.
  type OpenLog = { stream: WriteStream; fd: number };
  const openLog = (): OpenLog | Error => {
    try {
      const fd = openSync(logPath, 'a');
      const stream = createWriteStream(logPath, { fd });
      // Given an fd, Bun leaves the stream's path unset; set it, so what reads
      // a stream's path (the shutdown fixtures among them) sees the log's.
      if (stream.path === undefined) Object.defineProperty(stream, 'path', { value: logPath, configurable: true });
      return { stream, fd };
    } catch (err) {
      return err instanceof Error ? err : new Error(String(err));
    }
  };
  // Once endHeadlessLog has ended the stream, or while the file couldn't be
  // opened, a line goes to the process's own stderr instead, whichever
  // stream it was written to: writing it to the ended stream would make the
  // stream error, drop the lines still pending and, with nothing listening,
  // end the process.
  stampHeadlessOutput();
  const toStderr = process.stderr.write.bind(process.stderr) as (...args: unknown[]) => boolean;
  // Set while writeLog takes a line the console already printed (the wrapper
  // below, and the boot replay): with no file open, such a line is counted
  // toward the reopen and not mirrored to stderr a second time (R5-2).
  let alreadyPrinted = false;
  const writeLogPrinted = (text: string, at: string, printed: number): void => {
    alreadyPrinted = true;
    try { writeLogAt(Buffer.from(text), { at, whole: true, printed }); } finally { alreadyPrinted = false; }
  };
  const RETRY_STEP = 1024 * 1024;
  // The file the lines go to, or null while there is none: a start whose
  // open failed (R4-2: a headless.log another user owns, say) runs without
  // it rather than not at all — fail-fast would make a restart-always
  // supervisor loop on a file nobody is reading — and tries again a MiB on.
  let logStream: WriteStream | null = null;
  let logFd = -1;
  let logBytes = 0;
  const logLine = new LineStamper();
  let logHold: ReturnType<typeof setTimeout> | null = null;
  const releaseHeld = (): void => {
    if (logHold) { clearTimeout(logHold); logHold = null; }
    const held = logLine.flush();
    if (held.length === 0) return;
    logBytes += held.length;
    if (logStream && !logStream.writableEnded) logStream.write(held); else toStderr(held);
  };
  releaseHeldLog = releaseHeld;
  const stamped = (raw: Buffer, at: string | undefined, whole: boolean): Buffer => {
    if (logHold) { clearTimeout(logHold); logHold = null; }
    const chunk = whole ? logLine.takeLines(raw, at) : logLine.take(raw, at);
    if (logLine.holding) {
      logHold = setTimeout(releaseHeld, HOLD_MS);
      logHold.unref?.();
    }
    return chunk;
  };
  // Lines the log takes, counted toward the cap: the marker and notices too.
  const put = (text: string): void => {
    if (!logStream) { logBytes += stampedWrite('stderr', Buffer.from(text), true).length; return; }
    const chunk = stamped(Buffer.from(text), undefined, true);
    logBytes += chunk.length;
    logStream.write(chunk);
  };
  const openSession = (): void => {
    const marker = Buffer.from(`\n${sessionMarker(new Date())}\n`);
    if (!logStream) { logBytes += stampedWrite('stderr', marker, false).length; return; }
    logBytes += marker.length;
    releaseHeld();
    logLine.passed(marker);
    logStream.write(marker);
  };
  // A reopen the log owes (R4-3): the path was moved aside at the cap, or
  // is no longer the open file (deleted, or moved by something else), or
  // the start's open failed. Its own state, apart from the rename's
  // backoff: while set, each RETRY_STEP tries openLog() alone — no rename —
  // and the notice written on success is the cause's.
  type Reopen = { cause: 'moved' | 'gone' | 'unopened'; crossedAt: number; said: boolean };
  let reopen: Reopen | null = null;
  let retryAt = 0;
  // After a rename that failed for a reason other than the file being gone,
  // said once, and tried again only another MiB on: not at every line.
  let retryRolloverAt = HEADLESS_LOG_MAX_BYTES;
  // Once a MiB, whether the path is still the open file (R4-4): one an
  // operator deleted, or a rotator moved, while the host ran is opened anew,
  // rather than written to under a name that is no longer headless.log.
  let checkPathAt = RETRY_STEP;
  /** Whether logPath is the file the stream writes: same device and inode.
   *  false when the path is gone or another file; a stat that fails otherwise
   *  counts as ours, rather than reopen on a passing error. */
  const pathIsOurs = (): boolean => {
    if (logFd < 0) return false;
    try {
      const atPath = statSync(logPath);
      const open = fstatSync(logFd);
      return atPath.dev === open.dev && atPath.ino === open.ino;
    } catch (err) {
      return (err as NodeJS.ErrnoException).code !== 'ENOENT';
    }
  };
  /** The bytes the open file holds plus what is queued for it: what the count
   *  would be if nothing had been taken from the file under the host. */
  const fileBytes = (fd: number, stream: WriteStream | null): number => {
    try { return fstatSync(fd).size + (stream?.writableLength ?? 0); } catch { return logBytes; }
  };
  /** A file truncated under the host (copytruncate, say) is smaller than the
   *  count says: take the file's word, so the cap and the notices describe the
   *  file and not the bytes this run has written (R5-1). A truncation is a
   *  drop of the file's whole size; a few bytes the stream has handed to the
   *  OS but fstat doesn't show yet are not, so only a gap past a MiB counts. */
  const resyncCount = (): void => {
    const real = fileBytes(logFd, logStream);
    if (logBytes - real > RETRY_STEP) logBytes = real;
  };
  /** Retire the open stream once its pending lines are written, which
   *  endHeadlessLog waits for (retiring): after a live rollover the open
   *  file keeps its name's new place, headless.log.1. */
  const retire = (old: WriteStream): void => {
    const done = new Promise<void>((r) => { old.once('close', r); old.once('error', () => r()); });
    retiring.add(done); void done.then(() => retiring.delete(done));
    old.end();
  };
  /** Try the open a reopen owes; on failure say so once and try again a MiB on. */
  const tryReopen = (firstBytes: number): void => {
    const owed = reopen!;
    const next = openLog();
    if (next instanceof Error) {
      retryAt = logBytes + RETRY_STEP;
      if (!owed.said) {
        owed.said = true;
        const after = owed.cause === 'moved' ? 'it was moved to headless.log.1' : owed.cause === 'gone' ? 'it was deleted or moved' : 'this start';
        put(`headless.log couldn't be opened after ${after} (${next.message}); ${logStream ? 'still writing to the old file' : 'writing to stderr'}, trying again every ${RETRY_STEP} bytes\n`);
      }
      return;
    }
    // What this run wrote while the reopen was owed: on stderr for a start
    // that never opened the file, which the notice says (R5-3).
    const before = logBytes - firstBytes;
    releaseHeld();
    if (logStream) retire(logStream);
    logStream = next.stream;
    logFd = next.fd;
    activeLog = logStream;
    // The count starts at what the file holds — 0 for a fresh one, the whole
    // file for one that was unopenable and is back — plus this line.
    logBytes = fileBytes(logFd, null) + firstBytes;
    retryRolloverAt = HEADLESS_LOG_MAX_BYTES;
    checkPathAt = logBytes + RETRY_STEP;
    reopen = null;
    openSession();
    const notice = owed.cause === 'moved' ? rolloverNotice(owed.crossedAt)
      : owed.cause === 'gone' ? 'headless.log was gone (deleted, or moved by something other than the host) and was opened anew'
      : `headless.log is open from here; the ${before} bytes of lines before this went to stderr`;
    put(`${notice}\n`);
  };
  const first = openLog();
  if (first instanceof Error) {
    stampedWrite('stderr', Buffer.from(`[host] headless.log couldn't be opened (${first.message}); the host runs with its log lines on stderr and tries the file again every ${RETRY_STEP} bytes\n`), true);
    reopen = { cause: 'unopened', crossedAt: 0, said: true };
    retryAt = RETRY_STEP;
  } else {
    logStream = first.stream;
    logFd = first.fd;
    activeLog = logStream;
    logBytes = (() => { try { return fstatSync(logFd).size; } catch { return 0; } })();
    if (atStart instanceof Error) retryRolloverAt = logBytes + RETRY_STEP;
    checkPathAt = logBytes + RETRY_STEP;
  }
  openSession();
  type StdWrite = typeof process.stdout.write;
  const writeLogAt = (
    raw: Buffer,
    { at, whole = false, printed }: { at?: string; whole?: boolean; printed?: number } = {},
    encodingOrCb?: BufferEncoding | ((err?: Error | null) => void),
    cb?: (err?: Error | null) => void,
  ): boolean => {
    if (logStream?.writableEnded) return stampedWrite('stderr', raw, whole, at, encodingOrCb, cb).ok;
    const length = raw.byteLength;
    logBytes += length;
    if (reopen) {
      if (logBytes >= retryAt) tryReopen(length);
    } else if (logBytes >= retryRolloverAt) {
      // At the cap: the host moves the file aside only while the path is
      // still its own file, so it never renames one a rotator put there;
      // a path that isn't ours is reopened as a deleted one, no rollover.
      if (!pathIsOurs()) {
        reopen = { cause: 'gone', crossedAt: logBytes, said: false };
        tryReopen(length);
      } else if ((resyncCount(), logBytes < retryRolloverAt)) {
        // Truncated under the host since the last check: not at the cap after all.
      } else {
        const rolled = rollOverIfLarge(logPath, logBytes);
        if (rolled === 'moved' || rolled === 'gone') {
          // A resident up for weeks reaches the cap live: a new file takes
          // the lines from here, with a marker of its own and a notice /bug
          // reads headless.log.1 on; the open file is retired at its new name.
          reopen = { cause: rolled, crossedAt: logBytes, said: false };
          tryReopen(length);
        } else if (rolled instanceof Error) {
          retryRolloverAt = logBytes + RETRY_STEP;
          put(`headless.log is past ${HEADLESS_LOG_MAX_BYTES} bytes and couldn't be moved to headless.log.1 (${rolled.message}); trying again in ${RETRY_STEP} bytes\n`);
        }
      }
    } else if (logBytes >= checkPathAt) {
      checkPathAt = logBytes + RETRY_STEP;
      if (!pathIsOurs()) {
        reopen = { cause: 'gone', crossedAt: logBytes, said: false };
        tryReopen(length);
      } else {
        resyncCount();
      }
    }
    if (!logStream) {
      if (alreadyPrinted) { logBytes += (printed ?? length) - length; return true; }
      const wrote = stampedWrite('stderr', raw, whole, at, encodingOrCb, cb);
      logBytes += wrote.length - length;
      return wrote.ok;
    }
    const chunk = stamped(raw, at, whole);
    logBytes += chunk.byteLength - length;
    return typeof encodingOrCb === 'function' ? logStream.write(chunk, encodingOrCb) : logStream.write(chunk, cb);
  };
  const writeLog = (
    said: string | Uint8Array,
    encodingOrCb?: BufferEncoding | ((err?: Error | null) => void),
    cb?: (err?: Error | null) => void,
  ): boolean => writeLogAt(toBytes(said, typeof encodingOrCb === 'string' ? encodingOrCb : undefined), {}, encodingOrCb, cb);
  const makeRedirect = (): StdWrite => function (
    this: unknown,
    chunk: string | Uint8Array,
    encodingOrCb?: BufferEncoding | ((err?: Error | null) => void),
    cb?: (err?: Error | null) => void,
  ): boolean {
    return writeLog(chunk, encodingOrCb, cb);
  } as StdWrite;
  process.stdout.write = makeRedirect();
  process.stderr.write = makeRedirect();
  const log = (msg: string): void => {
    writeLogAt(Buffer.from(`${msg}\n`), { whole: true });
  };

  log(`headless start pid=${process.pid} dataDir=${dataDir} socket=${socketPath}`);
  if (atStart === 'moved') log(`headless.log was over ${HEADLESS_LOG_MAX_BYTES} bytes and was moved to headless.log.1`);
  else if (atStart instanceof Error) log(`headless.log is over ${HEADLESS_LOG_MAX_BYTES} bytes and couldn't be moved to headless.log.1: ${atStart.message}`);
  const recipeWarnings = takeRecipeWarnings();

  // The console writes to the descriptors itself (above), so what the host
  // and agent-framework say through console.error and console.warn would not
  // reach this log, and /bug, which reads this log in headless mode for its
  // host-error tags and shapes, would see none of it. What was said while the
  // host booted, which main() buffered (headless-boot-console.ts: an MCPL
  // server that failed to connect, an update audit), is written first, after
  // the session marker, so /bug counts it as this run's; from here each line
  // is written as it is said. Each still prints where it went: the
  // supervisor's stderr, or a fleet child's startup.log, which its parent
  // quotes on a failed launch.
  const boot = takeBootConsole();
  // A recipe warning is noted for this log (noteRecipeWarning) and, by most
  // producers, said through console.warn as the same text, so it is in the
  // boot buffer too. It is written once, as `warning: …`, where its console
  // line stands, so the log keeps the order things were said in; one boot
  // line per noting, so a text said twice and noted once keeps its second
  // line. A warning noted and never said (one printed through console.log)
  // is written after the boot lines.
  const noted = new Map<string, number>();
  for (const warning of recipeWarnings) noted.set(warning, (noted.get(warning) ?? 0) + 1);
  for (const { text, at, printed } of boot.lines) {
    const left = noted.get(text) ?? 0;
    if (left > 0) { noted.set(text, left - 1); writeLogAt(Buffer.from(`warning: ${text}\n`), { at, whole: true }); }
    else writeLogPrinted(`${text}\n`, at, printed);
  }
  for (const [warning, left] of noted) for (let i = 0; i < left; i++) log(`warning: ${warning}`);
  if (boot.dropped > 0) log(`${boot.dropped} more console lines were said while the host booted than the ${boot.lines.length} kept above`);
  watchConsole(({ method, text, at, printed }) => {
    if ((method === 'error' || method === 'warn') && !logStream?.writableEnded) writeLogPrinted(text, at, printed);
  });

  const idleStopEnabled = idleStopOptedIn();
  if (idleStopEnabled && resolve(socketPath) === resolve(idleStopSocketOf(dataDir))) {
    throw new StartRefusal(
      `The host doesn't start: --socket-path ${socketPath} is idle-stop.sock's path, which CONNECTOME_IDLE_STOP=1 keeps for connectome stop-if-idle. Nothing at the path was removed. Give --socket-path another path.`,
    );
  }

  // A previous instance that crashed without unlinking its socket would make
  // listen() fail with EADDRINUSE.
  if (existsSync(socketPath)) {
    try {
      unlinkSync(socketPath);
      log('removed stale socket');
    } catch (err) {
      log(`stale-socket cleanup failed: ${String(err)}`);
    }
  }

  try {
    writeFileSync(pidPath, String(process.pid));
  } catch (err) {
    log(`pid file write failed: ${String(err)}`);
  }

  let currentClient: Socket | null = null;
  let stalling: (() => void) | null = null;
  const superseded = new WeakSet<Socket>();
  const stoppedReadingMs = testing.stoppedReadingMs ?? STOPPED_READING_MS;
  // Framework events from before the first client connected, sent to it on
  // connect so a parent that attaches after the boot still hears it (the
  // restart notices a re-created tune-out epoch or an ended fork leave).
  // The FIRST 1,000 are kept — the boot is what they are for — and the
  // count past that is said. Null once a client has connected: a later
  // client sends `describe` for a snapshot.
  let bootEvents: Record<string, unknown>[] | null = [];
  let bootDropped = 0;
  const BOOT_EVENT_CAP = 1000;
  let subscription = new Set<string>(['*']);
  let textsReceived = 0;
  const textsProcessing = new Map<unknown, unknown>();
  const pushText = (message: Parameters<typeof app.framework.pushEvent>[0]): void => {
    textsProcessing.set(message, app.framework);
    try {
      app.framework.pushEvent(message);
    } catch (error) {
      textsProcessing.set(message, null);
      log(`text refused, kept in flight for the next framework a session switch installs, if one does: ${error instanceof Error ? error.message : String(error)}`);
    }
  };
  let hadAtLeastOneInference = false;
  let idleEmitted = false;
  let idleSince = 0;
  let turnWorkDoneSince = 0;
  let turnWorkDoneEmitted = true;
  let exitSince = 0;
  let idleStopQuietSince = 0;
  let idleStopSampledAt = 0;
  let idleStopClaimed = false;
  const extensionWork = app.extensionWork ?? newExtensionWork();
  let storeHeldLostWhileStopping = false;
  let commandsInFlight = 0;
  const unreadInbound = new WeakMap<Socket, () => string>();

  const FILTER_EXEMPT = new Set<string>([
    'snapshot',
    'lessons-snapshot',
    'workspace-mounts-snapshot',
    'workspace-tree-snapshot',
    'workspace-file-snapshot',
    'cancel-subagent-result',
    'panel-response',
    'update-response',
    'command-output',
    'command-done',
  ]);

  function emit(event: Record<string, unknown>): void {
    // A socket that has ended or errored takes no more writes. It stops being
    // current at its 'end' or 'close', but an error comes a tick before that.
    if (!currentClient || currentClient.destroyed || currentClient.writableEnded) return;
    const type = typeof event.type === 'string' ? event.type : '';
    if (!FILTER_EXEMPT.has(type) && !matchesSubscription(type, subscription)) return;
    try {
      if (!currentClient.write(JSON.stringify({ ...event, ts: Date.now() }) + '\n')) stalling?.();
    } catch (err) {
      log(`emit failed for type=${type}: ${String(err)}`);
    }
  }

  const treeReducer = new AgentTreeReducer();
  const seedTree = (): void => {
    try {
      treeReducer.seedFrameworkAgents(app.framework.getAllAgents().map(a => a.name));
    } catch (err) {
      log(`seed framework agents failed: ${String(err)}`);
    }
  };
  seedTree();
  const startedAt = Date.now();

  const primaryAgentName = app.agentName;
  const subagentModule = () => app.framework.getAllModules().find((m) => m.name === 'subagent') as
    | { getConcurrencyStatus(): { active: number; queued: number }; isSubagentAgent(name: string): boolean }
    | undefined;
  const subagentOf = (event: unknown): boolean => {
    const agentName = (event as { agentName?: unknown }).agentName;
    return typeof agentName === 'string' && subagentModule()?.isSubagentAgent(agentName) === true;
  };
  // The boot comes first: main() holds what create() replays and what
  // start() emitted before this sink existed (registry restore, work a stop
  // cut off, resumed tune-out epochs), so the tree sees the boot whole. No
  // client is connected yet and emit() would drop them, so until the first
  // client connects the events are kept for it instead.
  const forwardTrace = (trace: unknown): void => {
    const traceEvent = trace as TraceEvent;
    treeReducer.applyEvent(traceEvent);
    const event = traceEvent as unknown as Record<string, unknown>;
    if (bootEvents && !currentClient) {
      const lost = event.type === 'dendrite:early-traces-dropped' ? event.dropped : undefined;
      if (typeof lost === 'number') bootDropped += lost;
      else if (bootEvents.length < BOOT_EVENT_CAP) bootEvents.push(event);
      else bootDropped++;
      return;
    }
    emit(event);
  };
  // agent-framework traces inference:completed also when an end-turn tool
  // ends a stream after its tool round, traces inference:stream_resumed only
  // when it gives a live stream its tool results, marks a start `silent`
  // for a wake that must not surface prose (a silent heartbeat), and traces
  // an empty text token of its own to discard a refused attempt's text;
  // membrane's streams give no empty text chunk.
  let currentSpeech = '';
  let roundOpen = false;
  let silentStream = false;

  const idleTrace = (event: unknown): void => {
    const t = (event as { type?: string }).type;
    const agentName = (event as { agentName?: string }).agentName;

    if (t === 'process:completed') {
      textsProcessing.delete((event as { processEvent?: unknown }).processEvent);
    } else if (t === 'inference:started') {
      hadAtLeastOneInference = true;
      idleEmitted = false;
      idleSince = 0;
      idleStopQuietSince = 0;
      if (!subagentOf(event)) {
        turnWorkDoneEmitted = false;
        turnWorkDoneSince = 0;
      }
      exitSince = 0;
      if (agentName === primaryAgentName) {
        currentSpeech = '';
        silentStream = (event as { silent?: unknown }).silent === true;
        roundOpen = !silentStream;
      }
    } else if (t === 'inference:tokens' && agentName === primaryAgentName) {
      const { content, blockType } = event as { content?: string; blockType?: string };
      if (blockType === 'text') currentSpeech = content === '' ? '' : currentSpeech + (content ?? '');
    } else if (t === 'inference:stream_resumed' && agentName === primaryAgentName) {
      roundOpen = !silentStream;
    } else if (t === 'inference:tool_calls_yielded' && agentName === primaryAgentName) {
      currentSpeech = '';
      roundOpen = false;
    } else if (t === 'inference:completed' && agentName === primaryAgentName) {
      if (roundOpen) emit({ type: 'inference:speech', agentName, content: currentSpeech });
      currentSpeech = '';
      roundOpen = false;
    } else if (t === 'ops:alert' && idleStopClaimed && (event as { kind?: unknown }).kind === 'store-held-lost') {
      storeHeldLostWhileStopping = true;
    }
  };
  let traced = app.framework;
  let processing: ProcessingFollow | null = idleStopEnabled ? (app.bootTraces?.processing ?? followProcessing(traced)) : null;
  const forwarding = traceFollower(forwardTrace, { replay: true });
  const idling = traceFollower(idleTrace);
  // The hold stays subscribed to the boot framework, so its traces stop
  // here once a session switch replaces that framework. The idle follower
  // takes it too, so a turn the framework ran before this sink existed ends
  // in an idle: agent-framework 0.30.0 starts its event loop, and drops what
  // create() replays, in start() (src/framework.ts:5110-5127 at v0.30.0), so an
  // inference:started the hold carries is a turn of this process's own boot.
  const bootFramework = traced;
  if (app.bootTraces) {
    const { lost, lostStarts } = app.bootTraces.handOver((traceEvent) => {
      if (traced !== bootFramework) return;
      forwardTrace(traceEvent);
      idleTrace(traceEvent);
    });
    bootDropped += lost;
    for (const start of lostStarts) idleTrace(start);
  } else {
    forwarding.follow(traced);
    idling.follow(traced);
  }
  const followers = [forwarding, idling];
  let record: RecordFeed | null = null;
  // Asked as each framework comes: one that a session switch has stopped lists no modules.
  const listsFleet = (): boolean => idleStopEnabled && app.framework.getModule('fleet') !== null;
  let hasFleet = listsFleet();
  const followFramework = (): void => {
    if (app.framework === traced) return;
    traced = app.framework;
    hasFleet = listsFleet();
    idleStopQuietSince = 0;
    processing?.stop();
    processing = idleStopEnabled ? followProcessing(traced) : null;
    treeReducer.reset();
    seedTree();
    if (bootEvents) {
      bootEvents = [];
      bootDropped = 0;
    }
    for (const follower of followers) follower.follow(traced);
    record?.follow();
    const carried = [...textsProcessing].filter(([, framework]) => framework !== traced).map(([text]) => text);
    for (const text of carried) {
      textsProcessing.delete(text);
      pushText(text as Parameters<typeof app.framework.pushEvent>[0]);
    }
    if (carried.length > 0) log(`carried ${carried.length} text(s) the replaced framework hadn't finished to the new one`);
  };
  app.onFrameworkReplaced = () => {
    followFramework();
    void app.switchSettled?.then(() => record?.tellMove());
  };

  const droppedCommands = new WeakMap<Socket, number>();

  async function dispatchCommand(cmd: IncomingCommand, requester: Socket): Promise<void> {
    // Only the current client commands the child. A superseded client is
    // end()ed, but lines it wrote before it learned of that still arrive, and
    // so do lines it writes afterwards on runtimes where end() only
    // half-closes the socket, as in Node (Bun 1.4.2). Its subscribe would
    // replace the current client's filter, and its text would reach the
    // agent. So whatever the child reads from it after the takeover is
    // dropped: the first command logged, the rest counted at its disconnect.
    // The rule applies when a line is read: a command admitted while its
    // client was current finishes, and reply() below drops its answers.
    if (requester !== currentClient) {
      const dropped = (droppedCommands.get(requester) ?? 0) + 1;
      droppedCommands.set(requester, dropped);
      if (dropped === 1) log(`command dropped: ${String(cmd.type).slice(0, 80)}; its client was superseded`);
      return;
    }
    const reply = (event: Record<string, unknown>): void => {
      if (currentClient !== requester || requester.destroyed || requester.writableEnded) {
        log(`reply dropped: ${String(event.type)}, requester superseded/closed`);
        return;
      }
      emit(event);
    };
    if (idleStopClaimed && !ADMITTED_WHILE_IDLE_STOPPING.has(cmd.type)) {
      log(`command refused: ${String(cmd.type).slice(0, 80)}; the host is stopping for stop-if-idle`);
      if (cmd.type === 'command' && typeof cmd.corrId === 'string') {
        reply({ type: 'command-done', corrId: cmd.corrId, error: 'the host is stopping', refused: true });
      }
      return;
    }
    switch (cmd.type) {
      case 'subscribe': {
        if (!Array.isArray(cmd.events)) {
          log('subscribe rejected: events must be array');
          return;
        }
        subscription = new Set(cmd.events);
        log(`subscription set: ${[...subscription].join(', ') || '(none)'}`);
        return;
      }
      case 'text': {
        if (typeof cmd.content !== 'string') {
          log('text rejected: content must be string');
          return;
        }
        textsReceived += 1;
        hadAtLeastOneInference = true;
        idleEmitted = false;
        idleSince = 0;
        turnWorkDoneEmitted = false;
        turnWorkDoneSince = 0;
        exitSince = 0;
        pushText({
          type: 'external-message',
          source: cmd.from === 'console' ? 'cli' : 'headless',
          content: cmd.content,
          metadata: typeof cmd.corrId === 'string' ? { sentAs: cmd.corrId } : {},
          triggerInference: true,
        });
        return;
      }
      case 'command': {
        if (typeof cmd.command !== 'string') {
          log('command rejected: command must be string');
          if (typeof cmd.corrId === 'string') reply({ type: 'command-done', corrId: cmd.corrId, error: 'command must be a string' });
          return;
        }
        const corrId = typeof cmd.corrId === 'string' ? cmd.corrId : undefined;
        const output = (text: string, style: string | null | undefined): void =>
          reply({ type: 'command-output', text, style: style ?? null, ...(corrId === undefined ? {} : { corrId }) });
        let quit = false;
        let failed: string | undefined;
        let refused = false;
        try {
          const { handleCommand } = await import('./commands.js');
          // A fleet parent's fleet--command says so; any other comes from a
          // client of this socket. The operator log names which.
          const result = handleCommand(cmd.command, app, {
            requester: { via: cmd.from === 'fleet' ? 'fleet' : 'headless' },
            typed: typeof cmd.typed === 'string' ? cmd.typed : undefined,
          });
          for (const line of result.lines) output(line.text, line.style);
          refused = result.refused === true;
          if (result.asyncWork) {
            const followUp = await result.asyncWork;
            for (const line of followUp.lines) output(line.text, line.style);
            refused = followUp.refused === true;
          }
          if (result.switchToSessionId) {
            const switched = await app.switchSession(result.switchToSessionId).catch((error: unknown) => {
              // No command-done tells a client that gave no corrId, and its next text may go to the earlier session.
              if (corrId === undefined) output(`Session switch failed: ${error instanceof Error ? error.message : String(error)}`, 'system');
              throw error;
            });
            output(switched ? 'Session switched.' : switchLeftForStop(app.sessionManager.getActiveSession()), 'system');
          }
          quit = result.quit === true;
        } catch (error) {
          failed = error instanceof Error ? error.message : String(error);
          throw error;
        } finally {
          record?.tellMove();
          if (corrId !== undefined) {
            reply({ type: 'command-done', corrId, ...(failed === undefined ? {} : { error: failed }), ...(refused ? { refused: true } : {}) });
          }
        }
        if (quit) {
          await gracefulShutdown('command:/quit');
        }
        return;
      }
      case 'shutdown': {
        await gracefulShutdown(cmd.graceful === false ? 'shutdown:immediate' : 'shutdown:graceful');
        return;
      }
      case 'describe': {
        const snap = treeReducer.getSnapshot();
        reply({
          type: 'snapshot',
          corrId: cmd.corrId,
          asOfTs: snap.asOfTs,
          child: {
            name: app.recipe.name,
            pid: process.pid,
            recipe: app.recipe.name,
            startedAt,
          },
          tree: {
            nodes: snap.nodes as unknown as Array<Record<string, unknown>>,
            callIdIndex: snap.callIdIndex,
          },
        });
        return;
      }
      case 'request-lessons': {
        const mod = app.framework.getAllModules().find((m) => m.name === 'lessons') as
          | { getLessons(): Array<{ id: string; content: string; confidence: number; tags: string[]; deprecated: boolean; deprecationReason?: string; created?: number; updated?: number }> }
          | undefined;
        if (!mod) {
          reply({ type: 'lessons-snapshot', corrId: cmd.corrId, loaded: false, lessons: [] });
          return;
        }
        const lessons = mod.getLessons().map(l => ({
          id: l.id,
          content: l.content,
          confidence: l.confidence,
          tags: l.tags,
          deprecated: l.deprecated,
          ...(l.deprecationReason ? { deprecationReason: l.deprecationReason } : {}),
          ...(typeof l.created === 'number' ? { created: l.created } : {}),
          ...(typeof l.updated === 'number' ? { updated: l.updated } : {}),
        }));
        reply({ type: 'lessons-snapshot', corrId: cmd.corrId, loaded: true, lessons });
        return;
      }
      case 'request-workspace-mounts': {
        const mod = app.framework.getAllModules().find((m) => m.name === 'workspace') as
          | { handleToolCall(call: { name: string; input: unknown; id?: string }): Promise<{ success: boolean; data?: unknown; error?: string }> }
          | undefined;
        if (!mod) {
          reply({ type: 'workspace-mounts-snapshot', corrId: cmd.corrId, loaded: false, mounts: [] });
          return;
        }
        try {
          const result = await mod.handleToolCall({ name: 'ls', input: {}, id: `headless-ls-${Date.now()}` });
          const data = (result.data ?? {}) as { mounts?: Array<{ name: string; path: string; mode: string }> };
          reply({ type: 'workspace-mounts-snapshot', corrId: cmd.corrId, loaded: true, mounts: data.mounts ?? [] });
        } catch {
          reply({ type: 'workspace-mounts-snapshot', corrId: cmd.corrId, loaded: true, mounts: [] });
        }
        return;
      }
      case 'request-workspace-tree': {
        const mod = app.framework.getAllModules().find((m) => m.name === 'workspace') as
          | { handleToolCall(call: { name: string; input: unknown; id?: string }): Promise<{ success: boolean; data?: unknown; error?: string }> }
          | undefined;
        if (!mod) {
          reply({ type: 'workspace-tree-snapshot', corrId: cmd.corrId, mount: cmd.mount, entries: [] });
          return;
        }
        try {
          const result = await mod.handleToolCall({
            name: 'ls', input: { path: cmd.mount, recursive: true }, id: `headless-tree-${Date.now()}`,
          });
          const data = (result.data ?? {}) as { entries?: Array<{ path: string; size: number }> };
          reply({ type: 'workspace-tree-snapshot', corrId: cmd.corrId, mount: cmd.mount, entries: data.entries ?? [] });
        } catch {
          reply({ type: 'workspace-tree-snapshot', corrId: cmd.corrId, mount: cmd.mount, entries: [] });
        }
        return;
      }
      case 'request-workspace-file': {
        const mod = app.framework.getAllModules().find((m) => m.name === 'workspace') as
          | { handleToolCall(call: { name: string; input: unknown; id?: string }): Promise<{ success: boolean; data?: unknown; structured?: unknown; error?: string }> }
          | undefined;
        if (!mod) {
          reply({ type: 'workspace-file-snapshot', corrId: cmd.corrId, path: cmd.path, totalLines: 0, fromLine: 1, toLine: 0, content: '', truncated: false, error: 'workspace module not loaded' });
          return;
        }
        const LIMIT = 5000;
        if (namesOutsideMounts(cmd.path)) {
          reply({ type: 'workspace-file-snapshot', corrId: cmd.corrId, path: cmd.path, totalLines: 0, fromLine: 1, toLine: 0, content: '', truncated: false, error: VIEWER_SHOWS_MOUNTS });
          return;
        }
        try {
          const result = await mod.handleToolCall({
            name: 'read', input: { path: cmd.path, limit: LIMIT }, id: `headless-read-${Date.now()}`,
          });
          if (!result.success) {
            reply({ type: 'workspace-file-snapshot', corrId: cmd.corrId, path: cmd.path, totalLines: 0, fromLine: 1, toLine: 0, content: '', truncated: false, error: result.error ?? 'read failed' });
            return;
          }
          const data = workspaceReadFields(result);
          const totalLines = data.totalLines ?? 0;
          const toLine = data.toLine ?? totalLines;
          reply({
            type: 'workspace-file-snapshot',
            corrId: cmd.corrId,
            path: data.path ?? cmd.path,
            totalLines,
            fromLine: data.fromLine ?? 1,
            toLine,
            content: data.content ?? '',
            truncated: toLine < totalLines,
          });
        } catch (err) {
          reply({ type: 'workspace-file-snapshot', corrId: cmd.corrId, path: cmd.path, totalLines: 0, fromLine: 1, toLine: 0, content: '', truncated: false, error: err instanceof Error ? err.message : String(err) });
        }
        return;
      }
      case 'panel-request': {
        const op = typeof cmd.op === 'string' ? cmd.op : '';
        const changes = PANEL_OPS_THAT_CHANGE_THE_SESSION.has(op);
        const refused = changes ? refusedWhileSwitching(app, op) ?? refusedWhileSwitchQuiesced(app, op) : null;
        if (refused) {
          reply({ type: 'panel-response', corrId: cmd.corrId, op, ok: false, error: refused, status: 409 });
          return;
        }
        const running = import('./web/panel-data.js').then(({ runPanelOp }) => runPanelOp(app, op, cmd.params ?? {}));
        const result = await (changes ? trackOperatorWork(app, op, running) : running);
        reply({ type: 'panel-response', corrId: cmd.corrId, op, ...result });
        return;
      }
      case 'update-request': {
        const asked = (cmd.request as { op?: unknown } | null)?.op;
        const refused = asked === 'quiesce' ? refusedWhileSwitching(app, "the release switch's quiesce") : null;
        if (refused) {
          reply({ type: 'update-response', corrId: cmd.corrId, ok: false, error: refused });
          return;
        }
        const answering = import('./update/quiesce.js').then(({ answerSwitchRequest }) => answerSwitchRequest(app.framework, cmd.request));
        try {
          const data = await (asked === 'quiesce' ? trackOperatorWork(app, "the release switch's quiesce", answering) : answering);
          const turnWork = data.drained === true && turnWorkInFlight() ? ['turn work'] : [];
          const inFlight = asked === 'quiesce' ? [...turnWork, ...workBesideTurns(), ...extensionWorkForSwitch(cmd.request)] : [];
          reply({ type: 'update-response', corrId: cmd.corrId, ok: true, data: inFlight.length > 0 ? { ...data, inFlight } : data });
        } catch (error) {
          reply({ type: 'update-response', corrId: cmd.corrId, ok: false, error: error instanceof Error ? error.message : String(error) });
        }
        return;
      }
      case 'cancel-subagent': {
        const mod = app.framework.getAllModules().find((m) => m.name === 'subagent') as
          | { cancelSubagent(name: string): boolean }
          | undefined;
        if (!mod) {
          reply({
            type: 'cancel-subagent-result',
            corrId: cmd.corrId,
            name: cmd.name,
            cancelled: false,
            reason: 'subagent module not loaded',
          });
          return;
        }
        const ok = mod.cancelSubagent(cmd.name);
        reply({
          type: 'cancel-subagent-result',
          corrId: cmd.corrId,
          name: cmd.name,
          cancelled: ok,
          ...(ok ? {} : { reason: 'subagent not running' }),
        });
        return;
      }
      default: {
        const t = (cmd as { type?: unknown }).type;
        log(`unknown command type: ${String(t).slice(0, 80)}`);
      }
    }
  }

  // An agent's status reads idle while its turn assembles and while it waits
  // to retry (agent-framework 0.30.0), so turn work also reads what the
  // framework counts as alive.
  const turnWorkInFlight = (): boolean => {
    const subagents = subagentModule();
    const own = (name: string) => !subagents?.isSubagentAgent(name);
    if (app.framework.getAllAgents().some((a) => own(a.name) && a.state.status !== 'idle')) return true;
    const host = app.framework.getHostModeStatus();
    return textsProcessing.size > 0 || host.activeTurnAgents.some(own) || host.parkedAdmissions > 0 ||
      host.gatedRequests > 0 || app.framework.getQueueDepth() > 0;
  };
  const workBesideTurns = (): string[] => {
    const subagents = subagentModule()?.getConcurrencyStatus();
    return [
      ...(app.switching ? ['a session switch'] : []),
      ...(operatorWorkRunning(app) ? ['an operator\'s work'] : []),
      ...(app.credentials?.actionInFlight() === true ? ['a credential action'] : []),
      ...(subagents && (subagents.active > 0 || subagents.queued > 0) ? ['subagent runs'] : []),
    ];
  };
  const quietButScripts = (): boolean =>
    !turnWorkInFlight() && workBesideTurns().length === 0 && app.framework.getHostModeStatus().drained;
  const nothingInFlight = (): boolean =>
    quietButScripts() && app.framework.getHostModeStatus().backgroundScripts === 0;

  const extensionWaitLogMs = testing.extensionWaitLogMs ?? EXTENSION_WAIT_LOG_MS;
  const extensionWaitRepeatMs = testing.extensionWaitRepeatMs ?? EXTENSION_WAIT_REPEAT_MS;
  const followExtensions = () => {
    const holds = new ExtensionHolds(extensionWork);
    let logged = { request: '', names: '', at: 0 };
    const look = (request: string, what: string, waits: (names: string) => string): ExtensionHold[] => {
      const { atWork, unreadable, holds: held } = holds.look(request);
      for (const { extensionName, why } of unreadable) {
        if (holds.firstUnreadable(extensionName)) log(`${what} doesn't wait for a count that can't be read: ${why}`);
      }
      if (atWork.length === 0) return [];
      const working = held.filter(({ extension }) => atWork.includes(extension));
      const names = holdNames(working);
      const now = performance.now();
      if (request !== logged.request || now - logged.at >= (names !== logged.names ? extensionWaitLogMs : extensionWaitRepeatMs)) {
        logged = { request, names, at: now };
        log(waits(names));
      }
      return working;
    };
    return { look, heldBy: (request: string) => holds.look(request).holds };
  };
  const exitExtensions = followExtensions();
  const switchExtensions = followExtensions();
  const exitRequest = (): { request: string; what: string; past: string } => {
    const past = (ways: string) => `${ways} doesn't wait for it, and cuts it off`;
    const stop = 'an ordinary stop of the host';
    const restart = selfRestart.armedRequest();
    if (restart !== null) {
      return { request: `restart ${restart.requestedAt}`, what: 'the armed restart', past: `lifecycle--restart with cancel: true disarms it; ${past(stop)}` };
    }
    const update = hostUpdate.armedSwitch();
    return update !== null
      ? { request: `update ${update.since}`, what: `[update] the armed restart onto ${update.to}`, past: `${TOOL_CANCEL} disarms it; ${past(`${stop} or a person's own Restart`)}` }
      : { request: 'exit-when-idle', what: '--exit-when-idle', past: past(stop) };
  };
  const extensionsHoldExit = (): boolean => {
    const { request, what, past } = exitRequest();
    return exitExtensions.look(request, what, (names) => `${what} waits for work reported by ${names}, with no time limit: ${past}`).length > 0;
  };
  const heldByExtensions = (): ExtensionHold[] => exitExtensions.heldBy(exitRequest().request);
  selfRestart.attachHolds(heldByExtensions);
  const extensionWorkForSwitch = (request: unknown): string[] => {
    const { to, since } = request as { to: string; since?: unknown };
    const what = `[update] the switch to ${to} that this host's parent asks about`;
    const armed = typeof since === 'string' ? `${what} ${since}` : what;
    return switchExtensions.look(armed, what, (names) => `${what} hears of work reported by ${names}`)
      .map((hold) => `work reported by ${holdNames([hold])}`);
  };

  const server: Server = createServer((socket) => {
    if (currentClient) {
      log('new client connecting; closing previous client');
      superseded.add(currentClient);
      try { currentClient.end(); } catch { }
    }
    currentClient = socket;
    stalling = watchForStall(socket, stoppedReadingMs, (unsent) => {
      log(`${superseded.has(socket) ? 'superseded client' : 'client'} hadn't taken what was queued for it within ${stoppedReadingMs / 1000} s; closed with ${unsent} bytes unsent`);
      socket.destroy();
    });
    log('client connected');

    subscription = new Set<string>(['*']);
    textsReceived = 0;

    socket.setEncoding('utf8');
    let buffer = '';
    unreadInbound.set(socket, () => buffer);
    socket.on('data', (chunk: string) => {
      buffer += chunk;
      let nlIdx: number;
      while ((nlIdx = buffer.indexOf('\n')) >= 0) {
        const line = buffer.slice(0, nlIdx).trim();
        buffer = buffer.slice(nlIdx + 1);
        if (!line) continue;
        let parsed: IncomingCommand;
        try {
          parsed = JSON.parse(line) as IncomingCommand;
        } catch (err) {
          log(`malformed JSON line dropped (${(err as Error).message}): ${line.slice(0, 200)}`);
          continue;
        }
        commandsInFlight += 1;
        if (!READS_THAT_LEAVE_THE_HOST_QUIET.has(parsed?.type)) idleStopQuietSince = 0;
        dispatchCommand(parsed, socket).catch((err: unknown) => {
          log(`dispatchCommand threw: ${String(err)}`);
        }).finally(() => {
          commandsInFlight -= 1;
        });
      }
    });

    // A client is gone at its 'end' (a clean end) or its 'close', whichever
    // comes first. 'close' follows an end and an error alike, and is the
    // only sign of a reset where a reset socket gets no 'end', as in Node
    // (Bun 1.4.2; Bun 1.3.14 gives it an 'end'): a parent that died with
    // events still unread.
    let gone = false;
    const release = (): void => {
      if (gone) return;
      gone = true;
      if (currentClient === socket) {
        currentClient = null;
        log('client disconnected; child stays up');
        return;
      }
      const dropped = droppedCommands.get(socket) ?? 0;
      log(`superseded client disconnected${dropped > 0 ? `; ${dropped} command(s) it sent after the takeover were dropped` : ''}`);
    };
    socket.on('end', release);
    socket.on('close', release);

    socket.on('error', (err) => {
      log(`client socket error: ${String(err)}`);
    });

    // Send ready event as soon as the socket is live.  The framework was
    // already started before runHeadless was invoked, so 'ready' here means
    // the IPC channel is open and the framework is accepting events.
    const turnWork = turnWorkInFlight();
    if (turnWork) {
      turnWorkDoneEmitted = false;
      turnWorkDoneSince = 0;
      idleSince = 0;
      exitSince = 0;
    }
    if (hadAtLeastOneInference && idleEmitted &&
      !(app.framework.getAllAgents().every((a) => a.state.status === 'idle') && quietButScripts())) {
      // Work in flight that started no turn: the quiet after it is a new idle.
      idleEmitted = false;
      idleSince = 0;
    }
    emit({
      type: 'lifecycle',
      phase: 'ready',
      pid: process.pid,
      dataDir,
      recipe: app.recipe.name,
      idle: hadAtLeastOneInference && idleEmitted,
      turnWork,
      agent: primaryAgentName,
    });

    // The first client then hears the boot it missed, oldest first and each
    // marked `replay: true`, before anything live; the default subscription
    // lets all of it through, since the parent's `subscribe` can't have
    // arrived yet. If the boot outran the caps, the replay ends by saying
    // how much was cut.
    if (bootEvents) {
      const replay = bootEvents;
      bootEvents = null;
      for (const event of replay) emit({ ...event, replay: true });
      if (bootDropped > 0) emit({ type: 'lifecycle', phase: 'replay-truncated', dropped: bootDropped, kept: replay.length });
    }
  });

  server.on('error', (err) => {
    log(`server error: ${String(err)}`);
  });

  // connectome quarantine's own socket, asked to listen before ipc.sock: its connections never become currentClient.
  // A --socket-path naming its path keeps it for ipc.sock, as before there was one.
  const quarantinePath = quarantineSocketOf(dataDir);
  const closeQuarantineSocket = resolve(quarantinePath) === resolve(socketPath)
    ? (log(`quarantine socket not opened: --socket-path ${socketPath} is its path, and ipc.sock keeps it`), () => {})
    : serveQuarantineRequests(app, quarantinePath, { pid: process.pid, recipe: app.recipe.name }, log, stoppedReadingMs);

  const closeHostSockets = (): void => {
    try { server.close(); } catch (err) { log(`server.close() failed: ${String(err)}`); }
    closeQuarantineSocket();
    try { if (existsSync(socketPath)) unlinkSync(socketPath); } catch (err) { log(`socket unlink failed: ${String(err)}`); }
    try { if (existsSync(pidPath)) unlinkSync(pidPath); } catch (err) { log(`pid unlink failed: ${String(err)}`); }
  };

  const extensionsUnreported = (): string[] => extensionsWithoutReport(Object.keys(app.recipe.extensions ?? {}), extensionWork);

  const idleStopUnsupported = (): IdleStopRefusal | null => {
    if (opts.exitWhenIdle) return 'exit-when-idle';
    if (hasFleet) return 'fleet';
    if (app.recipe.conversations !== undefined) return 'conversations';
    if (noticeHomeFailedInThisProcess()) return 'notices-home-failed';
    if (!app.switching && extensionsUnreported().length > 0) return 'extensions';
    return null;
  };

  const idleStopBlocker = (): IdleStopNotNow | null => {
    const busy = (reason: IdleStopBusy): IdleStopNotNow => ({ result: 'busy', reason });
    if (selfRestart.isArmed()) return busy('restart-armed');
    if (hostUpdate.installOrSwitchUnderWayOrArmed()) return busy('update');
    if (releasesSettled(app) !== null) return busy('quarantine-release');
    if (commandsInFlight > 0) return busy('command');
    if (currentClient !== null && (unreadInbound.get(currentClient)?.() ?? '').trim() !== '') return busy('command');
    if (app.switching) return busy('switch');
    if (operatorWorkRunning(app)) return busy('operator');
    if (app.credentials?.actionInFlight() === true) return busy('credential');
    const subagents = subagentModule()?.getConcurrencyStatus();
    if (subagents && (subagents.active > 0 || subagents.queued > 0)) return busy('subagent');
    const agents = app.framework.getAllAgents();
    if (!agents.some((agent) => agent.name === primaryAgentName)) return { result: 'refused', reason: 'no-resident' };
    if (agents.some((agent) => agent.state.status !== 'idle')) return busy('turn');
    if (textsProcessing.size > 0) return busy('text');
    const unfinished = processing?.blocker() ?? null;
    if (unfinished !== null) return busy(unfinished);
    const notices = app.framework.getModule('notices');
    if (notices instanceof NoticesModule && (notices.postsUnderWay() > 0 || (notices.homeState()?.queued ?? 0) > 0)) return busy('notices');
    const ttsRelay = app.framework.getModule('tts-relay');
    if (ttsRelay instanceof TtsRelayModule && ttsRelay.interruptionsUnderWay() > 0) return busy('tts-relay');
    const webUi = app.framework.getModule('webui') as WebUiModule | null;
    if (webUi !== null && webUi.clientWorkUnderWay() > 0) return busy('web-ui');
    const extension = extensionAtWork(extensionWork);
    if (extension !== null) {
      log(`stop-if-idle: extension "${extension}" reports work under way`);
      return busy('extension');
    }
    const inFramework = frameworkIdleStopBlocker(app.framework as unknown as IdleStopFramework);
    if (inFramework !== null) return busy(inFramework);
    const now = performance.now();
    if (idleStopQuietSince === 0 || now - idleStopQuietSince < IDLE_STOP_QUIET_MS || now - idleStopSampledAt > IDLE_STOP_SAMPLE_GAP_MS ||
      (webUi !== null && now - webUi.clientAskedAt() < IDLE_STOP_QUIET_MS)) {
      return busy('not-yet-quiet');
    }
    return null;
  };

  const idleStopQuietNow = (): boolean => {
    try {
      const agents = app.framework.getAllAgents();
      return agents.some((agent) => agent.name === primaryAgentName) && agents.every((agent) => agent.state.status === 'idle') &&
        nothingInFlight() && idleStopUnsupported() === null && extensionAtWork(extensionWork) === null;
    } catch {
      return false;
    }
  };

  let idleStopServer: IdleStopServer | null = null;
  const sessionNow = (): string | null => {
    try {
      return app.sessionManager?.getActiveSession()?.id ?? null;
    } catch {
      return null;
    }
  };

  const finishIdleStop = async (framework: AppContext['framework'], stopping: Promise<void>, session: string | null): Promise<void> => {
    log('shutdown: stop-if-idle');
    emit({ type: 'lifecycle', phase: 'exiting', reason: 'stop-if-idle' });
    let failure: IdleStopFailure | null = null;
    // An idle stop is a clean one: the watcher is told, while the framework stops.
    const told = stopBeacon();
    try {
      await stopping;
    } catch (err) {
      failure = 'framework-stop';
      log(`framework.stop() failed: ${String(err)}`);
    }
    if (failure === null) {
      let closed = false;
      try { closed = framework.getStore().isClosed(); } catch (err) { log(`the store's state couldn't be read: ${String(err)}`); }
      if (!closed) {
        failure = 'store-open';
        log('framework.stop() returned with its store still open');
      }
    }
    if (failure === null && storeHeldLostWhileStopping) {
      failure = 'store-held-lost';
      log('writes held in memory were lost while the framework stopped');
    }
    const exitCode = failure === null ? 0 : 1;
    await told;
    closeHostSockets();
    selfRestart.recordExit('stop-if-idle', exitCode);
    await endHeadlessLog();
    const identity = { pid: process.pid, boot: selfRestart.bootId, session };
    await idleStopServer?.finish(failure === null ? { result: 'closed', ...identity } : { result: 'failed', reason: failure, ...identity });
    idleStopServer?.close();
    process.exit(exitCode);
  };

  const decideIdleStop = (): IdleStopDecision => {
    if (app.stopping) return { result: 'refused', reason: 'stopping' };
    if (!idleStopQuietNow()) idleStopQuietSince = 0;
    let notNow: IdleStopNotNow | null;
    try {
      const unsupported = idleStopUnsupported();
      if (unsupported === 'extensions') {
        log(`stop-if-idle: the host can't tell whether ${extensionsUnreported().map((name) => `extension "${name}"`).join(', ')} is busy: no api.reportWork`);
      }
      notNow = unsupported !== null ? { result: 'refused', reason: unsupported } : idleStopBlocker();
    } catch (err) {
      log(`stop-if-idle: the host's state couldn't be read, so nothing was stopped: ${String(err)}`);
      return { result: 'refused', reason: 'unreadable' };
    }
    if (notNow !== null) return notNow;
    app.stopping = true;
    idleStopClaimed = true;
    extensionWork.stopClaimed = true;
    const framework = app.framework;
    const session = sessionNow();
    let stopping: Promise<void>;
    try {
      const notices = framework.getModule('notices');
      if (notices instanceof NoticesModule) void notices.drainHome();
      (framework.getModule('webui') as WebUiModule | null)?.refuseFromNowOn();
      stopping = framework.stop();
    } catch (err) {
      stopping = Promise.reject(err);
    }
    void finishIdleStop(framework, stopping, session).catch((err: unknown) => {
      log(`stop-if-idle's teardown failed: ${String(err)}`);
      process.exit(1);
    });
    return 'claimed';
  };

  if (idleStopEnabled) {
    const idleStopPath = idleStopSocketOf(dataDir);
    const owner = (() => {
      try {
        const found = statSync(dataDir);
        if (!found.isDirectory()) return `${dataDir} isn't a directory`;
        if (found.uid !== process.getuid?.()) return `${dataDir} isn't owned by this host's user`;
        if ((found.mode & 0o022) !== 0) return `${dataDir} can be written by its group or others`;
        return null;
      } catch (err) {
        return `${dataDir} couldn't be read: ${String(err)}`;
      }
    })();
    if (owner !== null) {
      log(`idle-stop socket not opened: ${owner}`);
    } else {
      idleStopServer = serveIdleStopRequests(idleStopPath, decideIdleStop, log, { readLimitMs: testing.idleStopReadLimitMs });
    }
  }

  if (typeof app.framework.getAllAgents()[0]?.getContextManager?.()?.onMessage === 'function') {
    record = (await import('./web/record-feed.js')).recordFeed(app, (event) => emit({ ...event }), log);
    record.follow();
  }

  await new Promise<void>((resolveListen, rejectListen) => {
    server.listen(socketPath, () => {
      log(`socket listening at ${socketPath}`);
      resolveListen();
    });
    server.once('error', rejectListen);
  });

  async function gracefulShutdown(reason: string, cleanExitCode = 0): Promise<void> {
    if (app.stopping) return;
    // The host is stopping: a session switch under way goes no further, and
    // a bare /newtopic writing its summary stores nothing.
    app.stopping = true;
    const switchUnderWay = app.switching ? app.switchSettled : undefined;
    log(`shutdown: ${reason}`);
    emit({ type: 'lifecycle', phase: 'exiting', reason });

    await new Promise((r) => setTimeout(r, EXITING_FLUSH_MS));

    let exitCode = cleanExitCode;
    if (switchUnderWay) {
      if (app.switching) log('waiting for the session switch under way to settle, so what it made can be stopped');
      if ((await switchUnderWay).madeStopFailed) exitCode = 1;
    }
    if (releasesSettled(app)) {
      // Bounded: a release stuck on the compression-state lock mustn't keep the stop from ever stopping the framework.
      const releaseStopWaitMs = testing.releaseStopWaitMs ?? RELEASE_STOP_WAIT_MS;
      log('waiting for the quarantine release under way to answer, so the stop doesn\'t cut it off');
      if (await releasesSettledWithin(app, releaseStopWaitMs) === 'timed-out') {
        exitCode = 1;
        log(`quarantine release failed to answer within ${releaseStopWaitMs / 1000} s of the stop; ` +
          'stopping anyway, so whether it cleared that generation is unknown');
      }
    }
    const told = stopBeacon();
    try { await stopFramework(app.framework); } catch (err) {
      exitCode = 1;
      log(`framework.stop() failed: ${String(err)}`);
    }
    await told;
    closeHostSockets();
    idleStopServer?.close();
    selfRestart.recordExit(reason, exitCode);

    void endHeadlessLog().then(() => process.exit(exitCode));
  }

  process.on('SIGTERM', () => { void gracefulShutdown('SIGTERM'); });
  process.on('SIGINT', () => { void gracefulShutdown('SIGINT'); });
  hostUpdate.attachStop({
    supervised: true,
    stop: (reason, farewell, armed) => {
      log(farewell);
      if (armed) extensionWork.stopClaimed = true;
      void gracefulShutdown(reason, RESTART_EXIT_CODE);
    },
    stopping: () => app.stopping === true,
    heldBy: heldByExtensions,
  });

  // `lifecycle:idle` fires once quiet follows an inference:started or a text, so the
  // parent can implement fleet--await (block until child finished its task).
  // Quiet is every agent reading idle with nothing in flight but a background
  // script left running, since a script that ends cleanly wakes no one
  // (agent-framework 0.28.0). --exit-when-idle, and an armed self-restart,
  // which exits 75 instead, also wait for scripts: they shut down once
  // nothing at all has been in flight for the same 500 ms.
  {
    const IDLE_CONFIRM_MS = 500;
    let lastTryLogged = '';
    const logTry = (since: string, text: string) => {
      if (`${since} ${text}` !== lastTryLogged) log(`[update] ${text}`);
      lastTryLogged = `${since} ${text}`;
    };
    let windowArmed = false;

    const idlePoll = setInterval(() => {
      if (app.stopping) { clearInterval(idlePoll); return; }
      if (idleStopServer?.listening() === true) {
        const sampledAt = performance.now();
        const gap = idleStopSampledAt !== 0 && sampledAt - idleStopSampledAt > IDLE_STOP_SAMPLE_GAP_MS;
        idleStopSampledAt = sampledAt;
        if (gap || !idleStopQuietNow()) idleStopQuietSince = 0;
        else if (idleStopQuietSince === 0) idleStopQuietSince = sampledAt;
      }
      const agents = app.framework.getAllAgents();
      const allIdle = agents.every((a) => a.state.status === 'idle');
      const restartArmed = selfRestart.isArmed();
      const updateArmed = hostUpdate.armedSwitch() !== null;
      const armed = restartArmed || updateArmed;
      if (armed) hadAtLeastOneInference = true;
      if (armed !== windowArmed) { windowArmed = armed; idleSince = 0; exitSince = 0; }
      const turnWork = turnWorkInFlight();
      const quiet = !turnWork && hadAtLeastOneInference && allIdle && quietButScripts();
      const exitQuiet = quiet && (armed || opts.exitWhenIdle) && nothingInFlight() && !extensionsHoldExit();
      // One reading of the clock, after what it times: idleSince is never earlier than turnWorkDoneSince, so an
      // idle due at this poll finds its turn-work-done due too, and comes after it. The monotonic clock: these
      // stamps are only compared with each other, and a wall-clock step back would otherwise hold the
      // confirmations, and the armed update's next try behind them, for the length of the step.
      const now = performance.now();
      if (turnWork) {
        turnWorkDoneSince = 0;
        turnWorkDoneEmitted = false;
      } else if (turnWorkDoneSince === 0) {
        turnWorkDoneSince = now;
      } else if (!turnWorkDoneEmitted && now - turnWorkDoneSince >= IDLE_CONFIRM_MS) {
        turnWorkDoneEmitted = true;
        emit({ type: 'lifecycle', phase: 'turn-work-done', texts: textsReceived });
      }
      if (!quiet) {
        idleSince = 0;
        exitSince = 0;
        return;
      }
      if (idleSince === 0) idleSince = now;
      if (!idleEmitted && now - idleSince >= IDLE_CONFIRM_MS) {
        idleEmitted = true;
        log('quiescent — emitting lifecycle:idle');
        emit({ type: 'lifecycle', phase: 'idle', texts: textsReceived });
      }
      if (!armed && !opts.exitWhenIdle) return;
      if (!exitQuiet) {
        exitSince = 0;
        return;
      }
      if (exitSince === 0) { exitSince = now; return; }
      if (now - exitSince < IDLE_CONFIRM_MS || !idleEmitted) return;
      if (restartArmed) {
        clearInterval(idlePoll);
        extensionWork.stopClaimed = true;
        void gracefulShutdown('self-restart', SELF_RESTART_EXIT_CODE);
        return;
      }
      if (updateArmed) {
        const since = hostUpdate.armedSwitch()?.since ?? '';
        if (hostUpdate.armedDue()) {
          const quietNow = () => app.framework.getAllAgents().every((a) => a.state.status === 'idle') && nothingInFlight() && !extensionsHoldExit() &&
            exitSince !== 0 && performance.now() - exitSince >= IDLE_CONFIRM_MS;
          void hostUpdate.runArmed(quietNow).then(
            (answer) => { if (!answer.done) logTry(since, answer.lines.join(' ')); },
            (err) => { logTry(since, `The armed update's try failed: ${String(err)}`); },
          );
        }
        return;
      }
      if (opts.exitWhenIdle) {
        clearInterval(idlePoll);
        extensionWork.stopClaimed = true;
        void gracefulShutdown('exit-when-idle');
      }
    }, 100);
  }

  await new Promise<void>(() => { });
}
