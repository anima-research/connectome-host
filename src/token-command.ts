import { spawn } from 'node:child_process';

/** agent-framework's CHILD_ENV_ALLOWLIST, which it doesn't export; a test compares the two. */
export const HOST_VARIABLES = [
  'PATH', 'HOME', 'USER', 'LOGNAME', 'SHELL', 'TERM', 'LANG', 'TZ',
  'TMPDIR', 'TMP', 'TEMP',
  'DISPLAY', 'WAYLAND_DISPLAY',
  'XDG_RUNTIME_DIR', 'XDG_CONFIG_HOME', 'XDG_CACHE_HOME', 'XDG_DATA_HOME',
  'SSL_CERT_FILE', 'SSL_CERT_DIR', 'NODE_EXTRA_CA_CERTS',
  'REQUESTS_CA_BUNDLE', 'CURL_CA_BUNDLE',
  'HTTP_PROXY', 'HTTPS_PROXY', 'NO_PROXY',
  'http_proxy', 'https_proxy', 'no_proxy',
  '__CF_USER_TEXT_ENCODING',
  'SYSTEMROOT', 'WINDIR', 'COMSPEC', 'PATHEXT', 'APPDATA', 'LOCALAPPDATA', 'USERPROFILE', 'USERNAME',
];

const MAX_PRINTED = 64 * 1024;

/** Ends each command that still runs. The host does it on exit: they are in process groups of their own, which no signal to its group reaches. */
const running = new Set<() => void>();
process.on('exit', () => { for (const end of running) end(); });

/** A server's `accessProvider` from its `tokenCommand`, which gets the environment a stdio server would.
 *  A failure is logged here, since agent-framework logs only its length, and without the command's
 *  output, which may hold a credential. */
export function tokenCommandProvider(
  server: { id: string; tokenCommand: readonly string[]; env?: Record<string, string>; inheritEnv?: boolean },
  timeoutMs = 15_000,
): () => Promise<string> {
  const [file, ...args] = server.tokenCommand;
  return async () => {
    const passed = Object.entries(process.env)
      .filter(([name]) => server.inheritEnv === true || HOST_VARIABLES.includes(name) || name.startsWith('LC_'));
    // Its own process group, so that whatever it starts can be ended with it.
    const child = spawn(file!, args, {
      env: { ...Object.fromEntries(passed), ...server.env }, detached: true, stdio: ['ignore', 'pipe', 'ignore'],
    });
    const endGroup = (): void => {
      if (child.pid === undefined) return;
      try { process.kill(-child.pid, 'SIGKILL'); } catch { /* none of it is left */ }
    };
    running.add(endGroup);
    let printed = '';
    let limit: ReturnType<typeof setTimeout> | undefined;
    const failure = await new Promise<string | undefined>((end) => {
      limit = setTimeout(() => end(`was stopped after ${timeoutMs} ms`), timeoutMs);
      child.stdout.setEncoding('utf8').on('data', (text: string) => {
        printed += text;
        if (printed.length > MAX_PRINTED) end(`printed more than ${MAX_PRINTED} characters`);
      });
      child.once('error', (error: NodeJS.ErrnoException) => end(`failed (code ${error.code})`));
      // 'close' waits for stdout, which a process it left running can hold open.
      child.once('exit', endGroup);
      child.once('close', (code, signal) => end(code === 0 ? undefined : `failed (code ${code ?? signal})`));
    });
    clearTimeout(limit);
    if (failure !== undefined) endGroup();
    running.delete(endGroup);
    child.stdout.destroy();
    const token = printed.trim();
    const why = failure ?? (token === '' ? 'printed nothing'
      : /^[\x20-\x7e]+$/.test(token) ? undefined : 'printed something other than one line of printable ASCII');
    if (why === undefined) return token;
    const message = `[mcpl] server "${server.id}": tokenCommand ${JSON.stringify(file)} ${why}`;
    console.error(message);
    throw new Error(message);
  };
}
