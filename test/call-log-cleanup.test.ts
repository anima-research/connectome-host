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
    // Seven logs of 1 kB, the first the oldest.
    for (let n = 1; n <= 7; n++) {
      writeFileSync(join(dir, log(n)), 'x'.repeat(1000));
      utimesSync(join(dir, log(n)), n * 1000, n * 1000);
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
    expect(said.mock.calls.map(([line]) => line)).toEqual([expect.stringContaining('deleted the 2 oldest request logs')]);
  });

  test('under the limit, or with `all`, none go', () => {
    deleteOldCallLogs(dir, KB(7.5));
    deleteOldCallLogs(dir, 'all');
    expect(left()).toHaveLength(7);
    expect(said).not.toHaveBeenCalled();
  });

  test('the newest four stay even when they are over the limit', () => {
    deleteOldCallLogs(dir, '0');
    expect(left()).toEqual([4, 5, 6, 7].map(log));
  });

  test('only llm-calls files go: not another file, a compressed log, a link or a folder', () => {
    const others = ['headless.log', `${log(1)}.gz`, 'llm-calls.folder.jsonl', 'llm-calls.link.jsonl'];
    writeFileSync(join(dir, others[0]!), 'x');
    writeFileSync(join(dir, others[1]!), 'x');
    mkdirSync(join(dir, others[2]!));
    symlinkSync(join(dir, others[0]!), join(dir, others[3]!));
    for (const name of others.slice(0, 3)) utimesSync(join(dir, name), 1, 1);
    deleteOldCallLogs(dir, '0');
    expect(left()).toEqual([...others, ...[4, 5, 6, 7].map(log)].sort());
  });

  // Root may delete from a read-only folder.
  test.skipIf(process.getuid?.() === 0)('logs that can\'t be deleted cost one warning, not the start', () => {
    chmodSync(dir, 0o500);
    deleteOldCallLogs(dir, '0');
    expect(left()).toHaveLength(7);
    expect(said).toHaveBeenCalledTimes(1);
  });

  test('a host deletes them when it starts', async () => {
    const recipe = JSON.parse(readFileSync('recipes/mock-test.json', 'utf-8')) as { modules?: object };
    writeFileSync(join(dir, 'recipe.json'), JSON.stringify({ ...recipe, modules: { ...recipe.modules, webui: false } }));
    const host = Bun.spawn(['bun', resolve('src/index.ts'), 'recipe.json'], {
      cwd: dir,
      env: { ...process.env, DATA_DIR: dir, LLM_CALLS_KEEP_GB: '0' },
      stdin: new TextEncoder().encode('hello\n'),
      stdout: 'ignore',
      stderr: 'ignore',
      timeout: 30_000,
    });
    expect(await host.exited).toBe(0);
    expect(left().filter((name) => name.startsWith('llm-calls.2026-01'))).toEqual([4, 5, 6, 7].map(log));
  }, 60_000);
});
