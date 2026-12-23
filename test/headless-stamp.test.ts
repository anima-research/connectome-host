import { describe, test, expect } from 'bun:test';
import { spawn, spawnSync } from 'node:child_process';
import { closeSync, constants, existsSync, mkdtempSync, openSync, readFileSync, readSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { LineStamper, LINE_STAMP, couldOpenStamp, writeAll } from '../src/headless-stamp.js';

const AT = '2026-12-18T13:37:14.123Z';
const text = (bytes: Uint8Array) => Buffer.from(bytes).toString('utf8');

describe('LineStamper', () => {
  test('puts the time at each line start, and none on a write that continues a partial line', () => {
    const line = new LineStamper();
    expect(text(line.take(Buffer.from('one\ntwo\n'), AT))).toBe(`[${AT}] one\n[${AT}] two\n`);
    expect(text(line.take(Buffer.from('partial '), AT))).toBe(`[${AT}] partial `);
    expect(text(line.take(Buffer.from('continued\nnext'), AT))).toBe(`continued\n[${AT}] next`);
    expect(text(line.take(Buffer.from('\n'), AT))).toBe('\n');
    expect(text(line.take(Buffer.from('\n'), AT))).toBe(`[${AT}] \n`);
    expect(text(line.take(Buffer.from('héllo\n'), AT))).toBe(`[${AT}] héllo\n`);
  });

  test('a line that opens with a time keeps just that one, however its writes split it', () => {
    const own = '[2026-12-18T13:00:00.000Z] user line\n';
    for (let cut = 1; cut < own.length; cut++) {
      const line = new LineStamper();
      const first = text(line.take(Buffer.from(own.slice(0, cut)), AT));
      const second = text(line.take(Buffer.from(own.slice(cut)), AT));
      expect(first + second).toBe(own);
    }
    expect(LINE_STAMP.test(own)).toBe(true);
  });

  test('a line start held because it could open a time is stamped once it cannot, or when flushed', () => {
    const line = new LineStamper();
    expect(text(line.take(Buffer.from('[2026-'), AT))).toBe('');
    expect(line.holding).toBe(true);
    expect(text(line.take(Buffer.from('x] not a time\n'), '2026-12-18T13:37:15.000Z'))).toBe(`[${AT}] [2026-x] not a time\n`);
    expect(text(line.take(Buffer.from('['), AT))).toBe('');
    expect(text(line.flush())).toBe(`[${AT}] [`);
    expect(line.holding).toBe(false);
    expect(text(line.take(Buffer.from('more\n'), AT))).toBe('more\n');
    expect(couldOpenStamp('[2026-12-18T13:00:00.12')).toBe(true);
    expect(couldOpenStamp('[2026-12-18T13:00:00Z]')).toBe(true);
    expect(couldOpenStamp('[2026-12-18T13:00:00Z]x')).toBe(false);
    expect(couldOpenStamp('[info]')).toBe(false);
  });

  test('a whole line taken mid-line ends that line and opens its own with its time; at a line start it is taken as a write is (R1-3)', () => {
    const later = '2026-12-18T13:37:16.000Z';
    const line = new LineStamper();
    expect(text(line.takeLines(Buffer.from('first\n'), AT))).toBe(`[${AT}] first\n`);
    expect(text(line.take(Buffer.from('downloading model... '), AT))).toBe(`[${AT}] downloading model... `);
    expect(text(line.takeLines(Buffer.from('shutdown: SIGTERM\ntwo lines\n'), later))).toBe(`\n[${later}] shutdown: SIGTERM\n[${later}] two lines\n`);
    expect(text(line.take(Buffer.from('[2026-'), AT))).toBe('');
    expect(text(line.takeLines(Buffer.from('own\n'), later))).toBe(`[${AT}] [2026-\n[${later}] own\n`);
    expect(line.holding).toBe(false);
    expect(text(line.takeLines(Buffer.from(`[${AT}] already timed\n`), later))).toBe(`[${AT}] already timed\n`);
    expect(text(line.take(Buffer.from('raw '), later))).toBe(`[${later}] raw `);
    expect(text(line.take(Buffer.from('continues\n'), AT))).toBe('continues\n');
  });

  test('a line state shared by two writers: one continuing the other\'s partial line adds no time inside it', () => {
    const shared = new LineStamper();
    const out = [
      shared.take(Buffer.from('partial '), AT),
      shared.take(Buffer.from('from the other writer\n'), AT),
      shared.take(Buffer.from('rest\n'), AT),
    ].map(text).join('');
    expect(out).toBe(`[${AT}] partial from the other writer\n[${AT}] rest\n`);
  });
});

const CORPUS = join(import.meta.dir, 'console-corpus.ts');
const STAMPED = /^\[\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z\] /;

function run(dir: string, mode: string, plain = false): string {
  const path = join(dir, `${mode}-${plain ? 'plain' : 'stamped'}.out`);
  const fd = openSync(path, 'w');
  try {
    const r = spawnSync(process.execPath, [CORPUS, mode, ...(plain ? ['plain'] : [])], { cwd: dir, stdio: ['ignore', fd, fd], timeout: 20_000 });
    expect(r.status).toBe(0);
  } finally {
    closeSync(fd);
  }
  return readFileSync(path, 'utf8');
}

test('the headless console prints each call once, with one time at the start of each line, stdout and stderr sharing one file (#836)', () => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'headless-stamp-')));
  try {
    const stamped = run(dir, 'corpus');
    const lines = stamped.split('\n');
    for (const line of lines) expect(line).toMatch(STAMPED);
    const said = lines.map((line) => line.replace(STAMPED, '')).join('\n').replace(/^\[\d+\.\d{2}ms\] timed$/m, '[N.NNms] timed');
    const list = Array.from({ length: 100 }, (_, i) => String(i).padStart(2));
    const rows = Array.from({ length: 9 }, (_, r) => `    ${list.slice(r * 12, r * 12 + 12).join(', ')},`);
    expect(said).toBe([
      'object with a long string {',
      `  text: '${'x'.repeat(10_000)}'... 2000 more characters,`,
      '  list: [',
      ...rows,
      '    ... 50 more items',
      '  ],',
      '  deep: { down: { down: [Object] } }',
      '}',
      'Error: an error',
      `    at ${CORPUS}:35:21`,
      'key=3 { z: 1 }',
      'info',
      'debug',
      '{ deep: [Object] }',
      '{ q: 1 }',
      'a trace',
      `      at ${CORPUS}:41:11`,
      '┌───┬───┬─────┐',
      '│   │ a │ b   │',
      '├───┼───┼─────┤',
      '│ 0 │ 1 │ two │',
      '└───┴───┴─────┘',
      'a group',
      '  inside the group',
      '  and its second line',
      'counted: 1',
      'counted: 2',
      'an assertion',
      '[N.NNms] timed',
      'console.write',
      'stdout partial ',
      'on stderr',
      'stdout rest',
      'raw partial continued by a raw stderr write',
      'already stamped, in two writes',
      '[',
    ].join('\n'));
    expect(stamped).toContain('\n[2026-12-18T13:00:00.000Z] already stamped, in two writes\n');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}, 30_000);

test('stamped, what Bun printed for console calls made from inside an inspect hook comes out byte for byte, in its order, a child started there keeps its output, and a trace from there shows the caller\'s frames alone (#836)', () => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'headless-stamp-')));
  try {
    const plain = run(dir, 'hooks', true);
    const stamped = run(dir, 'hooks');
    expect(stamped.split('\n').map((line) => line.replace(STAMPED, '')).join('\n')).toBe(plain);
    expect(plain).toContain('parent spawned a child\nchild said this late\nsaid first, from the hook\nwritten first, from the hook\nsaid second\na trace from a hook\n');
    expect(plain).toMatch(/a trace from a hook\n {6}at \[nodejs\.util\.inspect\.custom\] \([^)]*\)\n {6}at traced \([^)]*\)\n {6}at [^\n]*\ntraced\n$/);
    for (const line of stamped.split('\n').filter((line) => line !== '' && line !== 'child said this late')) expect(line).toMatch(STAMPED);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}, 30_000);

test('a time split over two writes a moment apart (shorter than the hold) is kept as the line\'s one time, and a line start held because it could open one reaches the output with its time within a moment, while the process runs on (#836)', async () => {
  const child = spawn(process.execPath, [CORPUS, 'hold'], { stdio: ['ignore', 'pipe', 'inherit'] });
  try {
    const said = await new Promise<string>((resolve, reject) => {
      let out = '';
      const limit = setTimeout(() => reject(new Error(`nothing within 3 s: ${JSON.stringify(out)}`)), 3_000);
      child.stdout!.on('data', (chunk) => {
        out += chunk;
        if (out.endsWith('[')) { clearTimeout(limit); resolve(out); }
      });
    });
    expect(said).toMatch(/^\[2026-12-18T13:00:00\.000Z\] split across a pause\n\[\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z\] \[$/);
    expect(child.exitCode).toBeNull();
  } finally {
    child.kill('SIGKILL');
  }
}, 10_000);

function drain(fd: number): string {
  const buf = Buffer.alloc(1 << 16);
  let read = '';
  for (;;) {
    try {
      const n = readSync(fd, buf, 0, buf.length, null);
      if (n === 0) return read;
      read += buf.toString('utf8', 0, n);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'EAGAIN') return read;
      throw err;
    }
  }
}

function fifoPair(): { dir: string; reader: number; writer: number; close: () => void } {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'headless-stamp-')));
  const fifo = join(dir, 'fifo');
  expect(spawnSync('mkfifo', [fifo]).status).toBe(0);
  const reader = openSync(fifo, constants.O_RDONLY | constants.O_NONBLOCK);
  const writer = openSync(fifo, constants.O_WRONLY | constants.O_NONBLOCK);
  let closed = false;
  return {
    dir, reader, writer,
    close: () => {
      if (closed) return;
      closed = true;
      closeSync(writer);
      closeSync(reader);
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

async function readUntil(fd: number, done: (read: string) => boolean, limitMs = 5_000): Promise<string> {
  let read = '';
  const until = performance.now() + limitMs;
  while (!done(read) && performance.now() < until) {
    read += drain(fd);
    if (!done(read)) await sleep(5);
  }
  return read;
}

test('through the console: with a stalled pipe the call waits for the reader, as Bun\'s console did, and every line reaches it, in order and with its time, once it reads again (R1-2)', async () => {
  const { dir, reader, writer, close } = fifoPair();
  const result = join(dir, 'result.json');
  const child = spawn(process.execPath, [join(import.meta.dir, 'console-stall-child.ts'), result], { stdio: ['ignore', writer, 'inherit'] });
  try {
    await sleep(500);
    expect(existsSync(result)).toBe(false);
    const read = await readUntil(reader, (read) => read.endsWith('line 90\n'), 10_000);
    const lines = read.split('\n').filter((line) => line !== '');
    expect(lines.map((line) => line.replace(LINE_STAMP, ''))).toEqual([
      `long ${'z'.repeat(200_000)}`,
      ...Array.from({ length: 90 }, (_, i) => `line ${i + 1}`),
    ]);
    for (const line of lines) expect(line).toMatch(LINE_STAMP);
    const until = performance.now() + 10_000;
    while (!existsSync(result) && performance.now() < until) await sleep(10);
    const { took } = JSON.parse(readFileSync(result, 'utf8')) as { took: number };
    expect(took).toBeGreaterThan(400);
  } finally {
    child.kill('SIGKILL');
    close();
  }
}, 20_000);

test('a descriptor that takes no more: writeAll waits for the reader and, once it reads again, every byte arrives in order (R1-2)', async () => {
  const { dir, writer, close } = fifoPair();
  const kept = realpathSync(mkdtempSync(join(tmpdir(), 'headless-stamp-out-')));
  const out = join(kept, 'out');
  const cat = spawn('sh', ['-c', 'exec 3< "$1"; sleep 0.3; exec cat <&3 > "$2"', 'sh', join(dir, 'fifo'), out], { stdio: 'ignore' });
  const exited = new Promise<number | null>((resolve) => cat.once('exit', resolve));
  try {
    const line = (n: number) => `line ${String(n).padStart(4, '0')} ${'x'.repeat(980)}\n`;
    let sent = '';
    for (let n = 1; n <= 200; n++) sent += line(n);
    sent += `${'y'.repeat(200_000)}\n`;
    const before = performance.now();
    writeAll(writer, Buffer.from(sent));
    expect(performance.now() - before).toBeGreaterThan(200);
    close();
    expect(await exited).toBe(0);
    expect(readFileSync(out, 'utf8')).toBe(sent);
  } finally {
    cat.kill('SIGKILL');
    close();
    rmSync(kept, { recursive: true, force: true });
  }
});

test('a descriptor that answers EAGAIN 15,000 times before taking anything and 5,000 more after a partial write: writeAll keeps waiting, past where the earlier cutoff gave up, and every byte arrives in order (R2-3)', () => {
  const sent = Buffer.from(Array.from({ length: 300 }, (_, n) => `line ${n} ${'x'.repeat(50)}\n`).join(''));
  const got: Buffer[] = [];
  let refusals = 0;
  let waits = 0;
  const write = (_fd: number, bytes: Uint8Array, offset: number, length: number): number => {
    if (refusals < 15_000 || (got.length > 0 && refusals < 20_000)) {
      refusals++;
      throw Object.assign(new Error('EAGAIN: resource temporarily unavailable, write'), { code: 'EAGAIN' });
    }
    const taken = Math.min(length, 4_096);
    got.push(Buffer.from(bytes.subarray(offset, offset + taken)));
    return taken;
  };
  writeAll(99, sent, write, () => { waits++; });
  expect(refusals).toBe(20_000);
  expect(waits).toBe(20_000);
  expect(Buffer.concat(got).equals(sent)).toBe(true);
});

test('a write that fails for a reason other than EAGAIN ends writeAll without waiting', () => {
  let waits = 0;
  let calls = 0;
  writeAll(99, Buffer.from('x\n'), () => { calls++; throw Object.assign(new Error('EPIPE'), { code: 'EPIPE' }); }, () => { waits++; });
  expect(calls).toBe(1);
  expect(waits).toBe(0);
});

const TIME = String.raw`\[\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z\] `;

for (const [between, first] of [
  ['console', String.raw`${TIME}\[2026-\n${TIME}between\n`],
  ['raw', String.raw`${TIME}\[2026-x\] between\n`],
] as const) {
  test(`two held line starts, a ${between} line resolving the first: the second is held for its own 250 ms, not what was left of the first one's, and its line keeps its one time (R2-2)`, () => {
    const r = spawnSync(process.execPath, [join(import.meta.dir, 'two-holds-child.ts'), between], { stdio: ['ignore', 'pipe', 'inherit'], timeout: 20_000 });
    expect(r.status).toBe(0);
    expect(r.stdout.toString('utf8')).toMatch(new RegExp(`^${first}\\[2026-12-18T13:00:00\\.000Z\\] second, continued 150 ms later\\n$`));
  }, 30_000);
}
