/**
 * /release-provider-wait (#760): an operator lifts a provider wait (a
 * provider's stated retry-after, which agent-framework records and keeps
 * across restarts) from the host's console or a full Web UI client. A
 * headless socket's client, a fleet parent and a read-only observer are
 * refused before the framework is asked, and nothing in a frame's payload
 * (an `admin` field, say) changes that: the host names the surface.
 */
import { afterAll, afterEach, beforeAll, describe, expect, setDefaultTimeout, test } from 'bun:test';
import { spawn } from 'node:child_process';
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { AgentFramework, type ModuleContext } from '@animalabs/agent-framework';
import { AutobiographicalStrategy } from '@animalabs/context-manager';
import { handleCommand, releaseProviderWaitFor, releaseReplacedTokenHolds } from '../src/commands.js';
import { CredentialMonitor } from '../src/credential-state.js';
import { WebUiModule, __getSharedServerPortForTests, releaseQuiesceRefusalFor, stopWebUiServer } from '../src/modules/web-ui-module.js';
import { switchQuiesceReason } from '../src/update/contract.js';
import { connectWhenAccepting } from './ipc-connect.js';

// A real framework's start and stop run past bun's 5 s default on a loaded host.
setDefaultTimeout(30_000);

const HOUR = 3_600_000;
const text = (r: { lines: Array<{ text: string }> }) => r.lines.map((l) => l.text).join('\n');

async function until(check: () => boolean, what: string): Promise<void> {
  const deadline = Date.now() + 10_000;
  while (!check()) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await Bun.sleep(10);
  }
}

describe('/release-provider-wait on a real framework', () => {
  let dir: string;
  let framework: AgentFramework | undefined;
  const start = () => AgentFramework.create({
    storePath: join(dir, 'store'),
    membrane: { complete: async () => { throw new Error('no calls'); } } as never,
    agents: [{ name: 'main', model: 'test-model', systemPrompt: 'You are main.', strategy: new AutobiographicalStrategy({}) }],
    modules: [],
  });
  /** What the framework does on a provider's stated usage limit: record the wait. */
  const recordWait = (fw: AgentFramework, model: string) =>
    (fw as unknown as { providerWaits: { set(a: string, m: string, ms: number, r: string): unknown } })
      .providerWaits.set('main', model, HOUR, 'usage limit reached');
  const app = (fw: AgentFramework) => ({ framework: fw, agentName: 'main', branchState: { checkpoints: new Map() } }) as never;

  beforeAll(() => { dir = mkdtempSync(join(tmpdir(), 'release-provider-wait-')); });
  afterEach(async () => { await framework?.stop(); framework = undefined; });
  afterAll(() => rmSync(dir, { recursive: true, force: true }));

  test("lifts the recorded wait it names, says so, and the release outlasts a restart", async () => {
    framework = await start();
    recordWait(framework, 'test-model');
    recordWait(framework, 'other-model');
    expect(framework.providerWaitSnapshot('main').map((w) => w.model).sort()).toEqual(['other-model', 'test-model']);

    const said = text(handleCommand('/release-provider-wait main test-model', app(framework)));
    expect(said).toContain('Released 1 provider wait(s) for main:');
    expect(said).toMatch(/test-model — held until \d{4}-\d\d-\d\dT.*\(recorded\)/);
    expect(framework.providerWaitSnapshot('main').map((w) => w.model)).toEqual(['other-model']);

    await framework.stop();
    framework = await start();
    expect(framework.providerWaitSnapshot('main').map((w) => w.model)).toEqual(['other-model']);

    // `*`: every model's, run while waits are still held.
    recordWait(framework, 'third-model');
    const wildcard = text(handleCommand('/release-provider-wait main *', app(framework)));
    expect(wildcard).toStartWith('Released 2 provider wait(s) for main:');
    expect(wildcard).toContain('other-model');
    expect(wildcard).toContain('third-model');
    expect(framework.providerWaitSnapshot('main')).toEqual([]);

    // No agent and no model named: the agent the host resolved, every model.
    recordWait(framework, 'test-model');
    recordWait(framework, 'other-model');
    const bare = text(handleCommand('/release-provider-wait', app(framework)));
    expect(bare).toStartWith('Released 2 provider wait(s) for main:');
    expect(bare).toContain('test-model');
    expect(bare).toContain('other-model');
    expect(framework.providerWaitSnapshot('main')).toEqual([]);
    expect(text(handleCommand('/release-provider-wait main *', app(framework))))
      .toBe('No provider wait held main; nothing was released.');

    // A lone `*` is every model of the host's agent, not an agent named `*`.
    recordWait(framework, 'test-model');
    recordWait(framework, 'other-model');
    const star = text(handleCommand('/release-provider-wait *', app(framework)));
    expect(star).toStartWith('Released 2 provider wait(s) for main:');
    expect(framework.providerWaitSnapshot('main')).toEqual([]);
  });

  test('set-token with a different token lifts the waits stated to the old one; the same token, or a rejected one, keeps them', async () => {
    const fw = framework = await start();
    recordWait(fw, 'test-model');
    recordWait(fw, 'other-model');
    let reconsulted = 0;
    Object.assign(fw, { reconsultHostProviderHolds: () => { reconsulted++; } });
    let token = 'sk-ant-old';
    const monitor = new CredentialMonitor({
      source: {
        provider: 'anthropic', canRefresh: () => false, currentToken: () => token, setToken: (t) => { token = t; },
        probe: async () => { if (token === 'sk-ant-cut') throw Object.assign(new Error('HTTP 401'), { status: 401 }); },
      },
      alert: () => {},
      onReplaced: () => releaseReplacedTokenHolds(fw),
    });
    for (const kept of [token, 'sk-ant-cut']) {
      await monitor.runAction('set-token', { token: kept });
      expect(fw.providerWaitSnapshot()).toHaveLength(2);
      expect(reconsulted).toBe(0);
    }
    await monitor.runAction('set-token', { token: 'sk-ant-new' });
    expect(fw.providerWaitSnapshot()).toEqual([]);
    expect(reconsulted).toBe(1);
    monitor.dispose();
  });

  test('a model with a space in it is released as itself, not as the model without it', async () => {
    framework = await start();
    recordWait(framework, 'alpha ');
    recordWait(framework, 'alpha');

    // What the Web UI's Release button asks for: the wait's agent and model as recorded.
    const said = text(releaseProviderWaitFor(app(framework), { agent: 'main', model: 'alpha ' }, { via: 'webui', name: 'admin' }));
    expect(said).toContain('Released 1 provider wait(s) for main:');
    expect(said).toMatch(/"alpha " — held until \d{4}-.*\(recorded\)/);
    expect(framework.providerWaitSnapshot('main').map((w) => w.model)).toEqual(['alpha']);

    // A model that isn't one is refused, never widened to every model.
    const empty = releaseProviderWaitFor(app(framework), { agent: 'main', model: '' }, { via: 'webui' });
    expect(empty.refused).toBe(true);
    // So is one with a control character in it.
    for (const bad of ['alpha\n', 'al\tpha', 'alpha\u0000']) {
      const refused = releaseProviderWaitFor(app(framework), { agent: 'main', model: bad }, { via: 'webui' });
      expect(refused.refused).toBe(true);
      expect(text(refused)).toBe("/release-provider-wait: the model must be a model name, or '*' (or omitted) for every model.");
    }
    expect(framework.providerWaitSnapshot('main').map((w) => w.model)).toEqual(['alpha']);
    // The typed command names the model without the space.
    expect(text(handleCommand('/release-provider-wait main alpha', app(framework)))).toMatch(/^Released 1 .*\n  alpha — held/);
    expect(framework.providerWaitSnapshot('main')).toEqual([]);
  });

  test("a release that lifts only the compression lane's wait says so, as agent-framework's release did it", async () => {
    framework = await start();
    // The pause the lane keeps after a usage limit (the shape context-manager's
    // pauseCompressionLane installs), with no wait in agent-framework's records.
    const strategy = framework.getAgent('main')!.getContextManager().getStrategy() as unknown as {
      compressionPause: { statedUntil: number | null } | null;
    };
    strategy.compressionPause = {
      backoffUntil: 0, statedUntil: Date.now() + HOUR, statedBy: 'provider', failures: 1,
      membrane: {}, model: 'test-model', reason: 'usage limit reached',
    } as never;
    expect(framework.providerWaitSnapshot('main')).toEqual([]);

    const said = text(handleCommand('/release-provider-wait main', app(framework)));
    expect(said).not.toContain('nothing was released');
    expect(said).toBe('No recorded provider wait held main.\n  compression lane — its pause was lifted ' +
      '(its own backoff may still pace it)');
    expect(strategy.compressionPause!.statedUntil).toBeNull();
    // The lane is left as it was found, and the next release finds nothing.
    expect(Object.prototype.hasOwnProperty.call(strategy, 'releaseCompressionPause')).toBe(false);
    expect(text(handleCommand('/release-provider-wait main', app(framework))))
      .toBe('No provider wait held main; nothing was released.');
  });

  test("the lane's cached copy of the framework's own wait is not counted as a second wait (R1-2)", async () => {
    framework = await start();
    recordWait(framework, 'test-model');
    // What context-manager installs when agent-framework's admission defers a
    // compression call on the held model: a pause stated by the admission.
    const strategy = framework.getAgent('main')!.getContextManager().getStrategy() as unknown as {
      compressionPause: { statedUntil: number | null } | null;
    };
    strategy.compressionPause = {
      backoffUntil: 0, statedUntil: Date.now() + 60_000, statedBy: 'admission', failures: 0,
      membrane: {}, model: 'test-model', reason: 'deferred by provider admission',
    } as never;

    for (const model of ['test-model', undefined]) {
      if (model === undefined) {
        recordWait(framework, 'test-model');
        strategy.compressionPause!.statedUntil = Date.now() + 60_000;
        (strategy.compressionPause as { statedBy: string | null }).statedBy = 'admission';
      }
      const said = text(handleCommand(`/release-provider-wait main${model ? ` ${model}` : ''}`, app(framework)));
      expect(said).toMatch(/^Released 1 provider wait\(s\) for main:\n  test-model — held until \d{4}-.*\(recorded\)\n/);
      expect(said).toEndWith(`  compression lane${model ? ` on ${model}` : ''} — its pause was lifted too (its own backoff may still pace it)`);
      expect(said).not.toContain("provider's stated wait");
      expect(strategy.compressionPause!.statedUntil).toBeNull();
      expect(framework.providerWaitSnapshot('main')).toEqual([]);
    }
  });

  test("a lane method that throws after lifting its pause is reported as unknown, not as nothing released (R1-4)", async () => {
    framework = await start();
    const strategy = framework.getAgent('main')!.getContextManager().getStrategy() as unknown as {
      compressionPause: { statedUntil: number | null } | null;
      releaseCompressionPause(m?: string): boolean;
    };
    strategy.compressionPause = {
      backoffUntil: 0, statedUntil: Date.now() + HOUR, statedBy: 'provider', failures: 1,
      membrane: {}, model: 'test-model', reason: 'usage limit reached',
    } as never;
    const laneRelease = strategy.releaseCompressionPause;
    const throwing = function (this: unknown, m?: string): boolean {
      laneRelease.call(this, m);
      throw new Error('logging failed');
    };
    strategy.releaseCompressionPause = throwing;

    const result = handleCommand('/release-provider-wait main', app(framework));
    expect(result.refused).toBeUndefined();
    expect(text(result)).not.toContain('nothing was released');
    expect(text(result)).toBe('No recorded provider wait held main.\n  compression lane — its release method threw, so whether ' +
      'it held a wait, and whether that wait was released, is unknown');
    expect(strategy.compressionPause!.statedUntil).toBeNull();
    // The strategy's own method is put back.
    expect(strategy.releaseCompressionPause).toBe(throwing);
  });

  test("a read-only lane method doesn't stop the release, and the answer says what was released", async () => {
    framework = await start();
    recordWait(framework, 'test-model');
    const strategy = framework.getAgent('main')!.getContextManager().getStrategy() as object;
    const laneRelease = (strategy as { releaseCompressionPause: (m?: string) => boolean }).releaseCompressionPause;
    Object.defineProperty(strategy, 'releaseCompressionPause', {
      value: (m?: string) => laneRelease.call(strategy, m), writable: false, configurable: false,
    });

    const said = text(handleCommand('/release-provider-wait main test-model', app(framework)));
    expect(said).toMatch(/^Released 1 provider wait\(s\) for main:\n  test-model — held until \d{4}-.*\(recorded\)\n/);
    expect(said).toContain("  compression lane on test-model — its release method couldn't be read or wrapped here");
    expect(framework.providerWaitSnapshot('main')).toEqual([]);

    // Nothing recorded left: the answer doesn't claim nothing was released.
    const again = text(handleCommand('/release-provider-wait main', app(framework)));
    expect(again).toStartWith("No recorded provider wait held main.\n  compression lane — its release method couldn't be read");
    expect(again).not.toContain('nothing was released');
  });

  test("a lane method that throws when read doesn't stop the release either", async () => {
    framework = await start();
    recordWait(framework, 'test-model');
    const strategy = framework.getAgent('main')!.getContextManager().getStrategy() as object;
    Object.defineProperty(strategy, 'releaseCompressionPause', { get() { throw new Error('not readable'); }, configurable: true });

    const result = handleCommand('/release-provider-wait main', app(framework));
    expect(result.refused).toBeUndefined();
    expect(text(result)).toStartWith('Released 1 provider wait(s) for main:\n  test-model — held until');
    expect(text(result)).toContain("\n  compression lane — its release method couldn't be read or wrapped here, so whether it held " +
      'a wait, and whether that wait was released, is unknown');
    expect(framework.providerWaitSnapshot('main')).toEqual([]);
  });

  test("an agent the framework doesn't know is refused, in the framework's words", async () => {
    framework = await start();
    const result = handleCommand('/release-provider-wait nobody', app(framework));
    expect(result.refused).toBe(true);
    expect(text(result)).toStartWith('/release-provider-wait: Unknown agent: "nobody"');
  });
});

/** A framework that records each release it is asked for. */
function recordingApp() {
  const released: Array<[string, string | undefined, string]> = [];
  // A strategy with no lane release method: there is no lane to report.
  const cm = { getAllMessages: () => [], currentBranch: () => ({ id: 'b1', name: 'main' }), getStrategy: () => ({}) };
  const agent = { name: 'main', state: { status: 'idle' }, getContextManager: () => cm };
  const app = {
    framework: {
      getAllAgents: () => [agent],
      getAgent: () => agent,
      getAllModules: () => [],
      onTrace: () => () => {},
      healthSnapshot: () => ({ agents: [{ name: 'main' }] }),
      getHostModeStatus: () => ({ quiesced: false }),
      releaseProviderWait: (a: string, model: string | undefined, by: string) => {
        released.push([a, model, by]);
        return [{ model: model ?? 'test-model', until: '2026-12-06T12:00:00.000Z', release: 'recorded' }];
      },
    },
    agentName: 'main',
    frameworkSessionId: 's1',
    sessionManager: { getActiveSession: () => ({ id: 's1', name: 'first' }), findSession: () => undefined },
    recipe: { name: 'test', agent: { name: 'main' } },
    branchState: { checkpoints: new Map() },
    switchSession: async () => {},
  };
  return { app, released };
}

describe('who may release a provider wait', () => {
  test("the host's console may; a headless socket, a fleet parent and an observer may not", () => {
    const { app, released } = recordingApp();
    expect(text(handleCommand('/release-provider-wait main test-model', app as never)))
      .toContain('test-model — held until 2026-12-06T12:00:00.000Z (recorded)');
    expect(released).toEqual([['main', 'test-model', 'host-console']]);

    for (const via of ['headless', 'fleet', 'webui-observer', 'mcp']) {
      const result = handleCommand('/release-provider-wait main test-model', app as never, { requester: { via } });
      expect(result.refused).toBe(true);
      expect(text(result)).toBe(`/release-provider-wait is refused here (${via}): only the host's console or a full ` +
        'Web UI client can lift a provider wait.');
      // The Release button's way in checks the same.
      expect(releaseProviderWaitFor(app as never, { agent: 'main', model: 'test-model' }, { via }).refused).toBe(true);
    }
    expect(released).toHaveLength(1);
  });

  test('the answer names each wait as the release returned it: its reach, and no end when none was stated', () => {
    const { app } = recordingApp();
    const receipt = [
      { model: 'a', until: null, release: 'pending' },
      { model: 'b', until: '2026-12-06T12:00:00.000Z', release: 'in-process override' },
    ];
    const said = text(handleCommand('/release-provider-wait main *',
      { ...app, framework: { ...app.framework, releaseProviderWait: () => receipt } } as never));
    // The stub's strategy has no lane release method, so no line on the lane follows.
    expect(said).toBe('Released 2 provider wait(s) for main:\n  a — held with no end stated (pending)\n' +
      '  b — held until 2026-12-06T12:00:00.000Z (in-process override)');
  });

  test('a release chosen in another session than the one open now is refused, and nothing is released', () => {
    const { app, released } = recordingApp();
    // Chosen in session s0, and s1 is open now: the same-named agent there keeps its wait.
    const stale = releaseProviderWaitFor(app as never, { agent: 'main', model: 'test-model', sessionId: 's0' }, { via: 'webui' });
    expect(stale.refused).toBe(true);
    expect(text(stale)).toBe('/release-provider-wait refused: it was chosen in session s0, and session s1 is open now. ' +
      'Nothing changed; choose again in session s1.');
    // While a switch is under way, no session is sure.
    const switching = releaseProviderWaitFor({ ...app, switching: true } as never,
      { agent: 'main', model: 'test-model', sessionId: 's1' }, { via: 'webui' });
    expect(switching.refused).toBe(true);
    expect(released).toEqual([]);

    // A host that can't say which session is open refuses any stamped release.
    const unknown = releaseProviderWaitFor({ ...app, frameworkSessionId: undefined } as never,
      { agent: 'main', model: 'test-model', sessionId: 's1' }, { via: 'webui' });
    expect(unknown.refused).toBe(true);
    expect(text(unknown)).toBe("/release-provider-wait refused: it was chosen in session s1, and this host can't say " +
      'which session is open. Nothing changed.');
    expect(released).toEqual([]);

    expect(text(releaseProviderWaitFor(app as never, { agent: 'main', model: 'test-model', sessionId: 's1' }, { via: 'webui' })))
      .toContain('(recorded)');
    expect(released).toEqual([['main', 'test-model', 'webui']]);
  });

  test('while a session switch is under way, the typed command and an unstamped release are refused too, and nothing is released', () => {
    const { app, released } = recordingApp();
    const switchingApp = { ...app, switching: true } as never;
    const typed = handleCommand('/release-provider-wait main test-model', switchingApp);
    expect(typed.refused).toBe(true);
    expect(text(typed)).toBe('/release-provider-wait refused: a session switch is under way. Nothing changed; ' +
      'try again once the switch has finished.');
    expect(releaseProviderWaitFor(switchingApp, { agent: 'main', model: 'test-model' }, { via: 'webui' }).refused).toBe(true);
    expect(released).toEqual([]);
  });

  test("while the host is quiesced for a release switch, the typed command and the Release button's frame are refused, and nothing is released", () => {
    const { app, released } = recordingApp();
    const quiesced = {
      ...app,
      framework: { ...app.framework, getHostModeStatus: () => ({ quiesced: true, reason: switchQuiesceReason('0.15.0') }) },
    } as never;
    const typed = handleCommand('/release-provider-wait main test-model', quiesced);
    expect(typed.refused).toBe(true);
    expect(text(typed)).toStartWith('/release-provider-wait refused: this host is quiesced for a release switch.');
    const stamped = releaseProviderWaitFor(quiesced, { agent: 'main', model: 'test-model', sessionId: 's1' }, { via: 'webui' });
    expect(stamped.refused).toBe(true);
    // The frame is answered before it reaches the release, as the other session-changing frames are.
    const reply = releaseQuiesceRefusalFor(quiesced,
      { type: 'release-provider-wait', agent: 'main', model: 'test-model', sessionId: 's1', corrId: 'c1' });
    expect(reply).toMatchObject({ type: 'command-result', corrId: 'c1' });
    expect(released).toEqual([]);
    // A quiesce that isn't a switch's (an operator's own) doesn't stop a release.
    const own = { ...app, framework: { ...app.framework, getHostModeStatus: () => ({ quiesced: true, reason: 'maintenance' }) } };
    expect(releaseProviderWaitFor(own as never, { agent: 'main', model: 'test-model' }, { via: 'webui' }).refused).toBeUndefined();
    expect(released).toHaveLength(1);
  });

  describe('over the wire', () => {
    const USER = 'admin';
    const PASS = 'open-sesame';
    let dir: string;
    let webUi: WebUiModule;
    let port: number;

    beforeAll(async () => {
      dir = mkdtempSync(join(tmpdir(), 'release-provider-wait-webui-'));
      writeFileSync(join(dir, 'index.html'), '<!doctype html><title>t</title>');
      webUi = new WebUiModule({ port: 0, host: '127.0.0.1', basicAuth: { username: USER, password: PASS }, staticDir: dir });
      await webUi.start({} as ModuleContext);
      port = __getSharedServerPortForTests()!;
    });

    afterAll(async () => {
      await webUi.stop();
      await stopWebUiServer();
      rmSync(dir, { recursive: true, force: true });
    });

    test('a full Web UI client releases, named as its basic-auth user', async () => {
      const { app, released } = recordingApp();
      webUi.setApp(app as never);
      const ws = new WebSocket(`ws://127.0.0.1:${port}/ws`, {
        headers: { origin: `http://127.0.0.1:${port}`, authorization: `Basic ${Buffer.from(`${USER}:${PASS}`).toString('base64')}` },
      } as unknown as undefined);
      const results: Array<{ corrId?: string; lines?: Array<{ text: string }> }> = [];
      ws.addEventListener('message', (e) => {
        const m = JSON.parse(String(e.data));
        if (m.type === 'command-result') results.push(m);
      });
      try {
        await new Promise<void>((resolve, reject) => {
          ws.addEventListener('open', () => resolve());
          ws.addEventListener('error', (e) => reject(e as unknown as Error));
        });
        ws.send(JSON.stringify({ type: 'command', command: '/release-provider-wait main test-model', corrId: 'r' }));
        await until(() => results.some((r) => r.corrId === 'r'), 'the command result');
        expect(released).toEqual([['main', 'test-model', `${USER} (webui)`]]);
        expect(results.find((r) => r.corrId === 'r')!.lines!.map((l) => l.text).join('\n')).toContain('(recorded)');
      } finally {
        ws.close();
      }
    });

    test("the Release button's frame releases the model exactly as recorded, with a space in it", async () => {
      const { app, released } = recordingApp();
      webUi.setApp(app as never);
      const ws = new WebSocket(`ws://127.0.0.1:${port}/ws`, {
        headers: { origin: `http://127.0.0.1:${port}`, authorization: `Basic ${Buffer.from(`${USER}:${PASS}`).toString('base64')}` },
      } as unknown as undefined);
      const answers: Array<{ type: string; corrId?: string; lines?: Array<{ text: string }> }> = [];
      ws.addEventListener('message', (e) => {
        const m = JSON.parse(String(e.data));
        if (m.type === 'command-result' || m.type === 'error') answers.push(m);
      });
      try {
        await new Promise<void>((resolve, reject) => {
          ws.addEventListener('open', () => resolve());
          ws.addEventListener('error', (e) => reject(e as unknown as Error));
        });
        ws.send(JSON.stringify({ type: 'release-provider-wait', agent: 'main', model: 'alpha ', sessionId: 's1', corrId: 'b' }));
        await until(() => answers.length > 0, 'the answer');
        expect(answers[0]!.type).toBe('command-result');
        expect(answers[0]!.corrId).toBe('b');
        expect(released).toEqual([['main', 'alpha ', `${USER} (webui)`]]);
        expect(answers[0]!.lines!.map((l) => l.text).join('\n')).toContain('"alpha " — held until');
      } finally {
        ws.close();
      }
    });

    test("a Release chosen in another session is refused over the wire, and /healthz names the session it was read in", async () => {
      const { app, released } = recordingApp();
      webUi.setApp(app as never);
      const authorization = `Basic ${Buffer.from(`${USER}:${PASS}`).toString('base64')}`;
      const health = await (await fetch(`http://127.0.0.1:${port}/healthz`, { headers: { authorization } })).json() as { sessionId?: string };
      expect(health.sessionId).toBe('s1');

      const ws = new WebSocket(`ws://127.0.0.1:${port}/ws`, {
        headers: { origin: `http://127.0.0.1:${port}`, authorization },
      } as unknown as undefined);
      const answers: Array<{ type: string; corrId?: string; message?: string; lines?: Array<{ text: string }> }> = [];
      ws.addEventListener('message', (e) => {
        const m = JSON.parse(String(e.data));
        if (m.type === 'command-result' || m.type === 'error') answers.push(m);
      });
      try {
        await new Promise<void>((resolve, reject) => {
          ws.addEventListener('open', () => resolve());
          ws.addEventListener('error', (e) => reject(e as unknown as Error));
        });
        // Clicked in session s0; s1 was opened while the confirmation was up.
        ws.send(JSON.stringify({ type: 'release-provider-wait', agent: 'main', model: 'test-model', sessionId: 's0', corrId: 'stale' }));
        await until(() => answers.some((a) => a.corrId === 'stale'), 'the stale answer');
        const stale = answers.find((a) => a.corrId === 'stale')!;
        expect(stale.type).toBe('command-result');
        expect(stale.lines!.map((l) => l.text).join('\n')).toBe('release-provider-wait refused: it was chosen in session s0, ' +
          'and session s1 is open now. Nothing changed; choose again in session s1.');
        // A frame that names no session isn't a release.
        ws.send(JSON.stringify({ type: 'release-provider-wait', agent: 'main', model: 'test-model', corrId: 'bare' }));
        await until(() => answers.length >= 2, 'the unstamped answer');
        expect(answers[1]!.type).toBe('error');
        // Refused before it is read, it still carries its corrId, so its answer row ends on it.
        expect(answers[1]!.corrId).toBe('bare');
        expect(released).toEqual([]);
      } finally {
        ws.close();
      }
    });

    test("a headless socket's client is refused, whatever its frame claims", async () => {
      const data = mkdtempSync(join(tmpdir(), 'release-provider-wait-headless-'));
      const child = spawn(process.execPath, [join(import.meta.dir, 'mock-headless-command-child.ts')], {
        env: { ...process.env, DATA_DIR: data }, stdio: 'ignore',
      });
      try {
        await until(() => existsSync(join(data, 'ipc.sock')), 'the socket');
        const socket = await connectWhenAccepting(join(data, 'ipc.sock'));
        const events: Array<Record<string, unknown>> = [];
        let buffer = '';
        socket.setEncoding('utf8');
        socket.on('data', (chunk: string) => {
          buffer += chunk;
          for (let at = buffer.indexOf('\n'); at >= 0; at = buffer.indexOf('\n')) {
            if (buffer.slice(0, at).trim()) events.push(JSON.parse(buffer.slice(0, at)));
            buffer = buffer.slice(at + 1);
          }
        });
        await until(() => events.some((e) => e.type === 'lifecycle' && e.phase === 'ready'), 'ready');
        const frames = [
          { corrId: 'admin', admin: true },
          { corrId: 'fleet', from: 'fleet', admin: true },
          { corrId: 'console', from: 'console', admin: true, requester: { via: 'host-console' } },
        ];
        for (const frame of frames) {
          socket.write(`${JSON.stringify({ type: 'command', command: '/release-provider-wait fixture *', ...frame })}\n`);
          await until(() => events.some((e) => e.type === 'command-done' && e.corrId === frame.corrId), frame.corrId);
          const done = events.find((e) => e.type === 'command-done' && e.corrId === frame.corrId)!;
          expect(done.refused).toBe(true);
          expect(done.error).toBeUndefined();
          expect(events.find((e) => e.type === 'command-output' && e.corrId === frame.corrId)?.text)
            .toStartWith('/release-provider-wait is refused here');
        }
        expect(existsSync(join(data, 'released'))).toBe(false);
        socket.destroy();
      } finally {
        child.kill('SIGKILL');
        rmSync(data, { recursive: true, force: true });
      }
    }, 20_000);
  });
});

describe('a loopback Web UI with no basicAuth (existing host behaviour, stated plainly)', () => {
  let dir: string;
  let webUi: WebUiModule;
  let port: number;

  beforeAll(async () => {
    dir = mkdtempSync(join(tmpdir(), 'release-provider-wait-loopback-'));
    writeFileSync(join(dir, 'index.html'), '<!doctype html><title>t</title>');
    webUi = new WebUiModule({ port: 0, host: '127.0.0.1', staticDir: dir });
    await webUi.start({} as ModuleContext);
    port = __getSharedServerPortForTests()!;
  });

  afterAll(async () => {
    await webUi.stop();
    await stopWebUiServer();
    rmSync(dir, { recursive: true, force: true });
  });

  test('a client on loopback is full-authority without credentials, and its Release releases, named operator (webui)', async () => {
    const { app, released } = recordingApp();
    webUi.setApp(app as never);
    const ws = new WebSocket(`ws://127.0.0.1:${port}/ws`, {
      headers: { origin: `http://127.0.0.1:${port}` },
    } as unknown as undefined);
    const answers: Array<{ type: string; corrId?: string }> = [];
    ws.addEventListener('message', (e) => {
      const m = JSON.parse(String(e.data));
      if (m.type === 'command-result' || m.type === 'error') answers.push(m);
    });
    try {
      await new Promise<void>((resolve, reject) => {
        ws.addEventListener('open', () => resolve());
        ws.addEventListener('error', (e) => reject(e as unknown as Error));
      });
      ws.send(JSON.stringify({ type: 'release-provider-wait', agent: 'main', model: 'test-model', sessionId: 's1', corrId: 'l' }));
      await until(() => answers.some((a) => a.corrId === 'l'), 'the answer');
      expect(answers.find((a) => a.corrId === 'l')!.type).toBe('command-result');
      expect(released).toEqual([['main', 'test-model', 'operator (webui)']]);
    } finally {
      ws.close();
    }
  });
});
