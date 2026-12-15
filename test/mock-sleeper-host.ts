/** A stand-in for src/index.ts under src/sleeper.ts: one WebSocket server, a web port and a socket, and a framework with nothing to do. */
import { appendFileSync, existsSync, unlinkSync } from 'node:fs';
import { createServer } from 'node:net';
import { join } from 'node:path';
import { throughSleeper, watchForSleep } from '../src/sleep.ts';

const { url, webPort, wakeInMs, mode } = JSON.parse(process.env.FIXTURE!) as { url: string; webPort: number; wakeInMs?: number; mode?: string };
const dir = process.env.DATA_DIR!;
const say = (line: string): void => appendFileSync(join(dir, 'said'), `${line}\n`);
const starts = existsSync(join(dir, 'said'));
const sleep = { afterMinutes: 0.005, wakeBy: ['mail'] };
if (mode === 'restart' && starts) process.exit(75);

const { relay } = throughSleeper({ id: 'mail', url }, sleep) as { relay?: string };
const ws = new WebSocket(mode === 'direct' ? url : `${relay}${encodeURIComponent(url)}`, { headers: { Authorization: 'Bearer fixture' } } as never);
await new Promise((open) => ws.addEventListener('open', open, { once: true }));

const socketPath = join(dir, 'ipc.sock');
if (existsSync(socketPath)) unlinkSync(socketPath);
createServer((client) => { client.end(`ready ${process.pid}\n`); }).listen(socketPath);
const web = Bun.serve({ port: webPort, hostname: '127.0.0.1', fetch: async (req) => new Response(`${process.pid} ${await req.text()}`) });
let stopping = false;
// As the framework's stop does: it waits for the link to close.
const stop = async (code: number): Promise<void> => {
  if (stopping) return;
  stopping = true;
  const closed = new Promise((done) => ws.addEventListener('close', done, { once: true }));
  ws.close();
  await closed;
  await web.stop(true);
  say('stopped');
  process.exit(code);
};
process.on('SIGTERM', () => void stop(0));
let quiet = true;
// Work that shows itself just after the links were taken.
if (mode === 'late-work' && !starts) process.prependListener('message', () => { quiet = false; setTimeout(() => { quiet = true; }, 1_000); });

watchForSleep(sleep, {
  framework: () => ({
    listMcplServers: () => [],
    healthSnapshot: () => ({ agents: [{ name: 'a', providerAdmission: { auxiliaryInFlight: 0 }, upcomingWakes: [] }] }),
  }) as never,
  quiet: () => quiet,
  doors: () => [{ path: socketPath }, { host: '127.0.0.1', port: webPort }],
  stop: () => void stop(0),
  stopping: () => stopping,
  log: say,
});
if (wakeInMs !== undefined && !starts) {
  const send = process.send!.bind(process);
  process.send = ((message: { type: string; plan?: { wakeAt: number } }) => {
    if (message.plan) message.plan.wakeAt = Date.now() + wakeInMs;
    return send(message);
  }) as never;
}
say(`up ${process.pid}`);
