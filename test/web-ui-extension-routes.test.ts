import { describe, test, expect, beforeAll, afterAll } from 'bun:test';
import { mkdtempSync, writeFileSync, mkdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { ModuleContext } from '@animalabs/agent-framework';
import { WebUiModule, __getSharedServerPortForTests, stopWebUiServer } from '../src/modules/web-ui-module.js';
import type { WebRouteHandler } from '../src/extensions.js';

const USER = 'admin';
const PASS = 'open-sesame';
const auth = { authorization: `Basic ${Buffer.from(`${USER}:${PASS}`).toString('base64')}` };
let tmp: string;
let port: number;
let module: WebUiModule;
const seen: string[] = [];

beforeAll(async () => {
  tmp = mkdtempSync(join(tmpdir(), 'webui-ext-'));
  const staticRoot = join(tmp, 'web-bundle');
  mkdirSync(staticRoot, { recursive: true });
  writeFileSync(join(staticRoot, 'index.html'), '<!doctype html><title>t</title><body><div id="app"></div></body>');
  const script = join(tmp, 'mic.js');
  writeFileSync(script, 'export const mic = 1;');
  const routes = new Map<string, WebRouteHandler>([
    ['voice/transcribe', async (req) => { seen.push(`${req.method} ${await req.text()}`); return Response.json({ text: 'hello' }); }],
    ['broken', () => { throw new Error('boom'); }],
  ]);
  module = new WebUiModule({
    port: 0, host: '127.0.0.1', basicAuth: { username: USER, password: PASS }, staticDir: staticRoot,
    extensionRoutes: routes, extensionScripts: [script],
  });
  await module.start({} as ModuleContext);
  port = __getSharedServerPortForTests()!;
});

afterAll(async () => {
  await module.stop();
  await stopWebUiServer();
  rmSync(tmp, { recursive: true, force: true });
});

const at = (path: string, init: RequestInit = {}) => fetch(`http://127.0.0.1:${port}${path}`, init);

describe('extension web routes', () => {
  test('a route answers the operator, any method, and a write needs the page\'s own origin', async () => {
    const own = { ...auth, origin: `http://127.0.0.1:${port}` };
    const posted = await at('/ext/voice/transcribe', { method: 'POST', headers: own, body: 'audio' });
    expect(posted.status).toBe(200);
    expect(await posted.json()).toEqual({ text: 'hello' });
    expect(seen).toEqual(['POST audio']);
    expect((await at('/ext/voice/transcribe', { method: 'POST', headers: auth, body: 'x' })).status).toBe(403);
    expect((await at('/ext/voice/transcribe', { method: 'POST', headers: { ...auth, origin: 'http://evil.example.com' }, body: 'x' })).status).toBe(403);
    expect(seen).toHaveLength(1);
  });

  test('without the operator\'s credentials nothing is served', async () => {
    expect((await at('/ext/voice/transcribe', { method: 'POST', headers: { origin: `http://127.0.0.1:${port}` }, body: 'x' })).status).toBe(401);
    expect((await at('/ext/scripts/0.js')).status).toBe(401);
  });

  test('an unknown route is a JSON 404, and a handler that throws is a 500', async () => {
    const unknown = await at('/ext/nothing', { headers: auth });
    expect(unknown.status).toBe(404);
    expect(((await unknown.json()) as { error: string }).error).toContain('/ext/nothing');
    expect((await at('/ext/broken', { headers: auth })).status).toBe(500);
  });

  test('the page loads each extension script after the app, and the script is served', async () => {
    const page = await (await at('/', { headers: auth })).text();
    expect(page).toContain('<div id="app"></div><script type="module" src="/ext/scripts/0.js"></script></body>');
    const fallback = await (await at('/some/route', { headers: auth })).text();
    expect(fallback).toContain('src="/ext/scripts/0.js"');
    const script = await at('/ext/scripts/0.js', { headers: auth });
    expect(script.headers.get('content-type')).toContain('javascript');
    expect(await script.text()).toBe('export const mic = 1;');
    expect((await at('/ext/scripts/1.js', { headers: auth })).status).toBe(404);
  });
});
