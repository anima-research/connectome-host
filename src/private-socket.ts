/**
 * The way the host's operator sockets beside ipc.sock come to listen at
 * their fixed paths: only their owner can connect, and nothing already at
 * the path is replaced. The socket is bound in a private directory beside
 * `socketPath`, made 0600 there, and hard-linked into place. A leftover
 * socket nothing listens on is unlinked; a live one, or anything that isn't
 * a socket, is left as it is, and the host runs without this socket and says
 * why in the log. Closing unlinks the path only while it is still the socket
 * this host made.
 */
import { connect, type Server } from 'node:net';
import { chmodSync, linkSync, lstatSync, mkdtempSync, rmSync, unlinkSync } from 'node:fs';
import { dirname, join } from 'node:path';

export interface PrivateSocketNames {
  socket: string;
  client: string;
  scratchPrefix: string;
}

export function listenPrivately(
  server: Server, socketPath: string, names: PrivateSocketNames, log: (line: string) => void,
): () => void {
  const unavailable = (why: string): void =>
    log(`${names.socket} unavailable, so ${names.client} can't reach this host (ipc.sock is unchanged): ${why}`);
  let closed = false;
  let owned: { dev: bigint; ino: bigint } | null = null;
  let privateDir: string | null = null;
  const dropPrivateDir = (): void => {
    if (privateDir === null) return;
    try { rmSync(privateDir, { recursive: true, force: true }); } catch (error) {
      log(`${names.socket}'s private directory not removed: ${String(error)}`);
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
      else log(`${socketPath} is no longer this host's ${names.socket}, so it was left as it is`);
    } catch (error) {
      log(`${names.socket} unlink failed: ${String(error)}`);
    }
  };
  let listening = false;
  server.on('error', (error) => {
    if (listening) {
      log(`${names.socket} server error: ${String(error)}`);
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
        const now = lstatSync(socketPath, { bigint: true, throwIfNoEntry: false });
        if (now?.isSocket() && now.dev === found.dev && now.ino === found.ino) {
          unlinkSync(socketPath);
          log(`removed stale ${names.socket}`);
        }
      }
      owned = { dev: made.dev, ino: made.ino };
      log(`${names.socket} listening at ${socketPath}`);
    } catch (error) {
      unavailable(String(error));
      server.close();
    } finally {
      dropPrivateDir();
    }
  };

  try {
    privateDir = mkdtempSync(join(dirname(socketPath), names.scratchPrefix));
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
