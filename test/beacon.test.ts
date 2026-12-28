import { describe, expect, test } from 'bun:test';
import { Beacon, DEFAULT_FAIL_ON, type BeaconConfig } from '../src/beacon.js';
import { validateRecipe } from '../src/recipe.js';

type Listener = (event: Record<string, unknown>) => void;

/** What a beacon needs of a framework: traces, and a queue depth for the processing follower. */
function fakeFramework(replayed: Array<Record<string, unknown>> = []) {
  const listeners = new Set<Listener>();
  return {
    onTrace(listener: Listener, options?: { replay?: boolean }) {
      if (options?.replay) for (const event of replayed) listener(event);
      listeners.add(listener);
      return () => { listeners.delete(listener); };
    },
    getQueueDepth: () => 0,
    emit(event: Record<string, unknown>) { for (const listener of [...listeners]) listener(event); },
    listeners,
  };
}

function rig(config: Partial<BeaconConfig> = {}, answer: () => Response | Promise<Response> = () => new Response('{"ok":true}')) {
  const sent: Array<{ url: string; headers: Record<string, string>; body: Record<string, unknown> }> = [];
  const logs: string[] = [];
  const clock = { t: 1_800_000_000_000 };
  let tick: (() => void) | null = null;
  let everyMs = 0;
  const beacon = new Beacon({ url: 'https://gate.example/gate/beacon', ...config }, '0.34.0', {
    fetch: (async (url: string, init: RequestInit) => {
      sent.push({ url, headers: init.headers as Record<string, string>, body: JSON.parse(String(init.body)) });
      return answer();
    }) as unknown as typeof fetch,
    now: () => clock.t,
    log: (line) => { logs.push(line); },
    every: (ms, run) => { everyMs = ms; tick = run; return () => { tick = null; }; },
  });
  const settle = () => new Promise((r) => setTimeout(r, 0));
  return { beacon, sent, logs, clock, settle, tick: async () => { tick?.(); await settle(); }, ticking: () => tick !== null, everyMs: () => everyMs };
}

const alert = (kind: string, agentName = 'kr') => ({ type: 'ops:alert', kind, agentName, message: 'never sent anywhere' });
const paths = (sent: Array<{ url: string }>) => sent.map((s) => new URL(s.url).pathname.replace('/gate/beacon', '') || '/');

describe('liveness beacon', () => {
  test('says start once, then reports on its timer, with the token as a bearer and metadata only', async () => {
    const r = rig({ token: 'gt_kr_secret', instance: 'blue', everyMs: 30_000 });
    r.beacon.setFramework(fakeFramework() as never);
    r.beacon.start();
    r.beacon.start();
    await r.settle();
    await r.tick();
    await r.tick();
    expect(paths(r.sent)).toEqual(['/start', '/', '/']);
    expect(r.everyMs()).toBe(30_000);
    expect(r.sent[0].headers.authorization).toBe('Bearer gt_kr_secret');
    expect(r.sent[1].body).toEqual({ everyMs: 30_000, instance: 'blue', version: '0.34.0', alerts: [] });
    expect(r.logs).toEqual([]);
  });

  test('without a token sends no authorization, and never reports more often than every 10 s', async () => {
    const r = rig({ url: 'https://hc.example/ping/uuid-secret/', everyMs: 1 });
    r.beacon.start();
    await r.settle();
    await r.tick();
    expect(r.everyMs()).toBe(10_000);
    expect(r.sent.map((s) => s.url)).toEqual(['https://hc.example/ping/uuid-secret/start', 'https://hc.example/ping/uuid-secret/']);
    expect(r.sent[0].headers.authorization).toBeUndefined();
    expect(r.sent[0].body).toEqual({ everyMs: 10_000, version: '0.34.0', alerts: [] });
  });

  test('reports fail while an alert that stops the host is open, with its kind and never its message', async () => {
    const r = rig();
    const fw = fakeFramework();
    r.beacon.setFramework(fw as never);
    r.beacon.start();
    fw.emit(alert('auth-expiring'));            // a warning: the host still works
    fw.emit(alert('mcpl-down', 'zulip'));
    await r.tick();
    expect(paths(r.sent).at(-1)).toBe('/');
    fw.emit(alert('quota-spent'));
    fw.emit(alert('hard-down'));
    fw.emit(alert('hard-down', 'helper'));
    await r.tick();
    expect(paths(r.sent).at(-1)).toBe('/fail');
    expect(r.sent.at(-1)!.body.alerts).toEqual(['hard-down', 'quota-spent']);
    expect(JSON.stringify(r.sent)).not.toContain('never sent anywhere');
    fw.emit(alert('quota-spent-clear'));
    fw.emit({ type: 'inference:completed', agentName: 'kr' });   // hard-down has no clear: a turn that ran ends it
    await r.tick();
    expect(r.sent.at(-1)!.body.alerts).toEqual(['hard-down']);   // the helper's is still open
    fw.emit({ type: 'inference:turn_ended', agentName: 'helper' });
    await r.tick();
    expect(paths(r.sent).at(-1)).toBe('/');
    expect(DEFAULT_FAIL_ON).toContain('hard-down');
    expect(DEFAULT_FAIL_ON).not.toContain('mcpl-down');
  });

  test('failOn chooses the kinds; alerts open before the beacon attached are replayed', async () => {
    const r = rig({ failOn: ['mcpl-down'] });
    r.beacon.setFramework(fakeFramework([alert('mcpl-down', 'zulip'), alert('hard-down')]) as never);
    r.beacon.start();
    await r.tick();
    expect(paths(r.sent).at(-1)).toBe('/fail');
    expect(r.sent.at(-1)!.body.alerts).toEqual(['mcpl-down']);
  });

  test('reports stalled once work has waited stallMs with no trace, and not for an idle host', async () => {
    const r = rig({ stallMs: 60_000 });
    const fw = fakeFramework();
    r.beacon.setFramework(fw as never);
    r.beacon.start();
    r.clock.t += 10 * 60_000;
    await r.tick();
    expect(paths(r.sent).at(-1)).toBe('/');                     // nothing waits: quiet is not a stall
    const work = { type: 'external-message' };
    fw.emit({ type: 'process:received', processEvent: work });
    r.clock.t += 59_000;
    await r.tick();
    expect(paths(r.sent).at(-1)).toBe('/');
    r.clock.t += 1_000;
    await r.tick();
    expect(paths(r.sent).at(-1)).toBe('/fail');
    expect(r.sent.at(-1)!.body.alerts).toEqual(['stalled']);
    fw.emit({ type: 'inference:started', agentName: 'kr' });    // any trace: it moves again
    await r.tick();
    expect(paths(r.sent).at(-1)).toBe('/');
    r.clock.t += 60_000;
    fw.emit({ type: 'process:completed', processEvent: work });
    r.clock.t += 10 * 60_000;
    await r.tick();
    expect(paths(r.sent).at(-1)).toBe('/');                     // the work is done: quiet again

    const off = rig({ stallMs: 0 });
    const fw2 = fakeFramework();
    off.beacon.setFramework(fw2 as never);
    off.beacon.start();
    fw2.emit({ type: 'process:received', processEvent: { type: 'external-message' } });
    off.clock.t += 24 * 3_600_000;
    await off.tick();
    expect(paths(off.sent).at(-1)).toBe('/');
  });

  test('a session switch follows the new framework and drops what was open on the old one', async () => {
    const r = rig();
    const first = fakeFramework();
    r.beacon.setFramework(first as never);
    r.beacon.start();
    first.emit(alert('hard-down'));
    expect(r.beacon.state()).toBe('fail');
    const second = fakeFramework();
    r.beacon.setFramework(second as never);
    expect(first.listeners.size).toBe(0);
    expect(r.beacon.state()).toBe('ok');
    first.emit(alert('quota-spent'));
    expect(r.beacon.state()).toBe('ok');
    second.emit(alert('quota-spent'));
    expect(r.beacon.state()).toBe('fail');
    await r.settle();
    expect(paths(r.sent)).toEqual(['/start']);                  // one start per process, not per session
  });

  test('a watcher that is down costs a log line per outage, and reports go on', async () => {
    let up = false;
    const r = rig({ url: 'https://gate.example/gate/beacon?k=secret' }, () => {
      if (!up) throw new Error('connect ECONNREFUSED');
      return new Response('ok');
    });
    r.beacon.start();
    await r.settle();
    await r.tick();
    await r.tick();
    expect(r.logs.length).toBe(1);
    expect(r.logs[0]).toContain('https://gate.example did not take a report (connect ECONNREFUSED)');
    expect(r.logs[0]).not.toContain('secret');
    up = true;
    await r.tick();
    expect(r.logs).toEqual([r.logs[0], '[beacon] the watcher answers again']);
    expect(r.sent.length).toBe(4);

    const refused = rig({}, () => new Response('{"error":"unknown gate token"}', { status: 401 }));
    refused.beacon.start();
    await refused.settle();
    expect(refused.logs[0]).toContain('(HTTP 401)');
  });

  test('stop says stop, waits for it, and ends the reports; a beacon never started says nothing', async () => {
    const r = rig();
    const fw = fakeFramework();
    r.beacon.setFramework(fw as never);
    r.beacon.start();
    await r.settle();
    await r.beacon.stop();
    expect(paths(r.sent)).toEqual(['/start', '/stop']);
    expect(r.ticking()).toBe(false);
    expect(fw.listeners.size).toBe(0);
    await r.beacon.stop();
    r.beacon.start();
    await r.settle();
    expect(r.sent.length).toBe(2);

    const idle = rig();
    await idle.beacon.stop();
    expect(idle.sent).toEqual([]);
  });
});

describe('recipe modules.beacon validation', () => {
  const recipe = (beacon: unknown) => ({ name: 'beacon-test', agent: { systemPrompt: 'test' }, modules: { beacon } });

  test('accepts a url alone and the full object', () => {
    expect(validateRecipe({ name: 'x', agent: { systemPrompt: 'test' } }).modules?.beacon).toBeUndefined();
    expect(validateRecipe(recipe({ url: 'https://gate.example/gate/beacon' })).modules?.beacon).toEqual({ url: 'https://gate.example/gate/beacon' });
    const full = { url: 'http://10.0.0.5:8484/gate/beacon', token: 'gt_kr_x', everyMs: 30_000, instance: 'kr-blue.1', failOn: ['hard-down', 'mcpl-down'], stallMs: 0 };
    expect(validateRecipe(recipe(full)).modules?.beacon).toEqual(full);
  });

  test('rejects malformed shapes with a path-naming error', () => {
    const bad: Array<[unknown, RegExp]> = [
      [true, /modules\.beacon must be an object/],
      [{}, /modules\.beacon\.url/],
      [{ url: 'gate.example/beacon' }, /modules\.beacon\.url must be an http\(s\) URL/],
      [{ url: 'ftp://gate.example/beacon' }, /modules\.beacon\.url must be an http\(s\) URL/],
      [{ url: 'https://g.example/b', bogus: 1 }, /modules\.beacon has unknown key "bogus"/],
      [{ url: 'https://g.example/b', token: ' ' }, /modules\.beacon\.token/],
      [{ url: 'https://g.example/b', everyMs: 5000 }, /everyMs must be a number of milliseconds, 10000 or more/],
      [{ url: 'https://g.example/b', instance: 'two words' }, /instance must be 1 to 64 letters/],
      [{ url: 'https://g.example/b', failOn: 'hard-down' }, /failOn must be a list of non-empty strings/],
      [{ url: 'https://g.example/b', stallMs: -1 }, /stallMs must be a number of milliseconds, 0 or more/],
    ];
    for (const [value, message] of bad) expect(() => validateRecipe(recipe(value))).toThrow(message);
  });
});
