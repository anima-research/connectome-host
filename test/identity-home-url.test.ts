import { describe, expect, test } from 'bun:test';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { validateRecipe } from '../src/recipe-schema.js';
import { IdentityModule, identityHomeUrls } from '../src/modules/identity-module.js';

const token = () => new Response(JSON.stringify({ token: 'aid1.t.x' }), { status: 200 });
/** A module registered with id.test (through its near URL), then answering /token by `answer(origin)`; `seen` gets
 *  every URL asked after the registration. */
const mod = async (seen: string[], answer: (origin: string) => Response | Error) => {
  let registering = true;
  const m = new IdentityModule({
    keyPath: join(mkdtempSync(join(tmpdir(), 'ident-url-')), 'k.pem'), home: 'id.test',
    homeUrls: { 'id.test': 'http://127.0.0.1:7361/' },
    fetchImpl: (async (url: string | URL | Request) => {
      if (registering) return new Response(JSON.stringify({ sub: 'agent:a@id.test' }), { status: 200 });
      seen.push(String(url));
      const r = answer(new URL(String(url)).origin);
      if (r instanceof Error) throw r;
      return r;
    }) as typeof fetch,
  });
  const reg = await m.handleToolCall({ id: 't1', name: 'accept_invite', input: { invite: 'inv_1', name: 'A' } } as never);
  expect(reg.success).toBe(true);
  registering = false;
  return m;
};

describe('identity homeUrls', () => {
  test('asks the nearer URL first', async () => {
    const seen: string[] = [];
    expect(await (await mod(seen, () => token())).accessFor('svc')).toBe('aid1.t.x');
    expect(seen).toEqual(['http://127.0.0.1:7361/token']);
  });

  test('falls back to https://<home> on a network error or a gateway status', async () => {
    for (const near of [() => new Error('ECONNREFUSED'), () => new Response('bad gateway', { status: 502 })]) {
      const seen: string[] = [];
      expect(await (await mod(seen, (o) => (o === 'https://id.test' ? token() : near()))).accessFor('svc')).toBe('aid1.t.x');
      expect(seen).toEqual(['http://127.0.0.1:7361/token', 'https://id.test/token']);
    }
  });

  test('an answer from the home itself is final', async () => {
    const seen: string[] = [];
    const m = await mod(seen, () => new Response(JSON.stringify({ error: 'no' }), { status: 403 }));
    await expect(m.accessFor('svc')).rejects.toThrow();
    expect(seen).toEqual(['http://127.0.0.1:7361/token']);
  });

  test('IDENTITY_HOME_URL gives the default home a URL unless the recipe does', () => {
    expect(identityHomeUrls({ home: 'h.test' }, { IDENTITY_HOME_URL: 'http://127.0.0.1:1' })).toEqual({ homeUrls: { 'h.test': 'http://127.0.0.1:1' } });
    expect(identityHomeUrls({ home: 'h.test', homeUrls: { 'h.test': 'http://127.0.0.1:2' } }, { IDENTITY_HOME_URL: 'http://127.0.0.1:1' }))
      .toEqual({ homeUrls: { 'h.test': 'http://127.0.0.1:2' } });
    expect(identityHomeUrls({ home: 'h.test' }, {})).toEqual({});
  });

  test('the recipe takes https, or http to loopback/tailnet only', () => {
    const r = (u: string) => () => validateRecipe({ name: 'x', agent: { name: 'a', provider: 'anthropic', model: 'm' },
      modules: { identity: { home: 'id.test', homeUrls: { 'id.test': u } } } });
    expect(r('http://127.0.0.1:7361')).not.toThrow();
    expect(r('https://near.example')).not.toThrow();
    expect(r('http://example.com')).toThrow(/homeUrls/);
  });
});
