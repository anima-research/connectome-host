import { describe, test, expect } from 'bun:test';
import { spawn } from 'node:child_process';
import { closeSync, constants, existsSync, mkdtempSync, openSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { connectWhenAccepting } from './ipc-connect.js';
import { currentSession, parseErrorLog, type FrameScope } from '../src/bug-report.js';

const AT = '2026-12-18T13:37:14.123Z';
const STAMPED = /^\[\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z\] /;
const TWICE = /^\[\d{4}-[^\]]*Z\] \[\d{4}-[^\]]*Z\] /;
const STAMP_INSIDE = /.\[\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z\] /;
const RENDERED = `[zz-late] rendered render 1 ${'z'.repeat(12000)}`;

describe('/bug reads a stamped headless.log', () => {
  const scope: FrameScope = { hostRoot: '/host', tracked: null, packageRoots: new Map(), realpath: (file) => file };

  test('records are told apart by what their lines say, not by their times: an error written over several milliseconds keeps its frames, and records written in one millisecond stay apart', () => {
    const log = [
      `[${AT}] [mcpl] server "x": tools/list failed`,
      '[2026-12-18T13:37:14.100Z] TypeError: bad',
      '[2026-12-18T13:37:14.101Z] second line of the message',
      '[2026-12-18T13:37:14.102Z]     at run (/host/src/a.ts:10:5)',
      '[2026-12-18T13:37:14.103Z]     at main (/host/src/b.ts:20:7)',
      `[${AT}] RangeError: unframed`,
      `[${AT}] [gate] held`,
      `[${AT}] SyntaxError: said in the same millisecond`,
      `[${AT}]     at parse (/host/src/c.ts:1:1)`,
    ].join('\n');
    const parsed = parseErrorLog(log, scope, { everyLineStamped: true });
    expect([...parsed.tags]).toEqual([['mcpl', 1], ['gate', 1]]);
    expect(parsed.errors.map((e) => [e.className, e.frames])).toEqual([
      ['TypeError', ['connectome-host/src/a.ts:10', 'connectome-host/src/b.ts:20']],
      ['RangeError', []],
      ['SyntaxError', ['connectome-host/src/c.ts:1']],
    ]);
  });

  test('a log that stamps only the first line of each record, as tui-error.log does, still starts a record at each stamped line, whatever its time', () => {
    const log = [
      `[${AT}] TypeError: unframed`,
      `[${AT}] a record of its own`,
      '    at stray (/host/src/c.ts:1:1)',
    ].join('\n');
    expect(parseErrorLog(log, scope).errors.map((e) => [e.className, e.frames])).toEqual([
      ['TypeError', []],
      ['an unnamed error', ['connectome-host/src/c.ts:1']],
    ]);
  });
});

const REPO_ROOT = resolve(import.meta.dir, '..');
const INDEX_PATH = join(REPO_ROOT, 'src', 'index.ts');

const EXTENSION = `
const at = () => new Date().toISOString();
console.log('[zz-boot] console.log');
console.info('[zz-boot] console.info');
console.debug('[zz-boot] console.debug');
console.warn('[zz-boot] console.warn');
console.error('[zz-boot] console.error first\\nsecond line');
process.stdout.write('[zz-boot] stdout partial ');
process.stdout.write('continued\\n');
process.stderr.write('[' + at() + '] [zz-boot] already stamped\\n');
process.stdout.write('[zz-boot] shared partial ');
console.error('[zz-boot] said on stderr');
process.stdout.write('[zz-boot] shared rest\\n');
process.stdout.write('[zz-boot] raw partial ');
process.stderr.write('[zz-boot] raw continued on stderr\\n');
const bootIso = at();
process.stderr.write('[' + bootIso.slice(0, 5));
process.stderr.write(bootIso.slice(5) + '] [zz-boot] split stamp\\n');
console.dir({ zzBoot: 'dir' });
const socket = process.env.DATA_DIR + '/ipc.sock';
const { existsSync, writeFileSync } = await import('node:fs');
const wait = setInterval(() => {
  if (!existsSync(socket)) return;
  clearInterval(wait);
  console.log('[zz-late] console.log');
  console.info('[zz-late] console.info');
  console.warn('[zz-late] console.warn');
  console.error('[zz-late] console.error first\\nsecond line');
  process.stdout.write('[zz-late] stdout partial ');
  process.stdout.write('continued\\n');
  process.stderr.write('[zz-late] stderr one\\n[zz-late] stderr two\\n');
  process.stderr.write('[' + at() + '] [zz-late] already stamped\\n');
  const lateIso = at();
  process.stderr.write('[' + lateIso.slice(0, 5));
  process.stderr.write(lateIso.slice(5) + '] [zz-late] split stamp\\n');
  console.dir({ zzLate: 'dir' });
  console.trace('[zz-late] trace');
  console.table([{ zz: 1 }]);
  console.count('[zz-late] count');
  console.assert(false, '[zz-late] assert');
  console.group('[zz-late] group');
  console.log('[zz-late] in group');
  console.groupEnd();
  console.log({ zzLong: 'y'.repeat(10500) });
  const conversation = Array.from({ length: 2000 }, (_, i) => ({ role: 'user', content: [{ type: 'text', text: 'ZZ_CONVERSATION_MARKER ' + i }] }));
  console.error('[zz-late] retrieval failed:', Object.assign(new Error('400 the provider refused it'), { rawRequest: { model: 'm', messages: conversation } }));
  let renders = 0;
  console.error('[zz-late] rendered', { [Symbol.for('nodejs.util.inspect.custom')]: () => 'render ' + ++renders }, 'z'.repeat(12000));
  writeFileSync(process.env.DATA_DIR + '/said.txt', 'done');
}, 20);
wait.unref?.();
export function register() {}
`;

test('a headless host puts the time on each console and stdio line, in headless.log and in the startup.log its descriptors point to', async () => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'headless-stamp-')));
  const startupPath = join(dir, 'startup.log');
  try {
    writeFileSync(join(dir, 'ext.mjs'), EXTENSION);
    writeFileSync(join(dir, 'recipe.json'), JSON.stringify({
      name: 'Stamp Test',
      agent: { name: 'stamp', systemPrompt: 'never asked to infer in this test' },
      modules: { subagents: false, lessons: false, retrieval: false, wake: false, workspace: false },
      extensions: { probe: { kind: 'module', path: join(dir, 'ext.mjs') } },
    }));
    const fd = openSync(startupPath, constants.O_WRONLY | constants.O_APPEND | constants.O_CREAT, 0o666);
    const child = spawn(process.execPath, [INDEX_PATH, join(dir, 'recipe.json'), '--headless'], {
      cwd: dir,
      env: { ...process.env, ANTHROPIC_API_KEY: 'sk-test-headless-stamp', DATA_DIR: dir },
      stdio: ['ignore', fd, fd],
      detached: false,
    });
    closeSync(fd);
    const exited = new Promise<number | null>((done) => child.once('exit', (code) => done(code)));
    try {
      const deadline = performance.now() + 20_000;
      while (!existsSync(join(dir, 'said.txt'))) {
        if (child.exitCode !== null) throw new Error(`host exited: ${readFileSync(startupPath, 'utf8')}`);
        if (performance.now() >= deadline) throw new Error(`no lines said: ${readFileSync(startupPath, 'utf8')}`);
        await new Promise((r) => setTimeout(r, 25));
      }
      const socket = await connectWhenAccepting(join(dir, 'ipc.sock'));
      socket.write('{"type":"shutdown"}\n');
      const timer = setTimeout(() => child.kill('SIGKILL'), 10_000);
      expect(await exited).toBe(0);
      clearTimeout(timer);
      socket.destroy();
    } finally {
      if (child.exitCode === null) child.kill('SIGKILL');
    }

    const startup = readFileSync(startupPath, 'utf8');
    const startupLines = startup.split('\n').filter((line) => line !== '');
    for (const line of startupLines) {
      expect(line).toMatch(STAMPED);
      expect(line).not.toMatch(TWICE);
      expect(line).not.toMatch(STAMP_INSIDE);
    }
    const startupBody = startupLines.map((line) => line.replace(STAMPED, ''));
    for (const said of [
      '[zz-boot] shared partial ', '[zz-boot] said on stderr', '[zz-boot] shared rest',
      '[zz-boot] raw partial [zz-boot] raw continued on stderr', '[zz-boot] split stamp', "{ zzBoot: 'dir' }",
      "{ zzLate: 'dir' }", '[zz-late] trace', '│ 0 │ 1  │', '[zz-late] count: 1', '[zz-late] assert', '[zz-late] group',
      '  [zz-late] in group', `  zzLong: '${'y'.repeat(10000)}'... 500 more characters`, RENDERED,
      '[zz-late] retrieval failed: Error: 400 the provider refused it',
    ]) {
      expect([said, startupBody.filter((line) => line === said).length]).toEqual([said, 1]);
    }
    const traced = startupBody.indexOf('[zz-late] trace');
    expect(startupBody[traced + 1]).toContain('ext.mjs');
    expect(startup).not.toContain('src/headless-console.ts');
    expect(startup).not.toContain('render 2');
    expect(startup).not.toContain('ZZ_CONVERSATION_MARKER');
    const lineAt = (body: string[], text: string) => body.findIndex((line) => line === text);
    const sharedAt = lineAt(startupBody, '[zz-boot] shared partial ');
    expect(startupBody.slice(sharedAt, sharedAt + 3)).toEqual(['[zz-boot] shared partial ', '[zz-boot] said on stderr', '[zz-boot] shared rest']);
    for (const said of [
      '[zz-boot] console.log', '[zz-boot] console.info', '[zz-boot] console.debug', '[zz-boot] console.warn',
      '[zz-boot] console.error first', 'second line', '[zz-boot] stdout partial continued', '[zz-boot] already stamped',
      '[zz-late] console.log', '[zz-late] console.info', '[zz-late] console.warn', '[zz-late] console.error first',
    ]) {
      expect(startupLines.some((line) => line.replace(STAMPED, '') === said)).toBe(true);
    }

    const session = currentSession(readFileSync(join(dir, 'headless.log'), 'utf8'));
    const lines = session.split('\n').filter((line) => line !== '');
    expect(lines.length).toBeGreaterThan(5);
    for (const line of lines) {
      expect(line).toMatch(STAMPED);
      expect(line).not.toMatch(TWICE);
    }
    const body = lines.map((line) => line.replace(STAMPED, ''));
    for (const said of [
      '[zz-boot] console.warn', '[zz-boot] console.error first', 'second line',
      '[zz-late] console.warn', '[zz-late] console.error first',
      '[zz-late] stdout partial continued', '[zz-late] stderr one', '[zz-late] stderr two', '[zz-late] already stamped',
      '[zz-late] split stamp', RENDERED, '[zz-late] retrieval failed: Error: 400 the provider refused it',
    ]) {
      expect(body).toContain(said);
    }
    expect(session).not.toContain('render 2');
    expect(session).not.toContain('ZZ_CONVERSATION_MARKER');
    expect(session).toContain('... 1900 more items');
    const renderedAt = (text: string[]) => text.find((line) => line.endsWith(RENDERED))!.slice(0, 26);
    expect(renderedAt(lines)).toBe(renderedAt(startupLines));
    const timeOf = (said: string) => Date.parse(lines[body.findIndex((line) => line.startsWith(said))]!.slice(1, 25));
    expect(timeOf('[zz-boot] console.error first')).toBeLessThan(timeOf('headless start pid='));
    expect(parseErrorLog(session, { hostRoot: REPO_ROOT, tracked: null, packageRoots: new Map(), realpath: (f) => f }, { everyLineStamped: true }).otherTags)
      .toBeGreaterThanOrEqual(6);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}, 40_000);
