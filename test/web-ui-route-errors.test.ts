import { afterEach, beforeEach, expect, spyOn, test } from 'bun:test';
import { join } from 'node:path';
import { BASIC, startObservedHost, type ObservedHost } from './web-ui-observed-host.js';

const SECRET = 'EACCES /srv/secret/creds.json';

let host: ObservedHost;
let log: ReturnType<typeof spyOn<Console, 'error'>>;
let thrown: unknown;

beforeEach(async () => {
  log = spyOn(console, 'error').mockImplementation(() => {});
  host = await startObservedHost({
    grants: { dashboard: ['health'] },
    framework: {
      getAllAgents: () => [{ name: 'main', getContextManager: () => undefined }],
    },
    config: {
      quotaMeter: { refresh: async () => { await Bun.sleep(1); throw thrown; } },
      credentials: { snapshot: () => { throw thrown; } },
    },
  });
});

afterEach(async () => {
  await host.stop();
  log.mockRestore();
});

for (const [path, how] of [['/quota', 'rejects'], ['/credential', 'throws']] as const) {
  for (const [what, value] of [
    ['an Error', new Error(SECRET)],
    ['a null-prototype object', Object.assign(Object.create(null), { message: SECRET })],
  ] as const) {
    test(`a route that ${how} ${what} (${path}) answers a generic JSON 500 and logs the error on the host`, async () => {
      thrown = value;
      const observer = await host.observer('dashboard');
      const token = observer.framesOf('observer-ack')[0]!.sessionToken as string;
      const callers: Record<string, string>[] = [{ cookie: `fkm_obs=${token}` }, { authorization: BASIC }];
      for (const headers of callers) {
        log.mockClear();
        const res = await fetch(`http://127.0.0.1:${host.port}${path}`, { headers });
        const body = await res.text();
        expect(res.status).toBe(500);
        expect(body).not.toContain(SECRET);
        expect(res.headers.get('content-type')).toContain('application/json');
        expect(JSON.parse(body)).toEqual({ error: "the request failed; the host's log says why" });
        expect(log.mock.calls).toEqual([['[webui] request failed:', value]]);
      }
      expect(host.module.clientWorkUnderWay()).toBe(0);
      observer.ws.close();

      // The server still upgrades a WebSocket after a failed request.
      (await host.operator()).ws.close();
    });
  }
}

// In a process of its own: `bun test` sets NODE_ENV, and fails a test in which
// Bun.serve's error handler throws. --no-env-file, or a .env could set NODE_ENV.
test("with NODE_ENV unset, a failed request whose error can't be logged shows none of it either", async () => {
  const script = `
    import { BASIC, startObservedHost } from ${JSON.stringify(join(import.meta.dir, 'web-ui-observed-host.ts'))};
    const host = await startObservedHost({
      grants: {},
      config: { quotaMeter: { refresh: async () => { throw new Error(${JSON.stringify(SECRET)}); } } },
    });
    console.error = () => { throw new Error(${JSON.stringify(SECRET)}); };
    const res = await fetch('http://127.0.0.1:' + host.port + '/quota', { headers: { authorization: BASIC } });
    const body = await res.text();
    await host.stop();
    process.stdout.write('ANSWER ' + JSON.stringify({ status: res.status, body }));
    process.exit(0);
  `;
  const { NODE_ENV: _, ...env } = process.env;
  const child = Bun.spawn([process.execPath, '--no-env-file', '-e', script], { env, stdout: 'pipe', stderr: 'ignore' });
  const out = await new Response(child.stdout).text();
  const answer = JSON.parse(out.slice(out.indexOf('ANSWER ') + 'ANSWER '.length)) as { status: number; body: string };
  expect(answer.status).toBe(500);
  expect(answer.body).not.toContain(SECRET);
  expect(answer.body).not.toContain('<html');
}, 20_000);
