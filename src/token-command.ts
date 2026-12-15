import { execFile } from 'node:child_process';

/** A server's `accessProvider` from its `tokenCommand`. A failure is logged here, since agent-framework
 *  logs only its length, and without the command's output, which may hold a credential. */
export function tokenCommandProvider(serverId: string, argv: readonly string[], timeoutMs = 30_000): () => Promise<string> {
  const [file, ...args] = argv;
  return () => new Promise((resolve, reject) => {
    execFile(file!, args, { timeout: timeoutMs, killSignal: 'SIGKILL' }, (error, stdout) => {
      const token = stdout.trim();
      if (!error && token !== '') return resolve(token);
      const why = !error ? 'printed nothing'
        : error.killed ? `was stopped after ${timeoutMs} ms`
          : `failed (code ${error.code ?? error.signal})`;
      const message = `[mcpl] server "${serverId}": tokenCommand ${JSON.stringify(file)} ${why}`;
      console.error(message);
      reject(new Error(message));
    });
  });
}
