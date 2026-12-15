import { afterAll, beforeAll, expect, test } from 'bun:test';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { ModuleContext } from '@animalabs/agent-framework';
import { WebUiModule, __getSharedServerPortForTests, stopWebUiServer } from '../src/modules/web-ui-module.js';
import { saveObserversFile } from '../src/modules/web-ui-observers.js';
import { loadExtensions } from '../src/extensions.js';
import { validateRecipe } from '../src/recipe.js';
import { makeKeypair } from './web-ui-observed-host.js';

const auth = { authorization: `Basic ${Buffer.from('admin:open-sesame').toString('base64')}` };
let dir: string;
let origin: string;
let module: WebUiModule;

/** What createFramework does on a start and on each session switch: load the extensions, then start the Web UI's module. */
async function open(session: string): Promise<void> {
  process.env.EXT_TEST_SESSION = session;
  const { webRoutes } = await loadExtensions(validateRecipe({
    name: 'r', agent: { systemPrompt: 'sys' }, extensions: { mic: { kind: 'module', path: join(dir, 'mic-extension.mjs') } },
  }));
  module = new WebUiModule({
    port: 0, host: '127.0.0.1', basicAuth: { username: 'admin', password: 'open-sesame' }, staticDir: dir,
    observersPath: join(dir, 'observers.json'), extensionRoutes: webRoutes,
  });
  await module.start({} as ModuleContext);
}

beforeAll(async () => {
  dir = mkdtempSync(join(tmpdir(), 'webui-ext-'));
  writeFileSync(join(dir, 'index.html'), '<!doctype html><title>t</title><body><div id="app"></div></body>');
  writeFileSync(join(dir, 'mic.js'), 'export const mic = 1;');
  writeFileSync(join(dir, 'mic-extension.mjs'), `export function register(api) {
    const session = process.env.EXT_TEST_SESSION;
    api.registerWebRoute('voice/transcribe', async (req) => new Response(session + ' ' + req.method + ' ' + await req.text()));
    api.registerWebRoute('broken', () => { throw new Error('boom'); });
    api.registerWebScript(${JSON.stringify(join(dir, 'mic.js'))});
  }`);
  saveObserversFile(join(dir, 'observers.json'), { observers: [{ key: makeKeypair().id, label: 'phone', scopes: ['health'] }] });
  await open('first');
  origin = `http://127.0.0.1:${__getSharedServerPortForTests()}`;
});

afterAll(async () => {
  delete process.env.EXT_TEST_SESSION;
  await module.stop();
  await stopWebUiServer();
  rmSync(dir, { recursive: true, force: true });
});

const at = async (path: string, init: RequestInit = {}) => {
  const res = await fetch(origin + path, init);
  return { status: res.status, type: res.headers.get('content-type'), text: await res.text() };
};
const post = (headers: Record<string, string>) => at('/ext/voice/transcribe', { method: 'POST', headers, body: 'audio' });

test("a route is the operator's alone, and a write needs the page's own origin", async () => {
  expect(await post({ ...auth, origin })).toMatchObject({ status: 200, text: 'first POST audio' });
  expect((await post({ origin })).status).toBe(401);
  expect((await at('/ext/scripts/2.js')).status).toBe(401);
  expect((await post(auth)).status).toBe(403);
  expect((await post({ ...auth, origin: 'http://evil.example.com' })).status).toBe(403);
});

test('an unknown route is a 404, and a handler that throws is a 500', async () => {
  expect((await at('/ext/nothing', { headers: auth })).status).toBe(404);
  expect(await at('/ext/broken', { headers: auth })).toMatchObject({ status: 500, text: '{"error":"the extension route failed"}' });
});

test("the operator's page loads each script after the app; an observer's page has none", async () => {
  for (const path of ['/', '/some/route']) {
    expect((await at(path, { headers: auth })).text).toEndWith('<div id="app"></div><script type="module" src="/ext/scripts/2.js"></script></body>');
    expect(await at(path)).toMatchObject({ status: 200, text: expect.not.stringContaining('<script') });
  }
  expect(await at('/ext/scripts/2.js', { headers: auth })).toEqual({ status: 200, type: 'text/javascript; charset=utf-8', text: 'export const mic = 1;' });
});

test('after a session switch the routes are those of the extensions loaded for it', async () => {
  await module.stop();
  await open('second');
  expect((await post({ ...auth, origin })).text).toBe('second POST audio');
});
