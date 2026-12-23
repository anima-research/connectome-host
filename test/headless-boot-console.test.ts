import { test, expect } from 'bun:test';
import { captureBootConsole, takeBootConsole, MAX_BOOT_CONSOLE_LINES } from '../src/headless-boot-console.js';
import { consoleAdapter } from '../src/headless-console.js';

test('the boot capture keeps the console.error and console.warn lines the console printed, as printed and when, caps the buffer and stops at the take', () => {
  const printed: { stream: string; text: string; at: string }[] = [];
  const say = consoleAdapter((stream, text, at) => { printed.push({ stream, text: String(text), at }); });
  let installs = 0;
  captureBootConsole(() => { installs++; });
  captureBootConsole(() => { installs++; });
  expect(installs).toBe(1);
  say.error!('Failed to connect MCPL server "%s": %s', 'x', 'refused');
  say.warn!('[update]', 'audit', 3, 'z'.repeat(12_000));
  say.log!('[stdout] not an error');
  for (let i = 0; i < MAX_BOOT_CONSOLE_LINES; i++) say.error!('[mcpl] line', i);
  const boot = takeBootConsole();
  expect(boot.lines[0]).toEqual({ text: 'Failed to connect MCPL server "x": refused', at: printed[0]!.at, printed: Buffer.byteLength(printed[0]!.text) });
  expect(`${boot.lines[1]!.text}\n`).toBe(printed[1]!.text);
  expect(boot.lines[1]!.text).toContain(` ${'z'.repeat(12_000)}`);
  expect(boot.lines[2]!.text).toBe('[mcpl] line 0');
  expect(boot.lines[0]!.at).toBe(new Date(boot.lines[0]!.at).toISOString());
  expect(boot.lines).toHaveLength(MAX_BOOT_CONSOLE_LINES);
  expect(boot.dropped).toBe(2);
  expect(printed).toHaveLength(MAX_BOOT_CONSOLE_LINES + 3);
  say.error!('after');
  expect(printed.at(-1)!.text).toBe('after\n');
  expect(takeBootConsole()).toEqual({ lines: [], dropped: 0 });
});
