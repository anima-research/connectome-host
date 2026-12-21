import { describe, expect, spyOn, test } from 'bun:test';
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { CHILD_ENV_ALLOWLIST } from '../node_modules/@animalabs/agent-framework/src/mcpl/transport.js';
import { HOST_VARIABLES, tokenCommandProvider } from '../src/token-command.js';
import { validateRecipe } from '../src/recipe.js';

const base = (server: Record<string, unknown>) => ({ name: 'r', agent: { systemPrompt: 'sys' }, mcpServers: { mail: server } });
const sh = (script: string, more: { env?: Record<string, string>; inheritEnv?: boolean } = {}) =>
  ({ id: 'mail', tokenCommand: ['/bin/sh', '-c', script], ...more });

/** A script that prints its arguments, some variables and how many times it has run. */
function mintScript(dir: string): string {
  const script = join(dir, 'mint.sh');
  const counter = join(dir, 'n');
  writeFileSync(script, `#!/bin/sh\nn=$(cat "${counter}" 2>/dev/null || echo 0)\nn=$((n+1))\necho $n > "${counter}"\n` +
    'echo "  $1-${SIGNING_KEY:-none}-${HOST_SECRET:-none}-$n  "\n');
  chmodSync(script, 0o755);
  return script;
}

/** Waits until the process whose id `file` holds has ended. */
async function processEnded(file: string): Promise<true> {
  const pid = Number(readFileSync(file, 'utf8'));
  while (true) {
    try { process.kill(pid, 0); } catch { return true; }
    await Bun.sleep(10);
  }
}

describe('tokenCommandProvider', () => {
  test('a started host runs the command for every connection, with the entry\'s env and none of the host\'s secrets', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'token-command-'));
    const seen: Array<string | null> = [];
    const mail = Bun.serve({ port: 0, fetch: (request) => {
      seen.push(request.headers.get('authorization'));
      return new Response(null, { status: 401 });
    } });
    writeFileSync(join(dir, 'recipe.json'), JSON.stringify({
      name: 'r',
      agent: { name: 'agent', provider: 'mock', systemPrompt: 'Never asked.' },
      modules: { subagents: false, lessons: false, retrieval: false, wake: false, workspace: false, webui: false },
      mcpServers: { mail: {
        url: `ws://127.0.0.1:${mail.port}/mcpl`, tokenCommand: [mintScript(dir), 'vesper'], tokenTransport: 'header',
        env: { SIGNING_KEY: 'key' }, reconnect: true, reconnectIntervalMs: 50,
      } },
    }));
    const host = Bun.spawn([process.execPath, '--no-env-file', join(import.meta.dir, '../src/index.ts'), join(dir, 'recipe.json'), '--headless'], {
      cwd: dir, stdin: 'ignore', stdout: 'ignore', stderr: 'ignore', timeout: 50_000,
      env: { PATH: process.env.PATH, HOME: dir, XDG_CONFIG_HOME: dir, DATA_DIR: join(dir, 'data'), CONNECTOME_UPDATE_CHECK: '0', HOST_SECRET: 'leaked' },
    });
    try {
      while (seen.length < 2 && host.exitCode === null) await Bun.sleep(20);
      expect(seen.slice(0, 2)).toEqual(['Bearer vesper-key-none-1', 'Bearer vesper-key-none-2']);
    } finally {
      host.kill('SIGTERM');
      await host.exited;
      await mail.stop(true);
      rmSync(dir, { recursive: true, force: true });
    }
  }, 60_000);

  test('the host\'s variables it gets are agent-framework\'s for a stdio server, or all of them with inheritEnv', async () => {
    expect(HOST_VARIABLES).toEqual(CHILD_ENV_ALLOWLIST);
    process.env.HOST_SECRET = 'secret';
    try {
      const script = 'echo "${HOST_SECRET:-none} ${HOME:-none}"';
      expect(await tokenCommandProvider(sh(script))()).toBe(`none ${process.env.HOME ?? 'none'}`);
      expect(await tokenCommandProvider(sh(script, { inheritEnv: true }))()).toBe(`secret ${process.env.HOME ?? 'none'}`);
    } finally {
      delete process.env.HOST_SECRET;
    }
  });

  test('its input is empty, and what it started ends with it, when it exits and when it runs out of time', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'token-command-'));
    const logged = spyOn(console, 'error').mockImplementation(() => {});
    const started = join(dir, 'pid');
    const ended = () => processEnded(started);
    try {
      expect(await tokenCommandProvider(sh('read x; echo "token$x"'))()).toBe('token');
      expect(await tokenCommandProvider(sh(`sleep 60 & echo $! > "${started}"; echo token`))()).toBe('token');
      expect(await ended()).toBe(true);
      await expect(tokenCommandProvider(sh(`trap '' TERM; sleep 60 & echo $! > "${started}"; wait; echo token`), 500)())
        .rejects.toThrow('was stopped after 500 ms');
      expect(await ended()).toBe(true);
    } finally {
      logged.mockRestore();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('a command still running when the host exits ends with it', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'token-command-'));
    const started = join(dir, 'pid');
    writeFileSync(started, '');
    const host = Bun.spawn([process.execPath, '-e', `
      import { tokenCommandProvider } from ${JSON.stringify(join(import.meta.dir, '../src/token-command.ts'))};
      process.once('SIGTERM', () => process.exit(0));
      await tokenCommandProvider(${JSON.stringify(sh(`echo $$ > "${started}"; exec sleep 60`))})();
    `], { stdin: 'ignore', stdout: 'ignore', stderr: 'inherit' });
    try {
      while (readFileSync(started, 'utf8') === '' && host.exitCode === null) await Bun.sleep(10);
      host.kill('SIGTERM');
      expect(await host.exited).toBe(0);
      expect(await processEnded(started)).toBe(true);
    } finally {
      host.kill('SIGKILL');
      rmSync(dir, { recursive: true, force: true });
    }
  }, 30_000);

  test('a command that fails or prints no token rejects, and logs why without its output', async () => {
    const logged = spyOn(console, 'error').mockImplementation(() => {});
    try {
      for (const [argv, why] of [
        [['/bin/sh', '-c', 'echo secret; echo "Bearer secret" >&2; exit 3'], '"/bin/sh" failed (code 3)'],
        [['/bin/sh', '-c', 'true'], '"/bin/sh" printed nothing'],
        [['/bin/sh', '-c', 'echo Warning; echo secret'], '"/bin/sh" printed something other than one line of printable ASCII'],
        [['/bin/sh', '-c', "printf 'secret\\303\\251'"], '"/bin/sh" printed something other than one line of printable ASCII'],
        [['/bin/sh', '-c', 'yes secret'], '"/bin/sh" printed more than 65536 characters'],
        [['/nonexistent/mint'], '"/nonexistent/mint" failed (code ENOENT)'],
      ] as const) {
        const message = `[mcpl] server "mail": tokenCommand ${why}`;
        await expect(tokenCommandProvider({ id: 'mail', tokenCommand: argv })()).rejects.toThrow(new Error(message));
        expect(logged).toHaveBeenLastCalledWith(message);
      }
    } finally {
      logged.mockRestore();
    }
  });
});

describe('recipe mcpServers.*.tokenCommand', () => {
  test('takes a program and its arguments', () => {
    const recipe = validateRecipe(base({ url: 'ws://127.0.0.1:8787/mcpl', tokenCommand: ['/usr/local/bin/mint', 'vesper'], tokenTransport: 'header' }));
    expect(recipe.mcpServers?.mail?.tokenCommand).toEqual(['/usr/local/bin/mint', 'vesper']);
  });

  test('refuses an empty command, a non-string argument, a command beside an access grant, and one no url server uses', () => {
    expect(() => validateRecipe(base({ url: 'ws://127.0.0.1:8787', tokenCommand: [] }))).toThrow(/tokenCommand/);
    expect(() => validateRecipe(base({ url: 'ws://127.0.0.1:8787', tokenCommand: ['mint', 3] }))).toThrow(/tokenCommand/);
    expect(() => validateRecipe(base({ url: 'ws://127.0.0.1:8787', tokenCommand: ['mint'], access: 'mail' })))
      .toThrow(/both say where its credential comes from/);
    for (const stdio of [{ command: 'node' }, {}, { command: 'node', url: 'ws://127.0.0.1:8787', transport: 'stdio' }]) {
      expect(() => validateRecipe(base({ ...stdio, tokenCommand: ['mint'] }))).toThrow(/has no url or uses stdio/);
    }
  });
});
