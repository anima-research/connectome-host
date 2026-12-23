import { test, expect } from 'bun:test';
import { REOPEN_NOTICE, ROLLOVER_NOTICE, reopenedLive, sessionMarker } from '../src/session-marker.js';

// The lines a reopened headless.log can open its session with, and what /bug
// makes of them: a session that begins with one of these is a run cut short.
const marker = sessionMarker(new Date('2026-12-18T00:00:00Z'));
const stamp = '[2026-12-18T00:00:01.000Z]';

test('each reopen notice is one /bug reads as the run being cut, in the first lines of its session', () => {
  for (const notice of [
    'headless.log was gone (deleted, or moved by something other than the host) and was opened anew',
    'headless.log is open from here; the 1234 bytes of lines before this went to stderr',
    'headless.log is open again; the 1048576 bytes of lines since a write to it failed went to stderr',
  ]) {
    expect(REOPEN_NOTICE.test(`${stamp} ${notice}`)).toBe(true);
    expect(reopenedLive(`\n${marker}\n${stamp} ${notice}\n${stamp} [host] ready\n`)).toBe(true);
  }
});

test('a rollover notice, and a failed-write gap line deeper in a session, are not a cut run', () => {
  const rollover = `${stamp} headless.log rolled over at 10485760 bytes; the lines before this are in headless.log.1`;
  expect(ROLLOVER_NOTICE.test(rollover)).toBe(true);
  expect(REOPEN_NOTICE.test(rollover)).toBe(false);
  const lines = [`\n${marker}`, `${stamp} headless start`, `${stamp} a`, `${stamp} b`, `${stamp} c`,
    `${stamp} headless.log is open again; the 10 bytes of lines since a write to it failed went to stderr`];
  expect(reopenedLive(lines.join('\n'))).toBe(false);
});
