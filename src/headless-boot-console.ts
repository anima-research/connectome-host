/**
 * What a headless host says through console.error and console.warn before
 * its headless.log is open.
 *
 * runHeadless opens headless.log and routes those two console levels into it
 * (see headless.ts), but main() reaches runHeadless only after the recipe is
 * loaded, the framework is created (agent-framework connects its MCPL
 * servers there, and says "Failed to connect MCPL server …" and
 * "[mcpl] … tools/list failed" through console.error when one fails) and
 * started (an update trial's audit says its "[update]" lines there). Those
 * are the lines a /bug from a headless host is most often about, and before
 * this they reached the supervisor's stderr alone. main() installs this
 * capture as soon as the data directory exists; runHeadless takes the buffer
 * after its session marker, writes it, and routes the levels live from then.
 */
import { watchConsole } from './headless-console.js';
import { stampHeadlessOutput } from './headless-stamp.js';

export const MAX_BOOT_CONSOLE_LINES = 1_000;

export interface BootLine { text: string; at: string; printed: number }

let capture: { lines: BootLine[]; dropped: number; stop: () => void } | null = null;

export function captureBootConsole(install: () => void = stampHeadlessOutput): void {
  if (capture) return;
  install();
  const state: { lines: BootLine[]; dropped: number; stop: () => void } = { lines: [], dropped: 0, stop: () => {} };
  state.stop = watchConsole(({ method, text, at, printed }) => {
    if (method !== 'error' && method !== 'warn') return;
    if (state.lines.length < MAX_BOOT_CONSOLE_LINES) state.lines.push({ text: text.replace(/\n$/, ''), at, printed });
    else state.dropped++;
  });
  capture = state;
}

export function takeBootConsole(): { lines: BootLine[]; dropped: number } {
  const state = capture;
  if (!state) return { lines: [], dropped: 0 };
  capture = null;
  state.stop();
  return { lines: state.lines, dropped: state.dropped };
}
