import { spawn, type ChildProcess } from 'node:child_process';
import { stampHeadlessOutput } from '../src/headless-stamp.js';

const mode = process.argv[2];
if (process.argv[3] !== 'plain') stampHeadlessOutput();
const custom = Symbol.for('nodejs.util.inspect.custom');

if (mode === 'hold') {
  process.stdout.write('[2026-');
  setTimeout(() => {
    process.stdout.write('12-18T13:00:00.000Z] split across a pause\n');
    process.stdout.write('[');
  }, 50);
  setTimeout(() => process.exit(0), 10_000);
} else if (mode === 'hooks') {
  let child: ChildProcess | undefined;
  console.log('parent', { [custom]: () => {
    child = spawn('/bin/sh', ['-c', 'sleep 0.1; echo child said this late'], { stdio: 'inherit' });
    return 'spawned a child';
  } });
  await new Promise((resolve) => child!.once('exit', resolve));
  console.log({ [custom]: () => {
    console.error('said first, from the hook');
    process.stderr.write('written first, from the hook\n');
    return 'said second';
  } });
  function traced(): void {
    console.log({ [custom]: () => { console.trace('a trace from a hook'); return 'traced'; } });
  }
  traced();
} else {
  let deep: Record<string, unknown> = { bottom: 'reached' };
  for (let i = 0; i < 5; i++) deep = { down: deep };
  console.log('object with a long string', { text: 'x'.repeat(12_000), list: Array.from({ length: 150 }, (_, i) => i), deep });
  console.error(new Error('an error'));
  console.warn('%s=%d %o', 'key', 3, { z: 1 });
  console.info('info');
  console.debug('debug');
  console.dir({ deep: { deeper: { deepest: 1 } } }, { depth: 0 });
  console.dirxml({ q: 1 });
  console.trace('a trace');
  console.table([{ a: 1, b: 'two' }]);
  console.group('a group');
  console.log('inside the group\nand its second line');
  console.groupEnd();
  console.count('counted');
  console.count('counted');
  console.countReset('counted');
  console.assert(false, 'an assertion');
  console.time('timed');
  console.timeEnd('timed');
  console.write('console.write\n');
  process.stdout.write('stdout partial ');
  console.error('on stderr');
  process.stdout.write('stdout rest\n');
  process.stdout.write('raw partial ');
  process.stderr.write('continued by a raw stderr write\n');
  process.stderr.write('[2026-');
  process.stderr.write('12-18T13:00:00.000Z] already stamped, in two writes\n');
  process.stdout.write('[');
}
