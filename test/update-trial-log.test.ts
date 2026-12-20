import { afterEach, describe, expect, test } from 'bun:test';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { appendJournal, installPaths, moveCurrent, readRecord, writeJsonAtomic } from '../src/update/contract.js';
import { TRIAL_LOG_CHARS, readTrialLog, type TrialLog } from '../src/update/trial-log.js';

const TRIAL_LOG = resolve(dirname(fileURLToPath(import.meta.url)), '..', 'src', 'update', 'trial-log.ts');
const STAMP = resolve(dirname(fileURLToPath(import.meta.url)), '..', 'src', 'headless-stamp.ts');
const STAMPED = /^\[\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z\] /;

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function install(trial = true): string {
  const root = mkdtempSync(join(tmpdir(), 'trial-log-'));
  dirs.push(root);
  for (const version of ['0.12.1', '0.13.0']) mkdirSync(join(root, 'releases', version), { recursive: true });
  moveCurrent(root, '0.12.1');
  if (trial) appendJournal(root, { at: '2026-10-24T01:00:00.000Z', step: 'trial-start', from: '0.12.1', to: '0.13.0', outcome: 'ok', mark: 'm1' });
  return root;
}

function run(root: string, body: string, headless = false): { status: number | null; stdout: string; stderr: string } {
  const script = join(root, 'run.ts');
  writeFileSync(script, [
    ...(headless ? [`import { stampHeadlessOutput } from ${JSON.stringify(STAMP)};`, 'stampHeadlessOutput();'] : []),
    `import { armTrialLog, disarmTrialLog } from ${JSON.stringify(TRIAL_LOG)};`,
    `armTrialLog({ root: ${JSON.stringify(root)}, release: '0.13.0' });`,
    body,
  ].join('\n'));
  const result = spawnSync(process.execPath, [script], { encoding: 'utf-8' });
  return { status: result.status, stdout: result.stdout, stderr: result.stderr };
}

const kept = (root: string) => readRecord<TrialLog>(installPaths(root).trialLog, 'trial log');

describe('a release on trial', () => {
  test('that ends before its commit keeps what it wrote, which still reaches its stdout and stderr, readable by this user alone', () => {
    const root = install();
    writeFileSync(`${installPaths(root).trialLog}.tmp`, '', { mode: 0o644 });
    const { status, stdout, stderr } = run(root, [
      "console.log('one', 2);",
      "process.stdout.write('three ');",
      "process.stdout.write(new TextEncoder().encode('four\\nfive'));",
      "console.error(new Error('six'));",
      "process.stderr.write('err-partial');",
      "throw new Error('Bun reports this itself');",
    ].join('\n'));
    expect(status).toBe(1);
    expect(stdout).toContain('one 2\nthree four\nfive');
    expect(stderr).toContain('err-partial');
    const log = kept(root)!;
    expect(log).toMatchObject({ v: 1, release: '0.13.0', mark: 'm1' });
    expect(log.lines.slice(0, 4)).toEqual(['one 2', 'three four', 'five', 'Error: six']);
    expect(log.lines.at(-1)).toBe('err-partial');
    // Bun reports an error nothing caught itself, past console.
    expect(stderr).toContain('Bun reports this itself');
    expect(log.lines.join('\n')).not.toContain('Bun reports this itself');
    expect(statSync(installPaths(root).trialLog).mode & 0o777).toBe(0o600);
  });

  test("keeps each of console's five methods it wraps, a subarray's own bytes, and passes a write's encoding and callback on", () => {
    const root = install();
    const { status, stdout, stderr } = run(root, [
      "console.info('info');",
      "console.warn('warn');",
      "console.debug('debug');",
      "process.stdout.write(new TextEncoder().encode('[around]').subarray(1, 7));",
      // Bun can call the callback within the write, before it returns.
      'let calledBack = false;',
      "const returned = process.stdout.write('\\nwith a callback\\n', 'utf-8', () => { calledBack = true; });",
      "setTimeout(() => { process.stderr.write(JSON.stringify({ calledBack, returned }) + '\\n'); process.exit(1); }, 10);",
    ].join('\n'));
    expect(status).toBe(1);
    expect(stdout).toContain('around\nwith a callback\n');
    expect(stderr).toContain('{"calledBack":true,"returned":true}');
    expect(kept(root)!.lines).toEqual(['info', 'warn', 'debug', 'around', 'with a callback', '{"calledBack":true,"returned":true}']);
  });

  test('keeps only its last 40 lines, and of a longer write only its tail up to the cap, and writes them at process.exit too', () => {
    const root = install();
    const { status } = run(root, [
      'for (let i = 0; i < 50; i++) console.log(\'line \' + i);',
      'process.exit(3);',
    ].join('\n'));
    expect(status).toBe(3);
    const lines = kept(root)!.lines;
    expect(lines).toEqual(Array.from({ length: 40 }, (_, i) => `line ${i + 10}`));
    const long = install();
    run(long, [
      "console.log('before it');",
      `process.stdout.write('z'.repeat(${TRIAL_LOG_CHARS + 100}) + '\\nlast\\n');`,
      'process.exit(3);',
    ].join('\n'));
    const longLines = kept(long)!.lines;
    expect(longLines).toEqual([expect.stringMatching(/^z+$/), 'last']);
    expect(longLines[0]!.length).toBe(TRIAL_LOG_CHARS - '\nlast\n'.length);
  });

  test('keeps nothing once it commits, and still passes what it writes on, formatting and decoding nothing', () => {
    const root = install();
    const { status, stdout, stderr } = run(root, [
      'disarmTrialLog();',
      "console.log('after the commit');",
      "process.stdout.write('written after it\\n');",
      // Bun's console calls this once, and util's format would call it again;
      // Bun's write doesn't read `buffer` through the getter, and decoding would.
      'let inspected = 0;',
      "console.log({ [Symbol.for('nodejs.util.inspect.custom')]() { inspected++; return 'object'; } });",
      'let read = 0;',
      'class Counted extends Uint8Array { get buffer() { read++; return super.buffer; } }',
      "process.stdout.write(new Counted(new TextEncoder().encode('bytes\\n')));",
      "process.stderr.write(JSON.stringify({ inspected, read }) + '\\n');",
      'process.exit(1);',
    ].join('\n'));
    expect(status).toBe(1);
    expect(stdout).toContain('after the commit\nwritten after it\n');
    expect(stderr).toContain('{"inspected":1,"read":0}');
    expect(existsSync(installPaths(root).trialLog)).toBe(false);
  });
});

describe('a headless release on trial', () => {
  test('keeps each console call as the console printed it, rendered once, with the time it was printed at, console.write as a write that continues a line, its writes with their times, and a line still open at exit last (R1-4)', () => {
    const root = install();
    const { status, stdout, stderr } = run(root, [
      'let renders = 0;',
      "console.log('one', { [Symbol.for('nodejs.util.inspect.custom')]() { return 'render ' + ++renders; } });",
      "console.table([{ a: 1 }]);",
      "console.dir({ deep: { deeper: 1 } }, { depth: 0 });",
      "console.write('by console.write, ');",
      "process.stdout.write('continued by a write\\n');",
      "process.stdout.write('a write, ');",
      "console.write('continued by console.write\\n');",
      "process.stdout.write('partial ');",
      "process.stdout.write('continued\\n');",
      "process.stdout.write('cut off ');",
      "console.error('a console line ends it');",
      "process.stderr.write(JSON.stringify({ renders }) + '\\n');",
      'process.exit(1);',
    ].join('\n'), true);
    expect(status).toBe(1);
    expect(stderr).toContain('{"renders":1}');
    const lines = kept(root)!.lines;
    for (const line of lines) expect(line).toMatch(STAMPED);
    expect(lines.map((line) => line.replace(STAMPED, ''))).toEqual([
      'one render 1',
      '┌───┬───┐', '│   │ a │', '├───┼───┤', '│ 0 │ 1 │', '└───┴───┘',
      '{ deep: [Object] }',
      'by console.write, continued by a write',
      'a write, continued by console.write',
      'partial continued',
      'a console line ends it',
      '{"renders":1}',
      'cut off ',
    ]);
    const printedAt = stdout.split('\n').find((line) => line.endsWith('] one render 1'))!.slice(0, 26);
    expect(lines[0]!.slice(0, 26)).toBe(printedAt);
  });

  test('keeps a character split across writes whole, as the descriptor got it', () => {
    const root = install();
    const { status, stdout, stderr } = run(root, [
      'console.write(new Uint8Array([0xe2]));',
      'console.write(new Uint8Array([0x82, 0xac, 0x0a]));',
      "process.stderr.write(new Uint8Array([0x70, 0xe2, 0x82]));",
      "process.stderr.write(new Uint8Array([0xac, 0x0a]));",
      'process.exit(1);',
    ].join('\n'), true);
    expect(status).toBe(1);
    const printed = [...stdout.split('\n'), ...stderr.split('\n')].filter((line) => line !== '');
    expect(printed.map((line) => line.replace(STAMPED, ''))).toEqual(['\u20ac', 'p\u20ac']);
    expect(kept(root)!.lines).toEqual(printed);
  });

  test('keeps a line whose held opening the descriptor printed before the rest came with the time it was printed with', () => {
    const root = install();
    const { status, stdout } = run(root, [
      "console.write('[2026-');",
      "setTimeout(() => { console.write('12-18T13:00:00.000Z] delayed\\n'); process.exit(1); }, 350);",
    ].join('\n'), true);
    expect(status).toBe(1);
    const printed = stdout.split('\n').filter((line) => line !== '');
    expect(printed).toEqual([expect.stringMatching(/^\[\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z\] \[2026-12-18T13:00:00\.000Z\] delayed$/)]);
    expect(printed[0]).not.toStartWith('[2026-12-18T13:00:00.000Z]');
    expect(kept(root)!.lines).toEqual(printed);
  });
});

describe('a start that is no trial keeps nothing', () => {
  test('when no trial is under way', () => {
    const root = install(false);
    const { status, stdout } = run(root, "console.log('an ordinary start'); process.exit(1);");
    expect(status).toBe(1);
    expect(stdout).toContain('an ordinary start');
    expect(existsSync(installPaths(root).trialLog)).toBe(false);
  });

  test('when the trial under way is another release', () => {
    const root = install(false);
    appendJournal(root, { at: '2026-10-24T01:00:00.000Z', step: 'trial-start', from: '0.12.1', to: '0.14.0', outcome: 'ok', mark: 'm2' });
    const { status, stdout } = run(root, "console.log('not the release on trial'); process.exit(1);");
    expect(status).toBe(1);
    expect(stdout).toContain('not the release on trial');
    expect(existsSync(installPaths(root).trialLog)).toBe(false);
  });

  test("when current already names the release on trial, as after a commit whose journal line wasn't written", () => {
    const root = install();
    moveCurrent(root, '0.13.0');
    const { status, stdout } = run(root, "console.log('committed already'); process.exit(1);");
    expect(status).toBe(1);
    expect(stdout).toContain('committed already');
    expect(existsSync(installPaths(root).trialLog)).toBe(false);
  });

  test("when the journal can't be read, and the start goes on", () => {
    const root = install(false);
    writeFileSync(installPaths(root).journal, 'not json\n');
    const { status, stdout } = run(root, "console.log('the start goes on'); process.exit(7);");
    expect(status).toBe(7);
    expect(stdout).toContain('the start goes on');
    expect(existsSync(installPaths(root).trialLog)).toBe(false);
  });
});

test("a trial log that can't be written is said on stderr, and the exit goes on", () => {
  const root = install();
  mkdirSync(`${installPaths(root).trialLog}.tmp`);
  const { status, stderr } = run(root, "console.error('its last words'); process.exit(4);");
  expect(status).toBe(4);
  expect(stderr).toContain("[update] 0.13.0's last lines couldn't be kept for the release that falls back from it " +
    `(${installPaths(root).trialLog}): `);
  expect(existsSync(installPaths(root).trialLog)).toBe(false);
});

describe('the release that falls back', () => {
  const fallback = { v: 1, at: '2026-10-24T01:01:00.000Z', step: 'fallback', from: '0.13.0', to: '0.12.1', outcome: 'ok', reason: '0.13.0 ended before its commit', mark: 'm1' } as const;
  const logOf = (mark: string, release = '0.13.0'): TrialLog =>
    ({ v: 1, release, mark, lines: ['Fatal error: Error: no server'] });

  test('reads the trial log for its own fallback alone', () => {
    const root = install();
    expect(readTrialLog(root, fallback)).toBeNull();
    writeJsonAtomic(installPaths(root).trialLog, logOf('m1'));
    expect(readTrialLog(root, fallback)).toEqual(['Fatal error: Error: no server']);
    writeJsonAtomic(installPaths(root).trialLog, logOf('m0'));
    expect(readTrialLog(root, fallback)).toBeNull();
    writeJsonAtomic(installPaths(root).trialLog, logOf('m1', '0.14.0'));
    expect(readTrialLog(root, fallback)).toBeNull();
  });
});
