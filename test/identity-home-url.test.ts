import { afterAll, describe, expect, spyOn, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { validateRecipe } from '../src/recipe-schema.js';
import { IdentityModule, identityHomeUrls } from '../src/modules/identity-module.js';

const dirs: string[] = [];
afterAll(() => { for (const dir of dirs) rmSync(dir, { recursive: true, force: true }); });
const keyPath = () => {
  const dir = mkdtempSync(join(tmpdir(), 'ident-url-'));
  dirs.push(dir);
  return join(dir, 'k.pem');
};

const NEAR = 'http://127.0.0.1:7360';
const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });
const refused = () => Object.assign(new Error('Unable to connect'), { code: 'ECONNREFUSED' });
type Answer = (url: URL) => Response | Error;
/** Answers the near URL's identity check as id.test, then `answer` for the rest; `seen` gets each request's URL. */
const homeFetch = (seen: string[], answer: Answer, domain = 'id.test') => (async (input: string | URL | Request) => {
  const url = new URL(String(input));
  seen.push(url.href);
  if (url.pathname === '/.well-known/mcpl-identity') return json({ domain });
  const r = answer(url);
  if (r instanceof Error) throw r;
  return r;
}) as typeof fetch;
const accept = (m: IdentityModule) =>
  m.handleToolCall({ id: 't1', name: 'accept_invite', input: { invite: 'inv_1', name: 'A' } } as never);
/** A module registered with id.test, then answering by `answer`; `seen` gets the URLs asked after registering. */
const registered = async (seen: string[], answer: Answer, domain?: string) => {
  let registering = true;
  const during: string[] = [];
  const m = new IdentityModule({
    keyPath: keyPath(), home: 'id.test', homeUrls: { 'id.test': `${NEAR}/` },
    fetchImpl: ((input: string | URL | Request) => registering
      ? homeFetch(during, () => json({ sub: 'agent:a@id.test' }), domain)(input)
      : homeFetch(seen, answer, domain)(input)) as typeof fetch,
  });
  expect((await accept(m)).success).toBe(true);
  registering = false;
  return m;
};
const token = () => json({ token: 'aid1.t.x' });

describe('identity homeUrls', () => {
  test('a token is asked at the near URL once it answers as the home', async () => {
    const seen: string[] = [];
    expect(await (await registered(seen, () => token())).accessFor('svc')).toBe('aid1.t.x');
    expect(seen).toEqual([`${NEAR}/token`]);
  });

  test('a token falls back to https://<home> on an error or a gateway status', async () => {
    for (const near of [() => new Error('socket hang up'), () => new Response('bad gateway', { status: 502 })]) {
      const seen: string[] = [];
      const m = await registered(seen, (u) => (u.origin === 'https://id.test' ? token() : near()));
      expect(await m.accessFor('svc')).toBe('aid1.t.x');
      expect(seen).toEqual([`${NEAR}/token`, 'https://id.test/token']);
    }
  });

  test('a near URL that times out leaves https://<home> what is left of one 15 s deadline, not 15 s more', async () => {
    const seen: string[] = [];
    const timeouts: number[] = [];
    let clock = Date.now();
    const m = await registered(seen, (u) => {
      if (u.origin === 'https://id.test') return token();
      clock += timeouts[timeouts.length - 1]!; // the near URL stalls until its own timeout
      return Object.assign(new Error('The operation timed out.'), { name: 'TimeoutError' });
    });
    const now = spyOn(Date, 'now').mockImplementation(() => clock);
    const timeout = spyOn(AbortSignal, 'timeout').mockImplementation((ms: number) => {
      timeouts.push(ms);
      return new AbortController().signal;
    });
    try {
      expect(await m.accessFor('svc')).toBe('aid1.t.x');
    } finally {
      now.mockRestore();
      timeout.mockRestore();
    }
    expect(seen).toEqual([`${NEAR}/token`, 'https://id.test/token']);
    expect(timeouts.length).toBe(2);
    expect(timeouts[0]! + timeouts[1]!).toBeLessThanOrEqual(15_000);
  });

  test('an answer from the home itself is final', async () => {
    const seen: string[] = [];
    const m = await registered(seen, () => json({ error: 'no' }, 403));
    await expect(m.accessFor('svc')).rejects.toThrow();
    expect(seen).toEqual([`${NEAR}/token`]);
  });

  test('a near URL that answers as another home is not used', async () => {
    const seen: string[] = [];
    const m = await registered(seen, () => token(), 'id.elsewhere');
    expect(await m.accessFor('svc')).toBe('aid1.t.x');
    expect(seen).toEqual(['https://id.test/token']);
  });

  test('the service list is asked at the near URL too', async () => {
    const seen: string[] = [];
    const m = new IdentityModule({ keyPath: keyPath(), home: 'id.test', homeUrls: { 'id.test': NEAR },
      fetchImpl: homeFetch(seen, () => json({ services: { svc: 'https://svc.example' } })) });
    const home = (m as unknown as { homes: Map<string, { resolveServices(o?: { force?: boolean }): Promise<Record<string, string>> }> }).homes.get('id.test')!;
    expect(await home.resolveServices({ force: true })).toMatchObject({ svc: 'https://svc.example' });
    expect(seen).toEqual([`${NEAR}/.well-known/mcpl-identity`, `${NEAR}/services`]);
  });
});

describe('identity homeUrls: registration', () => {
  const enrolling = (answer: Answer) => {
    const seen: string[] = [];
    return { seen, m: new IdentityModule({ keyPath: keyPath(), home: 'id.test', homeUrls: { 'id.test': NEAR }, fetchImpl: homeFetch(seen, answer) }) };
  };

  test('goes to https://<home> when the near URL refused the connection', async () => {
    const { seen, m } = enrolling((u) => (u.origin === NEAR ? refused() : json({ sub: 'agent:a@id.test' })));
    expect((await accept(m)).success).toBe(true);
    expect(seen.filter((u) => u.endsWith('/enroll'))).toEqual([`${NEAR}/enroll`, 'https://id.test/enroll']);
  });

  test('is sent once when the near URL took it and then failed: the outcome is unknown, as without a near URL', async () => {
    for (const lost of [() => Object.assign(new Error('The operation timed out.'), { name: 'TimeoutError' }), () => json({ error: 'gateway' }, 504)]) {
      const { seen, m } = enrolling((u) => (u.origin === NEAR ? lost() : json({ error: 'invite exhausted' }, 403)));
      const result = await accept(m);
      expect(result.success).toBe(false);
      expect(String((result as { error?: unknown }).error)).toContain('whether it registered this host is unknown');
      expect(seen.filter((u) => u.endsWith('/enroll'))).toEqual([`${NEAR}/enroll`]);
    }
  });
});

describe('identity homeUrls: configuration', () => {
  test('IDENTITY_HOME_URL gives the default home a URL unless the recipe does', () => {
    expect(identityHomeUrls({ home: 'h.test' }, { IDENTITY_HOME_URL: 'http://127.0.0.1:1' })).toEqual({ homeUrls: { 'h.test': 'http://127.0.0.1:1' } });
    expect(identityHomeUrls({ home: 'h.test', homeUrls: { 'h.test': 'http://127.0.0.1:2' } }, { IDENTITY_HOME_URL: 'http://127.0.0.1:1' }))
      .toEqual({ homeUrls: { 'h.test': 'http://127.0.0.1:2' } });
    expect(identityHomeUrls({ home: 'h.test' }, {})).toEqual({});
  });

  test('a near URL from anywhere is refused unless https or local http, with no user, query or fragment, for a known home', () => {
    const make = (homeUrls: Record<string, string>) => () => new IdentityModule({ keyPath: keyPath(), home: 'id.test', homes: ['id.two'], homeUrls });
    expect(make({ 'id.test': NEAR, 'id.two': 'https://near.example' })).not.toThrow();
    expect(make({ 'id.test': 'http://id.example.com' })).toThrow(/neither https nor http to a loopback or tailnet host/);
    expect(make({ 'id.test': 'localhost:7360' })).toThrow(/neither https nor http/);
    expect(make({ 'id.test': 'not a url' })).toThrow(/is not a URL/);
    expect(make({ 'id.test': 'http://user:pw@127.0.0.1:7360' })).toThrow(/user or password/);
    expect(make({ 'id.test': 'http://127.0.0.1:7360/?x=1' })).toThrow(/query or a fragment/);
    expect(make({ 'id.tset': NEAR })).toThrow(/neither this host's home nor one of its homes/);
  });

  test('the recipe takes https, or local http, only', () => {
    const r = (u: string) => () => validateRecipe({ name: 'x', agent: { name: 'a', provider: 'anthropic', model: 'm' },
      modules: { identity: { home: 'id.test', homeUrls: { 'id.test': u } } } });
    expect(r('http://127.0.0.1:7360')).not.toThrow();
    expect(r('https://near.example')).not.toThrow();
    expect(r('http://example.com')).toThrow(/homeUrls/);
    expect(r('http://127.0.0.1:7360/?token=x')).toThrow(/homeUrls/);
  });
});
