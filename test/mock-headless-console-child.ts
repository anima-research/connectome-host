import { captureBootConsole } from '../src/headless-boot-console.ts';
import { watchConsole } from '../src/headless-console.ts';
import { runHeadless, endHeadlessLog } from '../src/headless.ts';
import type { AppContext } from '../src/index.ts';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';

// A headless host that says console lines while it boots, as agent-framework
// does when an MCPL server fails to connect, and more once it is up, as the
// host and agent-framework do ([mcpl], [gate], [inference-failed] …).
// main() installs the capture once the data directory exists; this child does
// the same before its boot lines. With BURST set, once up it says that many
// lines in one go (crossing the log's cap when the test sized the log near
// it) and then exits the way main().catch does: endHeadlessLog, process.exit.
// With PULSE set, once up it says that many lines of about a KB every 20 ms
// until it is shut down, and writes the count so far to pulses.txt, so a test
// can move or delete the log under it and wait for a MiB of lines to pass.
captureBootConsole();
if (process.env.SLOW_WATCHER) {
  watchConsole(({ text, at }) => {
    if (!text.startsWith('[probe] timed')) return;
    writeFileSync(join(process.env.DATA_DIR!, 'timed-at.txt'), at);
    const until = performance.now() + 30;
    while (performance.now() < until);
  });
}
console.error('Failed to connect MCPL server "zz-boot": connection refused');
console.error('[mcpl] server "zz-boot": tools/list failed: not connected');
const burst = Number(process.env.BURST ?? 0);
const pulse = Number(process.env.PULSE ?? 0);
const crossing = Number(process.env.CROSSING ?? 0);
const running = runHeadless({
  recipe: { name: 'console-probe', agent: { name: 'agent' } },
  framework: {
    getAllAgents: () => [{ name: 'agent', state: { status: 'idle' } }],
    getAllModules: () => [],
    getHostModeStatus: () => ({ drained: true, activeTurnAgents: [], parkedAdmissions: 0, gatedRequests: 0, backgroundScripts: 0 }),
    getQueueDepth: () => 0,
    onTrace: () => () => {},
    async stop() {},
  },
} as unknown as AppContext, []);
setTimeout(async () => {
  console.error('[probe] zz-console-error line %d', 1);
  console.warn('[probe] zz-console-warn line');
  console.error('[mcpl] server "zz-boot": tools/list failed: still not connected');
  if (process.env.SLOW_WATCHER) console.error('[probe] timed');
  if (process.env.PARTIAL) {
    process.stdout.write('[probe] partial ');
    await new Promise((resolve) => setTimeout(resolve, 150));
    console.error('[probe] console line after a partial');
    process.stdout.write('[probe] second partial ');
    writeFileSync(join(process.env.DATA_DIR!, 'partial.txt'), 'said');
  }
  if (crossing > 0) {
    process.stdout.write('[probe] crossing ');
    process.stdout.write(`${'x'.repeat(crossing)} continued\n`);
    process.stdout.write('[probe] after the crossing\n');
  }
  if (process.env.TRAILING) {
    process.stdout.write('[2026-');
    process.stdout.write('12-18T13:00:00.000Z] [probe] a time split over two writes\n');
    process.stdout.write('[');
    await endHeadlessLog();
    process.exit(1);
  }
  if (burst > 0) {
    for (let i = 1; i <= burst; i++) console.error(`[probe] burst ${i} ${'x'.repeat(80)}`);
    await endHeadlessLog();
    process.exit(1);
  }
  if (pulse > 0) {
    let n = 0;
    setInterval(() => {
      for (let i = 0; i < pulse; i++) console.error(`[probe] pulse ${++n} ${'x'.repeat(1000)}`);
      writeFileSync(join(process.env.DATA_DIR!, 'pulses.txt'), `${n}\n`);
    }, 20);
  }
}, burst > 0 || process.env.TRAILING ? 1500 : 100);
await running;
