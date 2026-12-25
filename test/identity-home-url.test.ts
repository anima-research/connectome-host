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
type Answer = (url: URL, init?: RequestInit) => Response | Error;
const CHECK = `${NEAR}/.well-known/mcpl-identity`;
const isHome: Answer = () => json({ domain: 'id.test' });
/** Answers the near URL's identity check by `check`, then `answer` for the rest; `seen` gets each request's URL. */
const homeFetch = (seen: string[], answer: Answer, check = isHome) => (async (input: string | URL | Request, init?: RequestInit) => {
  const url = new URL(String(input));
  seen.push(url.href);
  const r = (url.href === CHECK ? check : answer)(url, init);
  if (r instanceof Error) throw r;
  return r;
}) as typeof fetch;
const accept = (m: IdentityModule) =>
  m.handleToolCall({ id: 't1', name: 'accept_invite', input: { invite: 'inv_1', name: 'A' } } as never);
/** A module registered with id.test, then answering by `answer`; `seen` gets the URLs asked after registering. */
const registered = async (seen: string[], answer: Answer, check?: Answer) => {
  let registering = true;
  const during: string[] = [];
  const m = new IdentityModule({
    keyPath: keyPath(), home: 'id.test', homeUrls: { 'id.test': `${NEAR}/` },
    fetchImpl: ((input: string | URL | Request, init?: RequestInit) => registering
      ? homeFetch(during, () => json({ sub: 'agent:a@id.test' }), check)(input, init)
      : homeFetch(seen, answer, check)(input, init)) as typeof fetch,
  });
  expect((await accept(m)).success).toBe(true);
  registering = false;
  return m;
};
const token = () => json({ token: 'aid1.t.x' });
/** The service list as the module asks id.test for it. */
const services = (m: IdentityModule) =>
  (m as unknown as { homes: Map<string, { resolveServices(o?: { force?: boolean }): Promise<Record<string, string>> }> })
    .homes.get('id.test')!.resolveServices({ force: true });
/** A module not registered yet. */
const enrolling = (answer: Answer, check?: Answer) => {
  const seen: string[] = [];
  return { seen, m: new IdentityModule({ keyPath: keyPath(), home: 'id.test', homeUrls: { 'id.test': NEAR }, fetchImpl: homeFetch(seen, answer, check) }) };
};
/** Runs `body` on a clock that stands still, except that a request answered by `hang` runs it on to that request's timeout. */
const onClock = async (body: (clock: { ms: number; hang: Answer }) => Promise<void>) => {
  const timers: Array<{ at: number; end: AbortController }> = [];
  const clock: { ms: number; hang: Answer } = {
    ms: 0,
    hang: (_url, init) => {
      const signal = init!.signal!;
      while (!signal.aborted) {
        const next = timers.filter((t) => !t.end.signal.aborted).sort((a, b) => a.at - b.at)[0]!;
        clock.ms = next.at;
        next.end.abort(Object.assign(new Error('The operation timed out.'), { name: 'TimeoutError' }));
      }
      return signal.reason as Error;
    },
  };
  const now = spyOn(performance, 'now').mockImplementation(() => 1_000_000 + clock.ms);
  const timeout = spyOn(AbortSignal, 'timeout').mockImplementation((ms: number) => {
    const end = new AbortController();
    timers.push({ at: clock.ms + ms, end });
    return end.signal;
  });
  try {
    await body(clock);
  } finally {
    now.mockRestore();
    timeout.mockRestore();
  }
};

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

  test('a near URL that times out leaves https://<home> what is left of one 15 s deadline, not 15 s more', () => onClock(async (clock) => {
    const seen: string[] = [];
    const m = await registered(seen, clock.hang);
    await expect(m.accessFor('svc')).rejects.toThrow(/timed out/);
    expect(seen).toEqual([`${NEAR}/token`, 'https://id.test/token']);
    expect(clock.ms).toBe(15_000);
  }));

  test('a near URL whose check or request fails is passed over for 60 s, then checked again', () => onClock(async (clock) => {
    const seen: string[] = [];
    const down: Answer = () => new Response('bad gateway', { status: 502 });
    let check = down;
    let near = down;
    const m = await registered(seen, (u, init) => (u.origin === NEAR ? near(u, init) : token()), (u, init) => check(u, init));
    const asked = async () => { seen.length = 0; await m.accessFor('svc'); return [...seen]; };
    expect(await asked()).toEqual(['https://id.test/token']);
    clock.ms += 60_000;
    check = isHome;
    expect(await asked()).toEqual([CHECK, `${NEAR}/token`, 'https://id.test/token']);
    expect(await asked()).toEqual(['https://id.test/token']);
    clock.ms += 60_000;
    near = token;
    expect(await asked()).toEqual([CHECK, `${NEAR}/token`]);
  }));

  test('no request to the near URL follows a redirect, which could take a proof or an invite anywhere', async () => {
    const modes: unknown[] = [];
    const say = (body: unknown): Answer => (url, init) => { modes.push([url.pathname, init?.redirect]); return json(body); };
    const { m } = enrolling(say({ sub: 'agent:a@id.test', token: 'aid1.t.x' }), say({ domain: 'id.test' }));
    expect((await accept(m)).success).toBe(true);
    expect(await m.accessFor('svc')).toBe('aid1.t.x');
    expect(modes).toEqual([['/.well-known/mcpl-identity', 'error'], ['/enroll', 'error'], ['/token', 'error']]);
  });

  test('an answer from the home itself is final', async () => {
    const seen: string[] = [];
    const m = await registered(seen, () => json({ error: 'no' }, 403));
    await expect(m.accessFor('svc')).rejects.toThrow();
    expect(seen).toEqual([`${NEAR}/token`]);
  });

  test('a near URL that answers as another home is not used', async () => {
    const seen: string[] = [];
    const m = await registered(seen, () => token(), () => json({ domain: 'id.elsewhere' }));
    expect(await m.accessFor('svc')).toBe('aid1.t.x');
    expect(seen).toEqual(['https://id.test/token']);
  });

  test('the service list is asked at the near URL too', async () => {
    const { seen, m } = enrolling(() => json({ services: { svc: 'https://svc.example' } }));
    expect(await services(m)).toMatchObject({ svc: 'https://svc.example' });
    expect(seen).toEqual([CHECK, `${NEAR}/services`]);
  });

  test('after a slow check, the near URL gets half of what is left of the 5 s, and https://<home> the rest', () => onClock(async (clock) => {
    const asked: number[] = [];
    const { m } = enrolling(
      (u, init) => (u.origin === NEAR ? clock.hang(u, init) : (asked.push(clock.ms), json({ services: { svc: 'https://svc.example' } }))),
      (u, init) => { clock.ms += 3_000; return isHome(u, init); });
    expect(await services(m)).toMatchObject({ svc: 'https://svc.example' });
    expect(asked).toEqual([4_000]);
  }));
});

describe('identity homeUrls: registration', () => {
  test('goes to https://<home> when the near URL refused the connection', async () => {
    const { seen, m } = enrolling((u) => (u.origin === NEAR ? refused() : json({ sub: 'agent:a@id.test' })));
    expect((await accept(m)).success).toBe(true);
    expect(seen.filter((u) => u.endsWith('/enroll'))).toEqual([`${NEAR}/enroll`, 'https://id.test/enroll']);
  });

  test('is sent once when the near URL took it and then failed: the outcome is unknown, as without a near URL, and the next call goes to https://<home>', async () => {
    const failures = [
      () => Object.assign(new Error('The operation timed out.'), { name: 'TimeoutError' }),
      () => Object.assign(new Error('The socket connection was closed unexpectedly.'), { code: 'ECONNRESET' }),
      () => json({ error: 'gateway' }, 504),
    ];
    for (const lost of failures) {
      const { seen, m } = enrolling((u) => (u.origin === NEAR ? lost() : json({ error: 'invite exhausted' }, 403)));
      const result = await accept(m);
      expect(result.success).toBe(false);
      expect(String((result as { error?: unknown }).error)).toContain('whether it registered this host is unknown');
      expect(seen.filter((u) => u.endsWith('/enroll'))).toEqual([`${NEAR}/enroll`]);
      expect(String(((await accept(m)) as { error?: unknown }).error)).toContain('403: invite exhausted');
      expect(seen.filter((u) => u.endsWith('/enroll'))).toEqual([`${NEAR}/enroll`, 'https://id.test/enroll']);
    }
  });

  test('ends within the 15 s it is said to take: a hung check counts, and a near URL that takes it has the whole time', () => onClock(async (clock) => {
    const unchecked = enrolling(clock.hang, clock.hang);
    expect((await accept(unchecked.m)).success).toBe(false);
    expect(unchecked.seen).toEqual([CHECK, 'https://id.test/enroll']);
    expect(clock.ms).toBe(15_000);
    const taken = enrolling(clock.hang);
    expect((await accept(taken.m)).success).toBe(false);
    expect(taken.seen).toEqual([CHECK, `${NEAR}/enroll`]);
    expect(clock.ms).toBe(30_000);
  }));
});

describe('identity homeUrls: configuration', () => {
  test('IDENTITY_HOME_URL gives the default home a URL unless the recipe does', () => {
    expect(identityHomeUrls({ home: 'h.test' }, { IDENTITY_HOME_URL: 'http://127.0.0.1:1' })).toEqual({ homeUrls: { 'h.test': 'http://127.0.0.1:1' } });
    expect(identityHomeUrls({ home: 'h.test', homeUrls: { 'h.test': 'http://127.0.0.1:2' } }, { IDENTITY_HOME_URL: 'http://127.0.0.1:1' }))
      .toEqual({ homeUrls: { 'h.test': 'http://127.0.0.1:2' } });
    expect(identityHomeUrls({ home: 'h.test' }, {})).toEqual({});
  });

  test('a near URL from anywhere is refused unless https or local http, with no user, query, fragment or whitespace, for a known home', () => {
    const make = (homeUrls: Record<string, string>) => () => new IdentityModule({ keyPath: keyPath(), home: 'id.test', homes: ['id.two'], homeUrls });
    expect(make({ 'id.test': NEAR, 'id.two': 'https://near.example' })).not.toThrow();
    expect(make({ 'id.test': 'http://id.example.com' })).toThrow(/neither https nor http to a loopback or tailnet host/);
    expect(make({ 'id.test': 'localhost:7360' })).toThrow(/neither https nor http/);
    expect(make({ 'id.test': 'not a url' })).toThrow(/is not a URL/);
    expect(make({ 'id.test': 'http://user:pw@127.0.0.1:7360' })).toThrow(/user or password/);
    for (const end of ['?x=1', '?', '#']) expect(make({ 'id.test': `${NEAR}/${end}` })).toThrow(/query or a fragment/);
    expect(make({ 'id.test': `${NEAR} ` })).toThrow(/whitespace/);
    expect(make({ 'id.tset': NEAR })).toThrow(/neither this host's home nor one of its homes/);
  });

  test('the recipe takes https, or local http, only', () => {
    const r = (u: string) => () => validateRecipe({ name: 'x', agent: { name: 'a', provider: 'anthropic', model: 'm' },
      modules: { identity: { home: 'id.test', homeUrls: { 'id.test': u } } } });
    expect(r(NEAR)).not.toThrow();
    expect(r('http://example.com')).toThrow(/homeUrls/);
  });
});
