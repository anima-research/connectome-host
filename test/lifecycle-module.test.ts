import { describe, expect, test } from 'bun:test';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { ModuleContext, ToolCall } from '@animalabs/agent-framework';
import { LifecycleModule } from '../src/modules/lifecycle-module.js';
import {
  SELF_RESTART_FILE,
  SELF_RESTART_LAST_FILE,
  SelfRestartState,
  type SelfRestartRequest,
} from '../src/self-restart.js';

const T0 = new Date('2026-10-20T12:00:00.000Z');

function setup(opts: { headless?: boolean; cooldownMinutes?: number; now?: () => Date; monotonic?: () => number; state?: SelfRestartState; dataDir?: string } = {}) {
  const dataDir = opts.dataDir ?? mkdtempSync(join(tmpdir(), 'self-restart-'));
  const state = opts.state ?? new SelfRestartState('boot-a');
  if (opts.headless !== false) state.attachHeadless();
  const module = new LifecycleModule({
    dataDir,
    timeZone: 'UTC',
    state,
    now: opts.now ?? (() => T0),
    ...(opts.monotonic ? { monotonic: opts.monotonic } : {}),
    hostVersion: '9.9.9',
    ...(opts.cooldownMinutes !== undefined ? { cooldownMinutes: opts.cooldownMinutes } : {}),
  });
  const added: Array<{ participant: string; text: string }> = [];
  const ctx = {
    addMessage: (participant: string, content: Array<{ type: string; text?: string }>) => {
      added.push({ participant, text: content.map((c) => c.text ?? '').join('') });
      return 'msg-1';
    },
  } as unknown as ModuleContext;
  return { dataDir, state, module, ctx, added };
}

const call = (input: Record<string, unknown>, callerAgentName: string | null = 'main'): ToolCall =>
  ({ id: 'c1', name: 'restart', input, ...(callerAgentName === null ? {} : { callerAgentName }) } as ToolCall);
const marker = (dataDir: string) => JSON.parse(readFileSync(join(dataDir, SELF_RESTART_FILE), 'utf-8')) as SelfRestartRequest;

describe('LifecycleModule', () => {
  test('offers one tool, lifecycle--restart, whose schema requires nothing, so a cancel needs no reason', () => {
    // The framework refuses a call missing a required argument before the
    // module runs, so a required reason would refuse { cancel: true }.
    const { module } = setup();
    expect(module.name).toBe('lifecycle');
    const tools = module.getTools();
    expect(tools.map((t) => t.name)).toEqual(['restart']);
    expect((tools[0].inputSchema as { required?: string[] }).required).toBeUndefined();
  });

  test('refuses outside headless mode and arms nothing', async () => {
    const { module, dataDir, state } = setup({ headless: false });
    const result = await module.handleToolCall(call({ reason: 'pick up the new recipe' }));
    expect(result.success).toBe(false);
    expect(result.error).toContain('not running in headless mode');
    expect(state.isArmed()).toBe(false);
    expect(existsSync(join(dataDir, SELF_RESTART_FILE))).toBe(false);
  });

  test('requires a reason', async () => {
    const { module, state } = setup();
    for (const input of [{}, { reason: '' }, { reason: '   ' }, { reason: 42 }]) {
      const result = await module.handleToolCall(call(input));
      expect(result.success).toBe(false);
      expect(result.error).toContain('`reason` is required');
    }
    expect(state.isArmed()).toBe(false);
  });

  test('arms: writes the request, and the receipt says when and how it happens', async () => {
    const { module, dataDir, state } = setup();
    const result = await module.handleToolCall(call({ reason: '  pick up the new recipe ' }));
    expect(result.success).toBe(true);
    expect(String(result.data)).toContain('once this turn ends and nothing is in flight');
    expect(String(result.data)).toContain('exits with code 75');
    expect(String(result.data)).toContain('if nothing does, it stays down');
    expect(state.isArmed()).toBe(true);
    const m = marker(dataDir);
    expect(m).toMatchObject({ requestedAt: T0.toISOString(), reason: 'pick up the new recipe', requestedBy: 'main', pid: process.pid, bootId: 'boot-a', hostVersion: '9.9.9' });
    expect(m.exitedAt).toBeUndefined();
  });

  test('a second request while one is pending reports the pending one, naming who asked', async () => {
    const { module, dataDir } = setup();
    await module.handleToolCall(call({ reason: 'first' }));
    const again = await module.handleToolCall(call({ reason: 'second' }));
    expect(again.success).toBe(true);
    expect(String(again.data)).toContain('already pending, asked for by you');
    expect(String(again.data)).toContain('first');
    const other = await module.handleToolCall(call({ reason: 'third' }, 'helper'));
    expect(String(other.data)).toContain('asked for by main');
    expect(marker(dataDir).reason).toBe('first');
  });

  test('cancel disarms and removes the request; cancelling nothing says so', async () => {
    const { module, dataDir, state } = setup();
    const none = await module.handleToolCall(call({ cancel: true }));
    expect(none.success).toBe(true);
    expect(String(none.data)).toContain('nothing to cancel');
    await module.handleToolCall(call({ reason: 'pick up the new recipe' }));
    const cancelled = await module.handleToolCall(call({ cancel: true }));
    expect(cancelled.success).toBe(true);
    expect(String(cancelled.data)).toContain('Cancelled the restart you asked for');
    expect(state.isArmed()).toBe(false);
    expect(existsSync(join(dataDir, SELF_RESTART_FILE))).toBe(false);

    await module.handleToolCall(call({ reason: 'again' }));
    const byOther = await module.handleToolCall(call({ cancel: true }, 'helper'));
    expect(String(byOther.data)).toContain('Cancelled the restart main asked for');

    await module.handleToolCall(call({ reason: 'once more' }));
    unlinkSync(join(dataDir, SELF_RESTART_FILE));
    const gone = await module.handleToolCall(call({ cancel: true }));
    expect(gone.success).toBe(true);
    expect(state.isArmed()).toBe(false);
  });

  test('a call that names no agent is recorded without one, and the texts say "an agent"', async () => {
    const before = setup({ state: new SelfRestartState('boot-a') });
    await before.module.handleToolCall(call({ reason: 'no name' }, null));
    expect(marker(before.dataDir).requestedBy).toBeUndefined();
    const pending = await before.module.handleToolCall(call({ reason: 'again' }));
    expect(String(pending.data)).toContain('asked for by an agent');
    before.state.recordExit('self-restart', 75, new Date('2026-10-20T12:00:20.000Z'));
    const after = setup({ dataDir: before.dataDir, state: new SelfRestartState('boot-b') });
    await after.module.start(after.ctx);
    expect(after.added[0].text).toContain('[self-restart] An agent asked for a host restart');
  });

  test('a cancel whose request file cannot be removed leaves the restart armed and says so', async () => {
    const { module, dataDir, state } = setup();
    await module.handleToolCall(call({ reason: 'pick up the new recipe' }));
    // A directory where the request was: unlink refuses it.
    unlinkSync(join(dataDir, SELF_RESTART_FILE));
    mkdirSync(join(dataDir, SELF_RESTART_FILE));
    const result = await module.handleToolCall(call({ cancel: true }));
    expect(result.success).toBe(false);
    expect(result.error).toContain('still armed');
    expect(state.isArmed()).toBe(true);
  });

  test('cooldown: refuses within it, counted from the last restart\'s return, and allows after', async () => {
    const dataDir = mkdtempSync(join(tmpdir(), 'self-restart-'));
    writeFileSync(join(dataDir, SELF_RESTART_LAST_FILE), JSON.stringify({
      requestedAt: '2026-10-20T11:49:00.000Z', reason: 'earlier', pid: 1, bootId: 'old',
      exitedAt: '2026-10-20T11:49:30.000Z', backAt: '2026-10-20T11:55:00.000Z', cleanExit: true,
    }));
    const early = setup({ dataDir, cooldownMinutes: 10 });
    const refused = await early.module.handleToolCall(call({ reason: 'again' }));
    expect(refused.success).toBe(false);
    expect(refused.error).toContain("the host's last self-restart came back");
    expect(refused.error).toContain('at least 10 minutes apart');
    expect(refused.error).toContain('2026-10-20T12:05:00');
    expect(early.state.isArmed()).toBe(false);

    const later = setup({ dataDir, cooldownMinutes: 10, now: () => new Date('2026-10-20T12:05:00.000Z') });
    expect((await later.module.handleToolCall(call({ reason: 'again' }))).success).toBe(true);

    const noCooldown = setup({ dataDir: mkdtempSync(join(tmpdir(), 'self-restart-')), cooldownMinutes: 0 });
    writeFileSync(join(noCooldown.dataDir, SELF_RESTART_LAST_FILE), JSON.stringify({ backAt: T0.toISOString() }));
    expect((await noCooldown.module.handleToolCall(call({ reason: 'again' }))).success).toBe(true);
  });

  test('after a clean restart: one context line, and the request moves to self-restart.last.json', async () => {
    const before = setup({ state: new SelfRestartState('boot-a') });
    await before.module.handleToolCall(call({ reason: 'pick up the new recipe' }));
    before.state.recordExit('self-restart', 75, new Date('2026-10-20T12:00:20.000Z'));

    const after = setup({ dataDir: before.dataDir, state: new SelfRestartState('boot-b'), now: () => new Date('2026-10-20T12:00:45.000Z') });
    await after.module.start(after.ctx);
    expect(after.added).toHaveLength(1);
    expect(after.added[0].participant).toBe('user');
    expect(after.added[0].text).toContain('[self-restart] main asked for a host restart at 2026-10-20T12:00:00');
    expect(after.added[0].text).toContain('pick up the new recipe');
    expect(after.added[0].text).toContain('the host stopped at 2026-10-20T12:00:20');
    expect(after.added[0].text).toContain('back at 2026-10-20T12:00:45');
    expect(existsSync(join(before.dataDir, SELF_RESTART_FILE))).toBe(false);
    const last = JSON.parse(readFileSync(join(before.dataDir, SELF_RESTART_LAST_FILE), 'utf-8'));
    expect(last).toMatchObject({ reason: 'pick up the new recipe', exitCode: 75, exitReason: 'self-restart', backAt: '2026-10-20T12:00:45.000Z', cleanExit: true });

    await after.module.start(after.ctx);
    expect(after.added).toHaveLength(1);
  });

  test('a request whose exit was never recorded says so; another shutdown first is named', async () => {
    const crashed = setup({ state: new SelfRestartState('boot-a') });
    await crashed.module.handleToolCall(call({ reason: 'wedged' }));
    const next = setup({ dataDir: crashed.dataDir, state: new SelfRestartState('boot-b') });
    await next.module.start(next.ctx);
    expect(next.added[0].text).toContain("exit wasn't recorded");
    expect(JSON.parse(readFileSync(join(crashed.dataDir, SELF_RESTART_LAST_FILE), 'utf-8')).cleanExit).toBe(false);

    const sigterm = setup({ state: new SelfRestartState('boot-c') });
    await sigterm.module.handleToolCall(call({ reason: 'wedged' }));
    sigterm.state.recordExit('SIGTERM', 0, new Date('2026-10-20T12:00:10.000Z'));
    const after = setup({ dataDir: sigterm.dataDir, state: new SelfRestartState('boot-d') });
    await after.module.start(after.ctx);
    expect(after.added[0].text).toContain('for another reason first (SIGTERM)');
  });

  test("start leaves this process's own pending request alone (session switch)", async () => {
    const { module, ctx, added, dataDir, state } = setup();
    await module.handleToolCall(call({ reason: 'pending' }));
    await module.start(ctx);
    expect(added).toHaveLength(0);
    expect(existsSync(join(dataDir, SELF_RESTART_FILE))).toBe(true);
    expect(state.isArmed()).toBe(true);
  });

  test('unknown tool names get the module\'s standard answer', async () => {
    const { module } = setup();
    const result = await module.handleToolCall({ id: 'c', name: 'reboot', input: {} } as ToolCall);
    expect(result.success).toBe(false);
  });
  test('a return recorded after now holds the cooldown for one cooldown from the host\'s start, no more and no less', async () => {
    const dataDir = mkdtempSync(join(tmpdir(), 'lifecycle-clock-'));
    writeFileSync(join(dataDir, SELF_RESTART_LAST_FILE), JSON.stringify({
      bootId: 'boot-a', pid: 1, requestedBy: 'agent', reason: 'earlier', requestedAt: '2026-10-20T11:59:00Z', hostVersion: '9.9.9', exitedAt: '2026-10-20T11:59:30Z', backAt: '2026-10-20T12:00:00Z', cleanExit: true,
    }));
    let mono = 0;
    const at = (iso: string, upMinutes: number) => { mono = 0; const m = setup({ dataDir, now: () => new Date(iso), monotonic: () => mono }).module; mono = upMinutes * 60_000; return m; };
    // The clock reads two hours before the recorded return: refused for one cooldown from start, saying so.
    const early = await at('2026-10-20T10:05:00Z', 0).handleToolCall(call({ reason: 'probe' }));
    expect(early.success).toBe(false);
    expect(early.error).toBe("Nothing was armed: the last self-restart's return is recorded at 2026-10-20T12:00:00.000+00:00 [UTC], after now, so the cooldown counts from this host's start, and restarts are at least 10 minutes apart. The next one can be asked for from 2026-10-20T10:15:00.000+00:00 [UTC].");
    const upEleven = await at('2026-10-20T10:16:00Z', 11).handleToolCall(call({ reason: 'probe' }));
    expect(upEleven.success).toBe(true);
    expect(String(upEleven.data)).toStartWith("The last self-restart's return is recorded at 2026-10-20T12:00:00.000+00:00 [UTC], after now, so the cooldown between restarts was counted from this host's start, and has passed. Restart armed at");
    // By a clock that didn't move, the refusal stands as before.
    const within = await at('2026-10-20T12:09:00Z', 0).handleToolCall(call({ reason: 'probe' }));
    expect(within.success).toBe(false);
    expect(within.error).toContain('came back at 2026-10-20T12:00:00.000+00:00 [UTC], and restarts are at least 10 minutes apart. The next one can be asked for from 2026-10-20T12:10:00.000+00:00 [UTC]');
    const after = await at('2026-10-20T12:11:00Z', 0).handleToolCall(call({ reason: 'probe' }));
    expect(after.success).toBe(true);
    expect(String(after.data)).toStartWith('Restart armed at');
  });

  test('a return this host stamped with a clock ahead, stepped back after, still holds its cooldown by uptime', async () => {
    const dataDir = mkdtempSync(join(tmpdir(), 'lifecycle-clock-'));
    writeFileSync(join(dataDir, SELF_RESTART_FILE), JSON.stringify({ bootId: 'boot-z', pid: 1, requestedBy: 'agent', reason: 'earlier', requestedAt: '2026-10-20T11:59:00Z', hostVersion: '9.9.9', exitedAt: '2026-10-20T11:59:30Z' }));
    let clock = new Date('2026-10-20T12:00:00Z');
    let mono = 0;
    const { module, ctx } = setup({ dataDir, now: () => clock, monotonic: () => mono });
    await module.start(ctx);
    expect(JSON.parse(readFileSync(join(dataDir, SELF_RESTART_LAST_FILE), 'utf-8')).backAt).toBe('2026-10-20T12:00:00.000Z');
    // NTP steps the clock back two hours; one minute of uptime has passed.
    clock = new Date('2026-10-20T10:01:00Z'); mono = 60_000;
    const soon = await module.handleToolCall(call({ reason: 'probe' }));
    expect(soon.success).toBe(false);
    expect(soon.error).toContain('after now, so the cooldown counts from this host\'s start');
    expect(soon.error).toContain('from 2026-10-20T10:10:00.000+00:00 [UTC]');
    clock = new Date('2026-10-20T10:11:00Z'); mono = 11 * 60_000;
    expect((await module.handleToolCall(call({ reason: 'probe' }))).success).toBe(true);
  });

  test('once the clock passes the recorded return, the uptime floor still decides, and the wording says so', async () => {
    // The return stamped at 12:00 with the clock 2 h ahead; 125 minutes later the clock reads 12:05.
    const dataDir = mkdtempSync(join(tmpdir(), 'lifecycle-clock-'));
    writeFileSync(join(dataDir, SELF_RESTART_FILE), JSON.stringify({ bootId: 'boot-z', pid: 1, requestedBy: 'agent', reason: 'earlier', requestedAt: '2026-10-20T11:59:00Z', hostVersion: '9.9.9', exitedAt: '2026-10-20T11:59:30Z' }));
    let clock = new Date('2026-10-20T12:00:00Z');
    let mono = 0;
    const { module, ctx } = setup({ dataDir, now: () => clock, monotonic: () => mono });
    await module.start(ctx);
    clock = new Date('2026-10-20T12:05:00Z'); mono = 125 * 60_000;
    const late = await module.handleToolCall(call({ reason: 'probe' }));
    expect(late.success).toBe(true);
    expect(String(late.data)).toStartWith("The last self-restart's return is recorded at 2026-10-20T12:00:00.000+00:00 [UTC], so the cooldown between restarts was counted from this host's start, and has passed. Restart armed at");
    // A return stamped 5 minutes ahead and the clock stepped back 5 minutes: at +6 real minutes the floor decides, and the refusal says so.
    const dir2 = mkdtempSync(join(tmpdir(), 'lifecycle-clock-'));
    writeFileSync(join(dir2, SELF_RESTART_FILE), JSON.stringify({ bootId: 'boot-y', pid: 1, requestedBy: 'agent', reason: 'earlier', requestedAt: '2026-10-20T11:59:00Z', hostVersion: '9.9.9', exitedAt: '2026-10-20T11:59:30Z' }));
    let clock2 = new Date('2026-10-20T12:05:00Z');
    let mono2 = 0;
    const second = setup({ dataDir: dir2, now: () => clock2, monotonic: () => mono2 });
    await second.module.start(second.ctx);
    clock2 = new Date('2026-10-20T12:06:00Z'); mono2 = 6 * 60_000;
    const six = await second.module.handleToolCall(call({ reason: 'probe' }));
    expect(six.success).toBe(false);
    expect(six.error).toBe("Nothing was armed: the last self-restart's return is recorded at 2026-10-20T12:05:00.000+00:00 [UTC], so the cooldown counts from this host's start, and restarts are at least 10 minutes apart. The next one can be asked for from 2026-10-20T12:10:00.000+00:00 [UTC].");
  });

  test('a host back from its own self-restart, on a steady clock, is refused and armed in the plain words, to the millisecond', async () => {
    // Built at monotonic 0 and 12:00:00.000; start() stamps the return 400 ms later on both clocks, as the framework's build takes.
    const dataDir = mkdtempSync(join(tmpdir(), 'lifecycle-clock-'));
    writeFileSync(join(dataDir, SELF_RESTART_FILE), JSON.stringify({ bootId: 'boot-z', pid: 1, requestedBy: 'agent', reason: 'earlier', requestedAt: '2026-10-20T11:59:00Z', hostVersion: '9.9.9', exitedAt: '2026-10-20T11:59:30Z' }));
    let clock = new Date('2026-10-20T12:00:00.000Z');
    let mono = 0;
    const { module, ctx } = setup({ dataDir, now: () => clock, monotonic: () => mono });
    clock = new Date('2026-10-20T12:00:00.400Z'); mono = 400;
    await module.start(ctx);
    clock = new Date('2026-10-20T12:05:00.400Z'); mono = 5 * 60_000 + 400;
    const within = await module.handleToolCall(call({ reason: 'probe' }));
    expect(within.success).toBe(false);
    expect(within.error).toBe("Nothing was armed: the host's last self-restart came back at 2026-10-20T12:00:00.400+00:00 [UTC], and restarts are at least 10 minutes apart. The next one can be asked for from 2026-10-20T12:10:00.400+00:00 [UTC].");
    clock = new Date('2026-10-20T12:11:00.400Z'); mono = 11 * 60_000 + 400;
    const after = await module.handleToolCall(call({ reason: 'probe' }));
    expect(after.success).toBe(true);
    expect(String(after.data)).toStartWith('Restart armed at');
  });

  test('a session switch builds a new module on the same state, and the host\'s start stays where it was', async () => {
    const dataDir = mkdtempSync(join(tmpdir(), 'lifecycle-clock-'));
    writeFileSync(join(dataDir, SELF_RESTART_FILE), JSON.stringify({ bootId: 'boot-z', pid: 1, requestedBy: 'agent', reason: 'earlier', requestedAt: '2026-10-20T11:59:00Z', hostVersion: '9.9.9', exitedAt: '2026-10-20T11:59:30Z' }));
    const state = new SelfRestartState('boot-s'); state.attachHeadless();
    let clock = new Date('2026-10-20T12:00:00Z');
    let mono = 0;
    const first = setup({ dataDir, state, now: () => clock, monotonic: () => mono });
    await first.module.start(first.ctx);
    // The clock steps back two hours. Twenty minutes up, the session switches: a second module on the same state.
    clock = new Date('2026-10-20T10:20:00Z'); mono = 20 * 60_000;
    const switched = setup({ dataDir, state, now: () => clock, monotonic: () => mono });
    await switched.module.start(switched.ctx);
    clock = new Date('2026-10-20T10:22:00Z'); mono = 22 * 60_000;
    expect((await switched.module.handleToolCall(call({ reason: 'probe' }))).success).toBe(true);
  });
});
