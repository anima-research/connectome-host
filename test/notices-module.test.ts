import { describe, expect, test } from 'bun:test';
import { LoggingAnthropicAdapter, createOffPathRefusalCallback } from '../src/logging-adapter.js';
import type { ModuleContext, TraceEvent } from '@animalabs/agent-framework';
import {
  DEFAULT_TIERS,
  NoticesModule,
  type NoticesModuleConfig,
  replyNoticeText,
  replyClearText,
  statusNoticeText,
  statusClearText,
  globToRegExp,
} from '../src/modules/notices-module.js';
import { formatWireEvent } from '../src/tui.js';

type Post = { channelId: string; text: string; agentName: string };

/** How agent-framework refuses a publish: its words, and the `reason` that
 *  names the cause, where the destination refused it; `throw` makes the
 *  publish throw instead. */
type Refusal = { error: string; reason?: string } | 'throw';
/** agent-framework's refusal for a channel whose server is down while the
 *  host reconnects. */
const serverDown = (server: string, channelId: string): Refusal => ({
  error: `Nothing was posted to channel "${channelId}": the "${server}" server isn't connected, and this host is reconnecting to it, so try again later.`,
  reason: 'server-down',
});

function harness(cfg: Partial<NoticesModuleConfig> = {}, opts: { brokenServers?: string[]; refusal?: (server: string, channelId: string) => Refusal } = {}) {
  const posts: Post[] = [];
  const markers: string[] = [];
  const calls = { n: 0 };
  const broken = new Set(opts.brokenServers ?? []);
  const holds = new Map<string, Promise<void>>();
  const connected = new Set<string>();
  let listener: ((e: TraceEvent) => void) | null = null;
  const timers: Array<{ fn: () => void; ms: number; due: number; cancelled: boolean }> = [];
  const framework = {
    onTrace: (cb: (e: TraceEvent) => void) => { listener = cb; return () => {}; },
    channels: {
      publishForAgent: async (channelId: string, text: string, agentName: string) => {
        calls.n++;
        const id = String(channelId);
        const server = id.slice(0, id.indexOf(':'));
        const absentAtCall = broken.has(server);
        const hold = holds.get(channelId);
        if (hold) { holds.delete(channelId); await hold; }
        if (absentAtCall) {
          const refusal = (opts.refusal ?? serverDown)(server, id);
          if (refusal === 'throw') throw new Error(`Server not found: ${server}`);
          return { success: false, ...refusal };
        }
        if (id.includes('grantless')) return { success: false, error: 'channels.publish not in grant', reason: 'not-permitted' };
        posts.push({ channelId, text, agentName });
        return { success: true };
      },
    },
    listMcplServers: () => ['discord', 'discord:tools-refreshed', 'gitlab', 'clerk'].map((id) => ({ id, connected: connected.has(id) })),
    // Only whether the agent is registered: the marker is written through the module's context (ctx, below).
    getAgent: (name: string) => (name === (cfg.agentName ?? 'clerk') ? {} : null),
  };
  let t = 0;
  const module = new NoticesModule({
    agentName: 'clerk',
    quietMs: 0,
    now: () => t,
    timers: {
      setTimeout: (fn, ms) => { const h = { fn, ms, due: t + ms, cancelled: false }; timers.push(h); return h; },
      clearTimeout: (h) => { (h as { cancelled: boolean }).cancelled = true; },
    },
    ...cfg,
  });
  // Since agent-framework #291 the marker is a row for the agent written
  // through the module's context, stamped for it and presented at its points,
  // not a row stored straight into its context manager.
  const markerWrites: Array<{ participant: string; metadata: unknown; opts: unknown }> = [];
  const ctx = {
    getState: () => null,
    setState: () => {},
    getModule: () => undefined,
    addMessage: (participant: string, content: Array<{ text: string }>, metadata?: unknown, opts?: unknown) => {
      markers.push(content[0]!.text);
      markerWrites.push({ participant, metadata, opts });
      return 'id';
    },
  } as unknown as ModuleContext;
  const emit = (e: Record<string, unknown>) => listener!(e as unknown as TraceEvent);
  const incoming = (channelId: string) => module.onProcess({ type: 'mcpl:channel-incoming', channelId } as never, {} as never);
  const alert = (kind: string, message = kind, data?: Record<string, unknown>, agentName = 'clerk') =>
    emit({ type: 'ops:alert', kind, agentName, message, data });
  const settle = () => new Promise((r) => setTimeout(r, 0));
  const fireTimers = async () => { for (const h of timers.splice(0)) if (!h.cancelled) { t = Math.max(t, h.due); h.fn(); } await settle(); };
  const setTime = (ms: number) => { t = ms; };
  const hold = (channelId: string) => { let release!: () => void; holds.set(channelId, new Promise<void>((r) => { release = r; })); return release; };
  return { module, framework, ctx, emit, incoming, alert, settle, fireTimers, setTime, hold, posts, markers, markerWrites, timers, broken, connected, calls };
}

async function started(cfg: Partial<NoticesModuleConfig> = {}, opts: { brokenServers?: string[]; refusal?: (server: string, channelId: string) => Refusal } = {}) {
  const h = harness(cfg, opts);
  await h.module.start(h.ctx);
  h.module.setFramework(h.framework as never);
  return h;
}

describe('patterns and tiers', () => {
  test('globs anchor and escape', () => {
    expect(globToRegExp('zulip:*').test('zulip:ops')).toBe(true);
    expect(globToRegExp('zulip:*').test('discord:g:zulip:ops')).toBe(false);
    expect(globToRegExp('discord:g.1:*').test('discord:gx1:c')).toBe(false);
    expect(globToRegExp('*').test('anything:at:all')).toBe(true);
  });

  test('tier resolution: exact override > glob override > default > silent', () => {
    const m = new NoticesModule({ kinds: { 'auth-*': 'status', 'auth-rejected': 'reply', 'hard-down': 'silent' } });
    expect(m.tierFor('auth-expired')).toBe('status');
    expect(m.tierFor('auth-rejected')).toBe('reply');
    expect(m.tierFor('hard-down')).toBe('silent');
    expect(m.tierFor('quota-spent')).toBe('reply');
    expect(m.tierFor('never-heard-of')).toBe('silent');
  });

  test('reply scope: in minus not', () => {
    const m = new NoticesModule({ replyIn: ['zulip:*'], replyNot: ['zulip:general'] });
    expect(m.mayReplyIn('zulip:ops')).toBe(true);
    expect(m.mayReplyIn('zulip:general')).toBe(false);
    expect(m.mayReplyIn('discord:g:c')).toBe(false);
  });
});

describe('reactive replies', () => {
  test('an outage + incoming traffic posts once per channel, writes one marker, and the clear posts "back"', async () => {
    const h = await started();
    await h.incoming('zulip:ops');
    expect(h.posts).toEqual([]);
    h.alert('quota-spent', 'anthropic subscription quota spent (weekly)', { until: 7_200_000 });
    expect(h.module.episodeState()).toEqual([expect.objectContaining({ key: 'clerk', kind: 'quota-spent', tier: 'reply', until: 7_200_000, notified: [] })]);
    await h.incoming('zulip:ops');
    await h.incoming('zulip:ops');
    await h.incoming('discord:g:other');
    expect(h.posts.length).toBe(2);
    expect(h.posts[0]).toMatchObject({ channelId: 'zulip:ops', agentName: 'clerk' });
    expect(h.posts[0]!.text).toBe(replyNoticeText('clerk', { kind: 'quota-spent', until: 7_200_000 }));
    expect(h.posts[0]!.text).toContain('subscription quota is spent');
    expect(h.posts[0]!.text).toContain('Expected back after 1970-01-01 02:00 UTC');
    expect(h.posts[0]!.text).not.toContain('weekly');
    expect(h.markers.length).toBe(1);
    expect(h.markers[0]).toContain('[host-notice]');
    expect(h.markerWrites).toEqual([{
      participant: 'user',
      metadata: { system: true, kind: 'host-notice', alertKind: 'quota-spent', channelId: 'zulip:ops' },
      opts: { forAgent: 'clerk' },
    }]);
    h.alert('quota-spent-clear', 'anthropic credential ok');
    await h.settle();
    expect(h.module.episodeState()).toEqual([]);
    expect(h.posts.length).toBe(4);
    expect(h.posts.slice(2).map((p) => p.text)).toEqual([replyClearText('clerk'), replyClearText('clerk')]);
    expect(h.posts.slice(2).map((p) => p.channelId).sort()).toEqual(['discord:g:other', 'zulip:ops']);
  });

  test('"reply on zulip, not on discord": the scope decides where people are told', async () => {
    const h = await started({ replyIn: ['zulip:*'], replyNot: ['zulip:general'] });
    h.alert('hard-down', '3 consecutive inference failures');
    await h.incoming('discord:g:c');
    await h.incoming('zulip:general');
    expect(h.posts).toEqual([]);
    await h.incoming('zulip:ops');
    expect(h.posts.map((p) => p.channelId)).toEqual(['zulip:ops']);
  });

  test('a status-tier kind never replies to people', async () => {
    const h = await started();
    h.alert('context-refusal', 'compile refused');
    await h.incoming('zulip:ops');
    expect(h.posts).toEqual([]);
  });

  test('a refusal outside the park set is neither parked nor counted as told, and a superseding clear posts no "back"', async () => {
    const h = await started();
    h.alert('auth-expiring', 'expires soon');
    await h.incoming('zulip:ops');
    expect(h.posts.length).toBe(0);
    h.alert('auth-expiring-clear', 'superseded by auth-expired');
    h.alert('auth-expired', 'expired');
    await h.incoming('zulip:grantless');
    await h.incoming('zulip:grantless');
    expect(h.posts.length).toBe(0);
    expect(h.module.episodeState()[0]!.notified).toEqual([]);
    expect(h.module.episodeState()[0]!.pending).toEqual([]);
    h.alert('auth-expired-clear', 'superseded by auth-login-required');
    await h.settle();
    expect(h.module.episodeState()).toEqual([]);
    expect(h.posts.length).toBe(0);
  });

  test('re-notifies only after an ANNOUNCED end has passed and the renotify window elapsed', async () => {
    const h = await started();
    h.alert('quota-spent', 'spent', { until: 60_000 });
    await h.incoming('zulip:ops');
    h.setTime(40 * 60_000);
    await h.incoming('zulip:ops');
    expect(h.posts.length).toBe(2);
    h.setTime(45 * 60_000);
    await h.incoming('zulip:ops');
    expect(h.posts.length).toBe(2);
  });

  test('an outage with no announced end posts once per channel, however long it lasts', async () => {
    const h = await started();
    h.alert('auth-rejected', 'rejected');
    await h.incoming('zulip:ops');
    h.setTime(3 * 60 * 60_000);
    await h.incoming('zulip:ops');
    expect(h.posts.length).toBe(1);
  });

  test('a different kind continues the episode; a superseded clear + new kind starts a fresh one', async () => {
    const h = await started();
    h.alert('quota-spent', 'spent');
    await h.incoming('zulip:ops');
    expect(h.posts.length).toBe(1);
    h.alert('hard-down', 'failing');
    await h.incoming('zulip:ops');
    expect(h.posts.length).toBe(1);
    expect(h.module.episodeState()[0]).toMatchObject({ kind: 'hard-down', notified: ['zulip:ops'] });
    h.alert('quota-spent-clear', 'superseded by auth-rejected');
    expect(h.module.episodeState().length).toBe(1);
    h.emit({ type: 'inference:completed', agentName: 'clerk' });
    await h.settle();
    expect(h.module.episodeState()).toEqual([]);
    expect(h.posts.length).toBe(2);
    expect(h.posts[1]!.text).toBe(replyClearText('clerk'));
    h.alert('auth-rejected', 'rejected');
    await h.incoming('zulip:ops');
    expect(h.posts.length).toBe(3);
  });

  test('alerts for other agents and silent kinds post nothing', async () => {
    const h = await started();
    h.alert('hard-down', 'x', undefined, 'spawn-7');
    await h.incoming('zulip:ops');
    h.alert('refusal', 'refusal streak 2');
    await h.incoming('zulip:ops');
    expect(h.posts).toEqual([]);
    expect(h.module.episodeState()).toEqual([]);
  });

  test('recipe tiers override: hard-down silenced, auth-expiring promoted', async () => {
    const h = await started({ kinds: { 'hard-down': 'silent', 'auth-expiring': 'reply' } });
    h.alert('hard-down', 'x');
    await h.incoming('zulip:ops');
    expect(h.posts).toEqual([]);
    h.alert('auth-expiring', 'expires in 20 min');
    await h.incoming('zulip:ops');
    expect(h.posts.length).toBe(1);
  });
});

describe('addressed push events', () => {
  const push = (h: { module: NoticesModule }, origin: Record<string, unknown> | undefined, tags = ['chat:mention', 'chat:from-human', 'chat:addressed']) =>
    h.module.onProcess({
      type: 'mcpl:push-event', serverId: 'srv', featureSet: 'chat', eventId: 'e1',
      content: [{ type: 'text', text: 'hello?' }], origin, tags,
    } as never, {} as never);

  test('a person writing in a closed channel is told once per episode, as incoming traffic is, and hears the clear', async () => {
    const h = await started();
    h.alert('hard-down', '3 consecutive inference failures');
    await push(h, { source: 'zulip', mcplChannelId: 'zulip:general', stream: 'general', topic: 'standup', isMention: true });
    expect(h.posts.map((p) => p.channelId)).toEqual(['zulip:general']);
    await push(h, { source: 'zulip', mcplChannelId: 'zulip:general', isMention: true });
    await h.incoming('zulip:general');
    expect(h.posts.map((p) => p.channelId)).toEqual(['zulip:general']);
    expect(h.posts[0]!.text).toBe(replyNoticeText('clerk', { kind: 'hard-down' }));
    h.alert('hard-down-clear', 'inference ok');
    await h.settle();
    expect(h.posts.map((p) => p.text)).toEqual([replyNoticeText('clerk', { kind: 'hard-down' }), replyClearText('clerk')]);
  });

  test("a push that isn't a person's message addressed to the agent, or names no channel, and an event that isn't a push, are told nothing", async () => {
    const h = await started();
    h.alert('hard-down', 'down');
    const general = { source: 'zulip', mcplChannelId: 'zulip:general' };
    await push(h, general, ['chat:ambient', 'chat:from-human']);
    await push(h, { ...general, missed: true }, ['zulip:missed', 'chat:mention', 'chat:addressed']);
    await push(h, { ...general, change: 'edit' }, ['chat:edited', 'chat:mention', 'chat:addressed']);
    await push(h, { ...general, isMention: true }, ['chat:mention', 'chat:from-bot', 'chat:addressed']);
    await push(h, undefined);
    await push(h, { source: 'heartbeat', silent: true });
    await push(h, { source: 'zulip', mcplChannelId: '' });
    await push(h, { source: 'zulip', mcplChannelId: 42 });
    await h.module.onProcess({
      type: 'mcpl:push-event', serverId: 'srv', featureSet: 'chat', eventId: 'e2',
      content: [{ type: 'text', text: 'no tags' }], origin: general,
    } as never, {} as never);
    await h.module.onProcess({
      type: 'external-message', source: 'zulip', content: 'hello?', metadata: {},
      origin: general, tags: ['chat:mention', 'chat:from-human', 'chat:addressed'],
    } as never, {} as never);
    expect(h.posts).toEqual([]);
    expect(h.calls.n).toBe(0);
    await h.incoming('zulip:general');
    expect(h.posts.map((p) => p.channelId)).toEqual(['zulip:general']);
  });

  test('reply.in decides which pushes are answered', async () => {
    const h = await started({ replyIn: ['zulip:*'] });
    h.alert('hard-down', 'down');
    await push(h, { source: 'discord', mcplChannelId: 'discord:dm:111', isDM: true }, ['chat:dm', 'chat:from-human', 'chat:addressed']);
    expect(h.posts).toEqual([]);
    await push(h, { source: 'zulip', mcplChannelId: 'zulip:dev', isMention: true });
    expect(h.posts.map((p) => p.channelId)).toEqual(['zulip:dev']);
  });
});

describe('overlapping kinds', () => {
  test('a status-tier alert mid-outage neither downgrades the reply tier nor, on its clear, ends the episode', async () => {
    const h = await started({ statusChannels: ['zulip:ops'] });
    h.alert('quota-spent', 'spent', { until: 3_600_000 });
    await h.settle();
    await h.incoming('zulip:dev');
    expect(h.posts.map((p) => p.channelId)).toEqual(['zulip:ops', 'zulip:dev']);
    h.alert('compression-quarantine', '2 chunk(s) in compression quarantine');
    await h.settle();
    expect(h.module.episodeState()[0]).toMatchObject({ kind: 'quota-spent', kinds: ['quota-spent', 'compression-quarantine'], tier: 'reply', until: 3_600_000 });
    expect(h.posts.length).toBe(3);
    expect(h.posts[2]!.text).toContain('compression-quarantine');
    await h.incoming('zulip:other');
    expect(h.posts.length).toBe(4);
    expect(h.posts[3]!.text).toContain('subscription quota is spent');
    h.alert('compression-quarantine-clear', 'EMPTY');
    await h.settle();
    expect(h.module.episodeState()[0]).toMatchObject({ kinds: ['quota-spent'], tier: 'reply' });
    expect(h.posts.length).toBe(5);
    expect(h.posts[4]).toMatchObject({ channelId: 'zulip:ops', text: statusClearText('clerk', 'compression-quarantine', 'quota-spent') });
    h.alert('quota-spent-clear', 'ok');
    await h.settle();
    expect(h.module.episodeState()).toEqual([]);
    expect(h.posts.slice(5).map((p) => [p.channelId, p.text]).sort()).toEqual([
      ['zulip:dev', replyClearText('clerk')],
      ['zulip:ops', statusClearText('clerk', 'quota-spent')],
      ['zulip:other', replyClearText('clerk')],
    ]);
  });

  test('the primary kind is the newest among the loudest', async () => {
    const h = await started();
    h.alert('context-refusal', 'compile refused');
    h.setTime(1000);
    h.alert('hard-down', 'failing');
    h.setTime(2000);
    h.alert('auth-expiring', 'soon');
    expect(h.module.episodeState()[0]).toMatchObject({ kind: 'hard-down', tier: 'reply' });
    await h.incoming('zulip:dev');
    expect(h.posts[0]!.text).toContain('model calls keep failing');
  });

  test('a kind promoted to reply by the recipe gets canned text, never the alert message', async () => {
    const h = await started({ kinds: { 'quota-unreadable': 'reply' } });
    h.alert('quota-unreadable', 'usage endpoint answered HTTP 429 (token sk-ant-…)');
    await h.incoming('zulip:dev');
    expect(h.posts.length).toBe(1);
    expect(h.posts[0]!.text).toContain('temporarily unavailable (quota-unreadable)');
    expect(h.posts[0]!.text).not.toContain('HTTP 429');
  });
});

describe('reply recovery', () => {
  test('people hear "back" as soon as no reply-tier kind remains, while a status warning stays open for operators', async () => {
    const h = await started({ statusChannels: ['zulip:ops'] });
    h.alert('quota-unreadable', 'usage endpoint answered HTTP 429');
    h.alert('hard-down', '3 consecutive inference failures');
    await h.settle();
    await h.incoming('zulip:dev');
    expect(h.posts.map((p) => p.channelId)).toEqual(['zulip:ops', 'zulip:ops', 'zulip:dev']);
    h.emit({ type: 'inference:completed', agentName: 'clerk' });
    await h.settle();
    expect(h.module.episodeState()[0]).toMatchObject({ kinds: ['quota-unreadable'], tier: 'status', notified: [] });
    const after = h.posts.slice(3).map((p) => [p.channelId, p.text]).sort();
    expect(after).toEqual([
      ['zulip:dev', replyClearText('clerk')],
      ['zulip:ops', statusClearText('clerk', 'hard-down', 'quota-unreadable')],
    ]);
    await h.incoming('zulip:dev');
    expect(h.posts.length).toBe(5);
    h.alert('hard-down', 'failing again');
    await h.settle();
    await h.incoming('zulip:dev');
    expect(h.posts.slice(5).map((p) => p.channelId)).toEqual(['zulip:ops', 'zulip:dev']);
    expect(h.posts[6]!.text).toContain('model calls keep failing');
  });

  test('a turn a tool ended is a recovery too, as a completed one is', async () => {
    const h = await started({ statusChannels: ['zulip:ops'] });
    h.alert('hard-down', '3 consecutive inference failures');
    await h.settle();
    await h.incoming('zulip:dev');
    expect(h.posts.map((p) => p.channelId)).toEqual(['zulip:ops', 'zulip:dev']);
    h.emit({ type: 'inference:turn_ended', agentName: 'clerk' });
    await h.settle();
    expect(h.module.episodeState()).toEqual([]);
    expect(h.posts.slice(2).map((p) => [p.channelId, p.text]).sort()).toEqual([
      ['zulip:dev', replyClearText('clerk')],
      ['zulip:ops', statusClearText('clerk', 'hard-down')],
    ]);
  });

  for (const [first, second] of [['inference:completed', 'inference:turn_ended'], ['inference:turn_ended', 'inference:completed']]) {
    test(`${first} and then ${second} for one turn close the outage once`, async () => {
      const h = await started({ statusChannels: ['zulip:ops'] });
      h.alert('hard-down', 'failing');
      await h.settle();
      await h.incoming('zulip:dev');
      h.emit({ type: first, agentName: 'clerk' });
      h.emit({ type: second, agentName: 'clerk' });
      await h.settle();
      expect(h.module.episodeState()).toEqual([]);
      expect(h.posts.slice(2).map((p) => p.channelId).sort()).toEqual(['zulip:dev', 'zulip:ops']);
    });
  }

  test("another agent's turn a tool ended closes nothing", async () => {
    const h = await started();
    h.alert('hard-down', 'failing');
    h.emit({ type: 'inference:turn_ended', agentName: 'spawn-research-1' });
    await h.settle();
    expect(h.module.episodeState().length).toBe(1);
  });

  test('a warning that lands after the outage ended corrects itself; one that lands under a newer outage stands for it', async () => {
    const h = await started();
    h.alert('quota-spent', 'spent');
    const release = h.hold('zulip:dev');
    void h.incoming('zulip:dev');
    h.alert('quota-spent-clear', 'ok');
    await h.settle();
    expect(h.posts).toEqual([]);
    release();
    await h.settle();
    await h.settle();
    expect(h.posts.map((p) => p.text)).toEqual([replyNoticeText('clerk', { kind: 'quota-spent' }), replyClearText('clerk')]);

    const h2 = await started();
    h2.alert('quota-spent', 'spent');
    const release2 = h2.hold('zulip:dev');
    void h2.incoming('zulip:dev');
    h2.alert('quota-spent-clear', 'superseded by auth-rejected');
    h2.alert('auth-rejected', 'rejected');
    release2();
    await h2.settle();
    await h2.settle();
    expect(h2.posts.length).toBe(1);
    expect(h2.module.episodeState()[0]).toMatchObject({ kinds: ['auth-rejected'], notified: ['zulip:dev'] });
    await h2.incoming('zulip:dev');
    expect(h2.posts.length).toBe(1);
    h2.alert('auth-rejected-clear', 'ok');
    await h2.settle();
    expect(h2.posts[1]!.text).toBe(replyClearText('clerk'));
  });

  test('episodes, parked channels and owed lines survive a framework swap (session switch)', async () => {
    const h = await started({ statusChannels: ['zulip:ops'] });
    h.alert('quota-spent', 'spent');
    await h.settle();
    await h.incoming('zulip:dev');
    h.broken.add('zulip');
    await h.incoming('zulip:other');
    expect(h.posts.length).toBe(2);
    await h.module.stop();
    expect(h.module.episodeState()[0]).toMatchObject({ kinds: ['quota-spent'], notified: ['zulip:dev'], pending: ['zulip:other'] });
    h.broken.clear();
    // The new session starts the module with its context before it hands it
    // the framework (index.ts), and the markers go through that context.
    const nextMarkers: Array<{ text: string; opts: unknown }> = [];
    const next = { ...h.ctx, addMessage: (_p: string, content: Array<{ text: string }>, _m?: unknown, opts?: unknown) => {
      nextMarkers.push({ text: content[0]!.text, opts });
      return 'id';
    } } as unknown as ModuleContext;
    const before = h.markers.length;
    await h.module.start(next);
    h.module.setFramework(h.framework as never);
    for (let i = 0; i < 3; i++) await h.settle();
    expect(h.posts.map((p) => p.channelId)).toEqual(['zulip:ops', 'zulip:dev', 'zulip:other']);
    // The episode wrote its one marker before the swap.
    expect(h.markers.length).toBe(before);
    expect(nextMarkers).toEqual([]);
    await h.incoming('zulip:dev');
    expect(h.posts.length).toBe(3);
    h.alert('quota-spent-clear', 'ok');
    await h.settle();
    expect(h.posts.slice(3).map((p) => p.channelId).sort()).toEqual(['zulip:dev', 'zulip:ops', 'zulip:other']);
    // A new outage's marker is written through the new session's context, for the agent.
    h.alert('auth-rejected', 'rejected');
    await h.settle();
    expect(h.markers.length).toBe(before);
    expect(nextMarkers.map((m) => [m.text.includes('(auth-rejected)'), m.opts])).toEqual([[true, { forAgent: 'clerk' }]]);
  });
});

describe('waker replies', () => {
  test('the channel whose turn failed is told when the alert lands, even with no further traffic', async () => {
    const h = await started({ replyIn: ['zulip:*'] });
    h.emit({ type: 'inference:started', agentName: 'clerk', channelId: 'zulip:dev' });
    h.emit({ type: 'inference:exhausted', agentName: 'clerk', error: 'boom' });
    await h.settle();
    expect(h.posts).toEqual([]);
    h.alert('hard-down', '3 consecutive inference failures');
    await h.settle();
    expect(h.posts.map((p) => p.channelId)).toEqual(['zulip:dev']);
    await h.incoming('zulip:dev');
    expect(h.posts.length).toBe(1);
  });

  test('a failed turn during an open outage tells its channel; out-of-scope wakers are skipped', async () => {
    const h = await started({ replyIn: ['zulip:*'] });
    h.alert('quota-spent', 'spent');
    h.emit({ type: 'inference:started', agentName: 'clerk', channelId: 'discord:g:c' });
    h.emit({ type: 'inference:exhausted', agentName: 'clerk', error: 'boom' });
    await h.settle();
    expect(h.posts).toEqual([]);
    h.emit({ type: 'inference:started', agentName: 'clerk', channelId: 'zulip:dev' });
    h.emit({ type: 'inference:exhausted', agentName: 'clerk', error: 'boom' });
    await h.settle();
    expect(h.posts.map((p) => p.channelId)).toEqual(['zulip:dev']);
  });

  test('an aborted turn has not failed: it tells no channel', async () => {
    const h = await started({ replyIn: ['zulip:*'] });
    h.alert('quota-spent', 'spent');
    h.emit({ type: 'inference:started', agentName: 'clerk', channelId: 'zulip:dev' });
    h.emit({ type: 'inference:aborted', agentName: 'clerk', reason: 'user' });
    h.emit({ type: 'inference:exhausted', agentName: 'clerk', error: 'boom' });
    await h.settle();
    expect(h.posts).toEqual([]);
    h.emit({ type: 'inference:started', agentName: 'clerk', channelId: 'zulip:dev' });
    h.emit({ type: 'inference:exhausted', agentName: 'clerk', error: 'boom' });
    await h.settle();
    expect(h.posts.map((p) => p.channelId)).toEqual(['zulip:dev']);
  });

  for (const success of ['inference:completed', 'inference:turn_ended']) {
    test(`${success} after the failed turn clears its waker`, async () => {
      const h = await started({ replyIn: ['zulip:*'] });
      h.emit({ type: 'inference:started', agentName: 'clerk', channelId: 'zulip:dev' });
      h.emit({ type: 'inference:exhausted', agentName: 'clerk', error: 'boom' });
      h.emit({ type: success, agentName: 'clerk' });
      h.alert('hard-down', '3 consecutive inference failures');
      await h.settle();
      expect(h.posts).toEqual([]);
    });
  }

  test('a stale failure outside the waker window is not answered', async () => {
    const h = await started();
    h.emit({ type: 'inference:started', agentName: 'clerk', channelId: 'zulip:dev' });
    h.emit({ type: 'inference:exhausted', agentName: 'clerk', error: 'boom' });
    h.setTime(11 * 60_000);
    h.alert('hard-down', 'x');
    await h.settle();
    expect(h.posts).toEqual([]);
  });
});

describe('status channels', () => {
  test('status posts say what happened in fixed words after the quiet window; a flap inside it says nothing', async () => {
    const h = await started({ statusChannels: ['zulip:ops'], quietMs: 60_000 });
    h.alert('context-refusal', 'compile refused (over_budget): 212k > 200k');
    expect(h.timers.length).toBe(1);
    h.emit({ type: 'inference:completed', agentName: 'clerk' });
    await h.settle();
    expect(h.timers[0]!.cancelled).toBe(true);
    expect(h.posts).toEqual([]);

    h.alert('quota-spent', 'anthropic subscription quota spent (weekly)', { until: 3_600_000 });
    await h.fireTimers();
    expect(h.posts.length).toBe(1);
    expect(h.posts[0]!.text).toBe(statusNoticeText('clerk', { kind: 'quota-spent', until: 3_600_000 }));
    expect(h.posts[0]!.text).not.toContain('anthropic subscription quota spent (weekly)');
    h.alert('quota-spent-clear', 'anthropic credential ok');
    await h.settle();
    expect(h.posts.length).toBe(2);
    expect(h.posts[1]!.text).toBe(statusClearText('clerk', 'quota-spent'));
  });

  test('an instructions-unavailable alert reaches the status channels after the quiet window, and its clear follows', async () => {
    const h = await started({ statusChannels: ['zulip:ops'], quietMs: 60_000 });
    const lost = 'no instructions injected: "instructions/AGENTS.md" is a link, which its mount doesn\'t follow: put the file itself at that path';
    h.alert('instructions-unavailable', lost);
    await h.fireTimers();
    expect(h.posts.length).toBe(1);
    expect(h.posts[0]!.channelId).toBe('zulip:ops');
    expect(h.posts[0]!.text).toBe(statusNoticeText('clerk', { kind: 'instructions-unavailable' }));
    expect(h.posts[0]!.text).not.toContain(lost);
    h.alert('instructions-unavailable-clear', '"instructions/AGENTS.md" loaded again; agents have their instructions');
    await h.settle();
    expect(h.posts.length).toBe(2);
    expect(h.posts[1]!.text).toBe(statusClearText('clerk', 'instructions-unavailable'));
  });

  test('a credential not written to its file reaches the status channels, answers no one writing to the agent, and its clear follows', async () => {
    const h = await started({ statusChannels: ['zulip:ops'], quietMs: 60_000 });
    const unsaved = "anthropic credential couldn't be written to /x/creds.json (EACCES: permission denied)";
    h.alert('credential-unsaved', unsaved);
    await h.fireTimers();
    await h.incoming('zulip:dev');
    expect(h.posts.length).toBe(1);
    expect(h.posts[0]!.channelId).toBe('zulip:ops');
    expect(h.posts[0]!.text).toBe(statusNoticeText('clerk', { kind: 'credential-unsaved' }));
    expect(h.posts[0]!.text).not.toContain(unsaved);
    h.alert('credential-unsaved-clear', 'anthropic credential written to /x/creds.json');
    await h.settle();
    expect(h.posts.length).toBe(2);
    expect(h.posts[1]!.text).toBe(statusClearText('clerk', 'credential-unsaved'));
  });

  test('a status channel that also matches the reply scope is told once, as status', async () => {
    const h = await started({ statusChannels: ['zulip:ops'] });
    h.alert('hard-down', 'failing');
    await h.settle();
    expect(h.posts.length).toBe(1);
    await h.incoming('zulip:ops');
    expect(h.posts.length).toBe(1);
    await h.incoming('zulip:dev');
    expect(h.posts.length).toBe(2);
    expect(h.posts[1]!.text).toBe(replyNoticeText('clerk', { kind: 'hard-down' }));
    h.emit({ type: 'inference:completed', agentName: 'clerk' });
    await h.settle();
    expect(h.posts.slice(2).map((p) => [p.channelId, p.text]).sort()).toEqual([
      ['zulip:dev', replyClearText('clerk')],
      ['zulip:ops', statusClearText('clerk', 'hard-down')],
    ]);
  });

  test('a clear that lands while the status post is in flight still produces a clear line', async () => {
    const h = await started({ statusChannels: ['zulip:ops'] });
    const release = h.hold('zulip:ops');
    h.alert('quota-spent', 'spent');
    await h.settle();
    expect(h.posts).toEqual([]);
    h.alert('quota-spent-clear', 'ok');
    await h.settle();
    expect(h.module.episodeState()).toEqual([]);
    expect(h.posts).toEqual([]);
    release();
    await h.settle();
    await h.settle();
    expect(h.posts.map((p) => p.text.slice(0, 1))).toEqual(['⚠', '✓']);
    expect(h.posts[1]!.text).toBe(statusClearText('clerk', 'quota-spent'));
  });

  test('a kind change within an episode re-posts to status channels after the quiet window', async () => {
    const h = await started({ statusChannels: ['zulip:ops'], quietMs: 1000 });
    h.alert('quota-spent', 'spent');
    await h.fireTimers();
    expect(h.posts.length).toBe(1);
    h.alert('auth-rejected', 'rejected');
    expect(h.posts.length).toBe(1);
    await h.fireTimers();
    expect(h.posts.length).toBe(2);
    expect(h.posts[1]!.text).toBe(statusNoticeText('clerk', { kind: 'auth-rejected' }));
  });

  test('a kind joining mid-episode does not delay a kind already due; each kind has its own quiet deadline', async () => {
    const h = await started({ statusChannels: ['zulip:ops'], quietMs: 60_000 });
    h.alert('quota-spent', 'spent');
    h.setTime(59_000);
    h.alert('compression-quarantine', '2 chunks');
    await h.fireTimers();
    expect(h.posts.map((p) => p.text)).toEqual([statusNoticeText('clerk', { kind: 'quota-spent' })]);
    await h.fireTimers();
    expect(h.posts.length).toBe(2);
    expect(h.posts[1]!.text).toBe(statusNoticeText('clerk', { kind: 'compression-quarantine' }));
  });

  test('a kind that clears while its status post is in flight is cleared right after it lands', async () => {
    const h = await started({ statusChannels: ['zulip:ops'] });
    const release = h.hold('zulip:ops');
    h.alert('compression-quarantine', '2 chunks');
    h.alert('quota-spent', 'spent');
    await h.settle();
    expect(h.posts.map((p) => p.text)).toEqual([statusNoticeText('clerk', { kind: 'quota-spent' })]);
    h.alert('compression-quarantine-clear', 'EMPTY');
    await h.settle();
    expect(h.posts.length).toBe(1);
    release();
    await h.settle();
    await h.settle();
    expect(h.posts.slice(1).map((p) => p.text)).toEqual([
      statusNoticeText('clerk', { kind: 'compression-quarantine' }),
      statusClearText('clerk', 'compression-quarantine', 'quota-spent'),
    ]);
    expect(h.module.episodeState()[0]).toMatchObject({ kinds: ['quota-spent'], statusHeard: { 'zulip:ops': ['quota-spent'] } });
  });

  test('a component post landing after reconnect clears itself and writes no agent marker', async () => {
    const h = await started({ statusChannels: ['zulip:ops'] });
    const release = h.hold('zulip:ops');
    h.alert('mcpl-down', 'unreachable', undefined, 'discord');
    h.emit({ type: 'mcpl:server-reconnected', serverId: 'discord', attempts: 1 });
    await h.settle();
    expect(h.module.episodeState()).toEqual([]);
    release();
    await h.settle();
    await h.settle();
    expect(h.posts.map((p) => p.text.slice(0, 1))).toEqual(['⚠', '✓']);
    expect(h.posts[1]!.text).toBe(statusClearText('discord', 'mcpl-down'));
    expect(h.markers).toEqual([]);
  });

  test('an overdue parked kind does not stop a newer kind from getting its deadline', async () => {
    const h = await started({ statusChannels: ['zulip:ops'], quietMs: 60_000 }, { brokenServers: ['zulip'] });
    h.alert('quota-spent', 'spent');
    await h.fireTimers();
    expect(h.posts).toEqual([]);
    expect(h.module.episodeState()[0]!.pending).toEqual(['zulip:ops']);
    h.setTime(70_000);
    h.alert('auth-rejected', 'rejected');
    expect(h.timers.filter((x) => !x.cancelled).map((x) => x.due)).toEqual([130_000]);
    h.broken.clear();
    h.emit({ type: 'mcpl:server-reconnected', serverId: 'zulip', attempts: 1 });
    await h.settle();
    await h.settle();
    expect(h.posts.map((p) => p.text)).toEqual([statusNoticeText('clerk', { kind: 'quota-spent' })]);
    expect(h.module.episodeState()[0]!.pending).toEqual([]);
    await h.fireTimers();
    expect(h.posts.length).toBe(2);
    expect(h.posts[1]!.text).toBe(statusNoticeText('clerk', { kind: 'auth-rejected' }));
  });

  test('a superseded kind forgets its delivery record, so its return is told again', async () => {
    const h = await started({ statusChannels: ['zulip:ops'] });
    h.alert('compression-quarantine', '2 chunks');
    h.alert('auth-rejected', 'rejected');
    await h.settle();
    expect(h.posts.length).toBe(2);
    h.alert('auth-rejected-clear', 'superseded by auth-login-required');
    h.alert('auth-login-required', 'login');
    await h.settle();
    expect(h.posts.length).toBe(3);
    h.alert('auth-login-required-clear', 'ok');
    await h.settle();
    expect(h.posts.length).toBe(4);
    expect(h.posts[3]!.text).toBe(statusClearText('clerk', 'auth-login-required', 'compression-quarantine'));
    h.alert('auth-rejected', 'rejected again');
    await h.settle();
    expect(h.posts.length).toBe(5);
    expect(h.posts[4]!.text).toBe(statusNoticeText('clerk', { kind: 'auth-rejected' }));
  });

  test('a kind cleared and re-raised while its post is in flight is told anew, and the old post lands with no clear', async () => {
    const h = await started({ statusChannels: ['zulip:ops'] });
    h.alert('quota-spent', 'spent');
    await h.settle();
    const release = h.hold('zulip:ops');
    h.alert('compression-quarantine', '2 chunks');
    h.alert('compression-quarantine-clear', 'EMPTY');
    h.alert('compression-quarantine', '3 chunks');
    await h.settle();
    expect(h.posts.map((p) => p.text)).toEqual([
      statusNoticeText('clerk', { kind: 'quota-spent' }),
      statusNoticeText('clerk', { kind: 'compression-quarantine' }),
    ]);
    release();
    await h.settle();
    await h.settle();
    const texts = h.posts.map((p) => p.text);
    expect(texts.length).toBe(3);
    expect(texts.filter((t) => t === statusNoticeText('clerk', { kind: 'compression-quarantine' })).length).toBe(2);
    expect(texts.filter((t) => t.startsWith('✓'))).toEqual([]);
    expect(h.module.episodeState()[0]!.statusHeard).toEqual({ 'zulip:ops': ['quota-spent', 'compression-quarantine'] });
  });

  test('component alerts (mcpl-down) are status-only, keyed by server, and close on reconnect', async () => {
    const h = await started({ statusChannels: ['zulip:ops'], kinds: { 'mcpl-down': 'reply' } });
    h.alert('mcpl-down', 'MCPL server unreachable (attempt 5)', undefined, 'discord');
    await h.settle();
    expect(h.module.episodeState()).toEqual([expect.objectContaining({ key: 'discord', kind: 'mcpl-down', tier: 'status' })]);
    expect(h.posts.length).toBe(1);
    expect(h.posts[0]!.text).toContain('discord — mcpl-down');
    await h.incoming('zulip:dev');
    expect(h.posts.length).toBe(1);
    expect(h.markers).toEqual([]);
    h.emit({ type: 'mcpl:server-reconnected', serverId: 'discord', attempts: 3 });
    await h.settle();
    expect(h.module.episodeState()).toEqual([]);
    expect(h.posts[1]!.text).toBe(statusClearText('discord', 'mcpl-down'));
  });

  test('a server\'s module:added, with no server-reconnected, clears its mcpl-down once that server is connected', async () => {
    const h = await started({ statusChannels: ['zulip:ops'] });
    h.alert('mcpl-down', 'unreachable', undefined, 'discord');
    h.alert('mcpl-down', 'unreachable', undefined, 'gitlab');
    await h.settle();
    expect(h.posts.length).toBe(2);
    // A restart that failed: agent-framework adds a server that is still retrying.
    h.emit({ type: 'module:added', moduleName: 'mcpl:discord' });
    await h.settle();
    expect(h.module.episodeState().map((e) => e.key)).toEqual(['discord', 'gitlab']);
    expect(h.posts.length).toBe(2);
    h.connected.add('discord');
    h.emit({ type: 'module:added', moduleName: 'mcpl:discord' });
    await h.settle();
    expect(h.module.episodeState().map((e) => e.key)).toEqual(['gitlab']);
    expect(h.posts.slice(2).map((p) => p.text)).toEqual([statusClearText('discord', 'mcpl-down')]);
  });

  test('a change in one server\'s tools doesn\'t clear a down server whose id matches its trace', async () => {
    const h = await started({ statusChannels: ['zulip:ops'] });
    h.connected.add('discord');
    h.alert('mcpl-down', 'unreachable', undefined, 'discord:tools-refreshed');
    h.emit({ type: 'module:added', moduleName: 'mcpl:discord:tools-refreshed' });
    await h.settle();
    expect(h.module.episodeState().map((e) => e.key)).toEqual(['discord:tools-refreshed']);
    expect(h.posts.length).toBe(1);
  });

  test('a warning confirmed only after the server is down again posts no clear until it is back', async () => {
    const h = await started({ statusChannels: ['zulip:ops'] });
    h.connected.add('discord');
    const release = h.hold('zulip:ops');
    h.alert('mcpl-down', 'unreachable', undefined, 'discord');
    h.emit({ type: 'module:added', moduleName: 'mcpl:discord' });
    h.alert('mcpl-down', 'unreachable', undefined, 'discord');
    await h.settle();
    release();
    await h.settle();
    await h.settle();
    const down = statusNoticeText('discord', { kind: 'mcpl-down' });
    expect(h.posts.map((p) => p.text)).toEqual([down, down]);
    h.emit({ type: 'module:added', moduleName: 'mcpl:discord' });
    await h.settle();
    expect(h.posts.slice(2).map((p) => p.text)).toEqual([statusClearText('discord', 'mcpl-down')]);
  });

  // The second outage ends inside its quiet window, so only the first one's late warning earns the clear.
  // An agent of the server's name, with a kind of its own open, keeps the episode object alive between the two.
  for (const [label, server, other] of [
    ['a new episode', 'discord', undefined],
    ['the same episode, kept open by another kind', 'clerk', 'quota-spent'],
  ] as const) {
    test(`a warning confirmed late, after the outage came back as ${label}, is still cleared when that ends unannounced`, async () => {
      const h = await started({ statusChannels: ['zulip:ops'], quietMs: 1000 });
      h.connected.add(server);
      if (other) {
        h.alert(other);
        await h.fireTimers();
      }
      const release = h.hold('zulip:ops');
      h.alert('mcpl-down', 'unreachable', undefined, server);
      await h.fireTimers();
      h.emit({ type: 'module:added', moduleName: `mcpl:${server}` });
      h.alert('mcpl-down', 'unreachable', undefined, server);
      release();
      await h.settle();
      await h.settle();
      const told = other ? [statusNoticeText(server, { kind: other })] : [];
      expect(h.posts.map((p) => p.text)).toEqual([...told, statusNoticeText(server, { kind: 'mcpl-down' })]);
      h.emit({ type: 'module:added', moduleName: `mcpl:${server}` });
      await h.settle();
      expect(h.posts.slice(told.length + 1).map((p) => p.text)).toEqual([statusClearText(server, 'mcpl-down', other)]);
    });
  }
});

describe('absent chat server', () => {
  for (const [reason, parked] of [
    ['channel-not-registered', true],
    ['server-gone', true],
    ['server-connecting', true],
    ['server-down', true],
    ['not-sent', true],
    ['inbound-only', false],
    ['not-permitted', false],
    [undefined, false],
    ['throw', false],
  ] as const) {
    const label = reason === undefined ? 'a refusal with no reason' : reason === 'throw' ? 'a thrown "Server not found"' : `a refusal for ${reason}`;
    test(`${label} ${parked ? 'parks the notice' : 'doesn\'t park it'}`, async () => {
      const h = await started({}, {
        brokenServers: ['zulip'],
        refusal: () => reason === 'throw' ? 'throw' : ({ error: 'Nothing was posted.', ...(reason === undefined ? {} : { reason }) }),
      });
      h.alert('quota-spent', 'spent');
      await h.incoming('zulip:dev');
      expect(h.posts).toEqual([]);
      expect(h.module.episodeState()[0]!.pending).toEqual(parked ? ['zulip:dev'] : []);
      h.broken.clear();
      h.emit({ type: 'mcpl:server-reconnected', serverId: 'zulip', attempts: 1 });
      await h.settle();
      expect(h.posts.map((p) => p.channelId)).toEqual(parked ? ['zulip:dev'] : []);
    });
  }

  test('a post to an absent server is parked and delivered on reconnect while the episode is open', async () => {
    const h = await started({ statusChannels: ['zulip:ops'] }, { brokenServers: ['zulip'] });
    h.alert('quota-spent', 'spent');
    await h.settle();
    await h.incoming('zulip:dev');
    expect(h.posts).toEqual([]);
    expect(h.module.episodeState()[0]!.pending.sort()).toEqual(['zulip:dev', 'zulip:ops']);
    h.broken.clear();
    h.emit({ type: 'module:added', moduleName: 'zulip' });
    await h.settle();
    expect(h.posts.map((p) => p.channelId).sort()).toEqual(['zulip:dev', 'zulip:ops']);
    expect(h.module.episodeState()[0]!.pending).toEqual([]);
    expect(h.markers.length).toBe(1);
  });

  test('parked posts are dropped when the episode closes first', async () => {
    const h = await started({ statusChannels: ['zulip:ops'] }, { brokenServers: ['zulip'] });
    h.alert('quota-spent', 'spent');
    await h.settle();
    h.alert('quota-spent-clear', 'ok');
    await h.settle();
    h.broken.clear();
    h.emit({ type: 'mcpl:server-reconnected', serverId: 'zulip', attempts: 1 });
    await h.settle();
    expect(h.posts).toEqual([]);
  });

  test('a status update parked behind an already-heard kind is still delivered on reconnect', async () => {
    const h = await started({ statusChannels: ['zulip:ops'] });
    h.alert('compression-quarantine', '2 chunks');
    await h.settle();
    expect(h.posts.length).toBe(1);
    h.broken.add('zulip');
    h.alert('auth-rejected', 'rejected');
    await h.settle();
    expect(h.posts.length).toBe(1);
    expect(h.module.episodeState()[0]!.pending).toEqual(['zulip:ops']);
    h.broken.clear();
    h.emit({ type: 'mcpl:server-reconnected', serverId: 'zulip', attempts: 2 });
    await h.settle();
    await h.settle();
    expect(h.posts.length).toBe(2);
    expect(h.posts[1]!.text).toBe(statusNoticeText('clerk', { kind: 'auth-rejected' }));
    expect(h.module.episodeState()[0]!.statusHeard).toEqual({ 'zulip:ops': ['compression-quarantine', 'auth-rejected'] });
  });

  test('a parked reply delivered another way is not sent twice on reconnect', async () => {
    const h = await started({}, { brokenServers: ['zulip'] });
    h.alert('quota-spent', 'spent');
    await h.incoming('zulip:dev');
    expect(h.module.episodeState()[0]!.pending).toEqual(['zulip:dev']);
    h.broken.clear();
    await h.incoming('zulip:dev');
    expect(h.posts.length).toBe(1);
    expect(h.module.episodeState()[0]!.pending).toEqual([]);
    h.emit({ type: 'mcpl:server-reconnected', serverId: 'zulip', attempts: 1 });
    await h.settle();
    expect(h.posts.length).toBe(1);
  });

  test('a parked reply is not replayed once the episode has dropped to status tier', async () => {
    const h = await started({}, { brokenServers: ['zulip'] });
    h.alert('quota-spent', 'spent');
    h.alert('context-refusal', 'over budget');
    await h.incoming('zulip:dev');
    expect(h.module.episodeState()[0]!.pending).toEqual(['zulip:dev']);
    h.alert('quota-spent-clear', 'ok');
    await h.settle();
    expect(h.module.episodeState()[0]).toMatchObject({ kinds: ['context-refusal'], tier: 'status' });
    h.broken.clear();
    h.emit({ type: 'mcpl:server-reconnected', serverId: 'zulip', attempts: 1 });
    await h.settle();
    expect(h.posts).toEqual([]);
  });

  test('a reply parked mid-reconnect is re-admitted, not resent: a cleared outage posts nothing', async () => {
    const h = await started({}, { brokenServers: ['zulip'] });
    h.alert('quota-spent', 'spent');
    h.alert('context-refusal', 'over budget');
    const release = h.hold('zulip:dev');
    void h.incoming('zulip:dev');
    h.broken.clear();
    h.emit({ type: 'mcpl:server-reconnected', serverId: 'zulip', attempts: 1 });
    h.alert('quota-spent-clear', 'ok');
    release();
    await h.settle();
    await h.settle();
    expect(h.posts).toEqual([]);
    expect(h.module.episodeState()[0]).toMatchObject({ kinds: ['context-refusal'], tier: 'status', notified: [], pending: [] });
  });

  test('a reply parked mid-reconnect is re-admitted and delivered while the outage is on', async () => {
    const h = await started({}, { brokenServers: ['zulip'] });
    h.alert('quota-spent', 'spent');
    const release = h.hold('zulip:dev');
    void h.incoming('zulip:dev');
    h.broken.clear();
    h.emit({ type: 'mcpl:server-reconnected', serverId: 'zulip', attempts: 1 });
    release();
    await h.settle();
    await h.settle();
    expect(h.posts.map((p) => p.channelId)).toEqual(['zulip:dev']);
    expect(h.module.episodeState()[0]!.pending).toEqual([]);
  });

  test('two posts failing after a reconnect do not chain into an endless retry loop', async () => {
    const h = await started({ statusChannels: ['zulip:a', 'zulip:b'] }, { brokenServers: ['zulip'] });
    const releaseA = h.hold('zulip:a');
    const releaseB = h.hold('zulip:b');
    h.alert('quota-spent', 'spent');
    h.emit({ type: 'mcpl:server-reconnected', serverId: 'zulip', attempts: 1 });
    releaseA();
    releaseB();
    for (let i = 0; i < 6; i++) await h.settle();
    const after = h.calls.n;
    for (let i = 0; i < 6; i++) await h.settle();
    expect(h.calls.n).toBe(after);
    expect(h.module.episodeState()[0]!.pending.sort()).toEqual(['zulip:a', 'zulip:b']);
    expect(h.posts).toEqual([]);
  });

  test('a reflush request belongs to the post that failed, not to whichever caller finishes first', async () => {
    const h = await started({ statusChannels: ['slack:ops', 'zulip:ops'] }, { brokenServers: ['zulip'] });
    const releaseSlack = h.hold('slack:ops');
    const releaseZulip = h.hold('zulip:ops');
    h.alert('quota-spent', 'spent');
    h.broken.clear();
    h.emit({ type: 'mcpl:server-reconnected', serverId: 'zulip', attempts: 1 });
    releaseSlack();
    await h.settle();
    releaseZulip();
    for (let i = 0; i < 4; i++) await h.settle();
    expect(h.posts.map((p) => p.channelId).sort()).toEqual(['slack:ops', 'zulip:ops']);
    expect(h.module.episodeState()[0]!.statusHeard).toEqual({ 'slack:ops': ['quota-spent'], 'zulip:ops': ['quota-spent'] });
    expect(h.module.episodeState()[0]!.pending).toEqual([]);
  });

  test('clear and "back" lines that fail on an absent server are owed and delivered on reconnect', async () => {
    const h = await started({ statusChannels: ['zulip:ops'] });
    h.alert('quota-spent', 'spent');
    h.alert('compression-quarantine', '2 chunks');
    await h.settle();
    await h.incoming('zulip:dev');
    expect(h.posts.length).toBe(3);
    h.broken.add('zulip');
    h.alert('compression-quarantine-clear', 'EMPTY');
    h.alert('quota-spent-clear', 'ok');
    await h.settle();
    expect(h.posts.length).toBe(3);
    expect(h.module.episodeState()).toEqual([]);
    expect(h.module.owedState()).toEqual({
      'zulip:ops': [statusClearText('clerk', 'compression-quarantine', 'quota-spent'), statusClearText('clerk', 'quota-spent')],
      'zulip:dev': [replyClearText('clerk')],
    });
    h.broken.delete('zulip');
    h.emit({ type: 'mcpl:server-reconnected', serverId: 'zulip', attempts: 1 });
    for (let i = 0; i < 4; i++) await h.settle();
    expect(h.posts.slice(3).map((p) => [p.channelId, p.text])).toEqual([
      ['zulip:ops', statusClearText('clerk', 'compression-quarantine', 'quota-spent')],
      ['zulip:ops', statusClearText('clerk', 'quota-spent')],
      ['zulip:dev', replyClearText('clerk')],
    ]);
    expect(h.module.owedState()).toEqual({});
  });

  test('owed lines keep their order across a reconnect that does not bring the server back', async () => {
    const h = await started({ statusChannels: ['zulip:ops'] });
    h.alert('quota-spent', 'spent');
    h.alert('compression-quarantine', '2 chunks');
    await h.settle();
    h.broken.add('zulip');
    h.alert('compression-quarantine-clear', 'EMPTY');
    h.alert('quota-spent-clear', 'ok');
    await h.settle();
    const expected = [statusClearText('clerk', 'compression-quarantine', 'quota-spent'), statusClearText('clerk', 'quota-spent')];
    expect(h.module.owedState()).toEqual({ 'zulip:ops': expected });
    h.emit({ type: 'mcpl:server-reconnected', serverId: 'discord', attempts: 1 });
    for (let i = 0; i < 3; i++) await h.settle();
    expect(h.module.owedState()).toEqual({ 'zulip:ops': expected });
    h.broken.delete('zulip');
    h.emit({ type: 'mcpl:server-reconnected', serverId: 'zulip', attempts: 1 });
    for (let i = 0; i < 3; i++) await h.settle();
    expect(h.posts.slice(2).map((p) => p.text)).toEqual(expected);
  });

  test('flushes run one at a time: a line owed while a flush waits is neither lost nor doubled', async () => {
    const h = await started({ statusChannels: ['slack:ops', 'zulip:ops'] });
    h.alert('quota-spent', 'spent');
    h.alert('compression-quarantine', '2 chunks');
    await h.settle();
    h.broken.add('slack'); h.broken.add('zulip');
    h.alert('compression-quarantine-clear', 'EMPTY');
    await h.settle();
    expect(Object.keys(h.module.owedState()).sort()).toEqual(['slack:ops', 'zulip:ops']);
    h.broken.clear();
    const releaseSlack = h.hold('slack:ops');
    h.emit({ type: 'mcpl:server-reconnected', serverId: 'slack', attempts: 1 });
    await h.settle();
    h.alert('quota-spent-clear', 'ok');
    h.emit({ type: 'mcpl:server-reconnected', serverId: 'zulip', attempts: 1 });
    await h.settle();
    releaseSlack();
    for (let i = 0; i < 6; i++) await h.settle();
    const texts = h.posts.slice(4).map((p) => [p.channelId, p.text]);
    const quarantineClear = statusClearText('clerk', 'compression-quarantine', 'quota-spent');
    expect(texts.filter(([ch, t]) => ch === 'zulip:ops' && t === quarantineClear).length).toBe(1);
    expect(texts.filter(([ch, t]) => ch === 'slack:ops' && t === quarantineClear).length).toBe(1);
    expect(h.module.owedState()).toEqual({});
  });

  test('an owed "back" line overtaken by a new outage is absorbed: no false recovery, and the new episode clears the channel', async () => {
    const h = await started();
    h.alert('quota-spent', 'spent');
    await h.incoming('zulip:dev');
    expect(h.posts.length).toBe(1);
    h.broken.add('zulip');
    h.alert('quota-spent-clear', 'ok');
    await h.settle();
    expect(h.module.owedState()).toEqual({ 'zulip:dev': [replyClearText('clerk')] });
    h.alert('auth-rejected', 'rejected');
    h.broken.delete('zulip');
    h.emit({ type: 'mcpl:server-reconnected', serverId: 'zulip', attempts: 1 });
    for (let i = 0; i < 3; i++) await h.settle();
    expect(h.posts.length).toBe(1);
    expect(h.module.owedState()).toEqual({});
    expect(h.module.episodeState()[0]!.notified).toEqual(['zulip:dev']);
    await h.incoming('zulip:dev');
    expect(h.posts.length).toBe(1);
    h.alert('auth-rejected-clear', 'ok');
    await h.settle();
    expect(h.posts[1]!.text).toBe(replyClearText('clerk'));
  });

  test('an owed status clear overtaken by the kind returning is absorbed, and cleared even inside the quiet window', async () => {
    const h = await started({ statusChannels: ['zulip:ops'], quietMs: 60_000 });
    h.alert('compression-quarantine', '2 chunks');
    await h.fireTimers();
    expect(h.posts.length).toBe(1);
    h.broken.add('zulip');
    h.alert('compression-quarantine-clear', 'EMPTY');
    await h.settle();
    expect(h.module.owedState()).toEqual({ 'zulip:ops': [statusClearText('clerk', 'compression-quarantine')] });
    h.alert('compression-quarantine', '5 chunks');
    h.broken.delete('zulip');
    h.emit({ type: 'mcpl:server-reconnected', serverId: 'zulip', attempts: 1 });
    for (let i = 0; i < 3; i++) await h.settle();
    expect(h.posts.length).toBe(1);
    expect(h.module.episodeState()[0]!.statusHeard).toEqual({});
    h.alert('compression-quarantine-clear', 'EMPTY again');
    await h.settle();
    expect(h.posts.length).toBe(2);
    expect(h.posts[1]!.text).toBe(statusClearText('clerk', 'compression-quarantine'));
  });

  test('a returned status kind whose old clear was absorbed is still told again, then cleared once', async () => {
    const h = await started({ statusChannels: ['zulip:ops'], quietMs: 60_000 });
    h.alert('compression-quarantine', '2 chunks');
    await h.fireTimers();
    h.broken.add('zulip');
    h.alert('compression-quarantine-clear', 'EMPTY');
    await h.settle();
    h.alert('compression-quarantine', '5 chunks');
    h.broken.delete('zulip');
    h.emit({ type: 'mcpl:server-reconnected', serverId: 'zulip', attempts: 1 });
    for (let i = 0; i < 3; i++) await h.settle();
    expect(h.posts.length).toBe(1);
    await h.fireTimers();
    expect(h.posts.length).toBe(2);
    expect(h.posts[1]!.text).toBe(statusNoticeText('clerk', { kind: 'compression-quarantine' }));
    h.alert('compression-quarantine-clear', 'EMPTY again');
    await h.settle();
    expect(h.posts.slice(2).map((p) => p.text)).toEqual([statusClearText('clerk', 'compression-quarantine')]);
  });

  test('literal channel ids naming servers outside the recipe warn once at start', async () => {
    const warnings: string[] = [];
    const orig = console.warn;
    console.warn = (...args: unknown[]) => { warnings.push(args.join(' ')); };
    try {
      const h = harness({ statusChannels: ['zulip:ops', 'slack:ops'], replyIn: ['discord:*', 'matrix:room'], knownServers: ['zulip', 'discord'] });
      await h.module.start(h.ctx);
      h.module.setKnownServers(['zulip', 'discord']);
    } finally {
      console.warn = orig;
    }
    expect(warnings.length).toBe(1);
    expect(warnings[0]).toContain('slack, matrix');
    expect(warnings[0]).not.toContain('discord');
  });
});

describe('the marker the agent reads', () => {
  test('a reply-tier notice says the agent could not respond', async () => {
    const h = await started({ statusChannels: ['zulip:ops'] });
    h.alert('quota-spent', 'spent', { until: 3_600_000 });
    await h.settle();
    expect(h.markers.length).toBe(1);
    expect(h.markers[0]).toStartWith('[host-notice] While you could not respond (quota-spent), the host posted this in zulip:ops:');
  });

  test('a status-tier notice says it was for whoever runs the host, and claims no outage', async () => {
    const h = await started({ statusChannels: ['zulip:ops'] });
    h.alert('auth-expiring', 'anthropic credential expires in ~30 min');
    await h.settle();
    expect(h.markers.length).toBe(1);
    expect(h.markers[0]).toStartWith(
      '[host-notice] The host posted this status notice in zulip:ops about auth-expiring, for whoever runs it; ' +
      'nothing in it needs you to act: "',
    );
    expect(h.markers[0]).not.toContain('could not respond');
  });

  test('a status-tier kind that means the agent\'s own turns were failing says it could not respond', async () => {
    const h = await started({ statusChannels: ['zulip:ops'] });
    h.alert('context-refusal', 'the provider refused the context');
    await h.settle();
    expect(h.markers.length).toBe(1);
    expect(h.markers[0]).toStartWith('[host-notice] While you could not respond (context-refusal), the host posted this in zulip:ops:');
  });

  test('an episode a status kind opened gets the reply marker too, when a reply-tier kind joins it', async () => {
    const h = await started({ statusChannels: ['zulip:ops'] });
    h.alert('auth-expiring', 'anthropic credential expires in ~30 min');
    await h.settle();
    h.alert('quota-spent', 'spent', { until: 3_600_000 });
    await h.settle();
    expect(h.markers.length).toBe(2);
    expect(h.markers[0]).toStartWith('[host-notice] The host posted this status notice in zulip:ops about auth-expiring');
    expect(h.markers[1]).toStartWith('[host-notice] While you could not respond (quota-spent), the host posted this in zulip:ops:');
  });

  test('an episode a reply-tier kind opened gets the status marker too, when a status kind joins it, and one marker of each', async () => {
    const h = await started({ statusChannels: ['zulip:ops'] });
    h.alert('quota-spent', 'spent', { until: 3_600_000 });
    await h.settle();
    h.alert('auth-expiring', 'anthropic credential expires in ~30 min');
    await h.settle();
    h.alert('context-refusal', 'the provider refused the context');
    await h.settle();
    expect(h.markers.length).toBe(2);
    expect(h.markers[0]).toStartWith('[host-notice] While you could not respond (quota-spent), the host posted this in zulip:ops:');
    expect(h.markers[1]).toStartWith('[host-notice] The host posted this status notice in zulip:ops about auth-expiring');
  });
});

describe('process off-path refusal notices', () => {
  for (const outcome of ['unknown', 'throw'] as const) {
    test(`a sent process notice with a lost ${outcome} receipt retries on reconnect and can duplicate`, async () => {
      const h = await started({ statusChannels: ['zulip:ops'] });
      const publish = h.framework.channels.publishForAgent;
      let loseReceipt = true;
      h.framework.channels.publishForAgent = async (channelId, text, agentName) => {
        const result = await publish(channelId, text, agentName);
        if (!loseReceipt) return result;
        loseReceipt = false;
        if (outcome === 'throw') throw new Error('receipt connection lost');
        return { success: false, error: 'posting was not confirmed; receipt lost' };
      };
      h.alert('refusal-offpath', 'sent diagnostic', undefined, 'host');
      await h.settle();
      expect(h.posts).toHaveLength(1);
      expect(h.module.episodeState()[0]!.pending).toEqual(['zulip:ops']);
      await h.fireTimers();
      expect(h.posts).toHaveLength(1);
      h.emit({ type: 'mcpl:server-reconnected', serverId: 'zulip' });
      await h.settle();
      expect(h.posts).toHaveLength(2);
      expect(h.posts[1]).toEqual(h.posts[0]);
      expect(h.module.episodeState()).toEqual([]);
    });
  }

  for (const delayKind of ['renotifyMs', 'quietMs'] as const) {
    test(`an oversized ${delayKind} wakes in bounded steps without posting early (R3-2)`, async () => {
      const delay = 30 * 24 * 60 * 60_000;
      const maxTimerDelay = 2_147_483_647;
      const h = await started({ [delayKind]: delay, statusChannels: ['zulip:ops'] });
      if (delayKind === 'renotifyMs') {
        h.alert('refusal-offpath', 'acknowledged', undefined, 'host');
        await h.settle();
        expect(h.posts).toHaveLength(1);
      }
      const initialPosts = h.posts.length;
      h.alert('refusal-offpath', 'held diagnostic', undefined, 'host');
      expect(h.timers.filter((timer) => !timer.cancelled).map((timer) => timer.ms)).toEqual([maxTimerDelay]);
      await h.fireTimers();
      expect(h.posts).toHaveLength(initialPosts);
      expect(h.timers.filter((timer) => !timer.cancelled).map((timer) => timer.ms)).toEqual([delay - maxTimerDelay]);
      await h.fireTimers();
      expect(h.posts).toHaveLength(initialPosts + 1);
      expect(h.posts.at(-1)!.text).toBe(statusNoticeText('host', { kind: 'refusal-offpath' }));
      expect(h.posts.at(-1)!.text).not.toContain('held diagnostic');
      expect(h.module.episodeState()).toEqual([]);
    });
  }

  for (const outcome of ['parked', 'unknown', 'throw'] as const) {
    test(`a late ${outcome} process result retries once after framework replacement (R3-3)`, async () => {
      const h = await started({ statusChannels: ['zulip:ops'] }, {
        brokenServers: ['zulip'],
        refusal: (server, channelId) => outcome === 'parked' ? serverDown(server, channelId)
          : outcome === 'throw' ? 'throw' : { error: 'posting was not confirmed' },
      });
      const release = h.hold('zulip:ops');
      h.alert('refusal-offpath', 'held diagnostic', undefined, 'host');
      await h.module.stop();
      const replacement = harness();
      h.module.setFramework(replacement.framework as never);
      await h.settle();
      expect(replacement.calls.n).toBe(0);
      release();
      for (let i = 0; i < 4; i++) await h.settle();
      expect(h.calls.n).toBe(1);
      expect(replacement.calls.n).toBe(1);
      expect(replacement.posts.map((post) => post.text)).toEqual([statusNoticeText('host', {
        kind: 'refusal-offpath',
      })]);
      expect(h.module.episodeState()).toEqual([]);
      await h.fireTimers();
      await h.settle();
      expect(replacement.calls.n).toBe(1);
    });
  }

  test('a sustained 30-second refusal stream coalesces notices at the default floor', async () => {
    const h = await started({ quietMs: 30_000, statusChannels: ['zulip:ops'] });
    h.alert('refusal-offpath', 'initial', undefined, 'host');
    await h.fireTimers();
    expect(h.posts).toHaveLength(1);
    for (let t = 60_000; t <= 1_800_000; t += 30_000) {
      h.setTime(t);
      h.alert('refusal-offpath', `diagnostic ${t}`, undefined, 'host');
      h.emit({ type: 'mcpl:server-reconnected', serverId: 'zulip' });
      h.emit({ type: 'module:added', moduleName: 'zulip' });
      h.module.setFramework(h.framework as never);
      await h.settle();
      expect(h.posts).toHaveLength(1);
    }
    await h.fireTimers();
    expect(h.posts.map((p) => p.text)).toEqual([
      statusNoticeText('host', { kind: 'refusal-offpath' }),
      statusNoticeText('host', { kind: 'refusal-offpath' }),
    ]);
    expect(h.module.episodeState()).toEqual([]);
  });

  test('a reconnect can retry one pending channel while another receipt is still in flight', async () => {
    const h = await started({ statusChannels: ['slack:ops', 'zulip:ops'] }, { brokenServers: ['slack', 'zulip'] });
    h.alert('refusal-offpath', 'pending diagnostic', undefined, 'host');
    await h.settle();
    const release = h.hold('slack:ops');
    h.broken.delete('slack');
    h.emit({ type: 'mcpl:server-reconnected', serverId: 'slack' });
    await h.settle();
    expect(h.posts).toEqual([]);
    h.broken.delete('zulip');
    h.emit({ type: 'mcpl:server-reconnected', serverId: 'zulip' });
    await h.settle();
    expect(h.posts.map((p) => p.channelId)).toEqual(['zulip:ops']);
    release();
    await h.settle();
    expect(h.posts.map((p) => p.channelId)).toEqual(['zulip:ops', 'slack:ops']);
    expect(h.module.episodeState()).toEqual([]);
  });

  test('per-channel floors survive consumption and a held retry cannot postpone a healthy channel', async () => {
    const h = await started({ renotifyMs: 100, statusChannels: ['slack:ops', 'zulip:ops'] }, { brokenServers: ['slack'] });
    h.alert('refusal-offpath', 'first', undefined, 'host');
    await h.settle();
    h.setTime(50);
    const release = h.hold('slack:ops');
    h.broken.clear();
    h.emit({ type: 'mcpl:server-reconnected', serverId: 'slack' });
    await h.settle();
    h.alert('refusal-offpath', 'latest', undefined, 'host');
    h.setTime(100);
    h.emit({ type: 'mcpl:server-reconnected', serverId: 'zulip' });
    await h.fireTimers();
    expect(h.posts.filter((p) => p.channelId === 'zulip:ops').map((p) => p.text)).toEqual([
      statusNoticeText('host', { kind: 'refusal-offpath' }),
      statusNoticeText('host', { kind: 'refusal-offpath' }),
    ]);
    release();
    await h.settle();
    expect(h.posts.filter((p) => p.channelId === 'slack:ops')).toHaveLength(1);
    h.emit({ type: 'mcpl:server-reconnected', serverId: 'slack' });
    await h.settle();
    expect(h.posts.filter((p) => p.channelId === 'slack:ops')).toHaveLength(1);
    await h.fireTimers();
    expect(h.posts.filter((p) => p.channelId === 'slack:ops').at(-1)!.text).toBe(
      statusNoticeText('host', { kind: 'refusal-offpath' }));
    expect(h.module.episodeState()).toEqual([]);
    h.alert('refusal-offpath', 'after consumption', undefined, 'host');
    h.emit({ type: 'mcpl:server-reconnected', serverId: 'slack' });
    await h.settle();
    expect(h.posts.filter((p) => p.channelId === 'slack:ops')).toHaveLength(2);
    await h.fireTimers();
    expect(h.posts.filter((p) => p.channelId === 'slack:ops')).toHaveLength(3);
  });

  test('Monday and Friday refusals deliver fixed host notices to every channel and keep diagnostics private', async () => {
    const channels = ['zulip:ops', 'slack:ops'];
    const h = await started({ quietMs: 60_000, statusChannels: channels });
    const notify = createOffPathRefusalCallback(() => ({
      notifyOpsAlert: (kind, agent, message, data) => h.alert(kind, message, data, agent),
    }));
    notify({ kind: 'complete', model: 'model-monday', category: 'cyber', messages: 19, inputTokens: 47_000 });
    h.setTime(30_000);
    notify({ kind: 'complete', model: 'model-monday-latest', category: 'cyber', messages: 20, inputTokens: 48_000 });
    expect(h.posts).toEqual([]);
    await h.fireTimers();
    expect(h.posts.map((p) => [p.channelId, p.text])).toEqual(channels.map((ch) => [ch,
      statusNoticeText('host', { kind: 'refusal-offpath' })]));
    expect(h.module.episodeState()).toEqual([]);

    h.setTime(4 * 24 * 60 * 60_000);
    h.module.setFramework(h.framework as never);
    h.emit({ type: 'inference:completed', agentName: 'clerk' });
    notify({ kind: 'complete', model: 'model-friday', category: 'reasoning_extraction', messages: 400, inputTokens: 250_000 });
    expect(h.posts.length).toBe(2);
    await h.fireTimers();
    expect(h.posts.slice(2).map((p) => [p.channelId, p.text])).toEqual(channels.map((ch) => [ch,
      statusNoticeText('host', { kind: 'refusal-offpath' })]));
    await h.incoming('zulip:dev');
    expect(h.posts.length).toBe(4);
    for (const post of h.posts) {
      expect(post.text).not.toMatch(/model-monday|model-friday|cyber|reasoning_extraction|48k|250k/);
      expect(post.text).toContain("an auxiliary model call, such as for a summary, couldn't be completed; see failures.log for details");
    }
    expect(h.module.episodeState()).toEqual([]);
    expect(h.module.owedState()).toEqual({});
    expect(h.markers).toEqual([]);
  });

  test('a process notice waits for all channels and sends the latest refusal to channels already told', async () => {
    const h = await started({ quietMs: 60_000, statusChannels: ['zulip:ops', 'slack:ops'] }, { brokenServers: ['slack'] });
    h.alert('refusal-offpath', 'first diagnostic', undefined, 'host');
    await h.fireTimers();
    expect(h.module.episodeState()[0]).toMatchObject({
      kinds: ['refusal-offpath'], pending: ['slack:ops'], statusHeard: { 'zulip:ops': ['refusal-offpath'] },
    });
    const release = h.hold('slack:ops');
    h.broken.clear();
    h.setTime(4 * 24 * 60 * 60_000);
    h.alert('refusal-offpath', 'intermediate diagnostic', undefined, 'host');
    h.setTime(4 * 24 * 60 * 60_000 + 30_000);
    h.alert('refusal-offpath', 'latest diagnostic', undefined, 'host');
    expect(h.posts.length).toBe(1);
    await h.fireTimers();
    expect(h.module.episodeState().length).toBe(1);
    expect(h.posts.map((p) => p.text)).toEqual([
      statusNoticeText('host', { kind: 'refusal-offpath' }),
      statusNoticeText('host', { kind: 'refusal-offpath' }),
    ]);
    release();
    await h.settle();
    expect(h.posts[2]).toMatchObject({ channelId: 'slack:ops',
      text: statusNoticeText('host', { kind: 'refusal-offpath' }) });
    expect(h.module.episodeState()).toEqual([]);
    expect(h.markers).toEqual([]);
  });

  for (const oldFails of [false, true]) {
    test(`a later refusal during an in-flight ${oldFails ? 'failed' : 'successful'} publish is delivered after it`, async () => {
      const h = await started({ statusChannels: ['zulip:ops'] }, { brokenServers: oldFails ? ['zulip'] : [] });
      const release = h.hold('zulip:ops');
      h.alert('refusal-offpath', 'old diagnostic', undefined, 'host');
      h.alert('refusal-offpath', 'intermediate diagnostic', undefined, 'host');
      h.alert('refusal-offpath', 'latest diagnostic', undefined, 'host');
      expect(h.calls.n).toBe(1);
      h.broken.clear();
      release();
      for (let i = 0; i < 3; i++) await h.settle();
      expect(h.calls.n).toBe(oldFails ? 2 : 1);
      if (!oldFails) await h.fireTimers();
      expect(h.calls.n).toBe(2);
      expect(h.posts.map((p) => p.text)).toEqual([
        ...(oldFails ? [] : [statusNoticeText('host', { kind: 'refusal-offpath' })]),
        statusNoticeText('host', { kind: 'refusal-offpath' }),
      ]);
      expect(h.module.episodeState()).toEqual([]);
      expect(h.module.owedState()).toEqual({});
      expect(h.markers).toEqual([]);
    });
  }

  for (const reason of [undefined, 'not-permitted', 'throw'] as const) {
    for (const retry of ['alert', 'reconnect'] as const) {
      test(`a first non-parked process failure (${reason ?? 'unclassified'}) waits for the next ${retry}`, async () => {
        const h = await started({ quietMs: 60_000, statusChannels: ['zulip:ops'] }, {
          brokenServers: ['zulip'],
          refusal: () => reason === 'throw' ? 'throw' : { error: 'temporary failure', reason },
        });
        h.alert('refusal-offpath', 'first diagnostic', undefined, 'host');
        await h.fireTimers();
        expect(h.calls.n).toBe(1);
        expect(h.module.episodeState()[0]!.pending).toEqual(['zulip:ops']);
        h.broken.clear();
        await h.fireTimers();
        expect(h.calls.n).toBe(1);
        if (retry === 'alert') h.alert('refusal-offpath', 'latest diagnostic', undefined, 'host');
        else h.emit({ type: 'mcpl:server-reconnected', serverId: 'zulip', attempts: 1 });
        await h.fireTimers();
        for (let i = 0; i < 3; i++) await h.settle();
        expect(h.calls.n).toBe(2);
        expect(h.posts.map((p) => p.text)).toEqual([statusNoticeText('host', {
          kind: 'refusal-offpath',
        })]);
        expect(h.module.episodeState()).toEqual([]);
        expect(h.markers).toEqual([]);
      });
    }
  }

  test('setFramework reflushes a parked result that arrives after the replacement flush', async () => {
    const h = await started({ statusChannels: ['zulip:ops'] }, { brokenServers: ['zulip'] });
    const release = h.hold('zulip:ops');
    h.alert('refusal-offpath', 'held diagnostic', undefined, 'host');
    const replacement = harness();
    h.module.setFramework(replacement.framework as never);
    await h.settle();
    expect(replacement.calls.n).toBe(0);
    release();
    for (let i = 0; i < 4; i++) await h.settle();
    expect(h.calls.n).toBe(1);
    expect(h.posts).toEqual([]);
    expect(replacement.calls.n).toBe(1);
    expect(replacement.posts.map((p) => p.text)).toEqual([statusNoticeText('host', {
      kind: 'refusal-offpath',
    })]);
    expect(h.module.episodeState()).toEqual([]);
    expect([...h.markers, ...replacement.markers]).toEqual([]);
  });

  test('an older agent publish cannot discard an unheard process refusal retry for host', async () => {
    const h = await started({ agentName: 'host', statusChannels: ['zulip:ops'] });
    const release = h.hold('zulip:ops');
    h.alert('context-refusal', 'held agent diagnostic', undefined, 'host');
    h.broken.add('zulip');
    h.alert('refusal-offpath', 'unheard process diagnostic', undefined, 'host');
    await h.settle();
    expect(h.module.episodeState().find((ep) => ep.kind === 'refusal-offpath')!.pending).toContain('zulip:ops');
    h.broken.clear();
    release();
    await h.settle();
    h.emit({ type: 'mcpl:server-reconnected', serverId: 'zulip', attempts: 1 });
    for (let i = 0; i < 3; i++) await h.settle();
    expect(h.posts.some((p) => p.text === statusNoticeText('host', {
      kind: 'refusal-offpath',
    }))).toBe(true);
    expect(h.module.episodeState()[0]!.kinds).not.toContain('refusal-offpath');
  });

  test('a successful reply clears its own pending channel while a process status is still unheard', async () => {
    const h = await started({ agentName: 'host', statusChannels: ['slack:ops'], replyIn: ['zulip:*'] }, { brokenServers: ['slack', 'zulip'] });
    h.alert('refusal-offpath', 'pending process diagnostic', undefined, 'host');
    h.alert('quota-spent', 'agent waits for quota', undefined, 'host');
    await h.incoming('zulip:dev');
    await h.settle();
    expect(h.module.episodeState().find((ep) => ep.kind === 'quota-spent')!.pending).toContain('zulip:dev');
    h.broken.delete('zulip');
    await h.incoming('zulip:dev');
    await h.settle();
    expect(h.module.episodeState().find((ep) => ep.kind === 'quota-spent')!.pending).not.toContain('zulip:dev');
    expect(h.module.episodeState()[0]!.pending).toContain('slack:ops');
    expect(h.posts.filter((p) => p.channelId === 'zulip:dev')).toHaveLength(1);
  });

  test('a pending process notice does not retain marker history across incidents for an agent named host', async () => {
    const h = await started({ agentName: 'host', statusChannels: ['zulip:ops', 'slack:ops'] }, { brokenServers: ['slack'] });
    h.alert('refusal-offpath', 'process refusal', undefined, 'host');
    const release = h.hold('zulip:ops');
    h.alert('context-refusal', 'first agent incident', undefined, 'host');
    await h.settle();
    expect(h.markers.length).toBe(0);
    h.emit({ type: 'inference:completed', agentName: 'host' });
    await h.settle();
    expect(h.module.episodeState()[0]!.kinds).toEqual(['refusal-offpath']);
    release();
    await h.settle();
    expect(h.markers.length).toBe(1);
    expect(h.posts.filter((p) => p.text.includes('cleared')).every((p) => !p.text.includes('refusal-offpath'))).toBe(true);
    expect(h.posts.some((p) => p.text === statusClearText('host', 'context-refusal'))).toBe(true);
    h.alert('context-refusal', 'second agent incident', undefined, 'host');
    await h.settle();
    expect(h.markers.length).toBe(2);
    expect(h.markers.every((m) => m.startsWith('[host-notice] While you could not respond (context-refusal)'))).toBe(true);
    expect(h.markers[0]).not.toContain('first agent incident');
    expect(h.markers[1]).not.toContain('second agent incident');
    expect(h.posts.filter((p) => p.text.includes('— refusal-offpath:')).map((p) => p.text)).toEqual([
      statusNoticeText('host', { kind: 'refusal-offpath' }),
    ]);
  });

  test('process notices with no status channels are consumed immediately without replies or context', async () => {
    const h = await started({ kinds: { 'refusal-offpath': 'reply' } });
    h.emit({ type: 'inference:started', agentName: 'clerk', channelId: 'zulip:dev' });
    h.emit({ type: 'inference:exhausted', agentName: 'clerk' });
    for (let i = 0; i < 2; i++) {
      h.alert('refusal-offpath', `diagnostic ${i}`, undefined, 'host');
      expect(h.module.episodeState()).toEqual([]);
    }
    await h.incoming('zulip:dev');
    await h.fireTimers();
    expect(h.calls.n).toBe(0);
    expect(h.posts).toEqual([]);
    expect(h.markers).toEqual([]);
    expect(h.module.owedState()).toEqual({});
  });

  for (const agentName of ['clerk', undefined]) {
    test(`shared adapter callback delivers a quiet host status with agentName=${agentName}`, async () => {
      const h = await started({ agentName, quietMs: 60_000, statusChannels: ['zulip:ops'] });
      const adapter = new LoggingAnthropicAdapter({ apiKey: 'test-key' }, '/tmp/llm-test.jsonl');
      adapter.onRefusal = createOffPathRefusalCallback(() => ({
        notifyOpsAlert: (kind, agent, message, data) => h.alert(kind, message, data, agent),
      }));
      const observed = adapter as unknown as {
        observeCall: (...args: unknown[]) => void;
      };
      observed.observeCall('complete', '2026-10-28T00:00:00Z', 100,
        { model: 'claude-opus-5-5', messages: new Array(19).fill({}) }, {},
        { response: { usage: { inputTokens: 1_000, cacheReadTokens: 43_000, cacheCreationTokens: 3_000 },
          raw: { stop_reason: 'refusal', stop_details: { category: 'cyber' } } } });
      const message = 'off-path refusal (category=cyber) on a 19-message claude-opus-5-5 complete() call (~47k tok) — likely compression/summarizer';
      expect(h.module.episodeState()).toEqual([expect.objectContaining({ key: 'host', tier: 'status' })]);
      await h.incoming('zulip:dev');
      expect(h.posts).toEqual([]);
      await h.fireTimers();
      expect(h.posts).toEqual([{ channelId: 'zulip:ops', agentName: agentName ?? 'host',
        text: statusNoticeText('host', { kind: 'refusal-offpath' }) }]);
      h.alert('refusal-offpath', message, undefined, 'host');
      h.alert('refusal-offpath-clear', 'wrong subject', undefined, 'other');
      for (const type of ['inference:completed', 'inference:turn_ended']) {
        h.emit({ type, agentName: 'clerk' });
      }
      await h.fireTimers();
      expect(h.posts.length).toBe(2);
      expect(h.module.episodeState()).toEqual([]);
      expect(h.markers).toEqual([]);
    });
  }

  test('reply overrides cap the process notice at status and ordinary foreign agents remain filtered', async () => {
    const h = await started({ statusChannels: ['zulip:ops'], kinds: { 'refusal-offpath': 'reply' } });
    h.emit({ type: 'inference:started', agentName: 'clerk', channelId: 'zulip:dev' });
    h.emit({ type: 'inference:exhausted', agentName: 'clerk' });
    h.alert('refusal-offpath', 'unknown caller', undefined, 'host');
    h.alert('refusal-offpath', 'foreign refusal', undefined, 'other');
    h.alert('hard-down', 'foreign outage', undefined, 'other');
    h.alert('hard-down', 'host is not a general agent bypass', undefined, 'host');
    await h.incoming('zulip:dev');
    await h.settle();
    expect(h.module.episodeState()).toEqual([]);
    expect(h.posts.map((p) => p.channelId)).toEqual(['zulip:ops']);
    expect(h.markers).toEqual([]);
  });

  test('silent overrides keep process notices silent', async () => {
    const h = await started({ statusChannels: ['zulip:ops'], kinds: { 'refusal-offpath': 'silent' } });
    h.alert('refusal-offpath', 'unknown caller', undefined, 'host');
    await h.fireTimers();
    await h.incoming('zulip:dev');
    expect(h.module.episodeState()).toEqual([]);
    expect(h.posts).toEqual([]);
    expect(h.markers).toEqual([]);
  });

  for (const type of ['inference:completed', 'inference:turn_ended']) {
    for (const agentName of ['clerk', undefined, 'host']) {
      test(`${type} clears agent kinds while retaining process refusal with agentName=${agentName}`, async () => {
        const h = await started({ agentName, quietMs: 60_000, statusChannels: ['zulip:ops'] });
        h.alert('refusal-offpath', 'unknown caller', undefined, 'host');
        const agent = agentName ?? 'clerk';
        for (const kind of ['hard-down', 'context-refusal', 'context-maintenance-failed']) {
          h.alert(kind, kind, undefined, agent);
        }
        if (agent !== 'host') h.alert('refusal-offpath', 'known agent', undefined, agent);
        await h.incoming('zulip:dev');
        expect(h.posts[0]!.text).toBe(replyNoticeText(agent, { kind: 'hard-down' }));
        h.emit({ type, agentName: agent });
        await h.settle();
        expect(h.module.episodeState()).toEqual([expect.objectContaining({ key: 'host', kinds: ['refusal-offpath'], tier: 'status' })]);
        expect(h.posts.map((p) => p.text)).toEqual([replyNoticeText(agent, { kind: 'hard-down' }), replyClearText(agent)]);
        await h.incoming('zulip:dev');
        expect(h.posts.length).toBe(2);
      });
    }
  }

  test('mixed component and agent kinds retain their existing selection and recovery signals', async () => {
    const h = await started({ agentName: undefined, quietMs: 60_000, statusChannels: ['zulip:ops'] });
    h.alert('refusal-offpath', 'unknown caller', undefined, 'host');
    h.alert('mcpl-down', 'component down', undefined, 'host');
    h.alert('context-refusal', 'agent compile refused', undefined, 'host');
    h.emit({ type: 'inference:completed', agentName: 'host' });
    expect(h.module.episodeState().map((ep) => ep.kinds)).toEqual([['refusal-offpath'], ['mcpl-down', 'context-refusal']]);
    h.emit({ type: 'mcpl:server-reconnected', serverId: 'host', attempts: 1 });
    await h.settle();
    expect(h.module.episodeState().map((ep) => ep.kinds)).toEqual([['refusal-offpath'], ['context-refusal']]);
    h.emit({ type: 'inference:completed', agentName: 'host' });
    expect(h.module.episodeState()[0]!.kinds).toEqual(['refusal-offpath']);
  });

  for (const timing of ['before', 'after', 'during']) {
    test(`process clear ${timing} status delivery produces no recovery line`, async () => {
      const h = await started({ quietMs: 60_000, statusChannels: ['zulip:ops'] });
      h.alert('refusal-offpath', 'unknown caller', undefined, 'host');
      const release = timing === 'during' ? h.hold('zulip:ops') : undefined;
      if (timing !== 'before') await h.fireTimers();
      expect(h.posts.length).toBe(timing === 'after' ? 1 : 0);
      h.alert('refusal-offpath-clear', 'explicit recovery', undefined, 'host');
      release?.();
      await h.fireTimers();
      await h.settle();
      expect(h.module.episodeState()).toEqual([]);
      expect(h.markers).toEqual([]);
      expect(h.posts.map((p) => p.text)).toEqual([
        statusNoticeText('host', { kind: 'refusal-offpath' }),
      ]);
    });
  }

  test('reconnect retries parked process delivery without claiming auxiliary recovery', async () => {
    const h = await started({ quietMs: 60_000, statusChannels: ['zulip:ops'] }, { brokenServers: ['zulip'] });
    h.alert('refusal-offpath', 'unknown caller', undefined, 'host');
    await h.fireTimers();
    expect(h.calls.n).toBe(1);
    expect(h.posts).toEqual([]);
    expect(h.module.episodeState()[0]!.pending).toEqual(['zulip:ops']);
    h.broken.clear();
    h.emit({ type: 'mcpl:server-reconnected', serverId: 'zulip', attempts: 1 });
    for (let i = 0; i < 3; i++) await h.settle();
    expect(h.posts.map((p) => p.text)).toEqual([statusNoticeText('host', { kind: 'refusal-offpath' })]);
    expect(h.module.episodeState()).toEqual([]);
    expect(h.markers).toEqual([]);
    h.emit({ type: 'mcpl:server-reconnected', serverId: 'host', attempts: 1 });
    await h.settle();
    expect(h.posts.length).toBe(1);
    expect(h.module.episodeState()).toEqual([]);
    h.alert('refusal-offpath-clear', 'explicit recovery', undefined, 'host');
    await h.settle();
    expect(h.posts.length).toBe(1);
    expect(h.module.episodeState()).toEqual([]);
  });
});

const SENTINEL = 'sentinel-7f3a provider said: invalid x-api-key';

describe("an alert's message stays with the operator", () => {
  const WORDS: Array<[kind: string, text: string, subject?: string]> = [
    ['hard-down', '⚠ [host notice] clerk — hard-down: its model calls keep failing.'],
    ['quota-spent', '⚠ [host notice] clerk — quota-spent: its subscription quota is spent.'],
    ['auth-expired', '⚠ [host notice] clerk — auth-expired: its provider credential has expired.'],
    ['auth-rejected', '⚠ [host notice] clerk — auth-rejected: its provider credential was rejected.'],
    ['auth-login-required', '⚠ [host notice] clerk — auth-login-required: its provider login must be redone.'],
    ['provider-hold', '⚠ [host notice] clerk — provider-hold: the provider is holding its requests.'],
    ['context-refusal', "⚠ [host notice] clerk — context-refusal: its context couldn't be compiled for a request."],
    ['mcpl-down', "⚠ [host notice] discord — mcpl-down: this server isn't answering.", 'discord'],
    ['quota-unreadable', "⚠ [host notice] clerk — quota-unreadable: its subscription quota couldn't be read, so no spent-quota hold is possible; an operator's Re-read quota reads it again."],
    ['auth-expiring', '⚠ [host notice] clerk — auth-expiring: its provider credential expires soon.'],
    ['credential-unsaved', "⚠ [host notice] clerk — credential-unsaved: its provider credential couldn't be saved to its file, so a restart may not find the credential in use; an operator's Re-check writes it again."],
    ['refusal-offpath', "⚠ [host notice] clerk — refusal-offpath: an auxiliary model call, such as for a summary, couldn't be completed; see failures.log for details."],
    ['refusal', "⚠ [host notice] clerk — refusal: a request couldn't be completed."],
    ['context-maintenance-failed', "⚠ [host notice] clerk — context-maintenance-failed: its context maintenance didn't finish; failures.log says why."],
    ['compression-quarantine', "⚠ [host notice] clerk — compression-quarantine: part of its history is held back from summaries and stays whole, which takes room in its context budget; this alone does not stop it, and the host's health report lists what is held."],
    ['instructions-unavailable', "⚠ [host notice] clerk — instructions-unavailable: its instructions couldn't be loaded, so none are injected; failures.log says why."],
    ['instructions-truncated', "⚠ [host notice] clerk — instructions-truncated: its instructions are longer than their cap, so only their start is injected; failures.log says how long."],
    ['a-kind-of-its-own', '⚠ [host notice] clerk — a-kind-of-its-own: the host raised an alert of this kind.'],
  ];
  for (const [kind, text, subject] of WORDS) {
    test(`the ${kind} status notice says what happened in fixed words, and no word of the alert's message`, async () => {
      const h = await started({ statusChannels: ['zulip:ops'], kinds: { refusal: 'status', 'a-kind-of-its-own': 'status' } });
      h.alert(kind, SENTINEL, undefined, subject ?? 'clerk');
      await h.settle();
      expect(h.posts.map((p) => [p.channelId, p.text])).toEqual([['zulip:ops', text]]);
    });
  }

  test('a notice with an announced end says when, after the fixed words', async () => {
    const h = await started({ statusChannels: ['zulip:ops'] });
    h.alert('quota-spent', SENTINEL, { until: 3_600_000 });
    await h.settle();
    expect(h.posts.map((p) => p.text)).toEqual([
      '⚠ [host notice] clerk — quota-spent: its subscription quota is spent. Expected back after 1970-01-01 01:00 UTC.',
    ]);
  });

  test('an expiring credential says when it expires, not when the agent is back', async () => {
    const h = await started({ statusChannels: ['zulip:ops'] });
    h.alert('auth-expiring', SENTINEL, { until: 3_600_000 });
    await h.settle();
    expect(h.posts.map((p) => p.text)).toEqual([
      '⚠ [host notice] clerk — auth-expiring: its provider credential expires soon. The credential expires at 1970-01-01 01:00 UTC.',
    ]);
  });

  test('a recipe that makes auth-expiring a reply kind gets the expiry wording in its reply too', () => {
    expect(replyNoticeText('clerk', { kind: 'auth-expiring', until: 3_600_000 })).toBe(
      '⚠ [host notice] clerk cannot respond right now: it is temporarily unavailable (auth-expiring). The credential expires at 1970-01-01 01:00 UTC. An operator has been alerted.',
    );
  });

  test('a kind named like an Object property takes the fallback words', () => {
    expect(statusNoticeText('clerk', { kind: 'constructor', until: 3_600_000 })).toBe(
      '⚠ [host notice] clerk — constructor: the host raised an alert of this kind. Expected back after 1970-01-01 01:00 UTC.',
    );
    expect(statusNoticeText('clerk', { kind: 'toString' })).toBe('⚠ [host notice] clerk — toString: the host raised an alert of this kind.');
    expect(replyNoticeText('clerk', { kind: 'hasOwnProperty', until: 3_600_000 })).toBe(
      '⚠ [host notice] clerk cannot respond right now: it is temporarily unavailable (hasOwnProperty). Expected back after 1970-01-01 01:00 UTC. An operator has been alerted.',
    );
  });

  test('every kind the host tiers by default has fixed words of its own, and none takes the fallback', () => {
    for (const [kind, tier] of Object.entries(DEFAULT_TIERS)) {
      expect([kind, statusNoticeText('clerk', { kind })]).not.toEqual([kind, `⚠ [host notice] clerk — ${kind}: the host raised an alert of this kind.`]);
      if (tier === 'reply') expect([kind, replyNoticeText('clerk', { kind })]).not.toEqual([kind, expect.stringContaining('temporarily unavailable')]);
    }
  });

  test('a clear says which kind cleared and which stays open, and nothing of why it cleared', async () => {
    const h = await started({ statusChannels: ['zulip:ops'] });
    h.alert('quota-spent', SENTINEL);
    h.alert('compression-quarantine', SENTINEL);
    await h.settle();
    h.alert('compression-quarantine-clear', SENTINEL);
    await h.settle();
    h.alert('quota-spent-clear', SENTINEL);
    await h.settle();
    h.alert('hard-down', SENTINEL);
    await h.settle();
    h.emit({ type: 'inference:completed', agentName: 'clerk' });
    await h.settle();
    h.alert('mcpl-down', SENTINEL, undefined, 'discord');
    await h.settle();
    h.emit({ type: 'mcpl:server-reconnected', serverId: 'discord', attempts: 1 });
    await h.settle();
    expect(h.posts.map((p) => p.text).filter((t) => t.startsWith('✓'))).toEqual([
      '✓ [host notice] clerk — compression-quarantine cleared. Still: quota-spent.',
      '✓ [host notice] clerk — quota-spent cleared.',
      '✓ [host notice] clerk — hard-down cleared.',
      '✓ [host notice] discord — mcpl-down cleared.',
    ]);
  });

  test('a clear that lands while its notice is posting names no cause either', async () => {
    const h = await started({ statusChannels: ['zulip:ops'] });
    const release = h.hold('zulip:ops');
    h.alert('quota-spent', SENTINEL);
    await h.settle();
    h.alert('quota-spent-clear', SENTINEL);
    await h.settle();
    release();
    await h.settle();
    await h.settle();
    expect(h.posts.map((p) => p.text)).toEqual([
      '⚠ [host notice] clerk — quota-spent: its subscription quota is spent.',
      '✓ [host notice] clerk — quota-spent cleared.',
    ]);
  });

  test('no post, and no marker the agent reads, carries an alert message, while the TUI line shows it', async () => {
    const h = await started({ statusChannels: ['zulip:ops'], kinds: { refusal: 'status' } });
    h.alert('hard-down', `inference failed 3 times in a row. Last reason: ${SENTINEL}`);
    h.alert('context-refusal', `compile refused (over_budget): ${SENTINEL}`);
    h.alert('refusal', `category=${SENTINEL}`, { category: SENTINEL, streak: 2 });
    h.alert('compression-quarantine', `2 chunk(s) in compression quarantine: ${SENTINEL}`);
    await h.settle();
    await h.incoming('zulip:dev');
    h.alert('refusal-clear', SENTINEL);
    await h.settle();
    h.emit({ type: 'inference:completed', agentName: 'clerk' });
    await h.settle();
    const ops = h.posts.filter((p) => p.channelId === 'zulip:ops').map((p) => p.text);
    for (const kind of ['hard-down', 'context-refusal', 'refusal', 'compression-quarantine']) {
      expect(ops).toContain(statusNoticeText('clerk', { kind }));
    }
    expect(h.posts.filter((p) => p.channelId === 'zulip:dev').map((p) => p.text)).toEqual([replyNoticeText('clerk', { kind: 'hard-down' }), replyClearText('clerk')]);
    const quarantine = statusNoticeText('clerk', { kind: 'compression-quarantine' });
    expect(h.markers).toContain(
      `[host-notice] The host posted this status notice in zulip:ops about compression-quarantine, for whoever runs it; nothing in it needs you to act: "${quarantine}"`,
    );
    expect(h.markers.filter((m) => m.startsWith('[host-notice] While you could not respond ('))).toEqual([
      `[host-notice] While you could not respond (hard-down), the host posted this in zulip:ops: "${statusNoticeText('clerk', { kind: 'hard-down' })}"`,
    ]);
    for (const text of [...h.posts.map((p) => p.text), ...h.markers]) expect(text).not.toContain('sentinel-7f3a');
    const line = formatWireEvent({ type: 'ops:alert', kind: 'hard-down', agentName: 'clerk', message: `Last reason: ${SENTINEL}` } as never);
    expect(line?.text).toContain(SENTINEL);
  });

  test("an off-path refusal and a failed context maintenance are told to the agent as status, not as a time it couldn't respond", async () => {
    for (const kind of ['refusal-offpath', 'context-maintenance-failed']) {
      const h = await started({ statusChannels: ['zulip:ops'] });
      h.alert(kind, SENTINEL);
      await h.settle();
      expect([kind, h.markers]).toEqual([kind, [
        `[host-notice] The host posted this status notice in zulip:ops about ${kind}, for whoever runs it; nothing in it needs you to act: "${statusNoticeText('clerk', { kind })}"`,
      ]]);
    }
  });

  test('a reply notice, and the marker it writes, carry no alert message', async () => {
    const h = await started();
    h.alert('hard-down', `inference failed 3 times in a row. Last reason: ${SENTINEL}`);
    await h.settle();
    await h.incoming('zulip:dev');
    await h.settle();
    const reply = replyNoticeText('clerk', { kind: 'hard-down' });
    expect(h.posts.map((p) => [p.channelId, p.text])).toEqual([['zulip:dev', reply]]);
    expect(h.markers).toEqual([`[host-notice] While you could not respond (hard-down), the host posted this in zulip:dev: "${reply}"`]);
  });
});

test('a post is counted under way until its publish answers', async () => {
  const h = await started({ statusChannels: ['zulip:ops'] });
  const release = h.hold('zulip:ops');
  expect(h.module.postsUnderWay()).toBe(0);
  h.alert('auth-expiring', 'anthropic credential expires in ~30 min');
  await h.settle();
  expect(h.module.postsUnderWay()).toBe(1);
  release();
  await h.settle();
  await h.settle();
  expect(h.posts).toHaveLength(1);
  expect(h.module.postsUnderWay()).toBe(0);
});
