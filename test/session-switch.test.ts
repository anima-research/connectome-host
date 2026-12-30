import { expect, spyOn, test } from 'bun:test';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, rmSync, statSync, utimesSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { JsStore } from '@animalabs/chronicle';
import { createBranchState, handleCommand } from '../src/commands.js';
import { NoticesModule } from '../src/modules/notices-module.js';
import { SessionManager } from '../src/session-manager.js';
import { switchSessionSteps } from '../src/session-switch.js';

function recorder(opts: { during?: Partial<Record<'stopOld' | 'make', () => void>>; nextStop?: () => Promise<void>; makeFails?: boolean; notices?: NoticesModule } = {}) {
  const calls: string[] = [];
  const next = {
    getModule: (name: string) => name === 'notices' ? opts.notices : undefined,
    getStore: () => ({ isClosed: () => false, close: () => { calls.push('store closed'); } }),
    stop: async () => {
      calls.push('next.stop');
      await opts.nextStop?.();
    },
  };
  const steps = {
    stopOld: async () => { calls.push('stopOld'); opts.during?.stopOld?.(); },
    make: async () => {
      calls.push('make');
      opts.during?.make?.();
      if (opts.makeFails) throw new Error('injected make failure');
      return next;
    },
    install: (made: typeof next) => { calls.push(made === next ? 'install' : 'install(other)'); },
    stopServer: async () => { calls.push('stopServer'); },
  };
  return { calls, steps };
}

test('a switch with the host running stops the old framework, makes the new one and installs it', async () => {
  const app = {};
  const { calls, steps } = recorder();
  await switchSessionSteps(app, steps);
  expect(calls).toEqual(['stopOld', 'make', 'install']);
});

test('a switch asked for once the host is stopping is refused, and stops nothing', async () => {
  const app = { stopping: true };
  const { calls, steps } = recorder();
  await expect(switchSessionSteps(app, steps)).rejects.toThrow('the host is stopping, so it starts no session switch');
  expect(calls).toEqual([]);
});

test('a stop that begins while the old framework stops leaves the switch making nothing', async () => {
  const app: { stopping?: boolean } = {};
  const { calls, steps } = recorder({ during: { stopOld: () => { app.stopping = true; } } });
  await switchSessionSteps(app, steps);
  expect(calls).toEqual(['stopOld']);
});

test('R2-1: a stop during make drains the new framework before stopping it and the Web UI server', async () => {
  const app: { stopping?: boolean } = {};
  const notices = new NoticesModule({});
  const { calls, steps } = recorder({ during: { make: () => { app.stopping = true; } }, notices });
  spyOn(notices, 'drainHome').mockImplementation(async () => {
    await Promise.resolve();
    calls.push('notices drained');
  });
  expect(await switchSessionSteps(app, steps)).toBe(false);
  expect(calls).toEqual(['stopOld', 'make', 'notices drained', 'next.stop', 'stopServer']);
});

test('when stopping the made framework fails, the server still closes, the failure reaches the caller, and the switch logs it', async () => {
  const app: { stopping?: boolean } = {};
  const { calls, steps } = recorder({
    during: { make: () => { app.stopping = true; } },
    nextStop: async () => { throw new Error('injected stop failure'); },
  });
  const lines: string[] = [];
  await expect(switchSessionSteps(app, steps, (line) => lines.push(line))).rejects.toThrow('injected stop failure');
  expect(calls).toEqual(['stopOld', 'make', 'next.stop', 'store closed', 'stopServer']);
  expect(lines).toEqual([expect.stringContaining('stopping the framework the switch had made failed: injected stop failure')]);
});

test('R4-3: cleanup labels a failed stop during an abandoned switch, not a failed setup', async () => {
  const app: { stopping?: boolean } = {};
  const error = new Error('injected stop failure');
  const { steps } = recorder({
    during: { make: () => { app.stopping = true; } },
    nextStop: async () => { throw error; },
  });
  const log = spyOn(console, 'error').mockImplementation(() => {});
  try {
    await expect(switchSessionSteps(app, steps, () => {})).rejects.toThrow(error.message);
    expect(log.mock.calls).toEqual([['[framework] stopping the framework after an abandoned session switch:', error]]);
  } finally { log.mockRestore(); }
});

test('a making that fails once the stop has begun closes the Web UI server, and the failure reaches the caller', async () => {
  const app: { stopping?: boolean } = {};
  const { calls, steps } = recorder({ during: { make: () => { app.stopping = true; } }, makeFails: true });
  const lines: string[] = [];
  await expect(switchSessionSteps(app, steps, (line) => lines.push(line))).rejects.toThrow('injected make failure');
  expect(calls).toEqual(['stopOld', 'make', 'stopServer']);
  expect(lines).toEqual([expect.stringContaining("making the switched-to session's framework failed: injected make failure")]);
});

test('a making that fails with the host running closes nothing, and the failure reaches the caller, with nothing logged by the switch', async () => {
  const app: { stopping?: boolean } = {};
  const { calls, steps } = recorder({ makeFails: true });
  const lines: string[] = [];
  await expect(switchSessionSteps(app, steps, (line) => lines.push(line))).rejects.toThrow('injected make failure');
  expect(calls).toEqual(['stopOld', 'make']);
  expect(lines).toEqual([]);
});

test('a switch asked for while another is under way is refused, saying how to go on, and starts nothing', async () => {
  const app: { switching?: boolean } = {};
  let release!: () => void;
  const held = new Promise<void>((resolve) => { release = resolve; });
  const first = recorder();
  const firstSwitch = switchSessionSteps(app, { ...first.steps, stopOld: async () => { first.calls.push('stopOld'); await held; } });
  const second = recorder();
  await expect(switchSessionSteps(app, second.steps))
    .rejects.toThrow("a session switch is under way, so this one isn't started; try again once it has finished");
  expect(second.calls).toEqual([]);
  release();
  await firstSwitch;
  expect(first.calls).toEqual(['stopOld', 'make', 'install']);
});

test('a switch after one whose making failed, or one the host\'s stop ended, isn\'t refused', async () => {
  const app: { stopping?: boolean; switching?: boolean } = {};
  await expect(switchSessionSteps(app, recorder({ makeFails: true }).steps)).rejects.toThrow('injected make failure');
  const after = recorder();
  await switchSessionSteps(app, after.steps);
  expect(after.calls).toEqual(['stopOld', 'make', 'install']);
  await switchSessionSteps(app, recorder({ during: { make: () => { app.stopping = true; } } }).steps);
  app.stopping = false;
  const again = recorder();
  await switchSessionSteps(app, again.steps);
  expect(again.calls).toEqual(['stopOld', 'make', 'install']);
});

test('a switch whose old framework\'s stop, install or server close throws doesn\'t refuse the next switch', async () => {
  const app: { stopping?: boolean; switching?: boolean } = {};
  const failing = (step: 'stopOld' | 'install' | 'stopServer') => {
    const { steps } = recorder({ during: { make: () => { if (step === 'stopServer') app.stopping = true; } }, makeFails: step === 'stopServer' });
    return { ...steps, [step]: async () => { throw new Error(`injected ${step} failure`); } };
  };
  for (const step of ['stopOld', 'install', 'stopServer'] as const) {
    app.stopping = false;
    await expect(switchSessionSteps(app, failing(step), () => {})).rejects.toThrow(`injected ${step} failure`);
    app.stopping = false;
    const next = recorder();
    await switchSessionSteps(app, next.steps);
    expect(next.calls).toEqual(['stopOld', 'make', 'install']);
  }
});

/** A switch that can go back to its earlier session: the two sessions' steps, each failing as told. */
function returning(opts: { fails: string[]; stopsAt?: string }) {
  const app: Parameters<typeof switchSessionSteps>[0] = {};
  const calls: string[] = [];
  const lines: string[] = [];
  const step = async (what: string): Promise<void> => {
    calls.push(what);
    if (opts.stopsAt === what) app.stopping = true;
    if (opts.fails.includes(what)) throw new Error(`injected ${what} failure`);
  };
  const opening = (name: string) => ({
    make: async () => {
      await step(`make ${name}`);
      return { getModule: () => undefined, getStore: () => ({ isClosed: () => true, close: () => {} }), stop: () => step(`stop ${name}`) };
    },
    install: () => step(`install ${name}`),
  });
  const run = () => switchSessionSteps(app, {
    stopOld: () => step('stopOld'),
    ...opening('new'),
    stopServer: () => step('stopServer'),
    back: { session: 'session first [s1]', stopFailed: () => step('stopFailed'), ...opening('old') },
  }, (line) => lines.push(line));
  return { app, calls, lines, run };
}

const WENT_BACK = 'The host went back to session first [s1].';

for (const [what, fails, error, calls, noSession] of [
  ['whose making fails opens the earlier session again', ['make new'], `injected make new failure. ${WENT_BACK}`,
    ['stopOld', 'make new', 'stopFailed', 'make old', 'install old'], false],
  ['whose start fails stops the new framework, then opens the earlier session again', ['install new'], `injected install new failure. ${WENT_BACK}`,
    ['stopOld', 'make new', 'install new', 'stopFailed', 'make old', 'install old'], false],
  ['that can\'t go back either says both failures and that no session is open', ['make new', 'install old'],
    'injected make new failure, and going back to session first [s1] failed too: injected install old failure. No session is open; /session switch can try again.',
    ['stopOld', 'make new', 'stopFailed', 'make old', 'install old'], true],
  ['that fails before the earlier framework has stopped opens nothing', ['stopOld'], 'injected stopOld failure', ['stopOld'], undefined],
] as const) {
  test(`a switch ${what}`, async () => {
    const back = returning({ fails: [...fails] });
    const failure = await back.run().then(() => null, (e: Error) => e);
    expect(failure?.message).toBe(error);
    expect(back.calls).toEqual([...calls]);
    expect(back.app.noSession).toBe(noSession as boolean);
    expect(back.app.switching).toBe(false);
  });
}

for (const [when, stopsAt, fails, calls, madeStopFailed] of [
  ['the switched-to session\'s framework is made', 'make new', ['make new'], ['stopOld', 'make new', 'stopServer'], false],
  ['the switched-to session\'s framework starts', 'install new', ['install new'], ['stopOld', 'make new', 'install new'], false],
  ['the framework that didn\'t start stops', 'stopFailed', ['install new'], ['stopOld', 'make new', 'install new', 'stopFailed'], false],
  ['the earlier session\'s framework is made again', 'make old', ['make new'], ['stopOld', 'make new', 'stopFailed', 'make old', 'stop old', 'stopServer'], false],
  ['the earlier session\'s framework, which then fails to stop, is made again', 'make old', ['make new', 'stop old'],
    ['stopOld', 'make new', 'stopFailed', 'make old', 'stop old', 'stopServer'], true],
  ['the earlier session\'s framework fails to be made again', 'make old', ['make new', 'make old'], ['stopOld', 'make new', 'stopFailed', 'make old', 'stopServer'], false],
  ['the earlier session\'s framework fails to start again', 'install old', ['make new', 'install old'], ['stopOld', 'make new', 'stopFailed', 'make old', 'install old'], false],
] as const) {
  test(`a stop of the host that begins while ${when} wins over going back`, async () => {
    const back = returning({ stopsAt, fails: [...fails] });
    const log = spyOn(console, 'error').mockImplementation(() => {});
    try {
      await expect(back.run()).rejects.toThrow(/^injected (make|install) new failure$/);
    } finally { log.mockRestore(); }
    expect(back.calls).toEqual([...calls]);
    expect(await back.app.switchSettled).toEqual({ madeStopFailed });
  });
}

test('a stop of the host that begins while the earlier session\'s framework starts again lets it finish, and the switch says it went back', async () => {
  const back = returning({ stopsAt: 'install old', fails: ['make new'] });
  await expect(back.run()).rejects.toThrow(`injected make new failure. ${WENT_BACK}`);
  expect(back.calls).toEqual(['stopOld', 'make new', 'stopFailed', 'make old', 'install old']);
  expect(back.app.noSession).toBe(false);
});

test('/session new leaves the session that runs active until the switch has opened the new one', () => {
  const sessions = new SessionManager(mkdtempSync(join(tmpdir(), 'session-switch-')));
  const running = sessions.createSession('running');
  const app = { sessionManager: sessions, branchState: createBranchState(), framework: { getHostModeStatus: () => ({ quiesced: false }) } } as unknown as Parameters<typeof handleCommand>[1];
  const { switchToSessionId } = handleCommand('/session new later', app);
  expect(sessions.findSession('later')?.id).toBe(switchToSessionId!);
  expect(sessions.getActiveSession()?.id).toBe(running.id);
});

test('/session switch opens the session the index names active when a failed switch left none open', () => {
  const sessions = new SessionManager(mkdtempSync(join(tmpdir(), 'session-switch-')));
  const only = sessions.createSession('only');
  const app = { sessionManager: sessions, branchState: createBranchState(), framework: { getHostModeStatus: () => ({ quiesced: false }) } } as unknown as Parameters<typeof handleCommand>[1];
  expect(handleCommand('/session switch only', app).lines.map((l) => l.text)).toEqual(['Already on session "only".']);
  app.noSession = true;
  expect(handleCommand('/session switch only', app).switchToSessionId).toBe(only.id);
  mkdirSync(sessions.getStorePath(only.id));
  const refused = handleCommand('/session switch only', app).lines[0]!.text;
  expect(refused).toStartWith(`Session "only" [${only.id}] wasn't started: its store directory, `);
});

test.skipIf(process.getuid?.() === 0)('a choice the index couldn\'t be given is saved by the check before the next switch, with when it was opened, for a start that follows', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'session-switch-'));
  const sessions = new SessionManager(dir);
  const first = sessions.createSession('first');
  const opened = sessions.createSession('opened', false);
  const onDisk = () => new SessionManager(dir).getActiveSession()?.id;
  await Bun.sleep(5);
  chmodSync(join(dir, 'sessions.json'), 0o444);
  sessions.activateOpened(opened);
  const { id, lastAccessedAt } = sessions.getActiveSession()!;
  expect(id).toBe(opened.id);
  expect(lastAccessedAt > opened.lastAccessedAt).toBe(true);
  expect(() => sessions.checkWritable()).toThrow('can\'t be written');
  expect(onDisk()).toBe(first.id);
  chmodSync(join(dir, 'sessions.json'), 0o644);
  sessions.checkWritable();
  expect(onDisk()).toBe(opened.id);
  expect(sessions.unsavedWarning()).toBeNull();
  expect(new SessionManager(dir).getActiveSession()!.lastAccessedAt).toBe(lastAccessedAt);
});

test('the check before a switch writes nothing to an index that can be written, and refuses one that is gone', () => {
  const dir = mkdtempSync(join(tmpdir(), 'session-switch-'));
  const sessions = new SessionManager(dir);
  sessions.createSession('first');
  const index = join(dir, 'sessions.json');
  utimesSync(index, 1, 1);
  sessions.checkWritable();
  expect(statSync(index).mtimeMs).toBe(1000);
  rmSync(index);
  expect(() => sessions.checkWritable()).toThrow('can\'t be written');
  expect(existsSync(index)).toBe(false);
});

test('a session is deleted only once its store is closed or collected, and the record of open stores doesn\'t hold one', async () => {
  const sessions = new SessionManager(mkdtempSync(join(tmpdir(), 'session-switch-')));
  sessions.createSession('running');
  const open = (name: string) => {
    const { id } = sessions.createSession(name, false);
    const store = JsStore.openOrCreate({ path: sessions.getStorePath(id) });
    sessions.storeOpened(id, store);
    return { id, store };
  };
  const refused = 'whose store this host still has open';
  const owner = open('owned');
  const dropped = (() => open('dropped').id)();
  expect(() => sessions.deleteSession(dropped)).toThrow(refused);
  const released = (): boolean => {
    try { JsStore.open({ path: sessions.getStorePath(dropped) }).close(); return true; } catch { return false; }
  };
  for (let i = 0; i < 100 && !released(); i++) { await Bun.sleep(10); Bun.gc(true); }
  expect(released()).toBe(true);
  sessions.deleteSession(dropped);
  expect(existsSync(sessions.getStorePath(dropped))).toBe(false);

  expect(() => sessions.deleteSession(owner.id)).toThrow(refused);
  const { stores } = sessions as unknown as { stores: Map<string, unknown> };
  expect([...stores.keys()]).toEqual([owner.id]);
  owner.store.close();
  const latest = open('latest');
  expect([...stores.keys()]).toEqual([latest.id]);
  sessions.deleteSession(owner.id);
  latest.store.close();
  sessions.deleteSession(latest.id);
  expect(stores.size).toBe(0);
});

test('/session new and /session switch during a switch are refused before any session is made or made active', () => {
  const sessions = new SessionManager(mkdtempSync(join(tmpdir(), 'session-switch-')));
  const running = sessions.createSession('running');
  const other = sessions.createSession('other');
  sessions.setActiveSession(running.id);
  const app = { switching: true, sessionManager: sessions, branchState: createBranchState() } as unknown as Parameters<typeof handleCommand>[1];
  const refusal = (what: string) => `${what} refused: a session switch is under way. Nothing changed; try again once the switch has finished.`;
  for (const [line, what] of [['/session new later', '/session new'], [`/session switch ${other.id}`, '/session switch']] as const) {
    const answer = handleCommand(line, app);
    expect(answer.lines.map((l) => l.text)).toEqual([refusal(what)]);
    expect(answer.switchToSessionId).toBeUndefined();
  }
  expect(sessions.listSessions().map((s) => s.name).sort()).toEqual(['other', 'running']);
  expect(sessions.getActiveSession()?.id).toBe(running.id);
});
