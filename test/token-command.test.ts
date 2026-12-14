import { describe, expect, test } from 'bun:test';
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

  test('a command that fails, prints nothing or runs too long rejects, without repeating its stdout', async () => {
    const failing = tokenCommandProvider('mail', ['/bin/sh', '-c', 'echo secret-on-stdout; echo "no key for vesper" >&2; exit 3']);
    const error = await failing().catch((e: Error) => e);
    expect(error).toBeInstanceOf(Error);
    expect((error as Error).message).toBe('[mcpl] server "mail": tokenCommand "/bin/sh" failed (exit 3): no key for vesper');
    await expect(tokenCommandProvider('mail', ['/bin/sh', '-c', 'true'])()).rejects.toThrow('printed nothing');
    await expect(tokenCommandProvider('mail', ['/bin/sh', '-c', 'sleep 5'], 100)()).rejects.toThrow('timed out after 100 ms');
    await expect(tokenCommandProvider('mail', ['/nonexistent/mint'])()).rejects.toThrow('tokenCommand "/nonexistent/mint" failed (ENOENT)');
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
