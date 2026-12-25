import { afterEach, describe, expect, test, spyOn } from 'bun:test';
import { mkdtemp, readFile, writeFile, rm, link, lstat, readlink, stat, readdir, symlink } from 'node:fs/promises';
import { readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createHash } from 'node:crypto';
import type { ModuleContext, ToolCall, ToolResult, TraceEvent, ToolDefinition } from '@animalabs/agent-framework';
import { AgentFramework, type Module } from '@animalabs/agent-framework';
import { ALERT_KINDS } from '../src/modules/notice-home.js';
import { DEFAULT_TIERS } from '../src/modules/notices-module.js';
import { Membrane, MockAdapter } from '@animalabs/membrane';
import { AutobiographicalStrategy } from '@animalabs/context-manager';
import { homeBindingKey, type NoticeHomeConfig } from '../src/notice-home-config.js';
import { NoticesModule } from '../src/modules/notices-module.js';
import { LoggingAnthropicAdapter, createOffPathRefusalCallback } from '../src/logging-adapter.js';
import { switchSessionSteps } from '../src/session-switch.js';
import { stopForSessionSwitch } from '../src/session-switch-stop.js';
import { validateRecipe } from '../src/recipe.js';
import { forkSchema } from './fixtures/notice-home/fork-contract.js';

const binding = (): NoticeHomeConfig => ({ connector: 'zulip', logicalAgent: 'pilot', serverId: 'chat-ops',
  toolPrefix: 'mcpl--chat-ops', declaredRealm: 'https://example.invalid', stream: 'private-ops',
  statusTopic: 'agent status', incidentsTopic: 'agent incidents', trustMode: 'operator-attested-unverified', selfEchoPreflight: 'operator-attested' });
const schema = (): ToolDefinition['inputSchema'] => ({ type: 'object', properties: {
  type: { type: 'string', enum: ['stream', 'private'] }, to: { type: 'string' }, topic: { type: 'string' }, content: { type: 'string' },
  attachments: { type: 'array', items: { type: 'object', properties: { data: { type: 'string' }, name: { type: 'string' }, mime_type: { type: 'string' } } } },
} });
const dirs: string[] = [];
const running: NoticesModule[] = [];
const intentAtDispatch: Array<{ callId: string; state?: string }> = [];
const HELD_SEND_TIMEOUT_MS = 60_000; // Deadline shouldn't race an explicit test release.
afterEach(async () => {
  for (const m of running.splice(0)) await m.stop();
  for (const d of dirs.splice(0)) await rm(d, { recursive: true, force: true });
  // Assert outside callTool, where adapter error handling could mask a failure
  // as the uncertain outcome that some tests are already expecting.
  for (const check of intentAtDispatch.splice(0)) expect(check).toMatchObject({ state: 'intent' });
});
async function scratch() { const d = await mkdtemp(join(tmpdir(), 'host-notice-home-')); dirs.push(d); return d; }
const digest = (s: string) => createHash('sha256').update(s).digest('hex');
const keyFor = (kind: string, subject: unknown = 'worker') => digest(JSON.stringify([kind, subject]));
/** The process-wide off-path refusal's sentinel subject, keyed apart from every agent name. */
const HOST_OFFPATH = ['host-offpath'];
const delivered = (calls: ToolCall[], record: { id: string }) => calls.some(c => c.id === `notice-home-${record.id}`);
const observed = (j: any, timestamp: number) => j.records.find((r: any) => r.phase !== 'status' && r.source.timestamp === timestamp);

async function journal(dir: string): Promise<any> { return JSON.parse(await readFile(join(dir, 'journal.json'), 'utf8')); }
/** Journals moved aside on startup: name -> exact bytes. */
async function movedAside(dir: string): Promise<Record<string, Buffer>> {
  const out: Record<string, Buffer> = {};
  for (const name of (await readdir(dir)).filter(n => n.startsWith('journal.archived-')).sort()) out[name] = await readFile(join(dir, name));
  return out;
}
async function harness(options: { dir?: string; config?: NoticeHomeConfig; instance?: string; agentName?: string; knownServers?: string[]; sendTimeoutMs?: number; setup?: (h: any) => void } = {}) {
  const dir = options.dir ?? await scratch();
  const config = options.config ?? binding();
  const agentName = options.agentName ?? 'worker';
  let listener: (event: any) => void = () => {};
  let t = 100;
  const calls: ToolCall[] = [];
  const forbidden: string[] = [];
  const trap = (name: string) => () => { forbidden.push(name); throw new Error(`forbidden ${name}`); };
  const h = {
    dir, config, calls, forbidden,
    // Observable fake core hooks: the adapter must never use them.
    core: { locus: 'chat:user-conversation', open: ['chat:normal'], admission: 'normal' },
    servers: [{ id: config.serverId, connected: true, toolPrefix: config.toolPrefix,
      toolClasses: [{ tool: `${config.toolPrefix}--send_message`, serverTool: 'send_message' }] }] as any[],
    tools: [{ name: `${config.toolPrefix}--send_message`, description: 'offline fake', inputSchema: schema() }] as any[],
    status: 'idle', primaryActive: false, healthReads: 0,
    result: async (_call: ToolCall): Promise<ToolResult> => ({ success: true, data: [{ type: 'text', text: JSON.stringify({ result: 'success', id: calls.length }) }] }),
    emit: (event: Record<string, unknown>) => listener(event),
    alert: (kind: string, message = 'diagnostic', timestamp = ++t, extra = {}) => listener({ type: 'ops:alert', kind, message, agentName: 'worker', timestamp, ...extra }),
    trace: (type: string) => listener({ type, agentName: 'worker', timestamp: ++t }),
    tick: () => ++t,
    inspectThrows: null as 'servers' | 'tools' | null,
    early: [] as Record<string, unknown>[],
  };
  options.setup?.(h);
  const ctx = {
    getState: trap('getState/checkpoint'), setState: trap('setState/checkpoint'), addMessage: trap('addMessage'),
    pushEvent: trap('pushEvent'), requestInference: trap('requestInference'),
    callTool: async (call: ToolCall) => {
      // This is the real NoticesModule -> delivery adapter -> ctx.callTool
      // boundary, not a formatter/helper-only assertion. No API/network.
      calls.push(call);
      // Synchronous evidence read cannot race the fake acknowledgement's
      // timeout via an unrelated asynchronous filesystem completion.
      const check: typeof intentAtDispatch[number] = { callId: call.id };
      intentAtDispatch.push(check);
      const j = JSON.parse(readFileSync(join(dir, 'journal.json'), 'utf8'));
      check.state = j.records.find((r: any) => `notice-home-${r.id}` === call.id)?.outcome.state;
      return h.result(call);
    },
  } as unknown as ModuleContext;
  const makeFramework = () => ({
    onTrace: (fn: (event: any) => void, options?: { replay?: boolean }) => {
      listener = fn;
      if (options?.replay) for (const event of h.early) fn(event);
      return () => { listener = () => {}; };
    },
    listMcplServers: () => { if (h.inspectThrows === 'servers') throw new Error('PRIVATE-INSPECTION-ERROR'); return h.servers; },
    getAllTools: () => { if (h.inspectThrows === 'tools') throw new Error('PRIVATE-INSPECTION-ERROR'); return h.tools; },
    healthSnapshot: () => {
      h.healthReads++;
      return { at: t, agents: [{ name: agentName, status: h.status, providerAdmission: { primaryActive: h.primaryActive } }] };
    },
    getAgent: trap('getAgent/model'), requestInference: trap('framework.requestInference'),
    channels: { publishForAgent: trap('publishForAgent'), open: trap('channel_open'), setLocus: trap('setLocus') },
  });
  const module = new NoticesModule({ agentName, knownServers: options.knownServers, home: config, homeRuntime: {
    directory: dir, instanceId: options.instance ?? 'instance-A', sendTimeoutMs: options.sendTimeoutMs ?? 1000,
  }, now: () => t });
  running.push(module);
  const bindFramework = async () => {
    await module.start(ctx);
    const framework = makeFramework();
    module.setFramework(framework as never);
    return framework;
  };
  const framework = await bindFramework();
  await module.homeSettled();
  return { ...h, state: h, module, framework, bindFramework, settle: () => module.homeSettled() };
}

describe('service-home recipe', () => {
  const recipe = (notices: unknown) => ({ name: 'synthetic', agent: { systemPrompt: 'offline' }, modules: { notices } });
  test('explicit attested binding is typed/validated, legacy omission is unchanged', () => {
    expect(validateRecipe(recipe({ home: binding() })).modules?.notices).toEqual({ home: binding() });
    expect(validateRecipe(recipe(true)).modules?.notices).toBe(true);
    expect(validateRecipe(recipe({ statusChannels: ['zulip:legacy'] })).modules?.notices).toEqual({ statusChannels: ['zulip:legacy'] });
  });
  test('rejects missing/false attestation, guessed defaults, bad realm, topics and mixed legacy routing', () => {
    for (const key of Object.keys(binding())) {
      const value = { ...binding() } as any; delete value[key];
      expect(() => validateRecipe(recipe({ home: value }))).toThrow(/modules.notices.home/);
    }
    for (const change of [{ trustMode: 'verified' }, { selfEchoPreflight: false }, { connector: 'slack' },
      { declaredRealm: 'http://example.invalid' }, { declaredRealm: 'https://user:password@example.invalid' },
      { declaredRealm: 'https://example.invalid/' }, { declaredRealm: 'https://example.invalid/path' },
      { declaredRealm: 'https://example.invalid?token=x' }, { serverId: '*' }, { toolPrefix: 'prefix*' },
      { stream: ' ' }, { statusTopic: '' }, { statusTopic: 'x\ncommand' }, { incidentsTopic: 'agent status' }, { unexpected: 'field' }]) {
      expect(() => validateRecipe(recipe({ home: { ...binding(), ...change } }))).toThrow(/modules.notices.home/);
    }
    expect(() => validateRecipe(recipe({ home: binding(), kinds: { refusal: 'silent' } }))).toThrow(/legacy/);
  });
});

test('startup uses fixed tool/server/stream/topics with operator-attested, unverified realm; intent is durable; no LLM/locus/admission effects', async () => {
  const h = await harness();
  expect(h.calls).toHaveLength(1);
  const c = h.calls[0]!;
  expect(c.name).toBe('mcpl--chat-ops--send_message');
  expect(c.input).toMatchObject({ type: 'stream', to: 'private-ops', topic: 'agent status' });
  expect(c.input).not.toHaveProperty('reply_to');
  const j = await journal(h.dir);
  expect(j.bindingId).toBe(digest(homeBindingKey(binding())));
  const attachment = JSON.parse(Buffer.from((c.input as any).attachments[0].data, 'base64').toString());
  expect(attachment.verification).toBe('operator-attested/unverified');
  expect(attachment.selfEchoReadiness).toBe('operator-attested-preflight/not-runtime-verified');
  expect(j.records[0].outcome).toEqual({ state: 'sent', messageIds: [1] });
  expect((await stat(join(h.dir, 'journal.json'))).mode & 0o777).toBe(0o600);
  expect((await stat(h.dir)).mode & 0o777).toBe(0o700);
  await h.module.onProcess({ type: 'mcpl:channel-incoming', channelId: 'other-server:latest', threadId: 'wrong topic' } as never, {} as never);
  h.alert('hard-down', 'observed model failure');
  await h.settle();
  expect(h.calls.filter((c) => (c.input as any).topic === 'agent incidents')).toHaveLength(1);
  expect(h.calls.every((c) => (c.input as any).to === 'private-ops')).toBe(true);
  expect(h.forbidden).toEqual([]);
  expect(h.core).toEqual({ locus: 'chat:user-conversation', open: ['chat:normal'], admission: 'normal' });
  expect(h.module.getTools()).toEqual([]);
});

test('startup and incident changes report tracking only, with no health sampling or polling', async () => {
  const timeouts = spyOn(globalThis, 'setTimeout');
  const intervals = spyOn(globalThis, 'setInterval');
  const cleared = spyOn(globalThis, 'clearTimeout');
  try {
    const h = await harness();
    h.alert('novel-outage'); await h.settle();
    h.trace('inference:waiting'); h.trace('inference:completed'); h.trace('inference:turn_ended'); await h.settle();
    const j = await journal(h.dir);
    expect(h.state.healthReads).toBe(0);
    expect(j.active.map((a: any) => a.kind)).toEqual(['unknown-alert-kind']);
    const statuses = j.records.filter((r: any) => r.phase === 'status');
    expect(statuses.map((r: any) => r.source.type)).toEqual(['startup', 'ops:alert']);
    expect(statuses[0].tracking).toEqual({ activeIncidents: [], forgottenActive: 0 });
    expect(statuses[1].tracking).toEqual({ activeIncidents: [{ id: j.active[0].id, kind: 'unknown-alert-kind', subject: 'worker' }], forgottenActive: 0 });
    expect(intervals).not.toHaveBeenCalled();
    // Every registered timer is a completed delivery deadline, not a dormant
    // polling callback beyond a short observation window.
    expect(timeouts.mock.calls.every(([, ms]) => ms === 1000)).toBe(true);
    expect(cleared.mock.calls).toHaveLength(timeouts.mock.calls.length);
  } finally { timeouts.mockRestore(); intervals.mockRestore(); cleared.mockRestore(); }
});

test('startup and bounded framework early ops replay are observations, not inferred health/recovery', async () => {
  const h = await harness({ setup: (h) => {
    h.early = [{ type: 'ops:alert', kind: 'mcpl-down', agentName: 'other-component', timestamp: 10, message: 'startup source diagnostic' }];
  } });
  const j = await journal(h.dir);
  expect(j.records[0]).toMatchObject({ kind: 'startup-observation', observedAt: 100, source: { type: 'startup', timestamp: 100 } });
  expect(j.records.find((r: any) => r.kind === 'mcpl-down')).toMatchObject({ incidentKey: keyFor('mcpl-down', 'other-component'), source: { timestamp: 10 } });
  expect(j.records.some((r: any) => r.phase === 'recovery-observed')).toBe(false);
});

test('omitting home makes no backend capability/health calls and creates no delivery journal', async () => {
  const dir = await scratch();
  const module = new NoticesModule({ agentName: 'worker', homeRuntime: { directory: dir, instanceId: 'legacy' } }); running.push(module);
  await module.start({} as ModuleContext);
  const forbidden = () => { throw new Error('legacy must not inspect home backend'); };
  module.setFramework({ onTrace: () => () => {}, listMcplServers: forbidden, getAllTools: forbidden, healthSnapshot: forbidden } as never);
  expect(module.homeState()).toBeNull();
  expect(await readdir(dir)).toEqual([]);
});

test('all observed alert kinds including refusal/unknown get generic incidents; explicit clear keeps incident ref', async () => {
  const h = await harness();
  h.alert('future-notice-kind', 'exact wording', 101);
  h.alert('refusal', 'streak 2 category unchanged', 102);
  h.alert('', 'malformed kind has honest fallback', 103);
  await h.settle();
  let j = await journal(h.dir);
  expect(j.records.filter((r: any) => r.phase === 'incident').map((r: any) => r.kind)).toEqual(['unknown-alert-kind', 'refusal', 'unknown-alert-kind']);
  const incident = observed(j, 101);
  h.alert('future-notice-kind-clear', 'explicit source clear', 104); await h.settle();
  j = await journal(h.dir);
  expect(observed(j, 104)).toMatchObject({ phase: 'recovery-observed', incidentId: incident.incidentId });
  h.trace('inference:turn_ended'); await h.settle();
  expect((await journal(h.dir)).active.map((a: any) => a.kind)).toEqual(['unknown-alert-kind']);
});

test('a truncated instructions document is an incident of its own kind, and its clear closes it', async () => {
  const h = await harness();
  h.alert('instructions-truncated', 'instructions truncated', 101); await h.settle();
  let j = await journal(h.dir);
  expect(j.active.map((a: any) => a.kind)).toEqual(['instructions-truncated']);
  h.alert('instructions-truncated-clear', 'fits again', 102); await h.settle();
  j = await journal(h.dir);
  expect(observed(j, 102)).toMatchObject({ phase: 'recovery-observed', incidentId: observed(j, 101).incidentId });
  expect(j.active).toEqual([]);
});

const statusPosts = (calls: ToolCall[]) => calls.map(c => JSON.stringify(c)).filter(c => c.includes('Tracked incidents:'));

test('superseding clear is journal-only; the successor closes the old incident with one status, no recovery post', async () => {
  const h = await harness();
  h.alert('auth-expiring', 'expires soon', 161); await h.settle();
  const posted = h.calls.length;
  h.alert('auth-expiring-clear', 'superseded by auth-expired', 162);
  h.alert('auth-expired', 'expired', 163); await h.settle();
  const j = await journal(h.dir);
  const expiring = observed(j, 161), closed = observed(j, 162), expired = observed(j, 163);
  expect(closed).toMatchObject({ phase: 'superseded', kind: 'auth-expiring', incidentId: expiring.incidentId,
    outcome: { state: 'not-dispatched', detail: 'superseded-not-posted' } });
  expect(delivered(h.calls, closed)).toBe(false);
  expect(j.records.some((r: any) => r.phase === 'recovery-observed')).toBe(false);
  expect(h.calls.slice(posted).some(c => JSON.stringify(c).includes('recovery-observed'))).toBe(false);
  expect(expired).toMatchObject({ phase: 'incident', kind: 'auth-expired' });
  expect(delivered(h.calls, expired)).toBe(true);
  expect(j.active.map((a: any) => a.kind)).toEqual(['auth-expired']);
  // No intermediate "none" view: exactly one status, naming only the successor.
  const statuses = statusPosts(h.calls.slice(posted));
  expect(statuses).toHaveLength(1);
  expect(statuses[0]).toContain(`Tracked incidents: ${expired.incidentId} auth-expired subject=worker`);
  expect(statuses[0]).not.toContain(expiring.incidentId);
});

test('superseding clear alone changes nothing visible: no post, no status, incident stays tracked', async () => {
  const h = await harness();
  h.alert('auth-expiring', 'expires soon', 166); await h.settle();
  const posted = h.calls.length;
  h.alert('auth-expiring-clear', 'superseded by auth-expired', 167); await h.settle();
  const j = await journal(h.dir);
  expect(h.calls.length).toBe(posted);
  expect(observed(j, 167)).toMatchObject({ phase: 'superseded', incidentId: observed(j, 166).incidentId });
  expect(j.active.map((a: any) => a.kind)).toEqual(['auth-expiring']);
});

test('full queue: superseding clear admitted, successor dropped -> auth-expiring stays tracked, no none status', async () => {
  const h = await harness({ sendTimeoutMs: HELD_SEND_TIMEOUT_MS });
  h.alert('auth-expiring', 'expires soon', 168); await h.settle();
  const expiring = observed(await journal(h.dir), 168);
  const posted = h.calls.length;
  let release!: () => void;
  let entered!: () => void;
  const started = new Promise<void>(r => { entered = r; });
  const stalled = new Promise<void>(r => { release = r; });
  h.state.result = async () => { entered(); await stalled; return { success: true, structured: { result: 'success', id: 1 } }; };
  h.alert('future', 'first stalled', 3000);
  await started;
  for (let i = 1; i < 63; i++) h.alert(`burst-kind-${i}`, 'burst', 3000 + i);
  h.alert('auth-expiring-clear', 'superseded by auth-expired', 3100);
  expect(h.module.homeState()?.queued).toBe(64);
  h.alert('auth-expired', 'expired', 3101);
  expect(h.module.homeState()?.dropped).toBe(1);
  release(); await h.settle();
  const j = await journal(h.dir);
  expect(observed(j, 3100)).toMatchObject({ phase: 'superseded', incidentId: expiring.incidentId });
  expect(observed(j, 3101)).toBeUndefined();
  expect(j.active.some((a: any) => a.id === expiring.incidentId && a.kind === 'auth-expiring')).toBe(true);
  const after = h.calls.slice(posted).map(c => JSON.stringify(c));
  expect(after.some(c => c.includes('recovery-observed'))).toBe(false);
  for (const status of statusPosts(h.calls.slice(posted))) expect(status).toContain(expiring.incidentId);
  expect(statusPosts(h.calls).at(-1)).toContain(expiring.incidentId);
}, 60000);

/** Track auth-expiring, then admit its superseding clear while the queue is full so the auth-expired alert is dropped. */
async function droppedSuccessor() {
  const h = await harness({ sendTimeoutMs: HELD_SEND_TIMEOUT_MS });
  h.alert('auth-expiring', 'expires soon', 168); await h.settle();
  const expiring = observed(await journal(h.dir), 168);
  let release!: () => void;
  let entered!: () => void;
  const started = new Promise<void>(r => { entered = r; });
  const stalled = new Promise<void>(r => { release = r; });
  h.state.result = async () => { entered(); await stalled; return { success: true, structured: { result: 'success', id: 1 } }; };
  h.alert('future', 'first stalled', 3000);
  await started;
  // Repeats of one kind fill the queue without filling the active list, so eviction cannot mask the result.
  for (let i = 1; i < 63; i++) h.alert('future', 'burst', 3000 + i);
  h.alert('auth-expiring-clear', 'superseded by auth-expired', 3100);
  h.alert('auth-expired', 'expired', 3101);
  expect(h.module.homeState()?.dropped).toBe(1);
  release(); await h.settle();
  expect(observed(await journal(h.dir), 3101)).toBeUndefined();
  return { h, expiring };
}

test('dropped successor: its ordinary clear closes the predecessor with a recovery post and status', async () => {
  const { h, expiring } = await droppedSuccessor();
  const posted = h.calls.length;
  h.alert('auth-expired-clear', 'credential ok', 3200); await h.settle();
  const j = await journal(h.dir);
  const recovery = observed(j, 3200);
  expect(recovery).toMatchObject({ phase: 'recovery-observed', kind: 'auth-expiring', incidentId: expiring.incidentId });
  expect(delivered(h.calls, recovery)).toBe(true);
  expect(j.active.some((a: any) => a.kind === 'auth-expiring')).toBe(false);
  const statuses = statusPosts(h.calls.slice(posted));
  expect(statuses).toHaveLength(1);
  expect(statuses[0]).not.toContain(expiring.incidentId);
}, 60000);

test('dropped successor: a third failure superseding it closes the predecessor when it arrives', async () => {
  const { h, expiring } = await droppedSuccessor();
  const posted = h.calls.length;
  h.alert('auth-expired-clear', 'superseded by auth-rejected', 3200); await h.settle();
  expect(h.calls.length).toBe(posted);
  expect((await journal(h.dir)).active.some((a: any) => a.id === expiring.incidentId)).toBe(true);
  h.alert('auth-rejected', 'gone', 3201); await h.settle();
  const j = await journal(h.dir);
  const third = observed(j, 3201);
  expect(third).toMatchObject({ phase: 'incident', kind: 'auth-rejected' });
  expect(j.active.some((a: any) => a.kind === 'auth-expiring' || a.kind === 'auth-expired')).toBe(false);
  expect(j.active.find((a: any) => a.kind === 'auth-rejected')?.id).toBe(third.incidentId);
  expect(j.records.some((r: any) => r.phase === 'recovery-observed')).toBe(false);
  const statuses = statusPosts(h.calls.slice(posted));
  expect(statuses).toHaveLength(1);
  expect(statuses[0]).toContain(third.incidentId);
  expect(statuses[0]).not.toContain(expiring.incidentId);
}, 60000);

test('dropped successor: a superseding clear back to the predecessor keeps it open through its next alert', async () => {
  const { h, expiring } = await droppedSuccessor();
  const posted = h.calls.length;
  h.alert('auth-expired-clear', 'superseded by auth-expiring', 3200); await h.settle();
  expect(h.calls.length).toBe(posted);
  const marked = (await journal(h.dir)).active.find((a: any) => a.id === expiring.incidentId);
  expect(marked?.supersededBy).toBeUndefined();
  h.alert('auth-expiring', 'expires soon again', 3201); await h.settle();
  const j = await journal(h.dir);
  expect(j.active.filter((a: any) => a.kind === 'auth-expiring').map((a: any) => a.id)).toEqual([expiring.incidentId]);
  expect(j.records.some((r: any) => r.phase === 'recovery-observed')).toBe(false);
  expect(statusPosts(h.calls.slice(posted))).toHaveLength(0);
  expect(statusPosts(h.calls).at(-1)).toContain(expiring.incidentId);
}, 60000);

test('tracked successor: its ordinary clear also closes what it superseded, each with a recovery post, one status', async () => {
  const h = await harness();
  h.alert('auth-expired', 'expired', 3300);
  h.alert('auth-rejected', 'gone', 3301); await h.settle();
  h.alert('auth-rejected-clear', 'superseded by auth-expired', 3302); await h.settle();
  let j = await journal(h.dir);
  const expired = observed(j, 3300), rejected = observed(j, 3301);
  expect(j.active.find((a: any) => a.id === rejected.incidentId)?.supersededBy).toBeDefined();
  const posted = h.calls.length;
  h.alert('auth-expired-clear', 'credential ok', 3303); await h.settle();
  j = await journal(h.dir);
  const recoveries = j.records.filter((r: any) => r.phase === 'recovery-observed' && r.source.timestamp === 3303);
  expect(recoveries.map((r: any) => r.incidentId).sort()).toEqual([expired.incidentId, rejected.incidentId].sort());
  for (const r of recoveries) expect(delivered(h.calls, r)).toBe(true);
  expect(j.active).toEqual([]);
  const statuses = statusPosts(h.calls.slice(posted));
  expect(statuses).toHaveLength(1);
  expect(statuses[0]).toContain('Tracked incidents: none');
});

test('unmatched superseding clear is journal-only: no post, no status', async () => {
  const h = await harness();
  const posted = h.calls.length;
  h.alert('auth-expiring-clear', 'superseded by auth-expired', 169); await h.settle();
  const j = await journal(h.dir);
  expect(h.calls.length).toBe(posted);
  expect(observed(j, 169)).toMatchObject({ phase: 'superseded', incidentId: null,
    outcome: { state: 'not-dispatched', detail: 'superseded-not-posted' } });
  expect(j.active).toEqual([]);
});

test('ordinary clear still closes with a posted recovery', async () => {
  const h = await harness();
  h.alert('auth-expiring', 'expires soon', 164); await h.settle();
  h.alert('auth-expiring-clear', 'anthropic credential ok', 165); await h.settle();
  const j = await journal(h.dir);
  const recovery = observed(j, 165);
  expect(recovery).toMatchObject({ phase: 'recovery-observed', kind: 'auth-expiring', incidentId: observed(j, 164).incidentId });
  expect(delivered(h.calls, recovery)).toBe(true);
  expect(j.active).toEqual([]);
});

test('matching component reconnect or mcpl module-added clears mcpl-down, not unrelated events', async () => {
  const h = await harness();
  h.alert('mcpl-down', 'component unavailable', 150, { agentName: 'component-A' }); await h.settle();
  h.emit({ type: 'mcpl:server-reconnected', serverId: 'component-B', timestamp: 151 }); await h.settle();
  expect((await journal(h.dir)).active).toHaveLength(1);
  h.emit({ type: 'mcpl:server-reconnected', serverId: 'component-A', timestamp: 152 }); await h.settle();
  const j = await journal(h.dir);
  expect(j.active).toHaveLength(0);
  expect(observed(j, 152)).toMatchObject({
    phase: 'recovery-observed', kind: 'mcpl-down', incidentKey: keyFor('mcpl-down', 'component-A'), source: { type: 'mcpl:server-reconnected', timestamp: 152 },
  });
  expect(j.records.at(-1).tracking.activeIncidents).toEqual([]);
  h.alert('mcpl-down', 'new component episode', 153, { agentName: 'component-A' }); await h.settle();
  h.emit({ type: 'module:added', moduleName: 'component-A', timestamp: 154 }); await h.settle();
  expect((await journal(h.dir)).active).toHaveLength(1);
  h.emit({ type: 'module:added', moduleName: 'mcpl:component-A', timestamp: 155 }); await h.settle();
  expect((await journal(h.dir)).active).toHaveLength(0);
});

const incidentPost = (h: { calls: ToolCall[]; config: NoticeHomeConfig }) => {
  const input = h.calls.find(c => (c.input as any).topic === h.config.incidentsTopic)!.input as any;
  return { content: input.content as string, attachment: Buffer.from(input.attachments[0].data, 'base64').toString() };
};

test('Home names a summarizer refusal only when the off-path alert carries its caller', async () => {
  const h = await harness();
  const notify = createOffPathRefusalCallback(() => ({
    notifyOpsAlert: (kind, agentName, message, data) => h.alert(kind, message, h.tick(), { agentName, data }),
  }));
  notify({ kind: 'complete', caller: 'summarizer', category: 'reasoning_extraction',
    model: 'private-model', messages: 400, inputTokens: 250_000 });
  await h.settle();
  const post = incidentPost(h);
  expect(post.content.split('\n')).toEqual(expect.arrayContaining(['Summarizer refused.', 'Provider category: `reasoning_extraction`']));
  expect(post.content).not.toContain('Background model request refused');
  expect(h.calls.map(c => JSON.stringify(c.input)).join('\n')).not.toMatch(/private-model|250k/);
  // Delivery-only: neither the attribution nor the category is in the attachment or the journal.
  for (const kept of [post.attachment, await readFile(join(h.dir, 'journal.json'), 'utf8')]) {
    expect(kept).not.toMatch(/reasoning_extraction|[Ss]ummarizer/);
  }
});

// Fake provider: every complete() is a refusal with this category. No network.
function refusingFramework(category: string) {
  const adapter = new LoggingAnthropicAdapter({ apiKey: 'test', cacheKeepalive: { enabled: false } }, '/dev/null',
    () => ({ enabled: false, budgetTokens: 0 }));
  (adapter as unknown as { client: unknown }).client = {
    withOptions() { return this; },
    messages: { create: async (body: { model: string }) => ({
      id: 'msg_fake', type: 'message', role: 'assistant', model: body.model, content: [],
      stop_reason: 'refusal', stop_sequence: null, stop_details: { category },
      usage: { input_tokens: 10, output_tokens: 0 },
    }) },
  };
  return { adapter, membrane: new Membrane(adapter) };
}

test('the adapter names no caller for an off-path refusal', async () => {
  const { adapter, membrane } = refusingFramework('cyber');
  const fired: unknown[] = [];
  adapter.onRefusal = (info) => fired.push(info);
  await membrane.complete({ messages: [{ participant: 'user', content: [{ type: 'text', text: 'hi' }] }],
    config: { model: 'claude-opus-5-5', maxTokens: 16 } } as never).catch(() => {});
  expect(fired).toHaveLength(1);
  expect(fired[0]).not.toHaveProperty('caller');
});

// Runs against the installed AF. The adapter cannot tell who made a call, so
// every background refusal is worded neutrally, the summarizer's included.
describe('AF background refusals through the shared adapter into Home', () => {
  // Stores each external message for worker without asking for a turn.
  const quietInbox = { name: 'inbox', async start() {}, async stop() {}, getTools: () => [],
    handleToolCall: async () => ({ success: false, isError: true, error: 'no tools' }),
    onProcess: async (event: any) => event.type !== 'external-message' ? {}
      : { addMessages: [{ participant: 'user', content: [{ type: 'text' as const, text: String(event.content) }] }] },
  } as unknown as Module;
  /**
   * 'contextManager' is a real summarizer request: worker's own Context Manager
   * closes chunks of stored messages and, on its tick, compresses one through
   * the membrane AF opened it with. The other routes call a framework membrane
   * directly, as other background work does.
   */
  async function refusalThrough(route: 'contextManager' | 'judgeMembraneFor' | 'membrane', category: string) {
    const h = await harness();
    const dir = await scratch();
    const { adapter, membrane } = refusingFramework(category);
    let framework: AgentFramework | undefined;
    try {
      framework = await AgentFramework.create({ storePath: join(dir, 'store'), membrane,
        agents: [{ name: 'worker', model: 'claude-opus-5-5', systemPrompt: 'synthetic only', maxTokens: 64, allowedTools: [],
          ...(route === 'contextManager' ? { strategy: new AutobiographicalStrategy({ compressionModel: 'claude-opus-5-5',
            targetChunkTokens: 100, headWindowTokens: 0, recentWindowTokens: 0, l1HoldbackChunks: 0 }) } : {}) }],
        modules: route === 'contextManager' ? [quietInbox] : [] });
      const refusals: unknown[] = [];
      const alert = createOffPathRefusalCallback(() => ({
        notifyOpsAlert: (kind, agentName, message, data) => h.alert(kind, message, h.tick(), { agentName, data }),
      }));
      adapter.onRefusal = (info) => { refusals.push(info); alert(info); };
      if (route === 'contextManager') {
        await framework.start();
        for (let i = 0; i < 12; i++) {
          framework.pushEvent({ type: 'external-message', source: 'test', metadata: {},
            content: `synthetic ${i}: ` + 'a considered sentence about the work at hand. '.repeat(3) } as any);
          await framework.runUntilIdle();
        }
        const manager = framework.getAgent('worker')!.getContextManager();
        expect(manager.getPendingWork()?.description).toMatch(/[1-9]\d* chunks? pending/);
        expect(refusals).toHaveLength(0);
        await manager.tick().catch(() => {});
      } else {
        const via = route === 'membrane' ? (framework as any).membrane : (framework as any)[route]('worker');
        await via.complete({ messages: [{ participant: 'user', content: [{ type: 'text', text: 'hi' }] }],
          config: { model: 'claude-opus-5-5', maxTokens: 16 } }).catch(() => {});
      }
      expect(refusals.length).toBeGreaterThan(0);
      await h.settle();
      return incidentPost(h).content.split('\n');
    } finally {
      await framework?.stop();
    }
  }
  for (const route of ['contextManager', 'judgeMembraneFor', 'membrane'] as const) test(`a background (${route}) refusal keeps the generic wording`, async () => {
    const lines = await refusalThrough(route, 'reasoning_extraction');
    expect(lines).toEqual(expect.arrayContaining(['Background model request refused.', 'Provider category: `reasoning_extraction`']));
    expect(lines.join('\n')).not.toContain('Summarizer');
  });
  // Every main turn refuses, with this provider category (none if undefined).
  class RefusingAdapter extends MockAdapter {
    constructor(private category: string | undefined) { super(); }
    private refusal(request: any) {
      return { content: [], stopReason: 'refusal', usage: { inputTokens: 10, outputTokens: 0 }, model: request.model,
        rawRequest: request, raw: { stop_reason: 'refusal', ...(this.category === undefined ? {} : { stop_details: { category: this.category } }) } };
    }
    override async complete(request: any) { return this.refusal(request) as any; }
    override async stream(request: any) { return this.refusal(request) as any; }
  }
  // Turns each external message into a user message and a main turn.
  const inbox = { name: 'inbox', async start() {}, async stop() {}, getTools: () => [],
    handleToolCall: async () => ({ success: false, isError: true, error: 'no tools' }),
    onProcess: async (event: any) => event.type !== 'external-message' ? {}
      : { addMessages: [{ participant: 'user', content: [{ type: 'text' as const, text: String(event.content) }] }], requestInference: true },
  } as unknown as Module;
  // Real main turns on the installed AF. AF 0.36.0 and earlier substitute
  // 'unknown' for a missing category before they alert; from 0.37 the alert
  // passes the absence through, so Home says none was supplied. A literal
  // 'unknown' still carries the note, since Home can't tell which AF sent it.
  test("a main-turn refusal with no category says none was supplied, and a literal 'unknown' says older AF releases also send it for none", async () => {
    const rendered: string[][] = [];
    for (const category of [undefined, 'unknown']) {
      const h = await harness();
      const dir = await scratch();
      const framework = await AgentFramework.create({ storePath: join(dir, 'store'),
        membrane: new Membrane(new RefusingAdapter(category)),
        agents: [{ name: 'worker', model: 'mock', systemPrompt: 'synthetic only', maxTokens: 64, allowedTools: [] }], modules: [inbox] });
      const alerts: any[] = [];
      framework.onTrace((event: any) => {
        if (event.type !== 'ops:alert' || event.kind !== 'refusal') return;
        alerts.push(event);
        h.alert(event.kind, event.message, h.tick(), { data: event.data });
      });
      try {
        await framework.start();
        // Each turn refuses; AF alerts once its refusal streak reaches two.
        for (let i = 0; i < 4 && alerts.length === 0; i++) {
          framework.pushEvent({ type: 'external-message', source: 'test', content: `synthetic ${i}`, metadata: {} } as any);
          await framework.runUntilIdle();
        }
        expect(alerts.length).toBeGreaterThan(0);
        await h.settle();
        const lines = incidentPost(h).content.split('\n');
        expect(lines[1]).toContain('incident: refusal');
        rendered.push(lines);
      } finally { await framework.stop(); }
    }
    const [absent, literal] = rendered;
    expect(absent).toContain('No provider category supplied.');
    expect(absent.some((line) => line.startsWith('Provider category:'))).toBe(false);
    expect(literal).toContain('Provider category: `unknown` (older Agent Framework releases also send this when none was supplied)');
    expect(literal).not.toContain('Provider category: `unknown`');
  }, 20_000);
  // R6-1: AF runs completeTurn (inference:completed) before it checks the
  // refusal stop reason, so a refused main turn still reports completion.
  // Neither that completion nor the turn end may close an open off-path refusal.
  test('R6-1: a refused main turn (completed, then the refusal alert) leaves an open off-path refusal open', async () => {
    const h = await harness();
    const notify = createOffPathRefusalCallback(() => ({
      notifyOpsAlert: (kind, agentName, message, data) => h.alert(kind, message, h.tick(), { agentName, data }),
    }));
    notify({ kind: 'complete', category: 'cyber', model: 'm', messages: 3, inputTokens: 1000 });
    await h.settle();
    const [offPath] = (await journal(h.dir)).active;
    expect(offPath).toMatchObject({ kind: 'refusal-offpath', key: keyFor('refusal-offpath', HOST_OFFPATH) });
    const dir = await scratch();
    const framework = await AgentFramework.create({ storePath: join(dir, 'store'),
      membrane: new Membrane(new RefusingAdapter('cyber')),
      agents: [{ name: 'worker', model: 'mock', systemPrompt: 'synthetic only', maxTokens: 64, allowedTools: [] }], modules: [inbox] });
    const order: string[] = [];
    framework.onTrace((event: any) => {
      const turn = event.type === 'inference:completed' || event.type === 'inference:turn_ended';
      if (!turn && !(event.type === 'ops:alert' && event.kind === 'refusal')) return;
      order.push(turn ? event.type : 'ops:alert refusal');
      h.emit({ type: event.type, kind: event.kind, message: event.message, agentName: event.agentName, data: event.data, timestamp: h.tick() });
    });
    try {
      await framework.start();
      // Each turn refuses; AF alerts once its refusal streak reaches two.
      for (let i = 0; i < 4 && !order.includes('ops:alert refusal'); i++) {
        framework.pushEvent({ type: 'external-message', source: 'test', content: `synthetic ${i}`, metadata: {} } as any);
        await framework.runUntilIdle();
      }
    } finally { await framework.stop(); }
    // The refused turns did report completion, before the refusal alert.
    expect(order.indexOf('inference:completed')).toBeGreaterThan(-1);
    expect(order.indexOf('inference:completed')).toBeLessThan(order.indexOf('ops:alert refusal'));
    await h.settle();
    const j = await journal(h.dir);
    expect(j.active.map((a: any) => [a.kind, a.subject])).toEqual([['refusal-offpath', 'host'], ['refusal', 'worker']]);
    expect(j.active[0].id).toBe(offPath.id);
    expect(j.records.some((r: any) => r.phase === 'recovery-observed')).toBe(false);
  }, 20_000);
});

test.each([
  ['refusal-offpath', 'Background model request refused.', { category: 'New.category-2' }, 'Provider category: `New.category-2`'],
  ['refusal-offpath', 'Background model request refused.', {}, 'No provider category supplied.'],
  ['refusal-offpath', 'Background model request refused.', { caller: 'compressor', category: 'ok' }, 'Provider category: `ok`'],
  ['refusal-offpath', 'Background model request refused.', { category: 'ok\n' }, 'Provider category was invalid or too long.'],
  ['refusal-offpath', 'Background model request refused.', { category: 'x'.repeat(65) }, 'Provider category was invalid or too long.'],
  ['refusal', null, { category: 'reasoning_extraction' }, 'Provider category: `reasoning_extraction`'],
  ['refusal', null, {}, 'No provider category supplied.'],
  ['refusal', null, { category: 'unknown' }, 'Provider category: `unknown` (older Agent Framework releases also send this when none was supplied)'],
  ['refusal-offpath', 'Background model request refused.', { category: 'unknown' }, 'Provider category: `unknown`'],
  ['refusal', null, { category: 'example.com' }, 'Provider category: `example.com`'],
  ['refusal', null, { caller: 'summarizer' }, 'No provider category supplied.'],
  ['refusal', null, { category: 'x`\n@**all** PRIVATE-PROSE' }, 'Provider category was invalid or too long.'],
])('Home renders %s with bounded category text (%p, %j)', async (kind, heading, data, categoryLine) => {
  const h = await harness();
  h.alert(kind, 'Summarizer refused: PRIVATE-PROSE', 201, { data: { ...data, explanation: 'PRIVATE-PROSE' } });
  await h.settle();
  const post = incidentPost(h);
  const lines = post.content.split('\n');
  expect(lines[1]).toContain(`incident: ${kind}`);
  expect(lines.slice(2, heading ? 5 : 4)).toEqual([...(heading ? [heading] : []), '', categoryLine]);
  expect(post.content).not.toMatch(/PRIVATE-PROSE|x{65}|Summarizer/);
  for (const kept of [post.attachment, await readFile(join(h.dir, 'journal.json'), 'utf8')]) {
    expect(kept).not.toMatch(/PRIVATE-PROSE|x{65}|category|[Ss]ummarizer/);
  }
});

/** CommonMark code spans per paragraph: a backtick run opens a span that the
 * next run of the same length closes. A soft line break does not end a
 * paragraph, so a tick on an earlier line can pair with a later one. */
function codeSpans(markdown: string): string[] {
  const spans: string[] = [];
  for (const paragraph of markdown.split(/\n[ \t]*\n/)) {
    const runs = [...paragraph.matchAll(/`+/g)];
    for (let i = 0; i < runs.length; i++) {
      const close = runs.findIndex((r, j) => j > i && r[0].length === runs[i][0].length);
      if (close < 0) continue;
      spans.push(paragraph.slice(runs[i].index! + runs[i][0].length, runs[close].index!));
      i = close;
    }
  }
  return spans;
}

test.each([
  // The subject line, just before the category, ends in a backtick.
  ['refusal', null],
  // The backtick is further up: the off-path heading sits between.
  ['refusal-offpath', 'Background model request refused.'],
] as const)('a backtick ending the agent name cannot break the %s category span', async (kind, heading) => {
  const h = await harness({ agentName: 'worker`' });
  h.alert(kind, 'refused', 201, { agentName: 'worker`', data: { category: 'example.com' } });
  await h.settle();
  const { content } = incidentPost(h);
  const lines = content.split('\n');
  expect(lines[1]).toEndWith(`incident: ${kind}; subject=worker\``);
  expect(lines.slice(2, heading ? 5 : 4)).toEqual([...(heading ? [heading] : []), '', 'Provider category: `example.com`']);
  expect(codeSpans(content)).toEqual(['example.com']);
});

test('refusal clears and other kinds carry no refusal lines', async () => {
  const h = await harness();
  h.alert('hard-down', 'down', 301, { data: { category: 'cyber' } });
  h.alert('refusal-offpath', 'refused', 302, { data: { category: 'cyber' } });
  h.alert('refusal-offpath-clear', 'cleared', 303, { data: { category: 'cyber' } });
  await h.settle();
  const posts = h.calls.map(c => (c.input as any).content as string);
  const withLines = posts.filter(p => /[Pp]rovider category|refused\./.test(p));
  expect(withLines).toHaveLength(1);
  expect(withLines[0]).toContain('incident: refusal-offpath');
});

test('free-text inputs never appear in the journal, display or decoded attachments', async () => {
  const canary = 'NOTICE_PRIVACY_CANARY';
  const config: NoticeHomeConfig = {
    ...binding(), logicalAgent: canary, serverId: `server-${canary}`, toolPrefix: `mcpl--${canary}`,
    declaredRealm: `https://${canary.toLowerCase()}.invalid`, stream: `stream-${canary}`,
    statusTopic: `status-${canary}`, incidentsTopic: `incidents-${canary}`,
  };
  // Configured agent and server names are published by design (R1-2); here the
  // canary is an alert subject outside them, as a child's chosen name is.
  const h = await harness({ config, agentName: 'operator-agent', instance: canary });
  const data = {
    category: canary, scope: canary, pending: canary, kinds: { [canary]: 2 },
    progress: { pending: canary, summaryCounts: { [canary]: 3 } }, [canary]: { nested: canary },
  };
  // An unknown kind (and its clear) and a known kind exercise both paths.
  h.alert(canary, canary, 201, { agentName: canary, traceId: canary, data });
  h.alert(`${canary}-clear`, canary, 202, { agentName: canary, traceId: canary, data });
  h.alert('hard-down', canary, 203, { agentName: canary, traceId: canary, data });
  h.emit({ type: 'inference:turn_ended', agentName: canary, traceId: canary, timestamp: 204 });
  h.alert('mcpl-down', canary, 205, { agentName: config.serverId, traceId: canary, data });
  h.emit({ type: 'mcpl:server-reconnected', serverId: config.serverId, traceId: canary, timestamp: 206 });
  h.alert('mcpl-down', canary, 207, { agentName: config.serverId, traceId: canary, data });
  h.emit({ type: 'module:added', moduleName: `mcpl:${config.serverId}`, traceId: canary, timestamp: 208 });
  h.emit({ type: canary, message: canary });
  await h.settle();
  h.state.result = async () => ({ success: false, error: canary, data: [{ type: 'text', text: canary }] });
  h.alert('provider-hold', canary, 209, { agentName: canary, traceId: canary, data });
  await h.settle();
  h.state.result = async () => { throw new Error(canary); };
  h.alert('auth-rejected', canary, 210, { agentName: canary, traceId: canary, data });
  await h.settle();

  const bytes = await readFile(join(h.dir, 'journal.json'), 'utf8');
  const payloads = h.calls.map(({ input }) => {
    const { content, attachments } = input as any;
    expect(attachments).toHaveLength(1);
    const [{ data, name }] = attachments;
    return { content, name, decoded: Buffer.from(data, 'base64').toString() };
  });
  expect(payloads.length).toBeGreaterThan(1);
  const sinks = [bytes, ...payloads.flatMap(({ content, name, decoded }) => [content, name, decoded])];
  expect(sinks.map(sink => sink.toLowerCase().includes(canary.toLowerCase()))).toEqual(sinks.map(() => false));
  const saved = JSON.parse(bytes);
  const fields = (o: object) => Object.keys(o).sort();
  expect(fields(saved)).toEqual('active bindingId currentInstance lastStatus records retention version'.split(' '));
  const records = saved.records;
  for (const record of records) {
    const expected = 'count eventKey id incidentId incidentKey instanceId kind lastEventKey lastSeen lastSource observedAt outcome phase source subject'.split(' ');
    if (record.phase === 'status') expected.push('tracking');
    expect(fields(record)).toEqual(expected.sort());
  }
  const incidents = records.filter((r: any) => r.phase !== 'status');
  expect(incidents.map((r: any) => [r.kind, r.phase, r.source.timestamp])).toEqual([
    ['unknown-alert-kind', 'incident', 201], ['unknown-alert-kind', 'recovery-observed', 202],
    ['hard-down', 'incident', 203], ['hard-down', 'recovery-observed', 204],
    ['mcpl-down', 'incident', 205], ['mcpl-down', 'recovery-observed', 206],
    ['mcpl-down', 'incident', 207], ['mcpl-down', 'recovery-observed', 208],
    ['provider-hold', 'incident', 209], ['auth-rejected', 'incident', 210],
  ]);
  expect(observed({ records }, 209).outcome.state).toBe('uncertain');
  expect(observed({ records }, 210).outcome.state).toBe('uncertain');
  expect(h.calls).toHaveLength(records.length - 2); // Only the two derived statuses stay local.
  for (const [i, call] of h.calls.entries()) {
    const input = call.input as any;
    expect(input.to).toBe(config.stream); // Routing still uses the original binding.
    const { decoded } = payloads[i]!;
    const attachment = JSON.parse(decoded);
    expect(fields(attachment)).toEqual(['record', 'selfEchoReadiness', 'verification']);
    const { record } = attachment;
    expect(call.id).toBe(`notice-home-${record.id}`);
    expect(input.content).toContain(record.id);
    expect(record).toEqual({ ...records.find((r: any) => r.id === record.id), outcome: { state: 'intent' } });
  }
});

test('review2 2: normal turns neither post statuses nor evict resolved incident evidence', async () => {
  const h = await harness();
  h.alert('hard-down', 'episode to retain'); await h.settle();
  h.trace('inference:turn_ended'); await h.settle(); // Explicit recovery, now unprotected.
  const path = join(h.dir, 'journal.json');
  const before = await readFile(path, 'utf8');
  expect(JSON.parse(before).records.some((r: any) => r.kind === 'hard-down' && r.phase === 'recovery-observed')).toBe(true);
  const calls = h.calls.length;
  for (let i = 0; i < 70; i++) {
    h.state.status = 'running'; h.state.primaryActive = true;
    h.trace('inference:started'); await h.settle();
    h.state.status = 'idle'; h.state.primaryActive = false;
    h.trace('inference:completed'); h.trace('inference:turn_ended'); await h.settle();
  }
  const digest = (s: string) => createHash('sha256').update(s).digest('hex');
  expect(digest(await readFile(path, 'utf8'))).toBe(digest(before));
  expect(h.calls).toHaveLength(calls);
}, 30000);

test('restart preserves the previous journal and loses correlation with its incidents', async () => {
  const h = await harness();
  const path = join(h.dir, 'journal.json');
  h.alert('hard-down', 'first observation', 630);
  await h.settle(); await h.module.stop();
  const previous = await readFile(path);
  const priorId = observed(JSON.parse(previous.toString()), 630).incidentId;

  const r = await harness({ dir: h.dir, instance: 'next-run' });
  expect(Object.values(await movedAside(h.dir))).toEqual([previous]);
  expect(r.calls).toHaveLength(1); // New startup status, not old incidents.
  const fresh = await journal(h.dir);
  expect(fresh.active).toEqual([]);
  expect(fresh.retention).toEqual({ evicted: 0, forgottenActive: 0 });
  expect(fresh.records).toEqual([expect.objectContaining({
    kind: 'startup-observation', tracking: { activeIncidents: [], forgottenActive: 0 },
  })]);

  r.alert('hard-down-clear', 'clear after restart', 631);
  r.alert('hard-down', 'observed again', 630);
  await r.settle();
  const after = await journal(h.dir);
  expect(observed(after, 631)).toMatchObject({ phase: 'recovery-observed', incidentId: null });
  expect(observed(after, 630).incidentId).not.toBe(priorId);
});

test('restart and later saves never overwrite or truncate an earlier archive', async () => {
  const dir = await scratch();
  const path = join(dir, 'journal.json');
  const previous = Buffer.from([0xff, 0xfe, 0x00, 0x37]); // Opaque bytes; never parsed.
  await writeFile(path, previous, { mode: 0o600 });
  const h = await harness({ dir });
  await h.module.stop();
  const archives = await movedAside(dir);
  expect(Object.values(archives)).toEqual([previous]);

  // A stale staging entry can be another link to an earlier archive.
  await link(join(dir, Object.keys(archives)[0]!), join(dir, 'journal.next'));
  const before = await readFile(path);
  const r = await harness({ dir, instance: 'next-run' });
  r.alert('hard-down', 'new observation', 632);
  await r.settle();
  expect(delivered(r.calls, observed(await journal(dir), 632))).toBe(true);
  const after = await movedAside(dir);
  expect(after).toMatchObject(archives);
  expect(Object.keys(after)).toHaveLength(3);
  expect(Object.entries(after).filter(([name]) => !Object.hasOwn(archives, name)).map(([, bytes]) => bytes))
    .toEqual(expect.arrayContaining([before, previous]));
});

async function onlyArchivedEntry(dir: string): Promise<string> {
  const names = (await readdir(dir)).filter(name => name.startsWith('journal.archived-'));
  expect(names).toHaveLength(1);
  return join(dir, names[0]!);
}

test.each([
  ['staging target', 'journal.json', 'journal.next'],
  ['separately named target', 'journal.json', 'previous.json'],
  ['absolute target outside the journal directory', 'journal.json', 'absolute'],
  ['dangling active pointer', 'journal.json', 'missing.json'],
  ['dangling staging pointer', 'journal.next', 'missing.json'],
])('startup archives the journal link itself: %s', async (_label, name, target) => {
  const dir = await scratch();
  const bytes = Buffer.from([0xff, 0x00, 0xfe]);
  const hasTarget = target !== 'missing.json';
  const link = target === 'absolute' ? join(await scratch(), 'previous.json') : target;
  const targetPath = target === 'absolute' ? link : join(dir, link);
  if (hasTarget) await writeFile(targetPath, bytes, { mode: 0o600 });
  const path = join(dir, name);
  await symlink(link, path);
  const pointer = await lstat(path);

  const h = await harness({ dir });
  expect(h.module.homeState()?.disabled).toBeNull();
  expect(await journal(dir)).toMatchObject({ active: [], records: [{ kind: 'startup-observation' }] });
  // A stale journal.next is archived in its own right, never by following a link.
  const names = (await readdir(dir)).filter(name => name.startsWith('journal.archived-'));
  const archives = await Promise.all(names.map(async name => {
    const path = join(dir, name);
    return { path, stat: await lstat(path) };
  }));
  const links = archives.filter(entry => entry.stat.isSymbolicLink());
  expect(links).toHaveLength(1);
  expect(links[0]!.stat.ino).toBe(pointer.ino);
  expect(await readlink(links[0]!.path)).toBe(link);
  const files = archives.filter(entry => entry.stat.isFile());
  expect(files).toHaveLength(target === 'journal.next' ? 1 : 0);
  if (target === 'journal.next') expect(await readFile(files[0]!.path)).toEqual(bytes);
  if (hasTarget && target !== 'journal.next') expect(await readFile(targetPath)).toEqual(bytes);
  else await expect(lstat(targetPath)).rejects.toMatchObject({ code: 'ENOENT' });
});

test('a dangling journal link ending in a slash does not move the regular file', async () => {
  const dir = await scratch();
  const path = join(dir, 'journal.json');
  const ordinary = join(dir, 'ordinary');
  await writeFile(ordinary, 'unrelated');
  await symlink('ordinary/', path);
  await expect(stat(path)).rejects.toMatchObject({ code: 'ENOTDIR' });

  const h = await harness({ dir });
  expect(h.module.homeState()?.disabled).toBeNull();
  expect(await readFile(ordinary, 'utf8')).toBe('unrelated');
  expect(await readlink(await onlyArchivedEntry(dir))).toBe('ordinary/');
});

test.skipIf(process.platform !== 'linux')('a non-UTF-8 journal link target never selects its UTF-8 lookalike', async () => {
  const dir = await scratch();
  const path = join(dir, 'journal.json');
  const raw = Buffer.from([0xff]);
  const target = Buffer.concat([Buffer.from(dir + '/'), raw]);
  const lookalike = join(dir, '\ufffd');
  await writeFile(target, 'target bytes');
  await writeFile(lookalike, 'unrelated');
  await symlink(raw, path);
  expect(await readFile(path, 'utf8')).toBe('target bytes');

  const h = await harness({ dir });
  expect(h.module.homeState()?.disabled).toBeNull();
  expect(await readFile(lookalike, 'utf8')).toBe('unrelated');
  expect(await readFile(target, 'utf8')).toBe('target bytes');
  expect(await readlink(await onlyArchivedEntry(dir), { encoding: 'buffer' })).toEqual(raw);
});

test('session switch moves both journal files aside and starts new incident IDs in the same host', async () => {
  const h = await harness();
  h.alert('hard-down', 'old session', 640);
  await h.settle();
  const old = await readFile(join(h.dir, 'journal.json'));
  const prior = JSON.parse(old.toString());
  const staging = Buffer.from('old session staging evidence');

  expect(await switchSessionSteps({}, {
    stopOld: async () => {
      await h.module.stop();
      await writeFile(join(h.dir, 'journal.next'), staging, { mode: 0o600 });
    },
    make: async () => {
      await h.bindFramework();
      return {
        stop: () => h.module.stop(),
        getModule: (name: string) => name === 'notices' ? h.module : undefined,
        getStore: () => ({ isClosed: () => true, close: () => {} }),
      };
    },
    install: () => h.settle(),
    stopServer: async () => {},
  })).toBe(true);

  const fresh = await journal(h.dir);
  expect(fresh.currentInstance).toBe(prior.currentInstance);
  expect(fresh.active).toEqual([]);
  expect(fresh.records).toEqual([expect.objectContaining({ kind: 'startup-observation' })]);
  h.alert('hard-down-clear', 'clear after switch', 641);
  h.alert('hard-down', 'new session', 642);
  await h.settle();
  const current = await journal(h.dir);
  expect(observed(current, 641)).toMatchObject({ phase: 'recovery-observed', incidentId: null });
  expect(typeof observed(current, 642).incidentId).toBe('string');
  expect(observed(current, 642).incidentId).not.toBe(observed(prior, 640).incidentId);
  const archives = Object.values(await movedAside(h.dir));
  expect(archives).toHaveLength(2);
  expect(archives).toEqual(expect.arrayContaining([old, staging]));
});

test('source replay dedups; fresh repeats coalesce without using diagnostic text', async () => {
  const h = await harness();
  h.alert('future', 'first diagnostic', 301, { traceId: 'trace-a' }); await h.settle();
  const sent = h.calls.length;
  h.alert('future', 'changed replay text', 301, { traceId: 'trace-a' }); await h.settle();
  h.tick();
  h.alert('future', 'same timestamp, distinct ID', 301, { traceId: 'trace-b' }); await h.settle();
  const first = observed(await journal(h.dir), 301);
  expect(first.count).toBe(2);
  expect(first.lastSeen).toBeGreaterThan(first.observedAt);
  h.alert('future', 'another fresh diagnostic', 303); await h.settle();
  expect(h.calls).toHaveLength(sent);
  const j = await journal(h.dir);
  expect(observed(j, 301)).toMatchObject({ count: 3, lastSource: { timestamp: 303 } });
  expect(j.active[0].id).toBe(first.incidentId);
  h.alert('future-clear', 'clear', 304);
  h.alert('future', 'new episode', 305);
  await h.settle();
  const after = await journal(h.dir);
  expect(observed(after, 304)).toMatchObject({ phase: 'recovery-observed', incidentId: first.incidentId });
  expect(observed(after, 305).incidentId).not.toBe(first.incidentId);
});

for (const [label, setup, reason] of [
  ['disconnected', (h: any) => { h.servers[0].connected = false; }, 'bound-server-unavailable'],
  ['missing server', (h: any) => { h.servers = []; }, 'bound-server-missing-or-ambiguous'],
  ['ambiguous server', (h: any) => { h.servers.push({ ...h.servers[0] }); }, 'bound-server-missing-or-ambiguous'],
  ['prefix drift', (h: any) => { h.servers[0].toolPrefix = 'another-prefix'; }, 'server-prefix-drift'],
  ['tool ownership mismatch', (h: any) => { h.servers[0].toolClasses = []; }, 'tool-not-owned-by-bound-server'],
  ['observable realm mismatch', (h: any) => { h.servers[0].realm = 'https://wrong.invalid'; }, 'observable-realm-mismatch'],
  ['no tool', (h: any) => { h.tools = []; }, 'missing-send-message-or-inline-attachment-capability'],
  ['ambiguous tool', (h: any) => { h.tools.push({ ...h.tools[0] }); }, 'missing-send-message-or-inline-attachment-capability'],
  ['no inline upload capability', (h: any) => { delete h.tools[0].inputSchema.properties.attachments; }, 'missing-send-message-or-inline-attachment-capability'],
  ['bad upload schema', (h: any) => { delete h.tools[0].inputSchema.properties.attachments.items.properties.data; }, 'missing-inline-attachment-schema'],
  ['private-only schema', (h: any) => { h.tools[0].inputSchema.properties.type.enum = ['private']; }, 'unsupported-explicit-stream-schema'],
  ['server inspection throws', (h: any) => { h.inspectThrows = 'servers'; }, 'backend-inspection-failed: server-list; inspect host MCPL configuration/logs'],
  ['tool inspection throws', (h: any) => { h.inspectThrows = 'tools'; }, 'backend-inspection-failed: tool-list/schema; inspect host MCPL configuration/logs'],
] as const) test(`definitive PRE-DISPATCH refusal: ${label}; never falls back`, async () => {
  const h = await harness({ setup });
  expect(h.calls).toHaveLength(0);
  expect((await journal(h.dir)).records[0].outcome).toEqual({ state: 'not-dispatched', detail: reason });
  expect(h.module.homeState()?.deliveryHalted).toBe(false);
  h.state.servers = [{ id: 'latest-inbound', connected: true, toolPrefix: 'other' }];
  h.alert('future'); await h.settle();
  expect(h.calls).toHaveLength(0);
});

for (const [label, result] of [
  ['malformed response', async () => ({ success: true, data: 'not a Zulip acknowledgement' })],
  ['invalid message id', async () => ({ success: true, structured: { result: 'success', id: -1 } })],
  ['backend failure', async () => ({ success: false, error: 'DO-NOT-CAPTURE-RAW-BACKEND' })],
  ['transport throw', async () => { throw new Error('DO-NOT-CAPTURE-RAW-EXCEPTION'); }],
  ['timeout', async () => new Promise<never>(() => {})],
] as const) test(`ambiguous dispatch: ${label}; durable uncertainty`, async () => {
  const h = await harness({ sendTimeoutMs: label === 'timeout' ? 25 : undefined });
  h.state.result = result;
  h.alert('future', 'once', 501); await h.settle();
  expect(h.calls).toHaveLength(2); // startup then one incident; its status stays local.
  const j = await journal(h.dir);
  expect(observed(j, 501).outcome.state).toBe('uncertain');
});

test('late acknowledgement after timeout never upgrades uncertainty or triggers resend', async () => {
  const h = await harness({ sendTimeoutMs: 25 });
  let finish!: (r: ToolResult) => void;
  let late!: Promise<ToolResult>;
  h.state.result = () => late = new Promise((resolve) => { finish = resolve; });
  h.alert('future', 'late send', 550); await h.settle();
  finish({ success: true, structured: { result: 'success', id: 99 } });
  await late;
  await new Promise<void>(r => setImmediate(r));
  await h.settle();
  expect(observed(await journal(h.dir), 550).outcome.state).toBe('uncertain');
  expect(h.calls).toHaveLength(2);
});

test('missing current runtime instance is refused rather than anonymous delivery', async () => {
  const dir = await scratch();
  const module = new NoticesModule({ agentName: 'worker', home: binding(), homeRuntime: { directory: dir, instanceId: '' } });
  running.push(module);
  await expect(module.start({} as ModuleContext)).rejects.toThrow(/runtime instance identity/);
  expect(await readdir(dir)).toEqual([]);
});

test('binding is immutable during runtime, not taken from alert/inbound fields', async () => {
  const h = await harness();
  h.config.stream = 'attempted-mutation'; h.config.incidentsTopic = 'wrong';
  h.alert('future', 'event', 601, { serverId: 'wrong', stream: 'wrong', topic: 'wrong', realm: 'https://wrong.invalid' });
  await h.settle();
  expect(h.calls.every((c) => (c.input as any).to === 'private-ops')).toBe(true);
  expect(h.calls.some((c) => (c.input as any).topic === 'agent incidents')).toBe(true);
});

test('a connector failure can echo as an incident, but exact echo replay dedups', async () => {
  const h = await harness();
  h.state.result = async () => { h.alert('mcpl-down', 'diagnostic about the failed send', 702); return { success: false }; };
  h.alert('future', 'original', 701); await h.settle(); await h.settle();
  expect(h.calls).toHaveLength(3); // startup, original, one observed echo
  const echo = observed(await journal(h.dir), 702);
  expect(echo).toMatchObject({ kind: 'mcpl-down', count: 1, outcome: { state: 'uncertain' } });
  expect(delivered(h.calls, echo)).toBe(true);
  expect(await h.module.onProcess({ type: 'mcpl:channel-incoming', channelId: 'normal' } as never, {} as never)).toEqual({});
  expect(h.forbidden).toEqual([]);
  expect(h.module.homeState()?.deliveryHalted).toBe(false);
});

test('R8: running full journal preserves exact active evidence and surviving unknowns while rolling the finite window', async () => {
  const h = await harness();
  h.state.result = async () => ({ success: false });
  h.alert('original', 'active anchor', 10);
  await h.settle();
  for (let i = 0; i < 125; i++) {
    h.alert('other-clear', 'unmatched clear', 20 + i);
    await h.settle();
  }
  const before = await journal(h.dir);
  expect(before.records).toHaveLength(128);
  const anchor = observed(before, 10);
  expect(anchor.outcome.state).toBe('uncertain');
  h.state.result = async () => ({ success: true, structured: { result: 'success', id: h.calls.length } });
  const calls = h.calls.length;
  h.alert('future', 'new incident at capacity', 800);
  await h.settle();
  const j = await journal(h.dir);
  expect(h.module.homeState()?.disabled).toBeNull();
  expect(h.calls).toHaveLength(calls + 2);
  expect(j.records).toHaveLength(128);
  expect(j.retention.evicted).toBe(2);
  expect(j.records.slice(0, -2)).toEqual([anchor, ...before.records.slice(3)]);
  expect(observed(j, 800).outcome.state).toBe('sent');
  expect((await stat(join(h.dir, 'journal.json'))).size).toBeLessThanOrEqual(2 * 1024 * 1024);
}, 30000);

test('a repeat refreshes the anchor position without replacing its receipt', async () => {
  const h = await harness();
  h.alert('future', 'episode A', 801); await h.settle();
  h.alert('another', 'episode B', 802); await h.settle();
  const before = await journal(h.dir);
  const a = observed(before, 801);
  expect(before.records.at(-1).id).not.toBe(a.id);
  h.alert('future', 'episode A repeat', 803); await h.settle();
  const after = await journal(h.dir);
  expect(after.records.at(-1)).toMatchObject({ id: a.id, count: 2, outcome: a.outcome, lastSource: { timestamp: 803 } });
  expect(after.active.some((x: any) => x.id === a.incidentId)).toBe(true);
  expect(h.calls.filter(c => c.id === `notice-home-${a.id}`)).toHaveLength(1);
});

test('R1: overflow drops only excess observations, drains accepted work and accepts later work', async () => {
  const h = await harness({ sendTimeoutMs: HELD_SEND_TIMEOUT_MS });
  let release!: () => void;
  let entered!: () => void;
  const started = new Promise<void>(r => { entered = r; });
  const stalled = new Promise<void>(r => { release = r; });
  h.state.result = async () => { entered(); await stalled; return { success: true, structured: { result: 'success', id: 1 } }; };
  h.alert('future', 'first stalled', 2000);
  await started;
  for (let i = 1; i < 100; i++) h.alert(`burst-kind-${i}`, 'burst', 2000 + i);
  expect(h.module.homeState()?.queued).toBe(64);
  expect(h.module.homeState()?.dropped).toBe(36);
  expect(h.module.homeState()?.disabled).toBeNull();
  release(); await h.settle();
  const j = await journal(h.dir);
  expect(j.records.filter((r: any) => r.phase === 'incident')).toHaveLength(64);
  expect(observed(j, 2063).outcome.state).toBe('sent');
  h.alert('after-overflow', 'after overflow', 2200); await h.settle();
  expect(delivered(h.calls, observed(await journal(h.dir), 2200))).toBe(true);
  expect(h.module.homeState()?.queued).toBe(0);
  expect(await h.module.onProcess({ type: 'normal:event' } as never, {} as never)).toEqual({});
}, 60000);

test('R1 replay: oversized synchronous startup replay cannot disable loading or subsequent live delivery', async () => {
  const h = await harness({ setup: h => {
    h.early = Array.from({ length: 90 }, (_, i) => ({ type: 'ops:alert', kind: `early-kind-${i}`, agentName: 'worker', timestamp: i, message: 'early' }));
  } });
  expect(h.module.homeState()?.disabled).toBeNull();
  expect(h.module.homeState()?.dropped).toBe(27); // startup + 63 accepted replay items
  expect((await journal(h.dir)).records.filter((r: any) => r.phase === 'incident')).toHaveLength(63);
  h.alert('future', 'live after replay', 200); await h.settle();
  expect(delivered(h.calls, observed(await journal(h.dir), 200))).toBe(true);
}, 60000);

test('real AF ModuleContext dispatch reaches offline fake API with zero model callbacks and unchanged core state', async () => {
  const dir = await scratch();
  let modelCalls = 0;
  const posts: ToolCall[] = [];
  const config = { ...binding(), toolPrefix: 'offline-zulip' };
  const module = new NoticesModule({ agentName: 'worker', home: config,
    homeRuntime: { directory: join(dir, 'delivery'), instanceId: 'actual-AF-synthetic-host' } });
  const offlineApi: Module = {
    name: 'offline-zulip', async start() {}, async stop() {},
    getTools: () => [{ name: 'send_message', description: 'offline fake API, no transport', inputSchema: schema() }],
    async handleToolCall(call) {
      posts.push(call);
      const j = await journal(join(dir, 'delivery'));
      expect(j.records.find((r: any) => `notice-home-${r.id}` === call.id).outcome.state).toBe('intent');
      return { success: true, structured: { result: 'success', id: posts.length } };
    },
    async onProcess() { return {}; },
  };
  const framework = await AgentFramework.create({ storePath: join(dir, 'store'),
    membrane: new Membrane(new MockAdapter({ responseGenerator: () => { modelCalls++; throw new Error('model callback forbidden'); } })),
    agents: [{ name: 'worker', model: 'mock', systemPrompt: 'synthetic only', maxTokens: 64, allowedTools: [] }],
    modules: [module, offlineApi],
  });
  // Only discovery is faked. ModuleContext.callTool and AF module dispatch are
  // real. This test does NOT prove a connector's wire/realm/self-echo behavior.
  framework.listMcplServers = (() => [{ id: config.serverId, connected: true, toolPrefix: config.toolPrefix,
    toolClasses: [{ tool: `${config.toolPrefix}--send_message`, serverTool: 'send_message' }] }]) as typeof framework.listMcplServers;
  let inject: ((event: TraceEvent) => void) | undefined;
  const subscribe = framework.onTrace.bind(framework);
  framework.onTrace = (listener, options) => { inject = listener; return subscribe(listener, options); };
  try {
    const before = structuredClone(framework.healthSnapshot());
    const beforeChannels = framework.channels?.listChannelsRaw() ?? [];
    const beforeLocus = framework.channels?.incomingFor('worker') ?? null;
    module.setFramework(framework);
    await module.homeSettled();
    // Avoid notifyOps' optional external webhook and cwd failures.log sinks.
    inject!({ type: 'ops:alert', kind: 'future-kind', agentName: 'worker', message: 'synthetic public diagnostic', timestamp: 1000 });
    await module.homeSettled();
    expect(posts.some(c => {
      const r = JSON.parse(Buffer.from((c.input as any).attachments[0].data, 'base64').toString()).record;
      return r.kind === 'unknown-alert-kind' && r.phase === 'incident' && r.source.timestamp === 1000;
    })).toBe(true);
    expect(modelCalls).toBe(0);
    expect(framework.getAgent('worker')!.state.status).toBe('idle');
    expect(framework.channels?.listChannelsRaw() ?? []).toEqual(beforeChannels);
    expect(framework.channels?.incomingFor('worker') ?? null).toEqual(beforeLocus);
    const after = framework.healthSnapshot();
    expect((after.agents as any[])[0].providerAdmission).toEqual((before.agents as any[])[0].providerAdmission);
    expect((after.agents as any[])[0].lastInference).toEqual((before.agents as any[])[0].lastInference);
    expect((await journal(join(dir, 'delivery'))).records.every((r: any) => r.outcome.state === 'sent')).toBe(true);
  } finally { await framework.stop(); }
});

// fix1 regressions: AF 0.35.1 source order, and fork contracts (see fixtures).
test('fix1 F2: startup connecting, actual mcpl-down/reconnect, and new incident do not latch', async () => {
  const h = await harness({ setup: h => { h.servers[0].connected = false; } });
  h.emit({ type: 'ops:alert', kind: 'mcpl-down', agentName: 'chat-ops', timestamp: 110, message: 'MCP server unreachable (attempt 1)' });
  await h.settle();
  const old = (await journal(h.dir)).records.map((r: any) => r.id);
  h.state.servers[0].connected = true;
  h.emit({ type: 'mcpl:server-reconnected', serverId: 'chat-ops', timestamp: 111 }); await h.settle();
  h.alert('independent', 'new incident', 112); await h.settle();
  expect(delivered(h.calls, observed(await journal(h.dir), 112))).toBe(true);
  expect((await journal(h.dir)).records.filter((r: any) => old.includes(r.id)).every((r: any) => r.outcome.state === 'not-dispatched')).toBe(true);
});

test('fix1 F3/F4: exact AF refusal streak order never clears; successful endTurn clears main refusal', async () => {
  const h = await harness();
  for (let streak = 2; streak <= 4; streak++) {
    // AF completeTurn emits completed before noteRefusal; completed carries NO stopReason.
    h.trace('inference:completed');
    h.alert('refusal', `refusal streak ${streak}, category=cyber`, 122 + streak, { data: { category: 'cyber', streak } });
    await h.settle();
  }
  let j = await journal(h.dir);
  expect(j.records.filter((r: any) => r.phase === 'recovery-observed')).toHaveLength(0);
  expect(new Set(j.records.filter((r: any) => r.kind === 'refusal').map((r: any) => r.incidentId)).size).toBe(1);
  h.trace('inference:failed'); h.trace('inference:aborted'); await h.settle();
  expect((await journal(h.dir)).active.map((a: any) => a.kind)).toEqual(['refusal']);
  h.trace('inference:turn_ended'); await h.settle();
  j = await journal(h.dir);
  expect(j.active).toEqual([]);
  expect(j.records.find((r: any) => r.kind === 'refusal' && r.phase === 'recovery-observed').source.type).toBe('inference:turn_ended');
});

test('review6 1: a later successful turn closes the subject\'s maintenance incident, not the host off-path refusal (R6-1)', async () => {
  const h = await harness();
  h.alert('context-maintenance-failed', 'strategy init failed', 120, { data: { scope: 'agent', pending: 'compression' } });
  // The shared adapter's off-path alert names `host`, not the agent (offPathRefusalAlert).
  h.alert('refusal-offpath', 'background refused', 121, { agentName: 'host' });
  h.alert('context-maintenance-failed', 'pass failed', 122, { agentName: 'framework', data: { scope: 'pass' } });
  await h.settle();
  const before = await journal(h.dir);
  // A natural completion emits only completed; AF has no clear for these kinds.
  h.trace('inference:completed'); await h.settle();
  const j = await journal(h.dir);
  expect(j.records.filter((r: any) => r.phase === 'recovery-observed')
    .map((r: any) => [r.kind, r.incidentId, r.source.type, r.outcome.state])).toEqual([
    ['context-maintenance-failed', observed(before, 120).incidentId, 'inference:completed', 'sent'],
  ]);
  expect(j.active.map((a: any) => [a.kind, a.subject])).toEqual([['refusal-offpath', 'host'], ['context-maintenance-failed', 'framework']]);
  expect(j.records.at(-1)).toMatchObject({ phase: 'status',
    tracking: { activeIncidents: [{ id: observed(before, 121).incidentId }, { id: observed(before, 122).incidentId }] },
    outcome: { state: 'sent' } });
});

test('R6-1: no turn closes the off-path refusal raised through the shared adapter; repeats count on one incident', async () => {
  const h = await harness();
  const notify = createOffPathRefusalCallback(() => ({
    notifyOpsAlert: (kind, agentName, message, data) => h.alert(kind, message, h.tick(), { agentName, data }),
  }));
  await h.settle();
  const startup = h.calls.length;
  // A summarizer that keeps refusing, with turns in between, by any agent.
  for (const agentName of ['worker', 'child', 'host']) {
    notify({ kind: 'complete', category: 'cyber', model: 'm', messages: 3, inputTokens: 1000 });
    h.emit({ type: 'inference:completed', agentName, timestamp: h.tick() });
    h.emit({ type: 'inference:turn_ended', agentName, timestamp: h.tick() });
    await h.settle();
  }
  const j = await journal(h.dir);
  expect(j.active.map((a: any) => [a.kind, a.key, a.subject])).toEqual([['refusal-offpath', keyFor('refusal-offpath', HOST_OFFPATH), 'host']]);
  const incidents = j.records.filter((r: any) => r.kind === 'refusal-offpath');
  expect(incidents.map((r: any) => [r.phase, r.incidentId, r.count])).toEqual([['incident', j.active[0].id, 3]]);
  expect(j.records.some((r: any) => r.phase === 'recovery-observed')).toBe(false);
  // One incident post and one status, then nothing: no recovery post, no reopening.
  const posts = h.calls.slice(startup).map(c => (c.input as any).content as string);
  expect(posts).toHaveLength(2);
  expect(posts[0]).toContain('incident: refusal-offpath; subject=host');
  expect(posts[1]).toContain(`${j.active[0].id} refusal-offpath subject=host`);
});

test('R6-1: an explicit refusal-offpath-clear for host still closes the off-path refusal', async () => {
  const h = await harness();
  h.alert('refusal-offpath', 'background refused', 130, { agentName: 'host' }); await h.settle();
  h.alert('refusal-offpath-clear', 'background ok', 131, { agentName: 'host' }); await h.settle();
  const j = await journal(h.dir);
  expect(j.active).toEqual([]);
  expect(observed(j, 131)).toMatchObject({ phase: 'recovery-observed', kind: 'refusal-offpath', incidentId: observed(j, 130).incidentId });
});

test('R6-2: neither a turn nor the end of an agent named host matches the process-wide off-path refusal', async () => {
  // The configured agent is named host too, so its own subject shows verbatim.
  const h = await harness({ agentName: 'host' });
  h.alert('refusal-offpath', 'background refused', 140, { agentName: 'host' });
  h.alert('hard-down', 'host agent outage', 141, { agentName: 'host' });
  await h.settle();
  let j = await journal(h.dir);
  const offPath = observed(j, 140);
  expect(offPath).toMatchObject({ kind: 'refusal-offpath', subject: 'host', incidentKey: keyFor('refusal-offpath', HOST_OFFPATH) });
  expect(observed(j, 141).incidentKey).toBe(keyFor('hard-down', 'host'));
  h.emit({ type: 'inference:turn_ended', agentName: 'host', timestamp: 143 }); await h.settle();
  h.alert('hard-down', 'host child outage', 144, { agentName: 'host' }); await h.settle();
  h.emit({ type: 'dendrite:agent-ended', agentName: 'host', kind: 'subagent', reason: 'stopped', timestamp: 145 }); await h.settle();
  j = await journal(h.dir);
  expect(j.records.filter((r: any) => r.phase === 'recovery-observed' || r.phase === 'subject-ended')
    .map((r: any) => [r.phase, r.kind, r.source.timestamp])).toEqual([
    ['recovery-observed', 'hard-down', 143], ['subject-ended', 'hard-down', 145]]);
  expect(j.active.map((a: any) => [a.id, a.kind])).toEqual([[offPath.incidentId, 'refusal-offpath']]);
});

test('R6-2: the host off-path refusal shows subject=host even when no agent is named host', async () => {
  const h = await harness();
  h.alert('refusal-offpath', 'background refused', 150, { agentName: 'host' });
  h.alert('hard-down', 'a child named host', 151, { agentName: 'host' });
  await h.settle();
  const j = await journal(h.dir);
  expect(observed(j, 150).subject).toBe('host');
  expect(observed(j, 151).subject).toBe(`unlisted-${keyFor('hard-down', 'host').slice(0, 12)}`);
  const posts = h.calls.map(c => (c.input as any).content as string).join('\n');
  expect(posts).toContain('incident: refusal-offpath; subject=host');
  expect(posts).not.toContain(`unlisted-${keyFor('refusal-offpath', HOST_OFFPATH).slice(0, 12)}`);
});

test('review5 2: ordinary inference completion closes the matching subject\'s hard-down (and, per review6 1, its context-maintenance-failed), not other subjects\' or refusal incidents', async () => {
  const h = await harness();
  h.alert('hard-down', 'worker outage', 201);
  h.alert('hard-down', 'child outage', 202, { agentName: 'child' });
  h.alert('refusal', 'main refusal', 203);
  h.alert('context-refusal', 'main context refusal', 204);
  await h.settle();
  const before = await journal(h.dir);
  const original = observed(before, 201);
  expect(original.outcome.state).toBe('sent');

  h.emit({ type: 'inference:completed', timestamp: 205 }); // No subject.
  h.emit({ type: 'inference:completed', agentName: 'worker', timestamp: 206 });
  await h.settle();
  const after = await journal(h.dir);
  const clear = observed(after, 206);
  expect(clear).toMatchObject({ phase: 'recovery-observed', kind: 'hard-down',
    incidentId: original.incidentId, source: { type: 'inference:completed' }, outcome: { state: 'sent' } });
  expect(delivered(h.calls, clear)).toBe(true);
  expect(after.active.map((a: any) => a.id)).toEqual([202, 203, 204].map(ts => observed(before, ts).incidentId));

  h.alert('hard-down', 'new worker outage', 207); await h.settle();
  const reopened = observed(await journal(h.dir), 207);
  expect(reopened.incidentId).not.toBe(original.incidentId);
  expect(delivered(h.calls, reopened)).toBe(true);
});

test('fix1 F5: >128 healthy reconnect notices compact; the active incident anchor survives as uncertain', async () => {
  const h = await harness();
  h.state.result = async () => ({ success: false });
  h.alert('unknown-delivery', 'never replay', 150); await h.settle();
  const uncertain = observed(await journal(h.dir), 150);
  h.state.result = async () => ({ success: true, structured: { result: 'success', id: h.calls.length } });
  for (let i = 0; i < 70; i++) {
    h.emit({ type: 'ops:alert', kind: 'mcpl-down', agentName: 'chat-ops', timestamp: 200 + i * 2, message: `MCP server unreachable (attempt ${i})` }); await h.settle();
    h.emit({ type: 'mcpl:server-reconnected', serverId: 'chat-ops', timestamp: 201 + i * 2 }); await h.settle();
  }
  h.alert('fresh', 'fresh after compaction', 400); await h.settle();
  expect(h.module.homeState()?.disabled).toBeNull();
  expect(h.calls.length).toBeGreaterThan(128);
  expect(delivered(h.calls, observed(await journal(h.dir), 400))).toBe(true);
  const j = await journal(h.dir);
  expect(j.records.length).toBeLessThanOrEqual(128);
  expect(j.retention.evicted).toBeGreaterThan(0);
  expect(observed(j, 400).outcome.state).toBe('sent');
  console.log('fix1 bounded-retention witness', JSON.stringify({ calls: h.calls.length, retained: j.records.length, evicted: j.retention.evicted, bytes: (await stat(join(h.dir, 'journal.json'))).size }));
  expect(j.records.find((r: any) => r.id === uncertain.id).outcome.state).toBe('uncertain');
  expect((await stat(join(h.dir, 'journal.json'))).size).toBeLessThan(2 * 1024 * 1024);
}, 30000);

test('fix1 F1: actual fork nullable explicit stream schema dispatches; later schema refusal recovers', async () => {
  const h = await harness({ setup: h => { h.tools[0].inputSchema = forkSchema(); } });
  expect(h.calls).toHaveLength(1);
  expect((h.calls[0]!.input as any).reply_to).toBeUndefined();
  h.state.tools[0].inputSchema.properties.type = { type: ['null'] };
  h.alert('schema-refused', 'no post', 610); await h.settle();
  const refused = observed(await journal(h.dir), 610);
  expect(refused.outcome.state).toBe('not-dispatched');
  h.state.tools[0].inputSchema = forkSchema();
  h.alert('schema-recovered', 'new safe post', 611); await h.settle();
  expect(delivered(h.calls, observed(await journal(h.dir), 611))).toBe(true);
  expect(h.calls.some(c => c.id === `notice-home-${refused.id}`)).toBe(false);
});

test('fix1 F1: null-only, invalid type arrays and conflicting enum/const never dispatch', async () => {
  for (const [field, property] of [
    ['type', { type: ['null'], enum: ['stream'] }], ['type', { type: ['string', 'object'] }],
    ['to', { type: 'string', enum: ['other-stream'] }], ['topic', { type: ['string', 'null'], const: 'other-topic' }],
    ['type', { type: 'string', enum: 'stream' }], ['content', { type: 'string', const: '' }],
    ['topic', { type: 'string', not: { const: 'agent status' } }],
  ] as const) {
    const h = await harness({ setup: h => { h.tools[0].inputSchema = forkSchema(); h.tools[0].inputSchema.properties[field] = property; } });
    expect(h.calls).toHaveLength(0);
    expect((await journal(h.dir)).records[0].outcome.state).toBe('not-dispatched');
  }
});

test('fix1 F1b: fork legacy/compat/strict receipts retain opaque server-scoped IDs', async () => {
  for (const ids of [[42, 43], ['realm:42', 'realm:43'], ['other-realm_2:42', 'other-realm_2:43']]) {
    const h = await harness({ setup: h => { h.result = async () => ({ success: true, structured: {
      result: 'success', id: ids[0], ids, type: 'stream', stream: 'private-ops', topic: 'agent status', channelId: 'zulip:private-ops',
    } }); } });
    const j = await journal(h.dir);
    expect(j.records[0].outcome).toEqual({ state: 'sent', messageIds: ids });
  }
});

test('fix1 F1b: malformed or mismatched receipts are uncertain', async () => {
  for (const raw of [
    { result: 'success', id: 'realm:0' }, { result: 'success', id: 'realm:9007199254740992' },
    { result: 'success', id: 'Realm:42' }, { result: 'success', id: 'realm:42junk' },
    { result: 'success', id: 'realm:1e2' }, { result: 'success', id: 'realm:42', ids: ['other:42'] },
    { result: 'success', id: 'realm:42', ids: ['realm:42', 'other:43'] },
    { result: 'success', id: 'realm:42', realm: 'https://elsewhere.invalid' },
    { result: 'success', id: 'realm:42', topic: 'wrong-topic' },
    { result: 'success', id: 'realm:42', stream: 'wrong-stream' },
    { result: 'success', id: 'realm:42', type: 'private' },
    { result: 'success', id: 'realm:42', serverId: 'other-server' },
    { result: 'success', id: 'realm:42', channelId: 'zulip:elsewhere' },
    { result: 'success', id: 'realm:42', ids: [] }, { result: 'success' },
  ]) {
    const h = await harness({ setup: h => { h.result = async () => ({ success: true, structured: raw }); } });
    const old = (await journal(h.dir)).records[0];
    expect(old.outcome.state).toBe('uncertain');
  }
});

test('fix1 F1: root constraints, required fallback, and inline attachment constraints refuse locally', async () => {
  for (const setup of [
    (s: any) => { s.allOf = [{ not: {} }]; },
    (s: any) => { s.required = ['reply_to']; },
    (s: any) => { s.properties.attachments.maxItems = 0; },
    (s: any) => { s.properties.attachments.items.required = ['file']; },
    (s: any) => { s.properties.attachments.items.properties.mime_type.const = 'text/plain'; },
  ]) {
    const h = await harness({ setup: h => { h.tools[0].inputSchema = forkSchema(); setup(h.tools[0].inputSchema); } });
    expect(h.calls).toHaveLength(0);
    expect((await journal(h.dir)).records[0].outcome.state).toBe('not-dispatched');
  }
});

test('fix1 F1b: actual single JSON content branded acknowledgement', async () => {
  const h = await harness({ setup: h => { h.tools[0].inputSchema = forkSchema(); h.result = async () => ({ success: true,
    data: [{ type: 'text', text: JSON.stringify({ result: 'success', id: 'realm:42', ids: ['realm:42', 'realm:43'] }) }],
  }); } });
  const j = await journal(h.dir);
  const old = j.records[0];
  expect(old.outcome).toEqual({ state: 'sent', messageIds: ['realm:42', 'realm:43'] });
});

test('a connector failure after timeout is a new observation, not a replay of the timed-out send', async () => {
  const h = await harness({ sendTimeoutMs: 25 });
  let release!: () => void, emitted!: () => void;
  const late = new Promise<void>(resolve => { release = resolve; });
  const echoObserved = new Promise<void>(resolve => { emitted = resolve; });
  let attempts = 0;
  h.state.result = async () => {
    if (++attempts === 1) {
      await late;
      h.alert('mcpl-down', 'late failure of our own timed-out send', 810, { agentName: 'chat-ops' });
      emitted();
    }
    return { success: false };
  };
  h.alert('original-timeout', 'original independent incident', 800); await h.settle();
  release();
  await echoObserved; await h.settle();
  expect(h.calls).toHaveLength(3); // startup, original, late echo
  let j = await journal(h.dir);
  expect(observed(j, 800).outcome.state).toBe('uncertain');
  expect(observed(j, 810)).toMatchObject({ kind: 'mcpl-down', outcome: { state: 'uncertain' } });
  expect(delivered(h.calls, observed(j, 810))).toBe(true);
  h.state.result = async () => ({ success: true, structured: { result: 'success', id: h.calls.length } });
  h.emit({ type: 'mcpl:server-reconnected', serverId: 'chat-ops', timestamp: 811 }); await h.settle();
  h.alert('new-independent', 'new independent incident after recovery', 812); await h.settle();
  j = await journal(h.dir);
  expect(observed(j, 812).outcome.state).toBe('sent');
  expect(observed(j, 800).outcome.state).toBe('uncertain');
});

test('review5 1: independent connector lifecycle events from a resource created during delivery can publish', async () => {
  const h = await harness();
  let outage!: () => void, reconnect!: () => void;
  const outageSignal = new Promise<void>(resolve => { outage = resolve; });
  const reconnectSignal = new Promise<void>(resolve => { reconnect = resolve; });
  let observedOutage!: Promise<void>, observedReconnect!: Promise<void>;
  h.state.result = async () => {
    if (h.calls.length === 2) {
      // Both callbacks are created inside the call. The connector resource
      // outlives the send; its later independent events are not send failures.
      observedOutage = outageSignal.then(() => {
        h.alert('mcpl-down', 'later independent bound server outage', 901, { agentName: 'chat-ops' });
      });
      observedReconnect = reconnectSignal.then(() => {
        h.emit({ type: 'mcpl:server-reconnected', serverId: 'chat-ops', timestamp: 902 });
      });
    }
    return { success: true, structured: { result: 'success', id: h.calls.length } };
  };
  h.alert('hard-down', 'unrelated provider outage', 900); await h.settle();
  outage();
  await observedOutage; await h.settle();
  reconnect();
  await observedReconnect; await h.settle();
  const j = await journal(h.dir);
  const incident = observed(j, 901), recovery = observed(j, 902);
  expect(incident).toMatchObject({ phase: 'incident', kind: 'mcpl-down', outcome: { state: 'sent' } });
  expect(recovery).toMatchObject({ phase: 'recovery-observed', incidentId: incident.incidentId, outcome: { state: 'sent' } });
  expect(delivered(h.calls, incident)).toBe(true);
  expect(delivered(h.calls, recovery)).toBe(true);
});

for (const first of ['status', 'incident'] as const) {
  test(`fix2 N1: slow successful ${first} send queues an independent burst`, async () => {
    const h = await harness({ sendTimeoutMs: HELD_SEND_TIMEOUT_MS, setup: h => {
      if (first === 'status') h.result = async () => ({ success: false });
    } });
    let entered!: () => void, release!: () => void;
    const inFlight = new Promise<void>(resolve => { entered = resolve; });
    const gate = new Promise<void>(resolve => { release = resolve; });
    let attempts = 0;
    h.state.result = async () => {
      const messageId = h.calls.length;
      if (++attempts === 1) {
        entered();
        await gate;
      }
      return { success: true, structured: { result: 'success', id: messageId } };
    };
    if (first === 'status') {
      h.emit({ type: 'mcpl:server-reconnected', serverId: 'chat-ops', timestamp: 900 });
    } else h.alert('mcpl-down', 'other server unavailable', 900, { agentName: 'other-server' });
    await inFlight;
    // Both source observations arrive while the unrelated send is held open.
    try {
      expect(h.calls).toHaveLength(2);
      h.alert('hard-down', 'independent provider unavailable', 902);
      h.alert('store-held-lost', 'independent held mail lost', 903, { data: { count: 2 } });
      expect(h.module.homeState()?.queued).toBeGreaterThanOrEqual(3);
    } finally { release(); }
    await h.settle();
    const j = await journal(h.dir);
    const external = j.records.filter((r: any) => r.phase === 'incident');
    expect(external.map((r: any) => r.kind)).toEqual(first === 'status'
      ? ['hard-down', 'store-held-lost'] : ['mcpl-down', 'hard-down', 'store-held-lost']);
    for (const r of external) {
      expect(r.outcome.state).toBe('sent');
      expect(h.calls.filter(c => c.id === `notice-home-${r.id}`)).toHaveLength(1);
    }
    // Their derived statuses are delivered, not silently made local-only.
    for (const kind of ['hard-down', 'store-held-lost']) {
      expect(j.records.some((r: any) => r.phase === 'status' && r.outcome.state === 'sent' && r.tracking.activeIncidents.some((a: any) => a.id === j.records.find((x: any) => x.kind === kind && x.phase === 'incident').incidentId))).toBe(true);
    }
    // startup + slow send (+ incident's status) + two incidents and statuses
    expect(h.calls).toHaveLength(first === 'status' ? 6 : 7);
    expect(h.module.homeState()).toMatchObject({ disabled: null, queued: 0 });
    expect(h.forbidden).toEqual([]);
  });
}

test('fix2 N2: fresh identical observation after server recovery sends once; no old/uncertain replay', async () => {
  const h = await harness();
  h.state.result = async () => ({ success: false });
  h.alert('refusal-offpath', 'unknown remote outcome', 910, { agentName: 'host' }); await h.settle();
  const uncertain = (await journal(h.dir)).records.find((r: any) => r.kind === 'refusal-offpath');
  expect(uncertain.outcome.state).toBe('uncertain');
  h.state.result = async () => ({ success: true, structured: { result: 'success', id: h.calls.length } });
  h.state.servers[0].connected = false;
  h.alert('hard-down', 'same provider diagnostic', 911, { traceId: 'first-source' }); await h.settle();
  const original = (await journal(h.dir)).records.find((r: any) => r.kind === 'hard-down');
  expect(original.outcome).toEqual({ state: 'not-dispatched', detail: 'bound-server-unavailable' });
  h.state.servers[0].connected = true;
  h.emit({ type: 'mcpl:server-reconnected', serverId: 'chat-ops', timestamp: 912 }); await h.settle();
  const before = h.calls.length; // New, previously undelivered status may publish on recovery.
  // Neither recovery nor replay of the exact retained source retries a record.
  h.alert('hard-down', 'same provider diagnostic', 911, { traceId: 'first-source' }); await h.settle();
  h.alert('refusal-offpath', 'unknown remote outcome', 910, { agentName: 'host' }); await h.settle();
  h.alert('refusal-offpath', 'unknown remote outcome', 913, { agentName: 'host' }); await h.settle();
  expect(h.calls).toHaveLength(before);
  expect((await journal(h.dir)).records.find((r: any) => r.id === uncertain.id)).toMatchObject({ count: 2, outcome: uncertain.outcome });
  h.alert('hard-down', 'same provider diagnostic', 914, { traceId: 'fresh-source' }); await h.settle();
  let j = await journal(h.dir);
  const incidents = j.records.filter((r: any) => r.kind === 'hard-down');
  expect(incidents).toHaveLength(2);
  expect(incidents[0]).toEqual(original); // first source/outcome/evidence untouched
  const fresh = incidents[1];
  expect(fresh).toMatchObject({ incidentId: original.incidentId, count: 1,
    source: { timestamp: 914 }, outcome: { state: 'sent' } });
  expect(fresh.id).not.toBe(original.id);
  expect(h.calls).toHaveLength(before + 1);
  expect(h.calls.filter(c => c.id === `notice-home-${fresh.id}`)).toHaveLength(1);
  // Delivered-anchor coalescing stays unchanged; exact first source still dedups.
  h.alert('hard-down', 'same provider diagnostic', 915, { traceId: 'next-source' }); await h.settle();
  h.alert('hard-down', 'same provider diagnostic', 911, { traceId: 'first-source' }); await h.settle();
  expect(h.calls).toHaveLength(before + 1);
  expect((await journal(h.dir)).records.find((r: any) => r.id === fresh.id)).toMatchObject({ count: 2, lastSource: { timestamp: 915 } });
  h.trace('inference:turn_ended'); await h.settle();
  j = await journal(h.dir);
  const clear = j.records.find((r: any) => r.kind === 'hard-down' && r.phase === 'recovery-observed');
  expect(clear).toMatchObject({ incidentId: original.incidentId, phase: 'recovery-observed',
    source: { type: 'inference:turn_ended' }, outcome: { state: 'sent' } });
  expect(h.calls.filter(c => c.id === `notice-home-${clear.id}`)).toHaveLength(1);
  // No turn closes the host off-path refusal (R6-1).
  expect(j.active.map((a: any) => [a.kind, a.id])).toEqual([['refusal-offpath', uncertain.incidentId]]);
  expect(j.records.find((r: any) => r.id === original.id)).toEqual(original);
  expect(j.records.find((r: any) => r.id === uncertain.id).outcome).toEqual(uncertain.outcome);
  expect(h.calls.some(c => c.id === `notice-home-${original.id}`)).toBe(false);
  expect(h.calls.filter(c => c.id === `notice-home-${uncertain.id}`)).toHaveLength(1);
  expect(h.forbidden).toEqual([]);
});

// First-review regressions use NoticesModule lifecycle and subscribed traces,
// not NoticeHome's private implementation.
test('R2: a status suppressed by failed incident delivery does not become the sent baseline', async () => {
  const h = await harness();
  h.state.servers[0].connected = false;
  h.alert('future', 'offline', 9001); await h.settle();
  const before = await journal(h.dir);
  const pending = before.records.at(-1);
  expect(pending.phase).toBe('status');
  expect(pending.outcome.state).toBe('not-dispatched');
  for (let i = 0; i < 3; i++) {
    h.state.status = 'running';
    h.trace('inference:started'); await h.settle();
    h.trace('inference:turn_ended'); await h.settle();
  }
  expect((await journal(h.dir)).records).toEqual(before.records);
  h.state.servers[0].connected = true;
  h.emit({ type: 'mcpl:server-reconnected', serverId: 'chat-ops', timestamp: 9002 }); await h.settle();
  const after = await journal(h.dir);
  expect(after.records.at(-1)).toMatchObject({ phase: 'status', tracking: pending.tracking, outcome: { state: 'sent' } });
  expect(h.calls).toHaveLength(2);
  expect(after.records.find((r: any) => r.id === pending.id).outcome.state).toBe('not-dispatched');
  h.emit({ type: 'mcpl:server-reconnected', serverId: 'chat-ops', timestamp: 9003 }); await h.settle();
  expect(h.calls).toHaveLength(2); // A delivered identical state DOES dedup.
});

test('review5 3: a fresh repeat that first delivers an incident also publishes its status', async () => {
  const h = await harness();
  const tool = h.state.tools.pop();
  h.alert('hard-down', 'refused by preflight', 9010); await h.settle();
  const before = await journal(h.dir);
  const original = observed(before, 9010);
  expect(original.outcome.state).toBe('not-dispatched');
  expect(h.calls).toHaveLength(1); // Only the empty startup status.

  h.state.tools.push(tool); // Schema restored without a lifecycle trace.
  h.alert('hard-down', 'refused by preflight', 9010); await h.settle();
  expect(h.calls).toHaveLength(1); // An exact replay does not dispatch.
  h.alert('hard-down', 'fresh repeat', 9011); await h.settle();
  const after = await journal(h.dir);
  const fresh = observed(after, 9011);
  expect(fresh).toMatchObject({ incidentId: original.incidentId, outcome: { state: 'sent' } });
  const status = after.records.at(-1);
  expect(status).toMatchObject({ phase: 'status', source: { timestamp: 9011 },
    tracking: { activeIncidents: [{ id: original.incidentId }] }, outcome: { state: 'sent' } });
  expect(h.calls.slice(1).map(call => call.id)).toEqual([fresh, status].map(r => `notice-home-${r.id}`));
  expect(observed(after, 9010)).toEqual(original);

  h.alert('hard-down', 'coalesced repeat', 9012); await h.settle();
  expect(h.calls).toHaveLength(3);
});

test('review6 2: an uncertain status is not the dedup baseline; the corrective status is sent', async () => {
  const h = await harness();
  const acknowledge = h.state.result;
  // Startup status and the incident are acknowledged; the incident's status is lost.
  h.state.result = async (call: ToolCall) => h.calls.length === 3 ? { success: false } : acknowledge(call);
  h.alert('hard-down', 'outage', 9020); await h.settle();
  let j = await journal(h.dir);
  expect(j.records.at(-1)).toMatchObject({ phase: 'status',
    tracking: { activeIncidents: [{ id: observed(j, 9020).incidentId }] }, outcome: { state: 'uncertain' } });
  h.alert('hard-down-clear', 'source clear', 9021); await h.settle();
  j = await journal(h.dir);
  const corrective = j.records.at(-1);
  // Equal to the acknowledged startup view, but Zulip may show the lost one.
  expect(corrective).toMatchObject({ phase: 'status', source: { timestamp: 9021 },
    tracking: { activeIncidents: [] }, outcome: { state: 'sent' } });
  expect(h.calls.at(-1)!.id).toBe(`notice-home-${corrective.id}`);
  h.emit({ type: 'mcpl:server-reconnected', serverId: 'chat-ops', timestamp: 9022 }); await h.settle();
  expect(h.calls).toHaveLength(5); // The acknowledged correction is the baseline again.
});

test('R3: more than 64 unresolved identities bound tracking without disabling delivery or claiming recovery', async () => {
  const h = await harness();
  for (let i = 0; i < 70; i++) {
    h.alert(`unknown-${i}`, `incident ${i}`, 10000 + i, { agentName: `child-${i}` });
    await h.settle();
  }
  const j = await journal(h.dir);
  expect(h.module.homeState()?.disabled).toBeNull();
  expect(j.active).toHaveLength(64);
  expect(j.retention.forgottenActive).toBe(6);
  expect(j.records.some((r: any) => r.phase === 'recovery-observed')).toBe(false);
  expect(j.records.at(-1).tracking).toEqual({ activeIncidents: j.active.map((a: any) => ({ id: a.id, kind: a.kind, subject: a.subject })), forgottenActive: 6 });
  h.alert('unknown-69-clear', 'latest source clear', 10100, { agentName: 'child-69' });
  await h.settle();
  expect((await journal(h.dir)).active).toHaveLength(63);
}, 60000);

test('R4: uncertainty rolls through bounded retention, without a lifetime halt', async () => {
  const h = await harness();
  h.state.result = async () => ({ success: true, data: [] }); // malformed acknowledgement
  for (let i = 0; i < 140; i++) { h.alert(`uncertain-${i}`, 'uncertain', 11000 + i); await h.settle(); }
  const j = await journal(h.dir);
  expect(h.module.homeState()?.disabled).toBeNull();
  expect(j.records).toHaveLength(128);
  expect(j.retention.evicted).toBe(153); // Startup + 140 unsent statuses + 140 incidents - 128.
  expect(j.records.filter((r: any) => r.phase === 'incident').every((r: any) => r.outcome.state === 'uncertain')).toBe(true);
  expect(observed(j, 11139).outcome.state).toBe('uncertain');
}, 60000);

test('R5: child turn-end closes only the matching child\'s incidents', async () => {
  const h = await harness();
  h.alert('hard-down', 'child failed', 13000, { agentName: 'child-A' });
  h.alert('hard-down', 'other child failed', 13001, { agentName: 'child-B' });
  h.alert('context-maintenance-failed', 'auxiliary failed', 13002, { agentName: 'child-A' });
  await h.settle();
  h.emit({ type: 'inference:turn_ended', agentName: 'child-A', timestamp: 13003 }); await h.settle();
  const j = await journal(h.dir);
  expect(j.active.map((a: any) => a.key)).toEqual([keyFor('hard-down', 'child-B')]);
  expect(j.records.find((r: any) => r.phase === 'recovery-observed')).toMatchObject({ incidentId: observed(j, 13000).incidentId, kind: 'hard-down', outcome: { state: 'sent' } });
});

test('R7: misspelled server binding reports the invalid ID and configured candidates, not disconnection', async () => {
  const log = spyOn(console, 'error').mockImplementation(() => {});
  try {
    const h = await harness({ config: { ...binding(), serverId: 'chat-opz' }, setup: h => { h.servers[0].id = 'chat-ops'; } });
    expect(h.calls).toHaveLength(0);
    expect((await journal(h.dir)).records[0].outcome.detail).toBe('bound-server-missing-or-ambiguous');
    const text = log.mock.calls.flat().join(' ');
    expect(text).toContain('chat-opz'); expect(text).toContain('chat-ops');
    expect(text).toContain('check home.serverId');
    expect(text).toContain('runtime MCPL overlay');
    expect(text).toContain('startup moves the old journal aside');
  } finally { log.mockRestore(); }
});

test('stop drains accepted work, rejects later traces and settles before returning', async () => {
  const h = await harness({ sendTimeoutMs: HELD_SEND_TIMEOUT_MS });
  let release!: () => void;
  let entered!: () => void;
  const started = new Promise<void>(r => { entered = r; });
  const stalled = new Promise<void>(r => { release = r; });
  h.state.result = async () => { entered(); await stalled; return { success: true, structured: { result: 'success', id: 1 } }; };
  const timers = spyOn(globalThis, 'setTimeout');
  try {
    h.alert('future', 'in flight', 15000); await started;
    const deadline = timers.mock.calls.at(-1)?.[1];
    h.alert('accepted', 'accepted before stop', 15001);
    const stopping = h.module.stop();
    // Straight to the home: stop() also unsubscribes, which alone would hide a
    // missing admission check. A distinct kind cannot coalesce into 15000.
    (h.module as any).home.observe({ type: 'ops:alert', kind: 'quota-spent', agentName: 'worker', message: 'after stop', timestamp: 15002 });
    release(); await stopping;
    expect(deadline).toBe(HELD_SEND_TIMEOUT_MS);
  } finally { release(); timers.mockRestore(); }
  const j = await journal(h.dir);
  expect(observed(j, 15001)).toMatchObject({ outcome: { state: 'sent' } });
  expect(j.records.some((r: any) => r.kind === 'quota-spent')).toBe(false);
  expect(h.calls.some(c => JSON.stringify(c).includes('quota-spent'))).toBe(false);
  expect(h.module.homeState()?.queued).toBe(0);
});


test('review2 3: stop shares one deadline and retains accepted evidence when a queued send stalls', async () => {
  const h = await harness({ sendTimeoutMs: 1000 });
  const before = h.calls.length;
  let entered!: () => void, release!: () => void;
  const started = new Promise<void>(r => { entered = r; });
  const held = new Promise<void>(r => { release = r; });
  const ok = { success: true, structured: { result: 'success', id: 1 } };
  const originalNow = performance.now.bind(performance);
  let elapsed = 0;
  const clock = spyOn(performance, 'now').mockImplementation(() => originalNow() + elapsed);
  const timers = spyOn(globalThis, 'setTimeout');
  let stalledDeadline: number | undefined;
  try {
    h.state.result = async () => {
      if (h.calls.length === before + 1) { entered(); await held; }
      if (h.calls.length === before + 2) {
        stalledDeadline = timers.mock.calls.at(-1)?.[1];
        return new Promise<never>(() => {});
      }
      return ok;
    };
    h.alert('in-flight-clear', 'in flight', 15010); await started;
    const queued = Array.from({ length: 63 }, (_, i) => `queued-${i}`);
    for (const [i, kind] of queued.entries()) h.alert(kind, 'queued', 15011 + i);
    expect(h.module.homeState()?.queued).toBe(64);
    const stopping = h.module.stop();
    h.alert('future', 'after stop', 15100);
    elapsed = 600; // Spend shutdown budget before releasing the first acknowledgement.
    release(); await stopping;

    expect(h.calls).toHaveLength(before + 2);
    expect(stalledDeadline).toBeGreaterThan(0);
    expect(stalledDeadline).toBeLessThanOrEqual(400);
    expect(h.module.homeState()).toMatchObject({ queued: 0, dropped: 0, disabled: null });
    const j = await journal(h.dir);
    const drained = j.records.filter((r: any) => r.phase !== 'status' && r.source.timestamp >= 15010);
    expect(drained.map((r: any) => r.source.timestamp)).toEqual(Array.from({ length: 64 }, (_, i) => 15010 + i));
    expect(drained[0].outcome.state).toBe('sent');
    expect(drained[1].outcome).toMatchObject({ state: 'uncertain', detail: expect.stringContaining('dispatch-timeout') });
    for (const record of drained.slice(2)) {
      expect(record.outcome).toEqual({ state: 'not-dispatched', detail: 'shutdown-budget-exhausted' });
    }
  } finally { release(); timers.mockRestore(); clock.mockRestore(); }
}, 10000);


test('R4-2: shutdown logs distinguish uncertain sends, skipped sends, and a journal failure', async () => {
  const h = await harness({ sendTimeoutMs: HELD_SEND_TIMEOUT_MS });
  let entered!: () => void, release!: () => void;
  const started = new Promise<void>(r => { entered = r; });
  const held = new Promise<void>(r => { release = r; });
  h.state.result = async () => {
    entered();
    await held;
    return { success: true, data: [] }; // Unknown acknowledgement.
  };
  const log = spyOn(console, 'error').mockImplementation(() => {});
  const now = performance.now.bind(performance);
  const clock = spyOn(performance, 'now');
  try {
    h.alert('hard-down', 'in flight'); await started;
    h.alert('quota-spent', 'queued before stop');
    const stopping = h.module.stop();
    clock.mockImplementation(() => now() + HELD_SEND_TIMEOUT_MS + 1);
    // Block the skipped record's save, but not the in-flight record's save.
    const home = (h.module as any).home as { save(): Promise<void> };
    const save = home.save.bind(home);
    const writes = spyOn(home, 'save')
      .mockImplementationOnce(save)
      .mockRejectedValueOnce(new Error('injected journal failure'));
    try {
      release(); await stopping;
      const lines = log.mock.calls.map(([line]) => String(line));
      expect(lines.find(line => line.includes(': uncertain;'))).toContain('they may complete or be lost');
      expect(lines.find(line => line.includes(': not-dispatched; detail=shutdown-budget-exhausted;')))
        .toEndWith('failed-setup cleanup has a teardown deadline.');
      expect(lines.find(line => line.includes('injected journal failure')))
        .toEndWith('No fallback/replay. Framework teardown continues.');
    } finally { writes.mockRestore(); }
  } finally { release(); clock.mockRestore(); log.mockRestore(); }
});

test('unidentified fresh alerts at the same wall-clock millisecond are not mistaken for retained replay', async () => {
  const h = await harness();
  h.state.servers[0].connected = false;
  h.alert('future', 'no source identity', 18000, { timestamp: undefined }); await h.settle();
  h.state.servers[0].connected = true;
  h.alert('future', 'no source identity', 18000, { timestamp: undefined }); await h.settle();
  const incidents = (await journal(h.dir)).records.filter((r: any) => r.phase === 'incident');
  expect(incidents).toHaveLength(2);
  expect(delivered(h.calls, incidents[1])).toBe(true);
});

// R1 (maintainer review at d87844c) regressions.

/** A stdio MCP server with Zulip's send_message. Each call writes a marker and
 * answers after a delay, as the upstream connector does with one JSON text block. */
const SLOW_ZULIP = `
import { createInterface } from 'node:readline';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
const [marks, delay] = [process.argv[2], Number(process.argv[3])];
const schema = ${JSON.stringify(schema())};
const send = (m) => process.stdout.write(JSON.stringify(m) + '\\n');
let calls = 0;
createInterface({ input: process.stdin }).on('line', (line) => {
  let msg; try { msg = JSON.parse(line); } catch { return; }
  if (msg.id === undefined || msg.method === undefined) return;
  if (msg.method === 'initialize') {
    send({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: msg.params?.protocolVersion ?? '2024-11-05',
      capabilities: { tools: {} }, serverInfo: { name: 'slow-zulip', version: '0.0.0' } } });
  } else if (msg.method === 'tools/list') {
    send({ jsonrpc: '2.0', id: msg.id, result: { tools: [{ name: 'send_message', description: 'fake', inputSchema: schema }] } });
  } else if (msg.method === 'tools/call') {
    const id = ++calls;
    writeFileSync(join(marks, 'call-' + id), '');
    setTimeout(() => send({ jsonrpc: '2.0', id: msg.id, result: { content: [{ type: 'text',
      text: JSON.stringify({ result: 'success', id }) }] } }), delay);
  } else {
    send({ jsonrpc: '2.0', id: msg.id, result: {} });
  }
});
`;

test('R1-1: a real framework stop through the host path delivers the in-flight and the queued send', async () => {
  const dir = await scratch();
  const server = join(dir, 'slow-zulip.mjs');
  await writeFile(server, SLOW_ZULIP);
  const config = binding();
  const module = new NoticesModule({ agentName: 'worker', home: config,
    homeRuntime: { directory: join(dir, 'delivery'), instanceId: 'real-stop' } });
  const framework = await AgentFramework.create({ storePath: join(dir, 'store'),
    membrane: new Membrane(new MockAdapter({ responseGenerator: () => { throw new Error('model callback forbidden'); } })),
    agents: [{ name: 'worker', model: 'mock', systemPrompt: 'synthetic only', maxTokens: 64, allowedTools: [] }],
    modules: [module],
    mcplServers: [{ id: config.serverId, command: process.execPath, args: [server, dir, '300'] }],
  });
  let stopped = false;
  try {
    let inject: ((event: TraceEvent) => void) | undefined;
    const subscribe = framework.onTrace.bind(framework);
    framework.onTrace = (listener, options) => { inject = listener; return subscribe(listener, options); };
    module.setKnownServers([config.serverId]);
    module.setFramework(framework);
    await module.homeSettled();
    expect((await journal(join(dir, 'delivery'))).records[0].outcome.state).toBe('sent');
    inject!({ type: 'ops:alert', kind: 'hard-down', agentName: 'worker', message: 'in flight', timestamp: 21000 } as never);
    const inFlight = Date.now() + 5000;
    while (!(await readdir(dir)).includes('call-2')) {
      if (Date.now() > inFlight) throw new Error('the first send never reached the server');
      await new Promise(r => setTimeout(r, 10));
    }
    inject!({ type: 'ops:alert', kind: 'quota-spent', agentName: 'worker', message: 'queued', timestamp: 21001 } as never);
    expect(module.homeState()?.queued).toBe(2);
    stopped = true;
    await stopForSessionSwitch(framework, 'next-session', () => {});
    const j = await journal(join(dir, 'delivery'));
    expect(observed(j, 21000)).toMatchObject({ kind: 'hard-down', outcome: { state: 'sent' } });
    expect(observed(j, 21001)).toMatchObject({ kind: 'quota-spent', outcome: { state: 'sent' } });
    expect(j.records.every((r: any) => r.outcome.state === 'sent')).toBe(true);
  } finally { if (!stopped) await framework.stop().catch(() => {}); }
}, 20000);

test('R2-2: a stalled notice drain cannot hold up framework stop', async () => {
  const notices = new NoticesModule({});
  let release!: () => void;
  const stalled = new Promise<void>(resolve => { release = resolve; });
  const drain = spyOn(notices, 'drainHome').mockReturnValue(stalled);
  const log = spyOn(console, 'error').mockImplementation(() => {});
  let stopped = false;
  const began = performance.now();
  const stopping = stopForSessionSwitch({
    getModule: name => name === 'notices' ? notices : undefined,
    stop: async () => { stopped = true; },
  }, 'next-session');
  let guard: ReturnType<typeof setTimeout> | undefined;
  try {
    expect(await Promise.race([
      stopping.then(() => stopped),
      new Promise<boolean>(resolve => { guard = setTimeout(() => resolve(false), 9000); }),
    ])).toBe(true);
    expect(performance.now() - began).toBeGreaterThanOrEqual(5000);
    expect(drain).toHaveBeenCalledTimes(1);
    expect(log).toHaveBeenCalledWith(expect.stringContaining(
      'drain before stop timed out after 6000 ms; framework teardown proceeds. ' +
      'A pending write or send is not cancelled by the timeout and may complete or be lost.',
    ));
  } finally {
    clearTimeout(guard);
    release();
    try { await stopping; } finally { log.mockRestore(); }
  }
}, 12000);

test('R1-1: draining twice only waits; the second call admits nothing', async () => {
  const h = await harness();
  await h.module.drainHome();
  h.alert('hard-down', 'after drain', 21100);
  await h.module.drainHome(); await h.module.stop();
  expect((await journal(h.dir)).records.some((r: any) => r.source.timestamp === 21100)).toBe(false);
  expect(h.calls).toHaveLength(1);
});

test('R1-2: posts name operator-owned subjects, label any other, and status lists each kind', async () => {
  const h = await harness({ knownServers: ['chat-ops'] });
  h.alert('hard-down', 'main agent', 22000);
  h.alert('mcpl-down', 'server', 22001, { agentName: 'chat-ops' });
  h.alert('provider-wait', 'framework', 22002, { agentName: 'framework' });
  h.alert('hard-down', 'model-chosen child', 22003, { agentName: 'Secret Child Name' });
  await h.settle();
  const j = await journal(h.dir);
  const childLabel = `unlisted-${keyFor('hard-down', 'Secret Child Name').slice(0, 12)}`;
  const posts = h.calls.map(c => (c.input as any).content as string);
  const incident = (t: number) => posts.find(p => p.includes(observed(j, t).id))!;
  expect(incident(22000)).toContain('incident: hard-down; subject=worker');
  expect(incident(22001)).toContain('incident: mcpl-down; subject=chat-ops');
  expect(incident(22002)).toContain('incident: provider-wait; subject=framework');
  expect(incident(22003)).toContain(`incident: hard-down; subject=${childLabel}`);
  expect(j.active.map((a: any) => a.subject)).toEqual(['worker', 'chat-ops', 'framework', childLabel]);
  const status = posts.at(-1)!;
  for (const [t, kind, subject] of [[22000, 'hard-down', 'worker'], [22001, 'mcpl-down', 'chat-ops'],
    [22002, 'provider-wait', 'framework'], [22003, 'hard-down', childLabel]] as const) {
    expect(status).toContain(`${observed(j, t).incidentId} ${kind} subject=${subject}`);
  }
  const sinks = [await readFile(join(h.dir, 'journal.json'), 'utf8'), ...h.calls.map(c => JSON.stringify(c)),
    ...h.calls.map(c => Buffer.from((c.input as any).attachments[0].data, 'base64').toString())];
  expect(sinks.some(s => s.includes('Secret Child Name'))).toBe(false);
});

test('R1-3: an ended agent\'s incidents close, without a recovery claim or touching others', async () => {
  const h = await harness();
  h.alert('hard-down', 'child failed', 23000, { agentName: 'child-A' });
  h.alert('refusal-offpath', 'child refused', 23001, { agentName: 'child-A' });
  h.alert('hard-down', 'other child failed', 23002, { agentName: 'child-B' });
  h.alert('mcpl-down', 'a server sharing the name', 23003, { agentName: 'child-A' });
  await h.settle();
  const posted = h.calls.length;
  h.emit({ type: 'dendrite:agent-ended', agentName: 'child-A', kind: 'subagent', reason: 'stopped', timestamp: 23004 });
  await h.settle();
  const j = await journal(h.dir);
  expect(j.active.map((a: any) => [a.kind, a.key])).toEqual([['hard-down', keyFor('hard-down', 'child-B')], ['mcpl-down', keyFor('mcpl-down', 'child-A')]]);
  const ended = j.records.filter((r: any) => r.phase === 'subject-ended');
  expect(ended.map((r: any) => [r.kind, r.incidentId, r.outcome.state])).toEqual([
    ['hard-down', observed(j, 23000).incidentId, 'sent'], ['refusal-offpath', observed(j, 23001).incidentId, 'sent']]);
  expect(j.records.some((r: any) => r.phase === 'recovery-observed')).toBe(false);
  const later = h.calls.slice(posted).map(c => (c.input as any).content as string);
  expect(later).toHaveLength(3);
  expect(later.at(-1)).not.toContain(observed(j, 23000).incidentId);
  expect(later.at(-1)).toContain(observed(j, 23002).incidentId);
});

test('R1-4: receipt attachment URLs must be on the declared realm', async () => {
  const receipt = (attachments: unknown) => async () => ({ success: true, data: [{ type: 'text',
    text: JSON.stringify({ result: 'success', id: 42, attachments }) }] });
  const log = spyOn(console, 'error').mockImplementation(() => {});
  try {
    const same = await harness({ setup: h => { h.result = receipt([{ name: 'r.json', path: '/user_uploads/1/r.json', url: 'https://example.invalid/user_uploads/1/r.json' }]); } });
    expect((await journal(same.dir)).records[0].outcome).toEqual({ state: 'sent', messageIds: [42] });
    for (const attachments of [
      [{ name: 'r.json', path: '/user_uploads/1/r.json', url: 'https://other.invalid/user_uploads/1/r.json' }],
      [{ url: 'https://example.invalid/user_uploads/1/a' }, { url: 'https://example.invalid.other.invalid/user_uploads/1/b' }],
      [{ name: 'r.json', path: '/user_uploads/1/r.json' }], 'https://example.invalid/', [null],
    ]) {
      const h = await harness({ setup: h => { h.result = receipt(attachments); } });
      expect((await journal(h.dir)).records[0].outcome).toEqual({ state: 'uncertain', detail: 'receipt-attachment-outside-declared-realm' });
    }
    expect(log.mock.calls.flat().join(' ')).toContain('not on declaredRealm https://example.invalid');
  } finally { log.mockRestore(); }
});

test('R1-5: an agent named framework does not close the framework-wide maintenance failure', async () => {
  const h = await harness({ agentName: 'framework' });
  h.alert('context-maintenance-failed', 'pass failed', 25000, { agentName: 'framework', data: { scope: 'pass' } });
  h.alert('context-maintenance-failed', 'agent maintenance failed', 25001, { agentName: 'framework', data: { scope: 'agent' } });
  await h.settle();
  h.emit({ type: 'inference:completed', agentName: 'framework', timestamp: 25002 });
  h.emit({ type: 'inference:turn_ended', agentName: 'framework', timestamp: 25003 });
  h.emit({ type: 'dendrite:agent-ended', agentName: 'framework', kind: 'subagent', timestamp: 25004 });
  await h.settle();
  const j = await journal(h.dir);
  expect(j.active.map((a: any) => a.id)).toEqual([observed(j, 25000).incidentId]);
  expect(j.active[0]).toMatchObject({ kind: 'context-maintenance-failed', subject: 'framework' });
  expect(j.records.filter((r: any) => r.phase === 'recovery-observed').map((r: any) => r.incidentId))
    .toEqual([observed(j, 25001).incidentId]);
});

test('R1-5: a child named framework ends only its own incidents', async () => {
  const h = await harness();
  const subject = { agentName: 'framework' };
  h.alert('context-maintenance-failed', 'pass failed', 25100, { ...subject, data: { scope: 'pass' } });
  h.alert('recovery-sync', 'sync failed', 25101, subject);
  h.alert('deferred-import', 'import failed', 25102, subject);
  h.alert('provider-wait', 'recorded waits unreadable', 25103, { ...subject, data: { model: '*', until: null } });
  h.alert('provider-wait', 'child provider wait', 25104, { ...subject, data: { model: 'child-model', until: null } });
  h.alert('hard-down', 'child failed', 25105, subject);
  await h.settle();

  h.emit({ type: 'dendrite:agent-ended', ...subject, kind: 'subagent', timestamp: 25106 });
  await h.settle();

  const j = await journal(h.dir);
  const frameworkIds = [25100, 25101, 25102, 25103].map(at => observed(j, at).incidentId);
  expect(j.active.map((a: any) => a.id)).toEqual(frameworkIds);
  expect(j.records.filter((r: any) => r.phase === 'subject-ended').map((r: any) => [r.incidentId, r.outcome.state]))
    .toEqual([25104, 25105].map(at => [observed(j, at).incidentId, 'sent']));
  expect(j.records.at(-1).tracking.activeIncidents.map((a: any) => a.id)).toEqual(frameworkIds);
});

test('an account refusal is posted under its own kind, not as an unknown one, and closes on its clear (#768)', async () => {
  const h = await harness();
  h.alert('account-refused', 'anthropic refuses the account: its API usage limit is reached; access returns 2026-12-09T00:00:00.000Z', 3400); await h.settle();
  let j = await journal(h.dir);
  const refused = observed(j, 3400);
  expect(refused).toMatchObject({ phase: 'incident', kind: 'account-refused' });
  expect(j.records.some((r: any) => r.kind === 'unknown-alert-kind')).toBe(false);
  expect(JSON.stringify(h.calls)).toContain('incident: account-refused');
  expect(JSON.stringify(h.calls)).not.toContain('unknown-alert-kind');
  h.alert('account-refused-clear', 'can respond again', 3401); await h.settle();
  j = await journal(h.dir);
  expect(j.active.some((a: any) => a.id === refused.incidentId)).toBe(false);
});

test('every kind the notices module tiers is one the home posts under its own name', () => {
  for (const kind of Object.keys(DEFAULT_TIERS)) expect(ALERT_KINDS).toContain(kind);
});
