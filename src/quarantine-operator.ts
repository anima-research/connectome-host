/**
 * Inspect and release one keyed L1 compression-quarantine record on the
 * strategy an agent has loaded, through context-manager's own keyed
 * capability, as `connectome quarantine` asks it on the host's quarantine
 * socket (docs/fleet-protocol.md §1.1).
 *
 * The strategy stays the only writer. A release is context-manager's
 * compare-and-clear: it clears only the generation it is given, and only
 * while the load the binding names is the strategy's current one; otherwise it
 * answers `stale` or `not-held` and changes nothing. That binding names a
 * load, not an agent, so the host first checks that the strategy is the named
 * agent's alone and reads that agent's namespace. It keeps no selection or
 * receipt of its own, and never retries: a release that throws may have
 * written, and is answered `uncertain`; reading the key again says whether
 * that generation is still held.
 *
 * The socket is its own, beside ipc.sock: an operator's request never takes
 * over the interactive client, its subscription or the boot replay.
 */
import {
  isKeyedCompressionQuarantineStrategy, type CompressionQuarantineBinding, type CompressionQuarantineReleaseResult,
  type KeyedCompressionQuarantineStrategy,
} from '@animalabs/context-manager';
import { connect, createServer, type Server, type Socket } from 'node:net';
import { chmodSync, linkSync, lstatSync, mkdtempSync, rmSync, unlinkSync } from 'node:fs';
import { dirname, join } from 'node:path';
import type { AppContext } from './index.js';
import { refusedWhileSwitchQuiesced, refusedWhileSwitching, trackOperatorWork } from './session-switch.js';
import { STOPPED_READING_MS, watchForStall } from './client-stall.js';

export type QuarantineRequest =
  | { op: 'inspect'; agent: string; key?: string; limit?: number }
  | {
    op: 'release'; agent: string; key: string; expectedGeneration: string;
    expectedBinding: CompressionQuarantineBinding;
  };

/** context-manager's own answer, or the host's `refused`, `failed` or `uncertain`. */
export type QuarantineAnswer = Record<string, unknown> & { status: string };

type QuarantineApp = Pick<AppContext, 'framework' | 'stopping' | 'switching'>;

const inFlight = new WeakMap<object, Set<Promise<void>>>();

/** Resolves once every release under way on `app` has answered, or null when none is. The host's stop sets
 *  `stopping` first, which refuses any new release, and then waits on this before it stops the framework. */
export function releasesSettled(app: object): Promise<void> | null {
  const releasing = inFlight.get(app);
  return releasing && releasing.size > 0 ? Promise.all(releasing).then(() => {}) : null;
}

/** How long the host's stop waits for a release under way to answer before it stops the framework anyway. */
export const RELEASE_STOP_WAIT_MS = 10_000;

/** Waits up to `ms` for every release under way on `app` to answer: `settled` when they all did (or none was under
 *  way), `timed-out` when one hadn't by then. A release that outlasts it is left running; nothing cancels it. */
export async function releasesSettledWithin(app: object, ms: number): Promise<'settled' | 'timed-out'> {
  const releasing = releasesSettled(app);
  if (releasing === null) return 'settled';
  let timer: ReturnType<typeof setTimeout> | undefined;
  const deadline = new Promise<'timed-out'>((resolve) => { timer = setTimeout(() => resolve('timed-out'), ms); });
  try {
    return await Promise.race([releasing.then(() => 'settled' as const), deadline]);
  } finally {
    clearTimeout(timer);
  }
}

export async function answerQuarantineRequest(
  app: QuarantineApp, request: unknown, log: (line: string) => void = () => {},
): Promise<QuarantineAnswer> {
  const asked = typeof request === 'object' && request !== null ? request as Partial<Record<string, unknown>> : {};
  if (asked.op !== 'inspect' && asked.op !== 'release') {
    return { status: 'refused', reason: 'op must be inspect or release' };
  }
  if (typeof asked.agent !== 'string' || asked.agent === '') return { status: 'refused', reason: 'agent must be named' };
  const name = asked.agent;
  let strategy: Pick<KeyedCompressionQuarantineStrategy, 'inspectCompressionRefusalQuarantine' | 'releaseCompressionRefusalQuarantine'>;
  try {
    // The named agent only: never the recipe's agent in its place.
    const agent = app.framework.getAgent(name);
    if (agent === null) return { status: 'refused', reason: `no agent named ${JSON.stringify(name)} is loaded` };
    const manager = agent.getContextManager();
    const loaded = manager.getStrategy();
    if (!isKeyedCompressionQuarantineStrategy(loaded)) {
      return { status: 'refused', reason: `${name}'s strategy keeps no keyed compression quarantine` };
    }
    // context-manager's binding names a load, not an agent: a strategy another agent's manager also holds reads
    // whichever namespace initialized it last, so it can't be told to be this agent's.
    const namespace = app.framework.getAgentRecord(name)?.namespace;
    const shared = app.framework.getAllAgents().some((other) => other !== agent &&
      (other.getContextManager() === manager || other.getContextManager().getStrategy() === loaded));
    if (shared || typeof namespace !== 'string') {
      return {
        status: 'refused',
        reason: shared
          ? `${name}'s strategy is also another agent's, so whose quarantine it reads can't be told. Nothing was asked of it.`
          : `${name} has no namespace of its own, so whose quarantine its strategy reads can't be told. Nothing was asked of it.`,
      };
    }
    const elsewhere = (binding: unknown): string | null => {
      const read = (binding as { namespace?: unknown } | null)?.namespace;
      return typeof read === 'string' && read !== namespace
        ? `${name}'s strategy reads ${JSON.stringify(read)}, not ${name}'s namespace ${JSON.stringify(namespace)}. ` +
          (asked.op === 'inspect' ? 'Its records aren\'t shown.' : 'Nothing was released.')
        : null;
    };
    strategy = loaded;
    if (asked.op === 'inspect') {
      // context-manager checks the key and limit, and answers invalidSelection for either.
      const view = strategy.inspectCompressionRefusalQuarantine({
        ...(asked.key === undefined ? {} : { key: asked.key as string }),
        ...(asked.limit === undefined ? {} : { limit: asked.limit as number }),
      });
      const foreign = view.status === 'ok' ? elsewhere(view.binding) : null;
      return foreign === null ? view : { status: 'refused', reason: foreign };
    }
    // A binding whose namespace isn't a string is context-manager's to answer invalidSelection.
    const foreign = elsewhere(asked.expectedBinding);
    if (foreign !== null) return { status: 'refused', reason: foreign };
  } catch (error) {
    // A read writes nothing, so this is no uncertainty: still, its text stays in the log.
    log(`${name}'s quarantine ${asked.op} failed before any release: ${error instanceof Error ? error.message : String(error)}`);
    return { status: 'failed', reason: `${name}'s strategy couldn't be read; the host's log says why. Nothing was released.` };
  }
  const what = `${name}'s quarantine release`;
  const refused = app.stopping ? `${what} refused: the host is stopping. Nothing changed.`
    : refusedWhileSwitching(app, what) ?? refusedWhileSwitchQuiesced(app, what);
  if (refused !== null) return { status: 'refused', reason: refused };
  // Counted as an operator's work that changes the session, from before the strategy is called until it answers:
  // a session switch is held off, and a stop waits for it (releasesSettled).
  let start!: (release: Promise<CompressionQuarantineReleaseResult>) => void;
  const tracked = trackOperatorWork(app, `quarantine release ${name}`,
    new Promise<CompressionQuarantineReleaseResult>((resolve) => { start = resolve; }));
  const settled = tracked.then(() => {}, () => {});
  const releasing = inFlight.get(app) ?? new Set<Promise<void>>();
  inFlight.set(app, releasing);
  releasing.add(settled);
  void settled.then(() => releasing.delete(settled));
  try {
    // context-manager checks the key, generation and binding, and answers invalidSelection for any of them.
    start(strategy.releaseCompressionRefusalQuarantine({
      key: asked.key as string,
      expectedGeneration: asked.expectedGeneration as string,
      expectedBinding: asked.expectedBinding as CompressionQuarantineBinding,
    }));
  } catch (error) {
    start(Promise.reject(error));
  }
  try {
    return await tracked;
  } catch (error) {
    // Its text can name the store's paths: the host's log keeps it, the answer doesn't.
    log(`${what} failed after it may have written: ${error instanceof Error ? error.message : String(error)}`);
    return {
      status: 'uncertain',
      reason: 'the release failed after it may have written, so whether that generation is still held is unknown: ' +
        'reading its key again says. Nothing was retried.',
    };
  }
}

const MAX_LINE_BYTES = 65_536;

/**
 * Answers `quarantine-request`s on a socket of their own, so an operator's
 * connection is never the interactive client: it takes no client's place,
 * changes no subscription and hears none of the boot replay or live events.
 * Each connection hears `lifecycle: ready` and then only the answers to its
 * own requests. A line over 64 KiB closes its connection.
 *
 * Only its owner can connect: the socket is bound in a private directory
 * beside `socketPath`, made 0600 there, and hard-linked into place, which
 * never replaces what is at the path. A leftover socket nothing listens on is
 * unlinked; a live one, or anything that isn't a socket, is left as it is, and
 * the host runs without this socket and says why in the log. Shutdown unlinks
 * the path only while it is still the socket this host made. Nothing waits for
 * it to listen; what it returns closes it.
 */
export function serveQuarantineRequests(
  app: QuarantineApp, socketPath: string, ready: { pid: number; recipe: string },
  log: (line: string) => void, stoppedReadingMs = STOPPED_READING_MS,
): () => void {
  const sockets = new Set<Socket>();
  const server: Server = createServer((socket) => {
    sockets.add(socket);
    socket.on('close', () => sockets.delete(socket));
    socket.on('error', (error) => log(`quarantine socket error: ${String(error)}`));
    const stalled = watchForStall(socket, stoppedReadingMs, () => socket.destroy());
    const reply = (event: Record<string, unknown>): void => {
      if (socket.destroyed || socket.writableEnded) return;
      if (!socket.write(JSON.stringify({ ...event, ts: Date.now() }) + '\n')) stalled();
    };
    socket.setEncoding('utf8');
    let buffer = '';
    socket.on('data', (chunk: string) => {
      buffer += chunk;
      for (let index = buffer.indexOf('\n'); index >= 0; index = buffer.indexOf('\n')) {
        const raw = buffer.slice(0, index);
        buffer = buffer.slice(index + 1);
        if (Buffer.byteLength(raw) > MAX_LINE_BYTES) {
          log('quarantine socket: a line over 64 KiB closed its connection');
          socket.destroy();
          return;
        }
        const line = raw.trim();
        if (!line) continue;
        let cmd: { type?: unknown; request?: unknown; corrId?: unknown };
        try {
          cmd = JSON.parse(line) as typeof cmd;
        } catch {
          log('quarantine socket: malformed JSON line dropped');
          continue;
        }
        if (typeof cmd?.corrId !== 'string') {
          log('quarantine socket: a line without a corrId dropped');
          continue;
        }
        const corrId = cmd.corrId;
        if (cmd.type !== 'quarantine-request') {
          reply({ type: 'quarantine-response', corrId, status: 'refused', reason: 'this socket takes quarantine-request only' });
          continue;
        }
        void answerQuarantineRequest(app, cmd.request, log).then(
          (answer) => reply({ ...answer, type: 'quarantine-response', corrId }),
          (error: unknown) => {
            log(`quarantine request failed: ${String(error)}`);
            reply({ type: 'quarantine-response', corrId, status: 'uncertain', reason: 'the host failed while answering; nothing was retried' });
          },
        );
      }
      if (Buffer.byteLength(buffer) > MAX_LINE_BYTES) {
        log('quarantine socket: a line over 64 KiB closed its connection');
        socket.destroy();
      }
    });
    reply({ type: 'lifecycle', phase: 'ready', ...ready });
  });

  const unavailable = (why: string): void =>
    log(`quarantine socket unavailable, so connectome quarantine can't reach this host (ipc.sock is unchanged): ${why}`);
  let closed = false;
  // The socket this host linked at socketPath, while it is the one there.
  let owned: { dev: bigint; ino: bigint } | null = null;
  let privateDir: string | null = null;
  const dropPrivateDir = (): void => {
    if (privateDir === null) return;
    try { rmSync(privateDir, { recursive: true, force: true }); } catch (error) {
      log(`quarantine socket's private directory not removed: ${String(error)}`);
    }
    privateDir = null;
  };
  const unlinkOwned = (): void => {
    if (owned === null) return;
    const mine = owned;
    owned = null;
    try {
      const now = lstatSync(socketPath, { bigint: true, throwIfNoEntry: false });
      if (now?.isSocket() && now.dev === mine.dev && now.ino === mine.ino) unlinkSync(socketPath);
      else log(`${socketPath} is no longer this host's quarantine socket, so it was left as it is`);
    } catch (error) {
      log(`quarantine socket unlink failed: ${String(error)}`);
    }
  };
  let listening = false;
  server.on('error', (error) => {
    if (listening) {
      log(`quarantine socket server error: ${String(error)}`);
      return;
    }
    unavailable(String(error));
    dropPrivateDir();
  });

  const place = async (bound: string): Promise<void> => {
    try {
      chmodSync(bound, 0o600);
      const made = lstatSync(bound, { bigint: true });
      for (let attempt = 0; ; attempt++) {
        if (closed) return;
        try {
          linkSync(bound, socketPath);
          break;
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== 'EEXIST' || attempt >= 2) throw error;
        }
        const found = lstatSync(socketPath, { bigint: true, throwIfNoEntry: false });
        if (found === undefined) continue;
        if (!found.isSocket()) {
          unavailable(`${socketPath} is there and isn't a socket; it was left as it is`);
          server.close();
          return;
        }
        const heard = await probe(socketPath);
        if (closed) return;
        if (heard === 'gone') continue;
        if (heard !== 'refused') {
          unavailable(`${socketPath} is a socket ${heard === 'live' ? 'something listens on' : 'that may be live'}; it was left as it is`);
          server.close();
          return;
        }
        // Nothing listens on it: a leftover, unlinked only while it is still the one probed.
        const now = lstatSync(socketPath, { bigint: true, throwIfNoEntry: false });
        if (now?.isSocket() && now.dev === found.dev && now.ino === found.ino) {
          unlinkSync(socketPath);
          log('removed stale quarantine socket');
        }
      }
      owned = { dev: made.dev, ino: made.ino };
      log(`quarantine socket listening at ${socketPath}`);
    } catch (error) {
      unavailable(String(error));
      server.close();
    } finally {
      dropPrivateDir();
    }
  };

  try {
    privateDir = mkdtempSync(join(dirname(socketPath), '.q-'));
    chmodSync(privateDir, 0o700);
  } catch (error) {
    unavailable(String(error));
    dropPrivateDir();
    return () => {};
  }
  const bound = join(privateDir, 's');
  server.listen(bound, () => {
    listening = true;
    void place(bound);
  });
  return () => {
    if (closed) return;
    closed = true;
    for (const socket of sockets) socket.destroy();
    unlinkOwned();
    try { server.close(); } catch { }
    dropPrivateDir();
  };
}

/** Whether something listens on a Unix socket: `refused` only when the kernel says nothing does. */
function probe(path: string): Promise<'live' | 'refused' | 'gone' | 'unknown'> {
  return new Promise((done) => {
    const socket = connect(path);
    const settle = (heard: 'live' | 'refused' | 'gone' | 'unknown'): void => {
      clearTimeout(timer);
      socket.destroy();
      done(heard);
    };
    const timer = setTimeout(() => settle('unknown'), 1_000);
    socket.once('connect', () => settle('live'));
    socket.once('error', (error: NodeJS.ErrnoException) => settle(
      error.code === 'ECONNREFUSED' ? 'refused' : error.code === 'ENOENT' ? 'gone' : 'unknown'));
  });
}
