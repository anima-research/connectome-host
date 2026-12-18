import { describe, test, expect, afterAll } from 'bun:test';
import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, writeFileSync, rmSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { MockAdapter, type ProviderRequest } from '@animalabs/membrane';
import { mockAdapterConfig } from '../src/mock-provider.js';
import { validateRecipe } from '../src/recipe.js';

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const INDEX_PATH = join(REPO_ROOT, 'src', 'index.ts');

const request = (text = 'hello'): ProviderRequest => ({
  messages: [{ role: 'user', content: text }],
  model: 'mock',
  maxTokens: 100,
});

async function streamChunks(adapter: MockAdapter): Promise<{ chunks: string[]; text: string; ms: number }> {
  const chunks: string[] = [];
  const started = performance.now();
  const response = await adapter.stream(request(), { onChunk: (c) => chunks.push(c) });
  const [block] = response.content as Array<{ type: string; text: string }>;
  return { chunks, text: block!.text, ms: performance.now() - started };
}

describe('mockAdapterConfig', () => {
  test('without a block, the host echoes', () => {
    expect(mockAdapterConfig(undefined)).toEqual({ echoMode: true });
    expect(mockAdapterConfig({})).toEqual({ echoMode: true });
  });

  test('passes every knob through', () => {
    const mock = {
      echoMode: false,
      defaultResponse: 'fallback',
      completeDelayMs: 0,
      streamChunkDelayMs: 7,
      streamChunkSize: 3,
      responseQueue: ['a', 'b'],
    };
    const config = mockAdapterConfig(mock);
    expect(config).toEqual(mock);
    // membrane's MockAdapter drains its queue, so the recipe's copy must not change with it.
    expect(config.responseQueue).not.toBe(mock.responseQueue);
  });

  test('passes no key the recipe left out', () => {
    const config = mockAdapterConfig({ streamChunkDelayMs: 0 });
    expect(Object.keys(config).sort()).toEqual(['echoMode', 'streamChunkDelayMs']);
  });
});

describe('the knobs on the installed MockAdapter', () => {
  test('chunk size and chunk delay shape a streamed reply', async () => {
    const recipe = validateRecipe({
      name: 'mock-knobs',
      agent: {
        provider: 'mock',
        mock: { echoMode: false, responseQueue: ['abcdefg'], streamChunkSize: 3, streamChunkDelayMs: 60 },
      },
    });
    const { chunks, text, ms } = await streamChunks(new MockAdapter(mockAdapterConfig(recipe.agent.mock)));
    expect(chunks).toEqual(['abc', 'def', 'g']);
    expect(text).toBe('abcdefg');
    // Two inter-chunk delays, none before the first chunk.
    expect(ms).toBeGreaterThanOrEqual(110);
  });

  test('the queue answers first, in order, then the echo or defaultResponse', async () => {
    const queued = new MockAdapter(mockAdapterConfig({ responseQueue: ['one', 'two'], streamChunkDelayMs: 0 }));
    expect((await streamChunks(queued)).text).toBe('one');
    expect((await streamChunks(queued)).text).toBe('two');
    expect((await streamChunks(queued)).text).toBe('[Echo] hello');

    const canned = new MockAdapter(mockAdapterConfig({
      echoMode: false, defaultResponse: 'fallback', responseQueue: ['one'], streamChunkDelayMs: 0,
    }));
    expect((await streamChunks(canned)).text).toBe('one');
    expect((await streamChunks(canned)).text).toBe('fallback');
  });

  test('completeDelayMs holds a non-streamed reply', async () => {
    const adapter = new MockAdapter(mockAdapterConfig({ completeDelayMs: 80 }));
    const started = performance.now();
    await adapter.complete(request());
    expect(performance.now() - started).toBeGreaterThanOrEqual(70);
  });
});

describe('the host builds its mock from agent.mock', () => {
  const dirs: string[] = [];
  afterAll(() => { for (const d of dirs) rmSync(d, { recursive: true, force: true }); });

  test('a queued reply comes back from a batch run', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'chost-mock-knobs-'));
    dirs.push(dir);
    const recipePath = join(dir, 'recipe.json');
    writeFileSync(recipePath, JSON.stringify({
      name: 'Mock Knobs',
      agent: {
        name: 'agent', provider: 'mock', systemPrompt: 'mock',
        mock: { responseQueue: ['queued reply from the recipe'], streamChunkSize: 4, streamChunkDelayMs: 1 },
      },
      modules: { subagents: false, lessons: false, retrieval: false, wake: false, workspace: false },
    }));
    const child = spawn(process.execPath, [INDEX_PATH, recipePath], {
      cwd: dir,
      env: { ...process.env, DATA_DIR: join(dir, 'data') },
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    let out = '';
    let err = '';
    let closed = false;
    child.stdout!.on('data', (c: Buffer) => { out += c.toString('utf-8'); });
    child.stderr!.on('data', (c: Buffer) => { err += c.toString('utf-8'); });
    // 'close', not 'exit': only then have the stdio pipes delivered everything.
    const done = new Promise<void>((r) => child.on('close', () => { closed = true; r(); }));
    child.stdin!.end('hello\n');
    try {
      const deadline = Date.now() + 30_000;
      while (!out.includes('Done.') && !closed && Date.now() < deadline) {
        await new Promise((r) => setTimeout(r, 50));
      }
      const replied = out.includes('queued reply from the recipe');
      const echoed = out.includes('[Echo]');
      const output = replied && !echoed ? '' : `stdout:\n${out}\nstderr (tail):\n${err.slice(-4000)}`;
      expect({ replied, echoed, output }).toEqual({ replied: true, echoed: false, output: '' });
    } finally {
      child.kill('SIGKILL');
      await done;
    }
  }, 60_000);

  test('a start with a malformed IDENTITY_HOME is refused for the home, not for an access that names it right', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'chost-identity-home-'));
    dirs.push(dir);
    const recipePath = join(dir, 'recipe.json');
    writeFileSync(recipePath, JSON.stringify({
      name: 'Home Check',
      agent: { name: 'agent', provider: 'mock', systemPrompt: 'mock' },
      modules: { subagents: false, lessons: false, retrieval: false, wake: false, workspace: false, identity: true },
      mcpServers: { docs: { url: 'wss://docs.example', access: 'docs@id.example' } },
    }));
    const child = spawn(process.execPath, [INDEX_PATH, recipePath], {
      cwd: dir,
      // The overlay path is pinned inside the scratch directory: an inherited MCPL_AGENT_OVERLAY_FILE that
      // tombstones a server called docs would make the start check skip it, and the case pass without the fix.
      env: { ...process.env, DATA_DIR: join(dir, 'data'), IDENTITY_HOME: 'https://id.example', MCPL_AGENT_OVERLAY_FILE: join(dir, 'mcpl-servers.agent.json') },
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    let err = '';
    child.stderr!.on('data', (c: Buffer) => { err += c.toString('utf-8'); });
    let closed = false;
    const done = new Promise<number | null>((r) => child.on('close', (c) => { closed = true; r(c); }));
    // stdin ended: a host a regression lets start runs in batch mode and would wait on it until the timeout.
    child.stdin!.end();
    try {
      const code = await Promise.race([done, new Promise<'timeout'>((r) => setTimeout(() => r('timeout'), 30_000))]);
      const refusedHome = err.includes('is a URL');
      const refusedAccess = err.includes("names a home this host isn't set up with");
      const output = code === 1 && refusedHome && !refusedAccess ? '' : `stderr (tail):\n${err.slice(-4000)}`;
      expect({ code, refusedHome, refusedAccess, output }).toEqual({ code: 1, refusedHome: true, refusedAccess: false, output: '' });
    } finally {
      if (!closed) child.kill('SIGKILL');
      await done;
    }
  }, 60_000);

  /** The two hand-edited files in the shapes a start refuses by one sentence, with no trace (#783, #784 R1-2, R1-4). */
  const UNREADABLE: Record<string, { prepare: (dir: string, overlayPath: string) => void; words: (dir: string, overlayPath: string) => string }> = {
    'an agent overlay that is not JSON': {
      // Not JSON: a hand edit cut short. (Bun's writeFileSync writes the new text whole and truncates after, so a
      // killed write leaves the new text, or the new text with the old file's tail; a write that failed leaves the
      // empty file, the next case.)
      prepare: (_dir, overlayPath) => writeFileSync(overlayPath, '{"mcplServers":{"docs":{"command":"x","args":['),
      words: (_dir, overlayPath) => `the agent overlay ${overlayPath} isn't valid JSON: fix it: moving it aside would load every server the agent unloaded and drop its deployments`,
    },
    'an empty agent overlay': {
      prepare: (_dir, overlayPath) => writeFileSync(overlayPath, ''),
      words: (_dir, overlayPath) => `the agent overlay ${overlayPath} is empty, so the agent's deployments and unloads are lost: restore it from a copy, or remove it to start without them, which loads every server the agent had unloaded`,
    },
    'a directory where the agent overlay should be': {
      prepare: (_dir, overlayPath) => mkdirSync(overlayPath),
      words: (_dir, overlayPath) => `the agent overlay ${overlayPath} is a directory, not a file: move or remove it, then start again (the source of a single-file bind mount there has to be a file that exists before the container starts)`,
    },
    'a servers file that is not JSON': {
      prepare: (dir) => writeFileSync(join(dir, 'mcpl-servers.json'), '{"mcplServers":'),
      words: (dir) => `the servers file ${join(dir, 'mcpl-servers.json')} isn't valid JSON: fix it, or move it aside to start with the recipe's servers alone`,
    },
    'a servers file holding null': {
      prepare: (dir) => writeFileSync(join(dir, 'mcpl-servers.json'), 'null'),
      words: (dir) => `the servers file ${join(dir, 'mcpl-servers.json')} holds null, not an object with mcplServers: fix it, or move it aside to start with the recipe's servers alone`,
    },
    // A file of whitespace alone is "empty" to both files, by one rule (R2 N1).
    'a servers file of whitespace alone': {
      prepare: (dir) => writeFileSync(join(dir, 'mcpl-servers.json'), ' \n\t\n'),
      words: (dir) => `the servers file ${join(dir, 'mcpl-servers.json')} is empty: write its servers as {"mcplServers": {…}}, or remove it to start with the recipe's servers alone`,
    },
    // A link whose target is gone once read as "no file", and the start went on without the file (R2-3).
    'an agent overlay that is a link to nothing': {
      prepare: (dir, overlayPath) => symlinkSync(join(dir, 'gone', 'overlay.json'), overlayPath),
      words: (dir, overlayPath) => `the agent overlay ${overlayPath} can't be read (a link to ${join(dir, 'gone', 'overlay.json')}, which doesn't exist): fix that, then start again`,
    },
    'a servers file that is a link to nothing': {
      prepare: (dir) => symlinkSync(join(dir, 'gone', 'servers.json'), join(dir, 'mcpl-servers.json')),
      words: (dir) => `the servers file ${join(dir, 'mcpl-servers.json')} can't be read (a link to ${join(dir, 'gone', 'servers.json')}, which doesn't exist): fix that, then start again`,
    },
  };
  for (const [shape, { prepare, words }] of Object.entries(UNREADABLE)) {
    test(`a start on ${shape} is refused by its sentence, with no stack, before a session is made (#783)`, async () => {
      const dir = mkdtempSync(join(tmpdir(), 'mock-unreadable-'));
      const recipePath = join(dir, 'recipe.json');
      writeFileSync(recipePath, JSON.stringify({
        name: 'Unreadable File',
        agent: { name: 'agent', provider: 'mock', systemPrompt: 'mock' },
        modules: { subagents: false, lessons: false, retrieval: false, wake: false, workspace: false },
      }));
      const overlayPath = join(dir, 'mcpl-servers.agent.json');
      prepare(dir, overlayPath);
      const child = spawn(process.execPath, [INDEX_PATH, recipePath], {
        cwd: dir,
        env: { ...process.env, DATA_DIR: join(dir, 'data'), MCPL_AGENT_OVERLAY_FILE: overlayPath },
        stdio: ['pipe', 'pipe', 'pipe'],
      });
      let err = '';
      child.stderr!.on('data', (c: Buffer) => { err += c.toString('utf-8'); });
      let closed = false;
      const done = new Promise<number | null>((r) => child.on('close', (c) => { closed = true; r(c); }));
      child.stdin!.end();
      try {
        const code = await Promise.race([done, new Promise<'timeout'>((r) => setTimeout(() => r('timeout'), 30_000))]);
        const refused = err.includes(`[mcpl] ${words(dir, overlayPath)}`);
        const stack = /^\s+at /m.test(err);
        // Refused before the sessions index is made, so before any probe or framework (R1-1).
        const sessionMade = existsSync(join(dir, 'data', 'sessions.json'));
        const output = code === 1 && refused && !stack && !sessionMade ? '' : `stderr (tail):\n${err.slice(-4000)}`;
        expect({ code, refused, stack, sessionMade, output }).toEqual({ code: 1, refused: true, stack: false, sessionMade: false, output: '' });
      } finally {
        if (!closed) child.kill('SIGKILL');
        await done;
        rmSync(dir, { recursive: true, force: true });
      }
    }, 60_000);
  }
});
