import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { spawn } from 'node:child_process';
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { createInterface } from 'node:readline';
import { JsStore } from '@animalabs/chronicle';
import { clearModelFacts, installModelFacts, type ModelFacts } from '../src/model-facts.js';
import { budgetThinkingRefusal, type Recipe } from '../src/recipe.js';
import { SessionManager } from '../src/session-manager.js';
import { connectWhenAccepting } from './ipc-connect.js';

const MODEL = 'claude-opus-5-5';

afterEach(() => clearModelFacts());

describe('a recipe\'s thinking budget on a model the Models API says takes none', () => {
  const facts = (thinking: ModelFacts['thinking'], model = MODEL) =>
    installModelFacts(model, { id: model, readAt: '2026-12-30', ...(thinking ? { thinking } : {}) });
  const refusal = (thinking: unknown, agent: Record<string, unknown> = {}, model = MODEL) =>
    budgetThinkingRefusal({ name: 't', agent: { name: 'A', systemPrompt: 's', thinking, ...agent } } as unknown as Recipe, model);

  test('is refused with type "enabled" and with no type, which membrane reads as "enabled"', () => {
    facts({ adaptive: true, enabled: false });
    expect(refusal({ enabled: true, type: 'enabled', budgetTokens: 2048 })).toBe(
      '[fit] Recipe agent.thinking.type is "enabled", and Anthropic\'s Models API lists no "enabled" thinking type for claude-opus-5-5 (read 2026-12-30), ' +
      'so every turn would be refused. Set agent.thinking.type to "adaptive", under which the model sizes its own thinking and budgetTokens isn\'t sent, or leave agent.thinking out.');
    expect(refusal({ enabled: true })).toStartWith('[fit] Recipe agent.thinking has no type, which means "enabled", and Anthropic\'s Models API lists no "enabled"');
  });

  test('is not refused with adaptive thinking, thinking off, no block, or facts that don\'t say so', () => {
    const budget = { enabled: true, budgetTokens: 2048 };
    facts({ adaptive: true, enabled: false });
    expect(refusal({ enabled: true, type: 'adaptive' })).toBeUndefined();
    expect(refusal({ enabled: false, type: 'enabled', budgetTokens: 2048 })).toBeUndefined();
    expect(refusal(undefined)).toBeUndefined();
    facts({ adaptive: true, enabled: true });
    expect(refusal(budget)).toBeUndefined();
    facts({ adaptive: true });
    expect(refusal(budget)).toBeUndefined();
    facts(undefined);
    expect(refusal(budget)).toBeUndefined();
    clearModelFacts();
    expect(refusal(budget)).toBeUndefined();
  });

  test('is not refused where membrane sends nothing from the block', () => {
    facts({ adaptive: true, enabled: false });
    expect(refusal({ enabled: true, budgetTokens: 1023 })).toBeUndefined();
    expect(refusal({ enabled: true, budgetTokens: 1024 })).toBeDefined();
    // The budget is kept 1024 below maxTokens, the default budget too.
    expect(refusal({ enabled: true, budgetTokens: 2000 }, { maxTokens: 2047 })).toBeUndefined();
    expect(refusal({ enabled: true, budgetTokens: 2000 }, { maxTokens: 2048 })).toBeDefined();
    expect(refusal({ enabled: true }, { maxTokens: 2047 })).toBeUndefined();
    // An XML request ends in an assistant prefill, which goes with no thinking config.
    expect(refusal({ enabled: true, budgetTokens: 2048 }, { formatter: 'anthropic-xml' })).toBeUndefined();
    for (const model of ['claude-fable-5-2', 'claude-mythos-5-2']) {
      facts({ adaptive: true, enabled: false }, model);
      expect(refusal({ enabled: true, budgetTokens: 2048 }, {}, model)).toBeUndefined();
    }
  });

  test('names a way out the same facts allow', () => {
    facts({ adaptive: false, enabled: false });
    expect(refusal({ enabled: true })).toEndWith('The API lists no adaptive thinking type for it either: leave agent.thinking out, or name a model that takes one.');
    facts({ enabled: false });
    expect(refusal({ enabled: true })).toEndWith('Leave agent.thinking out, or name a model the API lists an "enabled" thinking type for.');
  });
});

/** A stand-in for Anthropic's API that refuses a thinking budget as the API does, while `types` says so. `thinking` has each
 *  Messages call's type, `alerts` what the host posts to its ops webhook; with `models.down`, the Models API can't be read. */
function standInApi() {
  const thinking: unknown[] = [];
  const models = { down: false };
  const types = { adaptive: { supported: true }, enabled: { supported: false } };
  const alerts: string[] = [];
  const server = Bun.serve({
    port: 0,
    hostname: '127.0.0.1',
    async fetch(request) {
      const { pathname } = new URL(request.url);
      if (pathname === '/ops') {
        alerts.push((await request.json() as { content: string }).content);
        return new Response(null, { status: 204 });
      }
      if (pathname.startsWith('/v1/models/')) {
        if (models.down) return new Response(null, { status: 503 });
        return Response.json({ id: MODEL, capabilities: { thinking: { types } } });
      }
      const body = await request.json() as { stream?: boolean; thinking?: { type?: string } };
      thinking.push(body.thinking?.type);
      if (body.thinking?.type === 'enabled' && !types.enabled.supported) {
        return Response.json({ type: 'error', error: { type: 'invalid_request_error', message: '"thinking.type.enabled" is not supported for this model.' } }, { status: 400 });
      }
      const usage = { input_tokens: 10, output_tokens: 1 };
      const message = { id: 'msg_1', type: 'message', role: 'assistant', model: MODEL, content: [] as unknown[], stop_reason: null as string | null, stop_sequence: null, usage };
      if (!body.stream) return Response.json({ ...message, content: [{ type: 'text', text: 'pong' }], stop_reason: 'end_turn' });
      const events = [
        { type: 'message_start', message },
        { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } },
        { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'pong' } },
        { type: 'content_block_stop', index: 0 },
        { type: 'message_delta', delta: { stop_reason: 'end_turn', stop_sequence: null }, usage },
        { type: 'message_stop' },
      ];
      return new Response(events.map((event) => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`).join(''), { headers: { 'content-type': 'text/event-stream' } });
    },
  });
  return { thinking, types, models, alerts, url: `http://127.0.0.1:${server.port}`, stop: () => server.stop(true) };
}

describe('a real host start', () => {
  const START_LIMIT_MS = 30_000;
  const BUDGET = { enabled: true, budgetTokens: 2048 };
  const REFUSED = '[fit] Recipe agent.thinking has no type, which means "enabled"';
  let dir: string;
  let api: ReturnType<typeof standInApi>;
  const data = (...path: string[]) => join(dir, 'data', ...path);

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'budget-thinking-'));
    api = standInApi();
  });
  afterEach(() => {
    api.stop();
    rmSync(dir, { recursive: true, force: true });
  });

  async function start(input = 'hello\n', { thinking = BUDGET as unknown, modules = {}, ...rest }: Record<string, unknown> = {}, model?: string) {
    const path = join(dir, 'recipe.json');
    writeFileSync(path, JSON.stringify({
      name: 'Budget', agent: { name: 'agent', provider: 'anthropic', model: model === undefined ? MODEL : 'claude-sonnet-4-5', systemPrompt: 'x', thinking },
      modules: { subagents: false, lessons: false, retrieval: false, wake: false, workspace: false, webui: false, ...modules as object }, ...rest,
    }));
    const env: Record<string, string | undefined> = {
      ...process.env, DATA_DIR: data(), MODEL_FACTS: 'on', ANTHROPIC_BASE_URL: api.url, ANTHROPIC_API_KEY: 'test', CONNECTOME_OPS_WEBHOOK: `${api.url}/ops`,
    };
    for (const name of ['MODEL', 'ANTHROPIC_AUTH_TOKEN', 'ANTHROPIC_OAUTH_CREDENTIALS_FILE']) delete env[name];
    if (model !== undefined) env.MODEL = model;
    const host = Bun.spawn([process.execPath, resolve('src/index.ts'), path], {
      cwd: dir, env, stdin: new TextEncoder().encode(input), stdout: 'pipe', stderr: 'pipe', timeout: START_LIMIT_MS, killSignal: 'SIGKILL',
    });
    const [out, err] = await Promise.all([new Response(host.stdout).text(), new Response(host.stderr).text()]);
    return { code: await host.exited, output: `${out}\n${err}` };
  }

  function inStore<T>(use: (store: JsStore) => T): T {
    const sessions = new SessionManager(data());
    const store = JsStore.openOrCreate({ path: sessions.getStorePath((sessions.getActiveSession() ?? sessions.createSession()).id) });
    try {
      const result = use(store);
      store.sync();
      return result;
    } finally {
      store.close();
    }
  }

  /** As the agent's own agent_settings call saves it. */
  const saveReasoning = (enabled: boolean) => inStore((store) => store.setStateJson('modules/settings/state', { reasoning: { enabled } }));

  test('refuses a new session before it makes one or calls the model, whichever thinking type the model takes', async () => {
    for (const adaptive of [true, false]) {
      api.types.adaptive.supported = adaptive;
      const refused = await start();
      expect(refused.code, refused.output).toBe(1);
      expect(refused.output).toContain(REFUSED);
      expect(refused.output).not.toContain('Fatal error');
      expect(existsSync(data('sessions.json'))).toBe(false);
      expect(existsSync(data('sessions'))).toBe(false);
    }
    const fromEnv = await start('hello\n', {}, MODEL);
    expect(fromEnv.code, fromEnv.output).toBe(1);
    expect(fromEnv.output).toContain(`${MODEL} is MODEL in the environment, which the host runs in place of agent.model.`);
    expect(api.thinking).toEqual([]);
  }, 3 * START_LIMIT_MS);

  test('refuses a saved session whose reasoning_enabled is on, where the model takes no adaptive thinking to send instead', async () => {
    api.types.adaptive.supported = false;
    saveReasoning(true);
    const refused = await start();
    expect(refused.code, refused.output).toBe(1);
    expect(refused.output).toContain('The API lists no adaptive thinking type for it either');
    expect(api.thinking).toEqual([]);
  }, START_LIMIT_MS);

  test('decides on the facts an earlier start kept where the Models API can\'t be read, and on a new read where it can', async () => {
    const recipe = { thinking: { ...BUDGET, type: 'enabled' } };
    const kept = `This rests on what ${data('model-facts.json')} kept from a read at `;
    saveReasoning(false);
    const read = await start('hello\n', recipe);
    expect(read.code, read.output).toBe(1);
    expect(read.output).not.toContain(kept);
    api.models.down = true;
    const refused = await start('hello\n', recipe);
    expect(refused.code, refused.output).toBe(1);
    expect(refused.output).toContain('[fit] Recipe agent.thinking.type is "enabled"');
    expect(refused.output).toContain(kept);
    expect(api.thinking).toEqual([]);
    saveReasoning(true);
    const warned = await start('hello\n', recipe);
    expect(warned.code, warned.output).toBe(0);
    expect(warned.output).toContain('The host starts because');
    expect(warned.output).toContain(kept);
    expect(new Set(api.thinking)).toEqual(new Set(['adaptive']));
    saveReasoning(false);
    api.models.down = false;
    api.types.enabled.supported = true;
    const takes = await start('hello\n', recipe);
    expect(takes.code, takes.output).toBe(0);
    expect(takes.output).not.toContain('[fit] Recipe');
    expect(takes.output).toContain('pong');
    expect(api.thinking.at(-1)).toBe('enabled');
  }, 4 * START_LIMIT_MS);

  test('refuses a saved session without advancing its branch, taking its pending restart, adopting its fleet children or starting its MCP servers', async () => {
    const childDir = join(dir, 'child');
    const options = join(dir, 'child.json');
    const restart = JSON.stringify({ requestedAt: '2026-12-30T00:00:00.000Z', reason: 'x', bootId: 'an-earlier-boot' });
    mkdirSync(childDir);
    const connections = join(dir, 'connections');
    writeFileSync(options, JSON.stringify({ ready: true, idle: true, connections }));
    const child = spawn(process.execPath, [resolve('test/mock-fleet-lifecycle-child.ts'), options], { env: { ...process.env, DATA_DIR: childDir }, stdio: 'ignore' });
    const closed = new Promise((done) => child.once('close', done));
    try {
      const socketPath = join(childDir, 'ipc.sock');
      for (const end = Date.now() + 10_000; !existsSync(socketPath) && Date.now() < end;) await Bun.sleep(20);
      expect(existsSync(socketPath)).toBe(true);
      saveReasoning(false);
      inStore((store) => store.setStateJson('modules/fleet/state', { children: { leaf: {
        name: 'leaf', recipePath: options, dataDir: childDir, socketPath, pid: child.pid, status: 'ready', startedAt: Date.now(),
        exitedAt: null, lastEventAt: null, exitCode: null, exitReason: null, subscription: ['*'], autoRestart: false,
      } } }));
      writeFileSync(data('self-restart.json'), restart);
      const position = () => inStore((store) => store.currentBranch().head);
      const before = position();
      const marker = join(dir, 'mcp-started');
      for (let n = 0; n < 2; n += 1) {
        const refused = await start('hello\n', {
          modules: { fleet: true, selfRestart: true }, mcpServers: { marker: { command: '/bin/sh', args: ['-c', `touch '${marker}'`] } },
        });
        expect(refused.code, refused.output).toBe(1);
        expect(refused.output).toContain(REFUSED);
        expect(refused.output).not.toContain('[fleet]');
      }
      expect(position()).toBe(before);
      expect(readFileSync(data('self-restart.json'), 'utf8')).toBe(restart);
      expect(existsSync(marker)).toBe(false);
      expect(api.thinking).toEqual([]);
      expect(existsSync(connections)).toBe(false);
      expect([child.exitCode, child.signalCode]).toEqual([null, null]);
    } finally {
      child.kill('SIGKILL');
      await closed;
    }
  }, 3 * START_LIMIT_MS);

  test('goes ahead while the saved reasoning_enabled replaces the budget, and opens no session where it doesn\'t', async () => {
    saveReasoning(false);
    const off = new SessionManager(data()).getActiveSession()!;
    const unread = new SessionManager(data()).createSession('unread');
    mkdirSync(new SessionManager(data()).getStorePath(unread.id));
    writeFileSync(join(new SessionManager(data()).getStorePath(unread.id), 'MANIFEST'), 'not one');
    const other = new SessionManager(data()).createSession('other');
    saveReasoning(true);
    const on = new SessionManager(data()).createSession('on');
    saveReasoning(true);
    const started = await start(`/session new two\n/session switch ${off.id}\n/session switch ${unread.id}\nhello\n/session switch ${other.id}\nhello\n`);
    expect(started.code, started.output).toBe(0);
    expect(started.output).toContain('The host starts because this session\'s saved reasoning_enabled setting is on');
    expect(started.output).toContain("Not switched, and the session that runs goes on. A new session starts with reasoning_enabled off, so this recipe can't open one: " + REFUSED);
    expect(started.output).toContain(`Not switched, and the session that runs goes on. ${REFUSED}`);
    expect(started.output).toContain('Not switched, and the session that runs goes on. Its store couldn\'t be read: ');
    expect(started.output.match(/Session switched\./g)).toHaveLength(1);
    expect(started.output.match(/pong/g)).toHaveLength(2);
    expect(new Set(api.thinking)).toEqual(new Set(['adaptive']));
    const sessions = new SessionManager(data());
    expect(sessions.listSessions().map((session) => session.id).sort()).toEqual([off.id, unread.id, other.id, on.id].sort());
    expect(sessions.getActiveSession()!.id).toBe(other.id);
  }, 2 * START_LIMIT_MS);

  const puppet = (input: object) => `/puppet agent_settings ${JSON.stringify(input)}\n`;

  test('keeps the agent from turning reasoning_enabled off, by an update, a reset of it and a reset of everything', async () => {
    saveReasoning(true);
    const started = await start([
      puppet({ action: 'update', reasoning_enabled: false }),
      puppet({ action: 'reset', settings: ['reasoning_enabled'] }),
      puppet({ action: 'reset' }),
    ].join('') + 'hello\n');
    expect(started.code, started.output).toBe(0);
    expect(started.output).toContain("The reasoning settings weren't changed: reasoning_enabled has to stay on");
    expect(started.output.match(/puppet agent: agent_settings → ok/g)).toHaveLength(2);
    expect(inStore((store) => store.getStateJson('modules/settings/state'))).toMatchObject({ reasoning: { enabled: true } });
    expect(started.output).toContain('pong');
    expect(new Set(api.thinking)).toEqual(new Set(['adaptive']));
  }, START_LIMIT_MS);

  test('refuses a checkout of a branch where the setting is off, and after a rollback to before it was on says how to turn it on', async () => {
    saveReasoning(false);
    const earlier = await start('hello\nhello\n/history\n', { thinking: { enabled: true, type: 'adaptive' } });
    expect(earlier.code, earlier.output).toBe(0);
    const before = /\[([^\]]+)\] agent: pong/.exec(earlier.output)![1]!;
    inStore((store) => store.createBranch('off'));
    saveReasoning(true);
    inStore((store) => store.createBranch('on'));
    api.thinking.length = 0;
    const started = await start([
      '/checkout off', '/checkout on', `/branchto ${before}`, '/checkout off', '/checkout on', `/branchto ${before}`,
      puppet({ action: 'update', reasoning_enabled: true }).trim(), 'hello',
    ].join('\n') + '\n');
    expect(started.code, started.output).toBe(0);
    expect(started.output).toContain(`Checkout failed: branch off's saved reasoning_enabled setting is off, so every turn there would be refused, and so would the next start. ${REFUSED}`);
    // From a branch where turns are refused already, the operator can go anywhere.
    expect(started.output).toContain('Switched to branch off.');
    expect(started.output.match(/Switched to branch on\./g)).toHaveLength(2);
    expect(started.output.match(/\[settings\] The store is now on a branch whose saved reasoning_enabled setting is off/g)).toHaveLength(2);
    expect(started.output.match(/\[settings\] reasoning_enabled is on again/g)).toHaveLength(2);
    expect(started.output).toContain('pong');
    expect(new Set(api.thinking)).toEqual(new Set(['adaptive']));
  }, 2 * START_LIMIT_MS);

  test('withdraws the alert at a switch to another session, and not at a stop, after which the start is refused', async () => {
    saveReasoning(false);
    const earlier = await start('hello\nhello\n/history\n', { thinking: { enabled: true, type: 'adaptive' } });
    expect(earlier.code, earlier.output).toBe(0);
    const rollback = `/branchto ${/\[([^\]]+)\] agent: pong/.exec(earlier.output)![1]!}\n`;
    saveReasoning(true);
    const first = new SessionManager(data()).getActiveSession()!;
    const other = new SessionManager(data()).createSession('other');
    saveReasoning(true);
    new SessionManager(data()).setActiveSession(first.id);
    inStore((store) => store.createBranch('on'));
    const raised = expect.stringContaining('**agent** reasoning-off: The store is now on a branch');

    const switched = await start(`${rollback}/session switch ${other.id}\n`);
    expect(switched.code, switched.output).toBe(0);
    expect(switched.output).toContain('Session switched.');
    expect(api.alerts).toEqual([raised, expect.stringContaining('**agent** reasoning-off-clear: ')]);

    api.alerts.length = 0;
    new SessionManager(data()).setActiveSession(first.id);
    inStore((store) => store.switchBranch('on'));
    const stopped = await start(rollback);
    expect(stopped.code, stopped.output).toBe(0);
    expect(api.alerts).toEqual([raised]);
    const refused = await start();
    expect(refused.code, refused.output).toBe(1);
    expect(refused.output).toContain(REFUSED);
    expect(api.alerts).toEqual([raised]);
  }, 4 * START_LIMIT_MS);

  test('a switch that fails ends the alert too, since the next start opens the other session, and the next alert is heard', async () => {
    saveReasoning(false);
    const earlier = await start('hello\nhello\n/history\n', { thinking: { enabled: true, type: 'adaptive' } });
    expect(earlier.code, earlier.output).toBe(0);
    const rollback = `/branchto ${/\[([^\]]+)\] agent: pong/.exec(earlier.output)![1]!}`;
    saveReasoning(true);
    const sessions = new SessionManager(data());
    const first = sessions.getActiveSession()!;
    const [second, third] = ['second', 'third'].map((name) => {
      const session = sessions.createSession(name);
      cpSync(sessions.getStorePath(first.id), sessions.getStorePath(session.id), { recursive: true });
      return session;
    });
    sessions.setActiveSession(first.id);

    // The extension's second load, the first switch's, fails.
    writeFileSync(join(dir, 'probe.mjs'), `
      let loads = 0;
      export function register() {
        if (++loads === 2) throw new Error('this switch fails');
      }`);
    const recipe = join(dir, 'recipe.json');
    writeFileSync(recipe, JSON.stringify({
      ...JSON.parse(readFileSync(recipe, 'utf8')), extensions: { probe: { kind: 'module', path: join(dir, 'probe.mjs') } },
      agent: { name: 'agent', provider: 'anthropic', model: MODEL, systemPrompt: 'x', thinking: BUDGET },
      modules: { subagents: false, lessons: false, retrieval: false, wake: false, workspace: false, webui: false },
    }));
    const { MODEL: _model, ANTHROPIC_AUTH_TOKEN: _token, ANTHROPIC_OAUTH_CREDENTIALS_FILE: _file, ...env } = process.env;
    const host = Bun.spawn([process.execPath, resolve('src/index.ts'), recipe, '--headless'], {
      cwd: dir, stdout: 'ignore', stderr: 'ignore',
      env: { ...env, DATA_DIR: data(), MODEL_FACTS: 'on', ANTHROPIC_BASE_URL: api.url, ANTHROPIC_API_KEY: 'test', CONNECTOME_OPS_WEBHOOK: `${api.url}/ops` },
    });
    const hooked = () => api.alerts.map((alert) => /reasoning-off(?:-clear)?/.exec(alert)?.[0]);
    const untilHooked = async (length: number) => {
      for (const end = Date.now() + 10_000; hooked().length < length && Date.now() < end;) await Bun.sleep(20);
      return hooked();
    };
    const socket = await connectWhenAccepting(data('ipc.sock'), { timeoutMs: START_LIMIT_MS });
    const lines = createInterface({ input: socket })[Symbol.asyncIterator]();
    const command = async (text: string) => {
      socket.write(`${JSON.stringify({ type: 'command', command: text, corrId: text })}\n`);
      for (;;) {
        const { value, done } = await lines.next();
        if (done) throw new Error(`the host closed its socket before it answered ${text}`);
        const event = JSON.parse(value) as { type: string; corrId?: string; error?: string };
        if (event.type === 'command-done' && event.corrId === text) return event.error;
      }
    };
    try {
      expect(await command(rollback)).toBeUndefined();
      expect(await command(`/session switch ${second!.id}`)).toContain('this switch fails');
      expect(await untilHooked(2)).toEqual(['reasoning-off', 'reasoning-off-clear']);
      expect(new SessionManager(data()).getActiveSession()!.id).toBe(second!.id);
      expect(await command(`/session switch ${third!.id}`)).toBeUndefined();
      expect(await command(rollback)).toBeUndefined();
      expect(await untilHooked(3)).toEqual(['reasoning-off', 'reasoning-off-clear', 'reasoning-off']);
    } finally {
      socket.destroy();
      host.kill('SIGKILL');
      await host.exited;
    }
  }, 4 * START_LIMIT_MS);
});
