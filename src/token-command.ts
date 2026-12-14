import { execFile } from 'node:child_process';

/** How long a server's tokenCommand may run before its dial goes on without it. */
export const TOKEN_COMMAND_TIMEOUT_MS = 30_000;

/**
 * A server's `accessProvider` from its recipe `tokenCommand`: the command,
 * run without a shell for each dial (the first connect and every
 * reconnect), and the credential it prints on stdout, trimmed. A command
 * that fails, times out or prints nothing rejects with what it wrote last to
 * stderr; what it printed on stdout is never repeated, since it may be a
 * credential.
 */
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
