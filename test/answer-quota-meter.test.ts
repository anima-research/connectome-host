import { afterEach, describe, expect, test } from 'bun:test';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { ProviderRequest } from '@animalabs/membrane';
import { AnswerQuotaMeter, behindGateway, parseAnthropicRateLimitHeaders } from '../src/answer-quota-meter.js';
import { anthropicSubscription } from '../src/anthropic-subscription.js';
import { CredentialMonitor } from '../src/credential-state.js';
import { LoggingAnthropicAdapter } from '../src/logging-adapter.js';
import { formatQuotaReadout, quotaProviderHold, type QuotaWindow } from '../src/quota-meter.js';
import { buildQuotaSnapshot, type PanelAppRef } from '../src/web/panel-data.js';
import { quotaOld, quotaReadout, quotaWindowNote, quotaWorst } from '../src/web/quota-text.js';

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;
const T0 = 1_790_000_000_000;

const seconds = (ms: number): string => String(ms / 1000);

/** One answer's headers: `[utilization, reset, status]` per window. */
function unified(windows: Record<string, [string?, number?, string?]>): Record<string, string> {
  const headers: Record<string, string> = {};
  for (const [name, [utilization, reset, status]] of Object.entries(windows)) {
    const at = `anthropic-ratelimit-unified-${name}`;
    if (utilization !== undefined) headers[`${at}-utilization`] = utilization;
    if (reset !== undefined) headers[`${at}-reset`] = seconds(reset);
    if (status !== undefined) headers[`${at}-status`] = status;
  }
  return headers;
}

const rateLimit = (): Error => Object.assign(new Error("This request would exceed your account's rate limit."), { type: 'rate_limit' });

function meterAt(options: { gateway?: boolean } = {}) {
  const clock = { now: T0, tag: '0' };
  const meter = new AnswerQuotaMeter({ now: () => clock.now, credentialTag: () => clock.tag, ...options });
  const answer = (windows: Record<string, [string?, number?, string?]>, tag = clock.tag, model = 'claude-fable-5-2', answered = true): void =>
    meter.observe(parseAnthropicRateLimitHeaders(unified(windows)), tag, answered, model);
  const shown = (): string | null => formatQuotaReadout(meter.getSnapshot(), clock.now);
  return { clock, meter, answer, shown };
}

describe('parseAnthropicRateLimitHeaders', () => {
  test('reads the 5-hour, weekly and model-scoped windows; utilization is a fraction, reset is epoch seconds', () => {
    const windows = parseAnthropicRateLimitHeaders({
      ...unified({
        '5h': ['0.29', T0 + HOUR, 'allowed'],
        '7d': ['1', T0 + DAY, 'rejected'],
        '7d_oi': ['0.575', T0 + 2 * DAY, 'allowed_warning'],
      }),
      'anthropic-ratelimit-unified-status': 'rejected',
      'anthropic-ratelimit-unified-reset': seconds(T0 + DAY),
      'anthropic-ratelimit-requests-remaining': '3',
      'retry-after': '20',
    });
    expect(windows).toEqual([
      { key: '5h', label: '5h', utilization: 29, resetsAt: T0 + HOUR, spent: false },
      { key: '7d', label: 'weekly', utilization: 100, resetsAt: T0 + DAY, spent: true },
      { key: '7d_oi', label: 'fable wk', utilization: 57.5, resetsAt: T0 + 2 * DAY, model: 'fable', spent: false },
    ]);
  });

  test('a suffix that names a model is scoped to it; any other is shown, but advisory', () => {
    expect(parseAnthropicRateLimitHeaders(unified({ '7d_sonnet': ['0.1'], '7d_oauth_apps': ['0.2'], '5h_new_thing': ['1', T0, 'rejected'] }))).toEqual([
      { key: '7d_sonnet', label: 'sonnet wk', utilization: 10, model: 'sonnet' },
      { key: '7d_oauth_apps', label: 'apps wk', utilization: 20, advisory: true },
      { key: '5h_new_thing', label: 'new thing 5h', utilization: 100, resetsAt: T0, advisory: true, spent: true },
    ]);
  });

  test('missing or unreadable values are left out, not guessed', () => {
    expect(parseAnthropicRateLimitHeaders({})).toEqual([]);
    expect(parseAnthropicRateLimitHeaders(unified({ '5h': ['lots', T0], '7d': ['', T0], '1d': ['-1'], '2d': [undefined, T0] }))).toEqual([]);
    expect(parseAnthropicRateLimitHeaders({ ...unified({ '5h': ['0.5'] }), 'anthropic-ratelimit-unified-5h-reset': 'soon' }))
      .toEqual([{ key: '5h', label: '5h', utilization: 50 }]);
    expect(parseAnthropicRateLimitHeaders(unified({ '5h': [undefined, T0, 'rejected'] })))
      .toEqual([{ key: '5h', label: '5h', utilization: 100, resetsAt: T0, spent: true }]);
  });
});

test('behindGateway: any base URL but Anthropic\'s own', () => {
  expect([undefined, '', 'https://api.anthropic.com', 'https://api.anthropic.com/'].map(behindGateway)).toEqual([false, false, false, false]);
  expect(['http://127.0.0.1:1', 'https://api.anthropic.com.example', 'nonsense'].map(behindGateway)).toEqual([true, true, true]);
});

describe('AnswerQuotaMeter', () => {
  test('an answer without a window leaves the last reading of it, each window with its own age', () => {
    const { clock, meter, answer, shown } = meterAt();
    expect(shown()).toBe('quota: with the next answer');
    answer({ '5h': ['0.2', T0 + 4 * HOUR], '7d': ['0.13', T0 + 3 * DAY], '7d_oi': ['0.4', T0 + 3 * DAY] });
    expect(shown()).toBe('13% weekly | 40% fable wk | 20% 5h');
    clock.now += 2 * HOUR;
    expect(shown()).toBe('13% weekly | 40% fable wk | 20% 5h · 2 h ago');
    answer({ '5h': ['0.25'], '7d': ['0.14', T0 + 3 * DAY] });
    expect(shown()).toBe('14% weekly | 40% fable wk (2 h ago) | 25% 5h');
    expect(meter.getSnapshot().windows.find((w) => w.label === '5h')!.resetsAt).toBe(T0 + 4 * HOUR);
    meter.dispose();
  });

  test('a window past its reset is neither spent nor shown with its old percent', () => {
    const { clock, meter, answer, shown } = meterAt();
    answer({ '5h': ['1', T0 + HOUR, 'rejected'], '7d': ['0.5', T0 + DAY] });
    expect(meter.blockedUntil()).toBe(T0 + HOUR);
    clock.now = T0 + HOUR;
    expect(meter.blockedUntil()).toBeUndefined();
    expect(meter.spentWindows()).toEqual([]);
    expect(shown()).toBe('50% weekly | – 5h · 1 h ago');
    const q = { windows: meter.getSnapshot().windows, now: clock.now };
    expect(quotaWorst(q)).toBe(50);
    expect(quotaWindowNote(q.windows[1]!, q.now)).toContain('use since then not known yet');
    meter.dispose();
  });

  test('the quota-spent alert lifts at the reset by itself, with no answer', async () => {
    const meter = new AnswerQuotaMeter({ credentialTag: () => '0' });
    const alerts: string[] = [];
    const monitor = new CredentialMonitor({ source: { provider: 'anthropic', canRefresh: () => false }, quotaMeter: meter, alert: (kind) => alerts.push(kind) });
    const at = Date.now() + 80;
    meter.observe([{ key: '7d', label: 'weekly', utilization: 100, resetsAt: at }], '0');
    expect(monitor.snapshot().kind).toBe('quota-spent');
    while (Date.now() < at + 2_000 && monitor.snapshot().kind !== 'ok') await new Promise((r) => setTimeout(r, 10));
    expect(alerts).toEqual(['quota-spent', 'quota-spent-clear']);
    monitor.dispose();
    meter.dispose();
  });

  test("the provider's status wins over the percent: extra usage goes on past 100%", () => {
    const { meter, answer } = meterAt();
    answer({ '7d': ['0.996', T0 + DAY, 'rejected'] });
    expect(meter.blockedUntil()).toBe(T0 + DAY);
    answer({ '7d': ['1.02', T0 + DAY, 'allowed'] });
    expect(meter.blockedUntil()).toBeUndefined();
    meter.dispose();
  });

  test('a read of the usage endpoint, which has no status, keeps the "allowed" of a window past 100%, and no other', () => {
    const { meter, answer } = meterAt();
    const reread = (utilization: number, resetsAt: number) => meter.observe([{ key: 'seven_day', label: 'weekly', utilization, resetsAt }], '0', false);
    answer({ '7d': ['1.02', T0 + DAY, 'allowed'] });
    reread(103, T0 + DAY - 57);
    expect(meter.spentWindows()).toEqual([]);
    reread(100, T0 + 8 * DAY);
    expect(meter.blockedUntil()).toBe(T0 + 8 * DAY);
    meter.forget();
    answer({ '7d': ['0.9', T0 + DAY, 'allowed'] });
    reread(100, T0 + DAY);
    expect(meter.blockedUntil()).toBe(T0 + DAY);
    meter.dispose();
  });

  test('an "allowed" without a percent ends the spent state and keeps the last percent, if it is of the same window', () => {
    const { clock, meter, answer, shown } = meterAt();
    answer({ '7d': [undefined, T0 + DAY, 'allowed'] });
    expect(shown()).toBe('quota: not reported');
    answer({ '7d': ['1', T0 + DAY, 'rejected'] });
    clock.now += HOUR;
    answer({ '7d': [undefined, T0 + DAY, 'allowed'] });
    expect(meter.spentWindows()).toEqual([]);
    expect(shown()).toBe('100% weekly · 1 h ago');
    answer({ '7d': [undefined, T0 + 8 * DAY, 'allowed'] });
    expect(shown()).toBe('quota: not reported');
    meter.dispose();
  });

  test('an older answer that comes late changes nothing; quota given back early shows a minute later, or at once on a re-check', () => {
    const { clock, meter, answer, shown } = meterAt();
    answer({ '5h': ['1', T0 + 4 * HOUR, 'rejected'], '7d': ['0.5', T0 + DAY] });
    answer({ '5h': ['0.93', T0 + 4 * HOUR, 'allowed'], '7d': ['0.51', T0 + DAY] });
    expect(shown()).toBe('51% weekly | 100% 5h');
    expect(meter.blockedUntil()).toBe(T0 + 4 * HOUR);
    clock.now += MINUTE;
    answer({ '5h': ['0.02', T0 + 4 * HOUR, 'allowed'] });
    expect(shown()).toBe('51% weekly | 2% 5h');
    meter.observe([{ key: 'five_hour', label: '5h', utilization: 1, resetsAt: T0 + 4 * HOUR }], '0', false);
    expect(shown()).toBe('51% weekly | 1% 5h');
    answer({ '5h': ['0', T0 + 6 * HOUR, 'allowed'] });
    expect(shown()).toBe('51% weekly | 0% 5h');
    meter.dispose();
  });

  test('a late "allowed" with no more use than a refusal, or with no percent, does not lift it within the minute', () => {
    const { clock, meter, answer } = meterAt();
    const late: Array<[string?, number?, string?]> = [['1', T0 + DAY, 'allowed'], [undefined, T0 + DAY, 'allowed']];
    for (const window of late) {
      answer({ '7d': ['1', clock.now + DAY, 'rejected'] }, '0', 'claude-opus-5-6', false);
      window[1] = clock.now + DAY;
      answer({ '7d': window });
      expect(meter.spentWindows()).toHaveLength(1);
      clock.now += MINUTE;
      answer({ '7d': window });
      expect(meter.spentWindows()).toEqual([]);
    }
    answer({ '7d': ['1', clock.now + DAY, 'rejected'] }, '0', 'claude-opus-5-6', false);
    answer({ '7d': ['1.01', clock.now + DAY, 'allowed'] });
    expect(meter.spentWindows()).toEqual([]);
    meter.dispose();
  });

  test('a model-scoped window blocks that model only', () => {
    const { meter, answer } = meterAt();
    answer({ '7d_oi': ['1', T0 + DAY, 'rejected'], '7d': ['0.6', T0 + DAY] });
    expect(meter.blockedUntil('claude-fable-5-2')).toBe(T0 + DAY);
    expect(meter.blockedUntil('claude-opus-5-6')).toBeUndefined();
    answer({ '7d_cowork': ['1', T0 + DAY, 'rejected'] });
    expect(meter.blockedUntil('claude-opus-5-6')).toBeUndefined();
    meter.dispose();
  });

  test("an answer to a replaced token's call changes nothing, and the old quota goes with the token", () => {
    const { clock, meter, answer, shown } = meterAt();
    answer({ '7d': ['1', T0 + DAY, 'rejected'], '7d_oi': ['0.9', T0 + DAY] });
    clock.tag = '1';
    meter.forget();
    expect(shown()).toBe('quota: with the next answer');
    expect(meter.blockedUntil()).toBeUndefined();
    answer({ '7d': ['1', T0 + DAY, 'rejected'] }, '0');
    expect(shown()).toBe('quota: with the next answer');
    answer({ '7d': ['0.03', T0 + 5 * DAY] });
    answer({ '7d': ['1', T0 + DAY, 'rejected'] }, '0');
    expect(shown()).toBe('3% weekly');
    meter.dispose();
  });

  test('answers without the headers: said so when nothing is known, else the last numbers go on ageing', () => {
    const { clock, meter, answer, shown } = meterAt({ gateway: true });
    meter.observe([], '0', false);
    expect(shown()).toBe('quota: with the next answer');
    answer({});
    expect(shown()).toBe('quota: not reported');
    answer({ '5h': ['0.1', T0 + 4 * HOUR] });
    clock.now += HOUR;
    answer({});
    expect(shown()).toBe('10% 5h · 1 h ago');
    meter.dispose();
  });

  test('refresh and watch read nothing', async () => {
    const { meter } = meterAt();
    let reads = 0;
    (meter as unknown as { source: { fetchWindows(): Promise<QuotaWindow[]> } }).source.fetchWindows = async () => { reads++; return []; };
    meter.watch();
    await meter.refresh();
    quotaProviderHold(meter)(rateLimit(), 'agent');
    expect(reads).toBe(0);
    meter.dispose();
  });
});

describe('behind a gateway', () => {
  test("another model's answers leave a model's own spent window, and its alert, alone; that model's next answer replaces it", async () => {
    const soon = Math.floor(Date.now() / 1000) * 1000 + DAY;
    const { quotaMeter, credentials, adapter } = anthropicSubscription({ token: 'fake', baseURL: 'http://127.0.0.1:1' });
    const alerts: string[] = [];
    const monitor = new CredentialMonitor({ source: credentials, quotaMeter, modelFor: () => 'claude-fable-5-2', alert: (kind) => alerts.push(kind) });
    const answer = (model: string, status: number, windows: Parameters<typeof unified>[0]) =>
      adapter.onRateLimitHeaders!({ model, status, headers: unified(windows), credentialTag: credentials.tag() });
    for (let i = 0; i < 3; i++) {
      answer('claude-fable-5-2', 429, { '7d': ['0.5', soon, 'allowed'], '7d_oi': ['1', soon, 'rejected'], '5h': ['0.2', soon] });
      answer('claude-opus-5-6', 200, { '7d': ['0.3', soon, 'allowed'] });
      expect(formatQuotaReadout(quotaMeter.getSnapshot())).toBe('30% weekly | 100% fable wk');
    }
    expect(alerts).toEqual(['quota-spent']);
    answer('claude-fable-5-2', 200, { '7d': ['0.3', soon, 'allowed'] });
    expect(formatQuotaReadout(quotaMeter.getSnapshot())).toBe('30% weekly');
    expect(alerts).toEqual(['quota-spent', 'quota-spent-clear']);
    monitor.dispose();
    quotaMeter.dispose();
  });

  test("account-wide windows are those of the account that answered last, never two accounts' side by side", () => {
    const { clock, meter, answer, shown } = meterAt({ gateway: true });
    const hold = () => quotaProviderHold(meter, undefined, () => clock.now)(rateLimit(), 'agent');
    answer({ '7d': ['0.2', T0 + 2 * DAY], '7d_oi': ['0.9', T0 + 2 * DAY], '5h': ['0.3', T0 + 4 * HOUR] });
    answer({ '7d': ['1', T0 + 5 * DAY, 'rejected'], '5h': ['0.1'] });
    expect(shown()).toBe('100% weekly | 10% 5h');
    expect(meter.getSnapshot().windows.find((w) => w.label === '5h')).not.toHaveProperty('resetsAt');
    expect(meter.getSnapshot().gateway).toBe(true);
    expect(hold()?.holdMs).toBe(10 * MINUTE);
    answer({ '7d': ['0.2', T0 + 5 * DAY, 'allowed'] });
    expect(shown()).toBe('20% weekly');
    expect(hold()).toBeUndefined();
    meter.dispose();
  });
});

describe('the spent-quota hold', () => {
  test('is made on the 429 that says so, extended for an hour, then one call may ask again', () => {
    const { clock, meter, answer } = meterAt();
    const hold = quotaProviderHold(meter, () => 'claude-sonnet-5-6', () => clock.now);
    answer({ '7d': ['1', T0 + 3 * DAY, 'rejected'] });
    let slices = 0;
    for (let held = hold(rateLimit(), 'agent'); held; held = hold(rateLimit(), 'agent')) {
      expect(held.holdMs).toBe(10 * MINUTE);
      clock.now += held.holdMs;
      slices++;
    }
    expect(slices).toBe(6);
    answer({ '7d': ['1', T0 + 3 * DAY, 'rejected'] });
    expect(hold(rateLimit(), 'agent')?.reason).toContain('weekly');
    meter.dispose();
  });

  test('behind a gateway, lasts one slice: another account may be free', () => {
    const { clock, meter, answer } = meterAt({ gateway: true });
    const hold = quotaProviderHold(meter, undefined, () => clock.now);
    answer({ '7d': ['1', T0 + 3 * DAY, 'rejected'] });
    clock.now += hold(rateLimit(), 'agent')!.holdMs;
    expect(hold(rateLimit(), 'agent')).toBeUndefined();
    meter.dispose();
  });
});

describe('quota text', () => {
  const at = (label: string, utilization: number, age?: number) =>
    ({ key: label, label, utilization, ...(age !== undefined ? { readAt: T0 - age } : {}) });

  test('polled windows (Codex) read as before, whatever their age', () => {
    const windows = [{ ...at('weekly', 42), resetsAt: T0 - DAY }, at('5h', 10)];
    expect(quotaReadout({ windows, now: T0 })).toBe('42% weekly | 10% 5h');
    expect(quotaOld({ windows, now: T0 })).toBe(false);
    expect(quotaWorst({ windows, now: T0 })).toBe(42);
  });

  test('old from ten minutes on', () => {
    expect(quotaReadout({ windows: [at('5h', 10, 10 * MINUTE - 1)], now: T0 })).toBe('10% 5h');
    expect(quotaReadout({ windows: [at('5h', 10, 10 * MINUTE)], now: T0 })).toBe('10% 5h · 10 min ago');
    expect(quotaReadout({ windows: [at('5h', 10, 3 * DAY)], now: T0 })).toBe('10% 5h · 3 d ago');
    expect(quotaOld({ windows: [at('weekly', 1, 0), at('5h', 10, HOUR)], now: T0 })).toBe(false);
  });
});

/** Anthropic's API on localhost: model answers with the given headers, and a
 *  usage endpoint that counts its reads. */
describe('through the adapter, against a local server', () => {
  const servers: Array<{ stop(force?: boolean): unknown }> = [];
  afterEach(() => { for (const server of servers.splice(0)) server.stop(true); });

  const request: ProviderRequest = {
    model: 'claude-opus-5-6', maxTokens: 64, messages: [{ role: 'user', content: [{ type: 'text', text: 'hello' }] }],
  };

  function serve(messages: (token: string, body: Record<string, unknown>) => Response | Promise<Response>, usage: () => Response = () => new Response('{}', { status: 429 })) {
    const seen = { usageReads: 0, bodies: [] as Array<Record<string, unknown>> };
    const server = Bun.serve({
      port: 0, hostname: '127.0.0.1',
      async fetch(req) {
        if (new URL(req.url).pathname === '/api/oauth/usage') { seen.usageReads++; return usage(); }
        const body = await req.json() as Record<string, unknown>;
        seen.bodies.push(body);
        return messages((req.headers.get('authorization') ?? '').replace('Bearer ', ''), body);
      },
    });
    servers.push(server);
    const { credentials, quotaMeter, adapter: options } = anthropicSubscription({ token: 'first', baseURL: `http://127.0.0.1:${server.port}` });
    const adapter = new LoggingAnthropicAdapter(
      { ...options, baseURL: `http://127.0.0.1:${server.port}` },
      join(mkdtempSync(join(tmpdir(), 'answer-quota-')), 'llm-calls.test.jsonl'),
    );
    const alerts: string[] = [];
    const monitor = new CredentialMonitor({
      source: credentials, quotaMeter, modelFor: () => 'claude-opus-5-6', alert: (kind) => alerts.push(kind),
    });
    adapter.onProviderError = (error: unknown) => monitor.observeError(error);
    return { seen, credentials, quotaMeter, adapter, monitor, alerts };
  }

  const reply = (headers: Record<string, string>): Response => Response.json({
    id: 'msg_1', type: 'message', role: 'assistant', model: 'claude-opus-5-6', content: [{ type: 'text', text: 'hi' }],
    stop_reason: 'end_turn', stop_sequence: null, usage: { input_tokens: 1, output_tokens: 1 },
  }, { headers });
  const refused = (headers: Record<string, string>): Response =>
    Response.json({ type: 'error', error: { type: 'rate_limit_error', message: 'exceeds the limit' } }, { status: 429, headers });

  const soon = Math.floor(Date.now() / 1000) * 1000 + DAY;

  test('one model call supplies every window, with the OAuth identity still sent and no usage read however many pages ask', async () => {
    const { seen, quotaMeter, adapter, alerts } = serve(() => reply(unified({
      '5h': ['0.2', soon, 'allowed'], '7d': ['0.13', soon, 'allowed'], '7d_oi': ['0.4', soon, 'allowed'],
    })));
    await adapter.complete({ ...request, model: 'claude-fable-5-2' });
    const app = { framework: {}, recipe: { agent: {} }, quotaMeter } as unknown as PanelAppRef;
    const pages = await Promise.all(Array.from({ length: 5 }, () => buildQuotaSnapshot(app)));
    for (const page of pages) expect((page.windows as QuotaWindow[]).map((w) => `${w.utilization}% ${w.label}`)).toEqual(['13% weekly', '40% fable wk', '20% 5h']);
    expect(seen.usageReads).toBe(0);
    expect(alerts).toEqual([]);
    expect(JSON.stringify(seen.bodies[0]!.system)).toContain('Claude Code');
    quotaMeter.dispose();
  });

  test('the first 429 on a spent window is enough for the hold and the alert', async () => {
    const { seen, quotaMeter, adapter, monitor } = serve(() => refused(unified({ '7d': ['1', soon, 'rejected'] })));
    const error = await adapter.complete(request).then(() => undefined, (e: unknown) => e as Error);
    const hold = quotaProviderHold(quotaMeter, () => 'claude-opus-5-6')(error!, 'agent');
    expect(hold?.reason).toContain(`resets ${new Date(soon).toISOString()}`);
    expect(monitor.snapshot().kind).toBe('quota-spent');
    expect(seen.usageReads).toBe(0);
    quotaMeter.dispose();
  });

  test("a slow answer to the old token's call doesn't overwrite the new token's quota", async () => {
    let release!: () => void;
    const held = new Promise<void>((resolve) => { release = resolve; });
    let arrived!: () => void;
    const waiting = new Promise<void>((resolve) => { arrived = resolve; });
    const { credentials, quotaMeter, adapter } = serve(async (token) => {
      if (token !== 'first') return reply(unified({ '7d': ['0.05', soon + DAY] }));
      arrived();
      await held;
      return reply(unified({ '7d': ['0.99', soon] }));
    });
    const old = adapter.complete(request);
    await waiting;
    credentials.setToken('second');
    await adapter.complete(request);
    release();
    await old;
    expect(formatQuotaReadout(quotaMeter.getSnapshot())).toBe('5% weekly');
    quotaMeter.dispose();
  });

  test("a person's re-check reads the usage endpoint once and shows what it says; one that can't be read raises no alert", async () => {
    let usage = (): Response => Response.json({ seven_day: { utilization: 13, resets_at: new Date(soon).toISOString() } });
    const { seen, quotaMeter, monitor, alerts } = serve(() => reply({}), () => usage());
    await monitor.runAction('recheck');
    expect(seen.usageReads).toBe(1);
    expect(formatQuotaReadout(quotaMeter.getSnapshot())).toBe('13% weekly');

    usage = () => new Response('{}', { status: 429, headers: { 'retry-after': '3600' } });
    for (let i = 0; i < 4; i++) await monitor.runAction('recheck');
    expect(seen.usageReads).toBe(2);
    expect(monitor.snapshot().kind).toBe('ok');
    expect(monitor.snapshot().lastAction?.message).toContain('asked not to be read before');
    expect(alerts).toEqual([]);
    expect(formatQuotaReadout(quotaMeter.getSnapshot())).toBe('13% weekly');
    quotaMeter.dispose();
  });

  test('a replaced token lifts the spent alert at once and its probe brings its own quota', async () => {
    const { quotaMeter, adapter, monitor, alerts } = serve(
      () => refused(unified({ '7d': ['1', soon, 'rejected'] })),
      () => Response.json({ seven_day: { utilization: 2, resets_at: new Date(soon).toISOString() } }),
    );
    await adapter.complete(request).catch(() => {});
    await monitor.runAction('set-token', { token: 'second' });
    expect(alerts).toEqual(['quota-spent', 'quota-spent-clear']);
    expect(formatQuotaReadout(quotaMeter.getSnapshot())).toBe('2% weekly');
    quotaMeter.dispose();
  });
});
