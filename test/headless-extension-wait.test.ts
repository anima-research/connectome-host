import { expect, test } from 'bun:test';
import { spawn } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { SELF_RESTART_EXIT_CODE, SELF_RESTART_FILE } from '../src/self-restart.js';
import { RESTART_EXIT_CODE, readMark } from '../src/update/contract.js';

const RESTART = 'mock-headless-self-restart-child.ts';
const UPDATE = 'mock-headless-self-update-child.ts';
const RESTART_WAITS = 'the armed restart waits for work reported by extension';
const UPDATE_WAITS = '[update] the armed restart onto 0.15.0 waits for work reported by extension "memory"';

function start(fixture: string, args: string[], env: Record<string, string> = {}) {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'headless-extension-wait-')));
  const child = spawn(process.execPath, [join(import.meta.dir, fixture), ...args], {
    cwd: dir, env: { ...process.env, ...env, DATA_DIR: dir }, stdio: ['ignore', 'pipe', 'pipe'],
  });
  const watchdog = setTimeout(() => child.kill('SIGKILL'), 15_000);
  let output = '';
  child.stdout!.on('data', (c) => { output += c; });
  child.stderr!.on('data', (c) => { output += c; });
  const closed = new Promise<number | null>((resolve, reject) => {
    child.once('error', reject);
    child.once('close', (code) => { clearTimeout(watchdog); resolve(code); });
  });
  const read = (name: string): string => (existsSync(join(dir, name)) ? readFileSync(join(dir, name), 'utf8') : '');
  const logged = (text: string): number => read('headless.log').split(text).length - 1;
  return {
    dir, child, closed, read, logged,
    write: (name: string) => writeFileSync(join(dir, name), ''),
    until: async (what: string, check: () => boolean): Promise<void> => {
      while (!check()) {
        if (child.exitCode !== null || child.signalCode !== null) throw new Error(`the fixture ended before ${what}: ${output}`);
        await Bun.sleep(10);
      }
    },
    finish: async () => {
      if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
      await closed;
    },
  };
}

const held = (hold: string) => start(RESTART, ['held', hold], { FIXTURE_HOLD_UNTIL_RELEASED: '1' });
const lookedFor = (run: ReturnType<typeof start>, ms: number) =>
  run.until(`the host had asked for ${ms} ms`, () => Number(run.read('hold-looked')) >= ms);

test.concurrent('an armed restart waits for an extension\'s work past any quiet, names it once in the log, and goes when the count drops', async () => {
  const run = held('extension');
  try {
    await lookedFor(run, 1_500);
    expect(run.logged(`${RESTART_WAITS} "memory"`)).toBe(1);
    expect(run.read('headless.log')).toContain('with no time limit: lifecycle--restart with cancel: true disarms it; ' +
      'an ordinary stop of the host doesn\'t wait for it, and cuts it off');
    expect(run.logged('own Restart')).toBe(0);
    expect(run.read('stopped')).toBe('');
    run.write('release-hold');
    expect(await run.closed).toBe(SELF_RESTART_EXIT_CODE);
    expect([run.read('stopped'), run.read('claimed')]).toEqual(['idle', 'true']);
    expect(run.logged(RESTART_WAITS)).toBe(1);
  } finally {
    await run.finish();
  }
}, 20_000);

test.concurrent('a line for the same extension comes again at an interval while it holds the restart, with when the hold began', async () => {
  const run = start(RESTART, ['held', 'extension'], { FIXTURE_HOLD_UNTIL_RELEASED: '1', FIXTURE_WAIT_REPEAT_MS: '400' });
  try {
    await run.until('the log named the extension three times', () => run.logged(`${RESTART_WAITS} "memory"`) >= 3);
    const sinces = [...run.read('headless.log').matchAll(/reported by extension "memory" \(since (\S+)\)/g)].map((match) => match[1]);
    expect([...new Set(sinces)]).toHaveLength(1);
    expect(run.read('stopped')).toBe('');
  } finally {
    await run.finish();
  }
}, 20_000);

test.concurrent('two extensions that are at work in turn hold the restart, and don\'t write a line at each change', async () => {
  const run = held('extensions-in-turn');
  try {
    await lookedFor(run, 1_500);
    expect(run.logged(RESTART_WAITS)).toBe(1);
    expect(run.read('stopped')).toBe('');
    run.write('release-hold');
    expect(await run.closed).toBe(SELF_RESTART_EXIT_CODE);
  } finally {
    await run.finish();
  }
}, 20_000);

test.concurrent('a stop by signal doesn\'t wait for the work that holds an armed restart, and doesn\'t tell extensions it is claimed', async () => {
  const run = held('extension');
  try {
    await run.until('the restart said it waits', () => run.logged(RESTART_WAITS) > 0);
    run.child.kill('SIGTERM');
    expect(await run.closed).toBe(0);
    expect(run.read('claimed')).toBe('false');
    expect(JSON.parse(run.read(SELF_RESTART_FILE))).toMatchObject({ exitReason: 'SIGTERM', exitCode: 0 });
  } finally {
    await run.finish();
  }
}, 20_000);

for (const [what, fixture, args, code, who] of [
  ['an armed restart', RESTART, ['held', 'extension-unreadable'], SELF_RESTART_EXIT_CODE, 'the armed restart'],
  ['an armed update', UPDATE, ['extension-unreadable'], RESTART_EXIT_CODE, '[update] the armed restart onto 0.15.0'],
  ['--exit-when-idle', RESTART, ['quiet-exit', 'extension-unreadable'], 0, '--exit-when-idle'],
] as const) {
  test.concurrent(`a count that can't be read doesn't hold ${what}, and the log says why once`, async () => {
    const run = start(fixture, [...args]);
    try {
      expect(await run.closed).toBe(code);
      const said = `${who} doesn't wait for a count that can't be read: extension "memory": its reportWork function threw: the save failed`;
      expect([run.logged(said), run.logged('the save failed')]).toEqual([1, 1]);
      expect([run.read('stopped'), run.read('claimed')]).toEqual(['idle', 'true']);
    } finally {
      await run.finish();
    }
  }, 20_000);
}

for (const [what, fixture, args, code] of [
  ['an armed restart', RESTART, ['held', 'extension-silent'], SELF_RESTART_EXIT_CODE],
  ['an armed update', UPDATE, ['extension-silent'], RESTART_EXIT_CODE],
] as const) {
  test.concurrent(`an extension that reports nothing doesn't hold ${what}, and the log doesn't name it`, async () => {
    const run = start(fixture, [...args]);
    try {
      expect(await run.closed).toBe(code);
      expect(run.read('stopped')).toBe('idle');
      expect(run.logged('extension "memory"')).toBe(0);
    } finally {
      await run.finish();
    }
  }, 20_000);
}

test.concurrent('an armed update waits for an extension\'s work before it quiesces anything, names it once in the log, and goes when the count drops', async () => {
  const run = start(UPDATE, ['extension-at-work']);
  try {
    await run.until('the update said it waits', () => run.logged(UPDATE_WAITS) > 0);
    await Bun.sleep(1_000);
    expect([run.logged(UPDATE_WAITS), run.read('stopped'), existsSync(join(run.dir, 'quiesced'))]).toEqual([1, '', false]);
    run.write('ask-status');
    await run.until('the status was written', () => run.read('status') !== '');
    const since = /reported by extension "memory" \(since (\S+)\), with no time limit: lifecycle--update cancel disarms it; an ordinary stop of the host or a person's own Restart doesn't wait for it, and cuts it off/.exec(run.read('headless.log'))?.[1];
    expect(run.read('status')).toContain(`It waits now for work reported by extension "memory" (since ${since}), however long that takes. ` +
      'To get past it: the agent\'s own lifecycle--update cancel, or /update restart, which doesn\'t wait for that work and cuts it off.');
    run.write('release-extension');
    expect(await run.closed).toBe(RESTART_EXIT_CODE);
    expect([run.read('stopped'), run.read('claimed')]).toEqual(['idle', 'true']);
    expect(readMark(join(run.dir, 'install'))).toMatchObject({ to: '0.15.0', why: 'update' });
  } finally {
    await run.finish();
  }
}, 20_000);

test.concurrent('an operator\'s own Restart takes the armed update\'s place and doesn\'t wait for an extension\'s work', async () => {
  const run = start(UPDATE, ['extension-at-work']);
  try {
    await run.until('the update said it waits', () => run.logged(UPDATE_WAITS) > 0);
    run.write('operator-restart');
    expect(await run.closed).toBe(RESTART_EXIT_CODE);
    expect([run.read('stopped'), run.read('claimed')]).toEqual(['idle extension', 'false']);
  } finally {
    await run.finish();
  }
}, 20_000);
