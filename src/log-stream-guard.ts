import type { EventEmitter } from 'node:events';

export interface GuardedWritableStream extends EventEmitter {
  writableEnded?: boolean;
  destroyed?: boolean;
  errored?: Error | null;
}

export interface LogStreamGuard {
  /** True once the underlying log stream has emitted an error (e.g. ENOSPC). */
  readonly failed: boolean;
  /** True when writes can still be directed to the stream. */
  isWritable(): boolean;
}

/**
 * Attaches an `'error'` listener to a log `WriteStream` (`headless.log`,
 * `tui-error.log`) so write failures such as `ENOSPC` or `EIO` do not throw an
 * uncaught stream error and crash the host process (issue #689).
 */
export function guardLogStream(
  stream: GuardedWritableStream,
  logName: string,
  fallbackWrite: (line: string) => void,
): LogStreamGuard {
  let failed = false;
  stream.on('error', (err: unknown) => {
    if (failed) return;
    failed = true;
    const detail = err instanceof Error ? err.message : String(err);
    try {
      fallbackWrite(`[host] ${logName} write error (${detail}); continuing without file log\n`);
    } catch {
      // Never let a fallback write failure crash the host.
    }
  });
  return {
    get failed() {
      return failed;
    },
    isWritable() {
      return !failed && !stream.writableEnded && !stream.destroyed && !stream.errored;
    },
  };
}
