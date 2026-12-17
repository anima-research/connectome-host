import { execFile } from 'node:child_process';

export const TOKEN_COMMAND_TIMEOUT_MS = 30_000;

/** A server's `accessProvider` from its `tokenCommand`. A failure reports stderr, never stdout, which may be a credential. */
export function tokenCommandProvider(
  serverId: string,
  argv: readonly string[],
  timeoutMs = TOKEN_COMMAND_TIMEOUT_MS,
): () => Promise<string> {
  const [file, ...args] = argv;
  return () => new Promise((resolve, reject) => {
    execFile(file!, args, { timeout: timeoutMs, maxBuffer: 64 * 1024 }, (error, stdout, stderr) => {
      const token = String(stdout).trim();
      if (!error && token !== '') {
        resolve(token);
        return;
      }
      const why = !error ? 'printed nothing'
        : error.killed ? `timed out after ${timeoutMs} ms`
          : `failed (${typeof error.code === 'number' ? `exit ${error.code}` : error.code ?? error.message})`;
      const said = String(stderr).trim().split('\n').pop()?.slice(0, 300);
      reject(new Error(`[mcpl] server "${serverId}": tokenCommand ${JSON.stringify(file)} ${why}${said ? `: ${said}` : ''}`));
    });
  });
}
