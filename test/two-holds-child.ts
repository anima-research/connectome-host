import { stampHeadlessOutput } from '../src/headless-stamp.js';

stampHeadlessOutput();
process.stdout.write('[2026-');
setTimeout(() => {
  if (process.argv[2] === 'console') console.log('between');
  else process.stdout.write('x] between\n');
  setTimeout(() => {
    process.stdout.write('[2026-');
    setTimeout(() => {
      process.stdout.write('12-18T13:00:00.000Z] second, continued 150 ms later\n');
      process.exit(0);
    }, 150);
  }, 100);
}, 100);
