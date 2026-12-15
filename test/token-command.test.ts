import { describe, expect, spyOn, test } from 'bun:test';
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { tokenCommandProvider } from '../src/token-command.js';
import { validateRecipe } from '../src/recipe.js';

const base = (server: Record<string, unknown>) => ({ name: 'r', agent: { systemPrompt: 'sys' }, mcpServers: { mail: server } });

describe('tokenCommandProvider', () => {
  test('runs the command for each dial and returns what it printed, trimmed', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'token-command-'));
    try {
      const counter = join(dir, 'n');
      const script = join(dir, 'mint.sh');
      writeFileSync(script, `#!/bin/sh\nn=$(cat "${counter}" 2>/dev/null || echo 0)\nn=$((n+1))\necho $n > "${counter}"\necho "  token-$1-$n  "\n`);
      chmodSync(script, 0o755);
      const provide = tokenCommandProvider('mail', [script, 'vesper']);
      expect(await provide()).toBe('token-vesper-1');
      expect(await provide()).toBe('token-vesper-2');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('a command that fails, prints nothing or ignores its timeout rejects, and logs why without its output', async () => {
    const logged = spyOn(console, 'error').mockImplementation(() => {});
    try {
      for (const [argv, why] of [
        [['/bin/sh', '-c', 'echo secret; echo "Bearer secret" >&2; exit 3'], '"/bin/sh" failed (code 3)'],
        [['/bin/sh', '-c', 'true'], '"/bin/sh" printed nothing'],
        [['/bin/sh', '-c', "trap '' TERM; for i in 1 2 3 4 5 6 7 8 9; do sleep 1; done; echo secret"], '"/bin/sh" was stopped after 1000 ms'],
        [['/nonexistent/mint'], '"/nonexistent/mint" failed (code ENOENT)'],
      ] as const) {
        const message = `[mcpl] server "mail": tokenCommand ${why}`;
        await expect(tokenCommandProvider('mail', argv, 1_000)()).rejects.toThrow(new Error(message));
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

  test('refuses an empty command, a non-string argument, and a command beside an access grant', () => {
    expect(() => validateRecipe(base({ url: 'ws://127.0.0.1:8787', tokenCommand: [] }))).toThrow(/tokenCommand/);
    expect(() => validateRecipe(base({ url: 'ws://127.0.0.1:8787', tokenCommand: ['mint', 3] }))).toThrow(/tokenCommand/);
    expect(() => validateRecipe(base({ url: 'ws://127.0.0.1:8787', tokenCommand: ['mint'], access: 'mail' })))
      .toThrow(/both say where its credential comes from/);
  });
});
