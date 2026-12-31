import { JsStore } from '@animalabs/chronicle';
import { afterEach, beforeEach, describe, expect, spyOn, test } from 'bun:test';
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { deleteOldCallLogs } from '../src/call-log-cleanup.js';

const log = (n: number): string => `llm-calls.2026-01-0${n}T00-00-00-000Z.jsonl`;
const KB = (n: number): string => String(n / 1e6);

describe('old request logs at start', () => {
  let dir: string;
  let said: ReturnType<typeof spyOn>;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'call-log-cleanup-'));
    said = spyOn(console, 'error').mockImplementation(() => {});
    // Seven logs of 1 kB, the first the oldest by name and the newest by modified time, as a copy can leave them.
    for (let n = 1; n <= 7; n++) {
      writeFileSync(join(dir, log(n)), 'x'.repeat(1000));
      utimesSync(join(dir, log(n)), (8 - n) * 1000, (8 - n) * 1000);
    }
  });
  afterEach(() => {
    said.mockRestore();
    chmodSync(dir, 0o700);
    rmSync(dir, { recursive: true, force: true });
  });
  const left = (): string[] => readdirSync(dir).sort();

  test('over the limit, the oldest go until the rest fit, and one line says so', () => {
    deleteOldCallLogs(dir, KB(5.5));
    expect(left()).toEqual([3, 4, 5, 6, 7].map(log));
    expect(said.mock.calls.map(([line]) => line)).toEqual([expect.stringContaining('deleted 2 old request logs (0.0 GB), 0.0 GB left')]);
  });

  test('under the limit, or with `all`, none go', () => {
    deleteOldCallLogs(dir, KB(7.5));
    deleteOldCallLogs(dir, 'all');
    expect(left()).toHaveLength(7);
    expect(said).not.toHaveBeenCalled();
  });

  test.each(['-1', '2GB'])('%s is no limit: none go, and one line says so', (value) => {
    deleteOldCallLogs(dir, value);
    expect(left()).toHaveLength(7);
    expect(said.mock.calls.map(([line]) => line)).toEqual([expect.stringContaining(`LLM_CALLS_KEEP_GB="${value}"`)]);
  });

  test('the newest four stay even when they are over the limit', () => {
    deleteOldCallLogs(dir, '0');
    expect(left()).toEqual([4, 5, 6, 7].map(log));
  });

  test('a restart loop pushes the log from before it out after three days, not before', () => {
    const changed = (daysAgo: number): void => {
      const at = Date.now() / 1000 - daysAgo * 24 * 60 * 60;
      utimesSync(join(dir, log(3)), at, at);
    };
    writeFileSync(join(dir, log(3)), 'x'.repeat(3000));
    changed(2.9);
    deleteOldCallLogs(dir, KB(2));
    expect(left()).toEqual([3, 4, 5, 6, 7].map(log));
    changed(3.1);
    deleteOldCallLogs(dir, KB(2));
    expect(left()).toEqual([4, 5, 6, 7].map(log));
    expect(said).toHaveBeenLastCalledWith(expect.stringContaining('deleted 1 old request log ('));
  });

  test('only llm-calls files go: not another file, a renamed or compressed log, a folder or a link', () => {
    const files = ['headless.log', 'llm-calls.keep.jsonl', `${log(1)}.gz`, `${log(1)}.zst`];
    const folder = 'llm-calls.2025-01-01T00-00-00-000Z.jsonl';
    const link = 'llm-calls.2025-01-02T00-00-00-000Z.jsonl';
    for (const name of files) writeFileSync(join(dir, name), 'x');
    mkdirSync(join(dir, folder));
    symlinkSync(join(dir, 'headless.log'), join(dir, link));
    deleteOldCallLogs(dir, '0');
    expect(left()).toEqual([...files, folder, link, ...[4, 5, 6, 7].map(log)].sort());
  });

  // Root may delete from a read-only folder.
  test.skipIf(process.getuid?.() === 0)('logs that can\'t be deleted cost one warning, not the start', () => {
    chmodSync(dir, 0o500);
    deleteOldCallLogs(dir, '0');
    expect(left()).toHaveLength(7);
    expect(said).toHaveBeenCalledTimes(1);
  });

  /** Runs a host in `dir` for one message. */
  async function start(keepGb: string): Promise<{ code: number; errors: string }> {
    const recipe = JSON.parse(readFileSync('recipes/mock-test.json', 'utf-8')) as { modules?: object };
    writeFileSync(join(dir, 'recipe.json'), JSON.stringify({ ...recipe, modules: { ...recipe.modules, webui: false } }));
    const host = Bun.spawn(['bun', resolve('src/index.ts'), 'recipe.json'], {
      cwd: dir,
      env: { ...process.env, DATA_DIR: dir, LLM_CALLS_KEEP_GB: keepGb },
      stdin: new TextEncoder().encode('hello\n'),
      stdout: 'ignore',
      stderr: 'pipe',
      timeout: 30_000,
    });
    return { errors: await new Response(host.stderr).text(), code: await host.exited };
  }
  const old = (): string[] => left().filter((name) => name.startsWith('llm-calls.2026-01'));

  test('a host deletes them when it starts', async () => {
    const { code, errors } = await start('0');
    expect(code, errors).toBe(0);
    expect(old()).toEqual([4, 5, 6, 7].map(log));
  }, 60_000);

  test('a start that finds its store in use by another process deletes none', async () => {
    const first = await start('all');
    expect(first.code, first.errors).toBe(0);
    const [session] = readdirSync(join(dir, 'sessions'));
    const store = JsStore.openOrCreate({ path: join(dir, 'sessions', session!) });
    try {
      const second = await start('0');
      expect(second.code).not.toBe(0);
      expect(second.errors).toMatch(/locked/i);
    } finally {
      store.close();
    }
    expect(old()).toHaveLength(7);
  }, 90_000);
});
