import { afterEach, describe, expect, test } from 'bun:test';
import { spawn, type ChildProcess } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { JsStore } from '@animalabs/chronicle';
import { connectWhenAccepting } from './ipc-connect.js';
import { SessionManager } from '../src/session-manager.js';
import {
  appendJournal, childrenFilePath, copyItemName, copyLabelPath, installPaths, moveCurrent, readCurrent, readJournal,
  readRecord, switchQuiesceReason, writeJsonAtomic, type ChildrenFile,
} from '../src/update/contract.js';
import { releaseEntry } from '../src/update/launcher.js';
import type { SwitchRequest } from '../src/update/quiesce.js';
import { TRIAL_LOG_LINES, type TrialLog } from '../src/update/trial-log.js';
import { hostModeRecord, writeHostModeRecord } from './host-mode-record.js';
import { unstamped } from './unstamped.js';

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');

const RECIPE = {
  name: 'Update commit',
  agent: { name: 'commit', systemPrompt: 'never asked to infer in this test' },
  modules: { subagents: false, lessons: false, retrieval: false, wake: false, workspace: false },
};

const dirs: string[] = [];
const hosts: ChildProcess[] = [];

function childPids(dir: string): number[] {
  const pids: unknown[] = [];
  try {
    pids.push(...(readRecord<ChildrenFile>(childrenFilePath(join(dir, 'data')), 'children file')?.children ?? []).map((c) => c.pid));
  } catch { }
  try {
    pids.push(Number(readFileSync(join(dir, 'data', 'kid', 'headless.pid'), 'utf8').trim()));
  } catch { }
  return pids.filter((pid): pid is number => typeof pid === 'number' && Number.isSafeInteger(pid) && pid > 0);
}

afterEach(async () => {
  for (const host of hosts.splice(0)) {
    if (host.exitCode !== null || host.signalCode !== null) continue;
    const exited = new Promise<void>((done) => host.once('exit', () => done()));
    host.kill('SIGTERM');
    if (await Promise.race([exited.then(() => true), Bun.sleep(15_000).then(() => false)])) continue;
    host.kill('SIGKILL');
    await exited;
  }
  // Children run detached, so one its parent couldn't stop, as after a SIGKILL,
  // outlives it.
  for (const dir of dirs.splice(0)) {
    for (const pid of childPids(dir)) {
      try { process.kill(pid, 'SIGKILL'); } catch { }
    }
    rmSync(dir, { recursive: true, force: true });
  }
});

function startHost(
  dir: string, index: string, root: string | null, modules: Record<string, unknown> = {}, recipeFields: Record<string, unknown> = {},
  kid = false, more: Record<string, string> = {}, preloads: string[] = [],
): { host: ChildProcess; stderr: () => string; stdout: () => string; exit: Promise<number | null> } {
  const recipe = kid ? join(dir, 'kid.json') : join(dir, 'recipe.json');
  if (!kid) writeFileSync(recipe, JSON.stringify({ ...RECIPE, ...recipeFields, modules: { ...RECIPE.modules, ...modules } }));
  const env: Record<string, string | undefined> = {
    ...process.env, ANTHROPIC_API_KEY: 'sk-test-update-commit', DATA_DIR: kid ? join(dir, 'data', 'kid') : join(dir, 'data'), ...more,
  };
  if (root !== null) env.CONNECTOME_INSTALL_ROOT = root;
  else delete env.CONNECTOME_INSTALL_ROOT;
  delete env.NO_UPDATE_NOTIFIER;
  if (more.CONNECTOME_SUPERVISED === undefined) delete env.CONNECTOME_SUPERVISED;
  const host = spawn('bun', [...preloads.flatMap((preload) => ['--preload', preload]), index, recipe, '--headless'], {
    cwd: dir,
    env,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  hosts.push(host);
  let err = '';
  let out = '';
  host.stderr!.on('data', (chunk) => { err += String(chunk); });
  host.stdout!.on('data', (chunk) => { out += String(chunk); });
  // 'close' comes once the host has exited and its stdio is all read.
  const exit = new Promise<number | null>((done) => host.once('close', (code) => done(code)));
  return { host, stderr: () => unstamped(err), stdout: () => unstamped(out), exit };
}

async function until(check: () => boolean, ms: number, label: string): Promise<void> {
  const deadline = Date.now() + ms;
  while (!check()) {
    if (Date.now() > deadline) throw new Error(`Timed out: ${label}`);
    await Bun.sleep(25);
  }
}

function lineAfter(text: string, start: string): string {
  const lines = text.split('\n');
  const at = lines.findIndex((line) => line.startsWith(start));
  expect(at).toBeGreaterThanOrEqual(0);
  return lines[at + 1] ?? '';
}

function workingServer(dir: string): string {
  const server = join(dir, 'working-mcpl.mjs');
  writeFileSync(server, [
    "import { createInterface } from 'node:readline';",
    "const send = (m) => process.stdout.write(JSON.stringify(m) + '\\n');",
    "createInterface({ input: process.stdin }).on('line', (line) => {",
    '  let msg; try { msg = JSON.parse(line); } catch { return; }',
    '  if (msg.id === undefined || msg.method === undefined) return;',
    "  if (msg.method === 'initialize') {",
    "    send({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: msg.params?.protocolVersion ?? '2025-06-18', capabilities: { tools: {} }, serverInfo: { name: 'working', version: '0.0.0' } } });",
    "  } else if (msg.method === 'tools/list') {",
    "    send({ jsonrpc: '2.0', id: msg.id, result: { tools: [] } });",
    '  } else {',
    "    send({ jsonrpc: '2.0', id: msg.id, result: {} });",
    '  }',
    '});',
  ].join('\n'));
  return server;
}

function install(): { dir: string; root: string; index: string; fleet: Record<string, unknown> } {
  const dir = mkdtempSync(join(tmpdir(), 'update-commit-e2e-'));
  dirs.push(dir);
  const root = join(dir, 'install');
  mkdirSync(join(root, 'releases', '9.9.8'), { recursive: true });
  symlinkSync(REPO_ROOT, join(root, 'releases', '9.9.9'));
  moveCurrent(root, '9.9.8');
  const kidRecipe = join(dir, 'kid.json');
  writeFileSync(kidRecipe, JSON.stringify({ ...RECIPE, name: 'Update commit child', agent: { ...RECIPE.agent, name: 'kid' } }));
  return {
    dir, root, index: join(root, 'releases', '9.9.9', 'src', 'index.ts'),
    fleet: { fleet: { children: [{ name: 'kid', recipe: kidRecipe }] } },
  };
}

function onTrial(dir: string, root: string): void {
  const { copy } = installPaths(root);
  const dataDir = join(dir, 'data');
  const name = copyItemName(0, dataDir);
  mkdirSync(join(copy, name), { recursive: true });
  const at = new Date().toISOString();
  writeJsonAtomic(copyLabelPath(copy), { v: 1, from: '9.9.8', at, items: [{ path: dataDir, name }], mark: 'm-1' });
  appendJournal(root, { at, step: 'trial-start', from: '9.9.8', to: '9.9.9', outcome: 'ok', mark: 'm-1' });
}

async function askSwitch(socketPath: string, request: SwitchRequest): Promise<{ ok: boolean; data?: Record<string, unknown>; error?: string }> {
  const socket = await connectWhenAccepting(socketPath);
  socket.setEncoding('utf8');
  const corrId = `switch-${request.op}`;
  try {
    return await new Promise((done) => {
      let buffer = '';
      socket.on('data', (chunk: string) => {
        buffer += chunk;
        for (let end = buffer.indexOf('\n'); end >= 0; end = buffer.indexOf('\n')) {
          const line = buffer.slice(0, end);
          buffer = buffer.slice(end + 1);
          let event: { type?: string; corrId?: string };
          try { event = JSON.parse(line); } catch { continue; }
          if (event.type === 'update-response' && event.corrId === corrId) done(event as never);
        }
      });
      socket.write(JSON.stringify({ type: 'subscribe', events: ['lifecycle'] }) + '\n');
      socket.write(JSON.stringify({ type: 'update-request', corrId, request }) + '\n');
    });
  } finally {
    socket.destroy();
  }
}

async function quiesceAndStop(dir: string, index: string, operator?: string): Promise<void> {
  for (const kid of [false, true]) {
    const dataDir = kid ? join(dir, 'data', 'kid') : join(dir, 'data');
    const { exit, stderr } = startHost(dir, index, null, {}, {}, kid);
    const socketPath = join(dataDir, 'ipc.sock');
    await until(() => existsSync(socketPath), 20_000, `the host serves its socket (stderr: ${stderr().slice(-1500)})`);
    if (operator === undefined) {
      expect(await askSwitch(socketPath, { op: 'quiesce', to: '9.9.9', waitMs: 5_000 }))
        .toMatchObject({ ok: true, data: { answered: true, drained: true, activeTurnAgents: [] } });
    }
    const socket = await connectWhenAccepting(socketPath);
    socket.write(JSON.stringify({ type: 'shutdown' }) + '\n');
    expect(await exit).toBe(0);
    socket.destroy();
    if (operator !== undefined) writeHostModeRecord(dataDir, operator);
    expect(hostModeRecord(dataDir)).toMatchObject({ quiesced: true, reason: operator ?? switchQuiesceReason('9.9.9') });
  }
}

function kidIn(dir: string): ChildrenFile['children'][number] | undefined {
  return readRecord<ChildrenFile>(childrenFilePath(join(dir, 'data')), 'children file')?.children.find((c) => c.name === 'kid');
}

describe('a host started from an install', () => {
  test('commits its release on a real start, and lists its fleet child in the children file until it stops it', async () => {
    const { dir, root, index, fleet } = install();
    onTrial(dir, root);
    const { exit } = startHost(dir, index, root, fleet);
    const socketPath = join(dir, 'data', 'ipc.sock');
    await until(() => existsSync(socketPath), 15_000, 'the host serves its socket');
    expect(readCurrent(root)).toBe('9.9.9');

    await until(() => typeof kidIn(dir)?.pid === 'number', 20_000, 'the children file lists the running child');
    expect(kidIn(dir)!.dataDir).toBe(join(dir, 'data', 'kid'));
    await until(() => existsSync(join(dir, 'data', 'kid', 'ipc.sock')), 20_000, 'the child serves its socket');
    expect(readJournal(root).map(({ step, from, to, outcome }) => ({ step, from, to, outcome }))).toEqual([
      { step: 'trial-start', from: '9.9.8', to: '9.9.9', outcome: 'ok' },
      { step: 'commit', from: '9.9.8', to: '9.9.9', outcome: 'ok' },
    ]);

    const socket = await connectWhenAccepting(socketPath);
    socket.write(JSON.stringify({ type: 'shutdown' }) + '\n');
    expect(await exit).toBe(0);
    socket.destroy();
    expect(kidIn(dir)!.pid).toBeNull();
    expect(readCurrent(root)).toBe('9.9.9');
  }, 60_000);

  test("a parent killed as soon as its child is spawned leaves the child in its store's record", async () => {
    const { dir, root, index, fleet } = install();
    onTrial(dir, root);
    const { host, exit } = startHost(dir, index, root, fleet);
    await until(() => typeof kidIn(dir)?.pid === 'number', 35_000, 'the children file lists the running child');
    const pid = kidIn(dir)!.pid;
    host.kill('SIGKILL');
    await exit;
    const sessions = new SessionManager(join(dir, 'data'));
    const store = JsStore.openOrCreate({ path: sessions.getStorePath(sessions.load().activeSessionId) });
    try {
      const record = store.getStateJson('modules/fleet/state') as { children?: Record<string, { pid: number | null }> } | null;
      expect(record?.children?.kid?.pid).toBe(pid);
    } finally {
      store.close();
    }
  }, 60_000);

  test('a trial whose MCPL server connects commits, so a working server reads as connected when the commit runs', async () => {
    const { dir, root, index } = install();
    onTrial(dir, root);
    const server = workingServer(dir);
    const { host, stderr, exit } = startHost(dir, index, root, {}, { mcpServers: { working: { command: process.execPath, args: [server] } } });
    await until(() => readJournal(root).some(({ step }) => step === 'commit'), 30_000, `the trial commits (stderr: ${stderr().slice(-1500)})`);
    expect(readCurrent(root)).toBe('9.9.9');
    expect(stderr()).not.toContain("wasn't connected when this release went to commit");
    expect(readJournal(root).map(({ step }) => step)).toEqual(['trial-start', 'commit']);
    // process.exit runs 'exit' listeners, and a signal nothing handles runs none,
    // so the SIGTERM waits until the host's handlers are on.
    const log = join(dir, 'data', 'headless.log');
    await until(() => existsSync(log) && readFileSync(log, 'utf-8').includes('socket listening at'), 30_000, 'headless listens');
    host.kill('SIGTERM');
    expect(await exit).toBe(0);
    expect(existsSync(installPaths(root).trialLog)).toBe(false);
  }, 60_000);

  test("a trial whose MCPL server doesn't connect stops before its commit, and says which", async () => {
    const { dir, root, index } = install();
    onTrial(dir, root);
    const server = join(dir, 'no-such-server');
    const { stderr, exit } = startHost(dir, index, root, {}, { mcpServers: { lost: { command: server } } });
    expect(await exit).toBe(1);
    expect(stderr()).toContain("The MCPL server lost wasn't connected when this release went to commit, so it starts none of its agents, and the next start goes back to 9.9.8: ");
    expect(readCurrent(root)).toBe('9.9.8');
    expect(readJournal(root).map(({ step }) => step)).toEqual(['trial-start']);
    const log = readRecord<TrialLog>(installPaths(root).trialLog, 'trial log');
    expect(log).toMatchObject({ v: 1, release: '9.9.9', mark: 'm-1' });
    expect(log!.lines.length).toBeGreaterThan(0);
    expect(log!.lines.length).toBeLessThanOrEqual(TRIAL_LOG_LINES);
    // A headless trial keeps each line with the time it was written (R1-4).
    for (const line of log!.lines) expect(unstamped(line)).not.toBe(line);
    const kept = log!.lines.map(unstamped);
    expect(kept.some((line) => line.startsWith("The MCPL server lost wasn't connected when this release went to commit"))).toBe(true);
    expect(kept.filter((line) => line.startsWith('Fatal error') || /^\s+at /.test(line))).toEqual([]);
    expect(stderr()).not.toContain('Fatal error');
    expect(lineAfter(stderr(), "The MCPL server lost wasn't connected")).not.toMatch(/^\s+at /);
    expect(statSync(installPaths(root).trialLog).mode & 0o777).toBe(0o600);
  }, 60_000);

  test("a trial commits with a server the release before hadn't connected either when it stopped, and says so", async () => {
    const { dir, root, index } = install();
    onTrial(dir, root);
    writeJsonAtomic(installPaths(root).mark, { v: 1, id: 'm-1', to: '9.9.9', why: 'update', at: new Date().toISOString(), connected: [] });
    const { host, stderr, stdout, exit } = startHost(dir, index, root, {}, { mcpServers: { lost: { command: join(dir, 'no-such-server') } } });
    await until(() => readJournal(root).some(({ step }) => step === 'commit'), 30_000, `the trial commits (stderr: ${stderr().slice(-1500)})`);
    expect(readCurrent(root)).toBe('9.9.9');
    const passed = "[update] The MCPL server lost isn't connected, and 9.9.8 hadn't connected it when it stopped either, so it doesn't hold this release's commit.";
    await until(() => stdout().includes(passed), 30_000, `the start names the server that didn't hold it (stdout: ${stdout().slice(-1500)})`);
    const log = join(dir, 'data', 'headless.log');
    await until(() => existsSync(log) && readFileSync(log, 'utf-8').includes('socket listening at'), 30_000, 'headless listens');
    host.kill('SIGTERM');
    expect(await exit).toBe(0);
  }, 60_000);

  test('an install with no current stops the start with a plain line too', async () => {
    const { dir, root, index } = install();
    rmSync(installPaths(root).current);
    const { stderr, exit } = startHost(dir, index, root);
    expect(await exit).toBe(1);
    expect(stderr()).toContain(`The install at ${root} has no \`current\` to say which release it runs on, so this host starts none of its agents. Run setup again.`);
    expect(stderr()).not.toContain('Fatal error');
    expect(lineAfter(stderr(), `The install at ${root} has no`)).not.toMatch(/^\s+at /);
  }, 60_000);

  test('a host started on its own keeps no children file, though its fleet starts a child', async () => {
    const { dir, fleet } = install();
    const { exit } = startHost(dir, join(REPO_ROOT, 'src', 'index.ts'), null, fleet);
    await until(() => existsSync(join(dir, 'data', 'kid', 'ipc.sock')), 30_000, 'the child serves its socket');
    expect(existsSync(childrenFilePath(join(dir, 'data')))).toBe(false);
    const socket = await connectWhenAccepting(join(dir, 'data', 'ipc.sock'));
    socket.write(JSON.stringify({ type: 'shutdown' }) + '\n');
    expect(await exit).toBe(0);
    socket.destroy();
    expect(existsSync(childrenFilePath(join(dir, 'data')))).toBe(false);
  }, 60_000);

  test('a root none of whose releases holds it is refused with a plain line before anything is written', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'update-commit-e2e-'));
    dirs.push(dir);
    const root = join(dir, 'install');
    mkdirSync(join(root, 'releases', '9.9.9'), { recursive: true });

    const { stderr, exit } = startHost(dir, join(REPO_ROOT, 'src', 'index.ts'), root);
    expect(await exit).toBe(1);
    expect(stderr()).toContain(`CONNECTOME_INSTALL_ROOT names the install at ${root}, but none of its releases holds this host`);
    expect(stderr()).not.toContain('Fatal error');
    expect(lineAfter(stderr(), 'CONNECTOME_INSTALL_ROOT names the install at')).not.toMatch(/^\s+at /);
    expect(existsSync(join(dir, 'data'))).toBe(false);
    expect(readCurrent(root)).toBeNull();
  }, 30_000);
});

describe('a host the switch quiesced before its stop', () => {
  async function startTrial(dir: string, root: string, index: string, fleet: Record<string, unknown>): Promise<string> {
    onTrial(dir, root);
    const { stderr, exit } = startHost(dir, index, root, fleet);
    await until(() => existsSync(join(dir, 'data', 'kid', 'ipc.sock')), 40_000, `the child serves its socket (stderr: ${stderr().slice(-1500)})`);
    expect(readJournal(root).map(({ step }) => step)).toEqual(['trial-start', 'commit']);
    expect(readCurrent(root)).toBe('9.9.9');
    const socket = await connectWhenAccepting(join(dir, 'data', 'ipc.sock'));
    socket.write(JSON.stringify({ type: 'shutdown' }) + '\n');
    expect(await exit).toBe(0);
    socket.destroy();
    return stderr();
  }

  test("boots quiesced, commits, and ends the switch's quiesce once framework.start() has run, in its fleet child too", async () => {
    const { dir, root, index, fleet } = install();
    const reason = switchQuiesceReason('9.9.9');
    await quiesceAndStop(dir, index);
    const stderr = await startTrial(dir, root, index, fleet);
    expect(stderr).toContain(`BOOTING QUIESCED (persisted: ${reason}`);
    expect(hostModeRecord(join(dir, 'data'))?.quiesced).toBe(false);
    expect(hostModeRecord(join(dir, 'data', 'kid'))?.quiesced).toBe(false);
  }, 120_000);

  test("an operator's quiesce stays through the switch's start, in its fleet child too", async () => {
    const { dir, root, index, fleet } = install();
    const reason = 'an operator checking the disk';
    await quiesceAndStop(dir, index, reason);
    const stderr = await startTrial(dir, root, index, fleet);
    expect(stderr).toContain(`BOOTING QUIESCED (persisted: ${reason}`);
    expect(hostModeRecord(join(dir, 'data'))).toMatchObject({ quiesced: true, reason });
    expect(hostModeRecord(join(dir, 'data', 'kid'))).toMatchObject({ quiesced: true, reason });
  }, 120_000);
});

describe("a host's update, on a real start", () => {
  test('reads the registry at start, logs a newer release once with its cost, and /update says the same over its socket', async () => {
    const { dir, root, index } = install();
    moveCurrent(root, '9.9.9');
    const running = (JSON.parse(readFileSync(join(REPO_ROOT, 'package.json'), 'utf-8')) as { version: string }).version;
    const asked: string[] = [];
    const registry = Bun.serve({
      port: 0,
      fetch: (request) => {
        asked.push(new URL(request.url).pathname);
        return Response.json({ versions: { [running]: {}, '99.0.0': { connectomeRelease: { breaking: true, cacheWrite: false } } } });
      },
    });
    try {
      const { stderr } = startHost(dir, index, root, {}, {}, false, {
        CONNECTOME_UPDATE_CHECK: '1', npm_config_registry: `http://127.0.0.1:${registry.port}`,
      });
      await until(() => stderr().includes('[update] Notes:'), 20_000, 'the start logs the notice');
      expect(stderr()).toContain(`[update] connectome-host 99.0.0 is out; this host runs ${running}.\n[update] Breaking: 99.0.0.`);
      expect(asked).toEqual(['/@animalabs%2fconnectome-host']);

      const socketPath = join(dir, 'data', 'ipc.sock');
      await until(() => existsSync(socketPath), 15_000, 'the host serves its socket');
      const socket = await connectWhenAccepting(socketPath);
      const said: string[] = [];
      let buffered = '';
      let health: { update?: Record<string, unknown> } | null = null;
      socket.on('data', (chunk) => {
        buffered += String(chunk);
        for (let at = buffered.indexOf('\n'); at >= 0; at = buffered.indexOf('\n')) {
          const event = JSON.parse(buffered.slice(0, at)) as { type?: string; text?: string; corrId?: string; data?: unknown };
          buffered = buffered.slice(at + 1);
          if (event.type === 'command-output' && typeof event.text === 'string') said.push(event.text);
          if (event.type === 'panel-response' && event.corrId === 'h1') health = event.data as typeof health;
        }
      });
      socket.write(JSON.stringify({ type: 'command', command: '/update' }) + '\n');
      await until(() => said.some((line) => line.startsWith('To take it:')), 15_000, '/update answers');
      expect(said).toContain(`connectome-host 99.0.0 is out; this host runs ${running}.`);
      expect(said).toContain('Notes: https://github.com/anima-research/connectome-host/blob/v99.0.0/CHANGELOG.md');
      expect(asked).toHaveLength(2);
      expect(stderr().split('is out; this host runs').length).toBe(2);
      socket.write(JSON.stringify({ type: 'panel-request', op: 'health', corrId: 'h1' }) + '\n');
      await until(() => health !== null, 15_000, 'the health snapshot answers');
      expect(health!.update).toMatchObject({
        running, install: true, checks: true, installed: null, goBack: null, restart: null, lastSwitch: null,
        check: { ok: true, candidate: '99.0.0', costs: [{ version: '99.0.0', breaking: true, cacheWrite: false }] },
      });
      socket.destroy();
    } finally {
      registry.stop(true);
    }
  }, 60_000);

  test('/update restart quiesces a headless host, writes the mark with the MCPL servers it had connected, and exits 75, for the next start to switch', async () => {
    const { dir, root, index } = install();
    moveCurrent(root, '9.9.9');
    const placed = join(root, 'releases', '9.9.10', 'node_modules', '@animalabs', 'connectome-host');
    mkdirSync(join(placed, 'src', 'update'), { recursive: true });
    writeFileSync(join(placed, 'package.json'), JSON.stringify({ version: '9.9.10' }));
    writeFileSync(join(placed, 'src', 'index.ts'), '');
    writeFileSync(join(placed, 'src', 'update', 'launcher.ts'), '');
    const servers = { working: { command: process.execPath, args: [workingServer(dir)] }, lost: { command: join(dir, 'no-such-server') } };
    const { stderr, exit } = startHost(dir, index, root, {}, { mcpServers: servers });
    const socketPath = join(dir, 'data', 'ipc.sock');
    await until(() => existsSync(socketPath), 20_000, `the host serves its socket (stderr: ${stderr().slice(-1500)})`);
    const socket = await connectWhenAccepting(socketPath);
    socket.write(JSON.stringify({ type: 'command', command: '/update restart' }) + '\n');
    expect(await exit).toBe(75);
    socket.destroy();
    expect(readRecord<{ to: string; why: string }>(installPaths(root).mark, 'mark')).toMatchObject({ to: '9.9.10', why: 'update', connected: ['working'] });
    expect(hostModeRecord(join(dir, 'data'))).toMatchObject({ quiesced: true, reason: switchQuiesceReason('9.9.10') });
    expect(readCurrent(root)).toBe('9.9.9');
  }, 60_000);

  test("a Restart the Web UI sends, naming its release, brings the page the farewell, which the host sent before it exited 75", async () => {
    const { dir, root, index } = install();
    moveCurrent(root, '9.9.9');
    const placed = join(root, 'releases', '9.9.10', 'node_modules', '@animalabs', 'connectome-host');
    mkdirSync(join(placed, 'src', 'update'), { recursive: true });
    writeFileSync(join(placed, 'package.json'), JSON.stringify({ version: '9.9.10' }));
    writeFileSync(join(placed, 'src', 'index.ts'), '');
    writeFileSync(join(placed, 'src', 'update', 'launcher.ts'), '');
    const { stderr, stdout, exit } = startHost(
      dir, index, root, { webui: { host: '127.0.0.1', port: 0 } }, {}, false, {}, [join(REPO_ROOT, 'test', 'held-socket-listen.ts')],
    );
    const listening = /\[webui\] listening on http:\/\/127\.0\.0\.1:(\d+)/;
    await until(() => listening.test(stdout()), 30_000, `the host says where its Web UI listens (stderr: ${stderr().slice(-1500)})`);
    const port = Number(listening.exec(stdout())![1]);
    const frames: Array<{ type?: string; lines?: Array<{ text: string }> }> = [];
    let closed = false;
    const page = new WebSocket(`ws://127.0.0.1:${port}/ws`);
    page.onmessage = (event) => { frames.push(JSON.parse(String(event.data))); };
    page.onclose = () => { closed = true; };
    await until(() => frames.some((frame) => frame.type === 'welcome'), 15_000, 'the Web UI welcomes the page');
    page.send(JSON.stringify({ type: 'command', command: '/update restart 9.9.11' }));
    const refusal = 'The release installed to restart onto is now 9.9.10, not 9.9.11, so nothing is restarting. Look at what ' +
      '9.9.10 costs, then ask again.';
    const answers = () => frames.filter((frame) => frame.type === 'command-result').flatMap((frame) => frame.lines!.map((l) => l.text));
    await until(() => answers().length >= 2, 15_000, "the answer to the page's first restart");
    expect(answers()).toEqual(["Asking the host to restart. If it goes ahead, new turns are held, and turns in progress get up to 2 min to end…", refusal]);
    expect(closed).toBe(false);
    page.send(JSON.stringify({ type: 'command', command: '/update restart 9.9.10' }));
    expect(await exit).toBe(75);
    // The page's socket closes when the host's process exits, so no frame comes
    // after the close.
    await until(() => closed, 5_000, 'the page sees its connection close');
    expect(answers()).toEqual([
      "Asking the host to restart. If it goes ahead, new turns are held, and turns in progress get up to 2 min to end…",
      refusal,
      "Asking the host to restart. If it goes ahead, new turns are held, and turns in progress get up to 2 min to end…",
      "Stopping to switch to 9.9.10. The host's next start does it, and a service set up for updates starts the host by itself.",
    ]);
  }, 60_000);

  test("/update back that the Web UI's own controls send is answered in the page's words, and one typed in its command box in /update's", async () => {
    const { dir, root, index } = install();
    onTrial(dir, root);
    mkdirSync(dirname(releaseEntry(root, '9.9.8')), { recursive: true });
    writeFileSync(releaseEntry(root, '9.9.8'), '');
    const { stderr, stdout } = startHost(dir, index, root, { webui: { host: '127.0.0.1', port: 0 } });
    const listening = /\[webui\] listening on http:\/\/127\.0\.0\.1:(\d+)/;
    await until(() => listening.test(stdout()), 30_000, `the host says where its Web UI listens (stderr: ${stderr().slice(-1500)})`);
    const port = Number(listening.exec(stdout())![1]);
    const frames: Array<{ type?: string; corrId?: string; lines?: Array<{ text: string }> }> = [];
    const page = new WebSocket(`ws://127.0.0.1:${port}/ws`);
    page.onmessage = (event) => { frames.push(JSON.parse(String(event.data))); };
    try {
      await until(() => frames.some((frame) => frame.type === 'welcome'), 15_000, 'the Web UI welcomes the page');
      page.send(JSON.stringify({ type: 'command', command: '/update back', corrId: 'control', page: true }));
      page.send(JSON.stringify({ type: 'command', command: '/update back', corrId: 'typed' }));
      const answer = (corrId: string) => frames.find((frame) => frame.type === 'command-result' && frame.corrId === corrId)
        ?.lines?.map((line) => line.text) ?? [];
      await until(() => answer('control').length > 0 && answer('typed').length > 0, 15_000, 'both answers');
      expect(answer('control')).toContainEqual(expect.stringMatching(/^- Keep the newer data: 9\.9\.8 runs on the data as it is now/));
      expect(answer('control').join('\n')).not.toContain('/update');
      expect(answer('typed')).toContainEqual(expect.stringMatching(/^- \/update back keep: 9\.9\.8 runs on the data as it is now/));
    } finally {
      page.close();
    }
  }, 60_000);

  // Readline mode needs a terminal, which util-linux's `script` gives it; macOS's
  // `script` takes other arguments, so this runs on Linux alone.
  test.skipIf(process.platform !== 'linux')(
    '/update restart in readline mode, with the Web UI up, stops the process and leaves the mark (Linux only)', async () => {
      const { dir, root, index } = install();
      moveCurrent(root, '9.9.9');
      const placed = join(root, 'releases', '9.9.10', 'node_modules', '@animalabs', 'connectome-host');
      mkdirSync(join(placed, 'src', 'update'), { recursive: true });
      writeFileSync(join(placed, 'package.json'), JSON.stringify({ version: '9.9.10' }));
      writeFileSync(join(placed, 'src', 'index.ts'), '');
      writeFileSync(join(placed, 'src', 'update', 'launcher.ts'), '');
      const recipe = join(dir, 'recipe.json');
      writeFileSync(recipe, JSON.stringify({ ...RECIPE, modules: { ...RECIPE.modules, webui: { host: '127.0.0.1', port: 0 } } }));
      const env: Record<string, string | undefined> = {
        ...process.env, ANTHROPIC_API_KEY: 'sk-test-update-commit', DATA_DIR: join(dir, 'data'), CONNECTOME_INSTALL_ROOT: root,
      };
      delete env.NO_UPDATE_NOTIFIER;
      const quote = (word: string) => `'${word.replace(/'/g, `'\\''`)}'`;
      const command = [process.execPath, index, recipe, '--no-tui'].map(quote).join(' ');
      const host = spawn('script', ['-qfec', command, '/dev/null'], { cwd: dir, env, stdio: ['pipe', 'pipe', 'pipe'] });
      hosts.push(host);
      let out = '';
      host.stdout!.on('data', (chunk) => { out += String(chunk); });
      host.stderr!.on('data', (chunk) => { out += String(chunk); });
      const exit = new Promise<number | null>((done) => host.once('close', (code) => done(code)));
      await until(() => out.includes('connectome-host (readline mode)'), 30_000, `readline mode starts (output: ${out.slice(-1500)})`);
      host.stdin!.write('/update restart\r');
      expect(await exit).toBe(0);
      expect(out).toContain('Stopping to switch to 9.9.10. Once the host has stopped, start it again: that start does it.');
      expect(readRecord<{ to: string; why: string }>(installPaths(root).mark, 'mark')).toMatchObject({ to: '9.9.10', why: 'update' });
      expect(readCurrent(root)).toBe('9.9.9');
    }, 60_000);
});

describe('a slash command in batch mode', () => {
  test("prints a follow-up before the next line and before the batch stops, and reads no registry on its own", async () => {
    const dir = mkdtempSync(join(tmpdir(), 'update-commit-e2e-'));
    dirs.push(dir);
    const recipe = join(dir, 'recipe.json');
    writeFileSync(recipe, JSON.stringify(RECIPE));
    const asked: string[] = [];
    const registry = Bun.serve({ port: 0, fetch: async (request) => {
      asked.push(request.url);
      await Bun.sleep(300);
      return Response.json({ versions: {} });
    } });
    try {
      const env: Record<string, string | undefined> = {
        ...process.env, ANTHROPIC_API_KEY: 'sk-test-update-commit', DATA_DIR: join(dir, 'data'),
        CONNECTOME_UPDATE_CHECK: '1', npm_config_registry: `http://127.0.0.1:${registry.port}`,
      };
      delete env.CONNECTOME_INSTALL_ROOT;
      delete env.NO_UPDATE_NOTIFIER;
      const host = spawn('bun', [join(REPO_ROOT, 'src', 'index.ts'), recipe], { cwd: dir, env, stdio: ['pipe', 'pipe', 'pipe'] });
      hosts.push(host);
      let out = '';
      host.stdout!.on('data', (chunk) => { out += String(chunk); });
      host.stdin!.end('/update\n/update bogus\n/update install\n');
      const code = await new Promise<number | null>((done) => host.once('close', (status) => done(status)));
      const lines = out.split('\n');
      const at = (start: string) => lines.findIndex((line) => line.startsWith(start));
      const last = (start: string) => lines.findLastIndex((line) => line.startsWith(start));
      expect(at('No newer release is offered')).toBeGreaterThan(at('> /update'));
      expect(at('> /update bogus')).toBeGreaterThan(at('No newer release is offered'));
      expect(at('Usage: /update')).toBeGreaterThan(at('> /update bogus'));
      expect(at('> /update install')).toBeGreaterThan(at('Usage: /update'));
      expect(at('Reading the registry, then installing')).toBeGreaterThan(at('> /update install'));
      expect(last("This host wasn't started through an install's entry point")).toBeGreaterThan(at('Reading the registry, then installing'));
      expect(at('Done.')).toBeGreaterThan(last("This host wasn't started through an install's entry point"));
      expect(code).toBe(0);
      expect(asked).toHaveLength(1);
    } finally {
      registry.stop(true);
    }
  }, 60_000);
});
