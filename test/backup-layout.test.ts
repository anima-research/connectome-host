import { expect } from 'bun:test';
import { join, resolve } from 'node:path';
import { existsSync, linkSync, mkdirSync, readFileSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs';
import { offlineTest, fixture } from './backup-fixture';

offlineTest('the mock host records resolved mounts; offline planning uses its cwd and rejects overlap and links', async () => {
  const { data, work, destination, cwd, recipe } = fixture();
  const record = JSON.parse(readFileSync(join(data, '.host-backup/layout.json'), 'utf8'));
  expect(record.cwd).toBe(cwd);
  expect(record.mounts[0].path).toBe(work);
  const { plan } = await import('../src/backup/layout');
  const { inventory, sessions } = await import('../src/backup/inventory');
  const layout = plan(null, data, destination);
  expect(layout.slots.some(slot => slot.path === join(cwd, 'mcpl-servers.agent.json'))).toBe(true);
  expect(sessions(data).ids.length).toBe(1);
  expect(() => plan(null, data, join(work, 'copy'))).toThrow();
  const file = join(work, '.ignored');
  writeFileSync(file, 'secret');
  expect(inventory(layout).some(entry => entry.path === '.ignored')).toBe(true);
  for (const link of [linkSync, symlinkSync]) {
    link(file, join(work, 'alias'));
    expect(() => inventory(layout)).toThrow();
    unlinkSync(join(work, 'alias'));
  }
  const saved = join(data, '.recipe.json');
  const original = readFileSync(saved);
  writeFileSync(saved, '{}');
  expect(() => plan(null, data, destination)).toThrow('saved recipe changed');
  writeFileSync(saved, original);
  writeFileSync(recipe, '{}');
  expect(() => plan(null, data, destination)).toThrow('launch recipe changed');
}, 20000);

offlineTest('disabled and default mounts differ; failed startup expires backup and orphan stores fail closed', async () => {
  const { plan } = await import('../src/backup/layout');
  const { sessions } = await import('../src/backup/inventory');
  for (const enabled of [false, true]) {
    const { data, destination, boot } = fixture(enabled);
    expect(plan(null, data, destination).mounts.length).toBe(enabled ? 2 : 0);
    mkdirSync(join(data, 'sessions/orphan'));
    expect(() => sessions(data)).toThrow();
    expect(() => boot('', '/missing-recipe.json')).toThrow();
    expect(() => plan(null, data, destination)).toThrow();
    expect(plan(null, data, destination, true).data).toBe(data);
  }
}, 30000);

offlineTest('a symlinked start expires the real binding without blocking startup', async () => {
  const { cwd, data, destination, env, boot } = fixture();
  const { plan } = await import('../src/backup/layout');
  env.DATA_DIR = join(cwd, 'alias');
  symlinkSync(data, env.DATA_DIR);
  boot();
  expect(() => plan(null, data, destination)).toThrow('stale layout');
  expect(() => plan(null, env.DATA_DIR, destination)).toThrow('symbolic link');
  env.DATA_DIR = data;
  boot();
  expect(plan(null, data, destination).data).toBe(data);
  mkdirSync(join(data, '.host-backup/stale'));
  expect(() => boot()).toThrow('Check .host-backup ownership');
}, 30000);

offlineTest('rejects runtime artifacts, update scratch, credential overlap, bind and nested mounts', async () => {
  const { data, work, destination, boot, env } = fixture();
  const { plan } = await import('../src/backup/layout');
  const { inventory } = await import('../src/backup/inventory');
  const layout = plan(null, data, destination);
  for (const name of ['headless.pid', 'ipc.sock', 'self-restart.json']) {
    writeFileSync(join(data, name), '');
    expect(() => plan(null, data, destination)).toThrow('runtime artifact');
    expect(() => inventory(layout)).toThrow('reserved entry');
    unlinkSync(join(data, name));
  }
  mkdirSync(join(work, '.connectome-update'));
  mkdirSync(join(work, '.connectome-update/staging/mark'), { recursive: true });
  expect(() => inventory(layout)).toThrow('go back areas');
  expect(() => plan(null, data, destination, false, [{ root: '/elsewhere', path: work }])).toThrow('bind mount');
  expect(() => plan(null, data, destination, false, [{ root: '/', path: join(work, 'nested') }])).toThrow('nested mount');
  Object.assign(env, { ANTHROPIC_OAUTH_CREDENTIALS_FILE: join(work, 'credential') });
  boot();
  expect(() => plan(null, data, destination)).toThrow('unsafe scope');
}, 30000);

offlineTest('Codex auth is protected at the host home or CODEX_HOME even before login', async () => {
  const { cwd, data, destination, env, boot } = fixture();
  const { plan } = await import('../src/backup/layout');
  expect(plan(null, data, destination).protected).toContain(join(cwd, '.codex/auth.json'));
  env.CODEX_HOME = '~/work/codex';
  boot();
  expect(() => plan(null, data, destination)).toThrow('unsafe scope');
  expect(() => plan(null, data, destination, true)).toThrow('unsafe scope');
}, 30000);

offlineTest('an unmanaged fleet auto-starts a real child but leaves no usable child layout', async () => {
  const { cwd, data, recipe, env, destination } = fixture(false);
  const { plan } = await import('../src/backup/layout');
  expect(plan(null, data, destination).root).toBeNull();
  const parentRecipe = join(cwd, 'parent.json');
  const doc = JSON.parse(readFileSync(recipe, 'utf8'));
  doc.modules.fleet = { children: [{ name: 'minion', recipe, autoStart: true, env: { CONNECTOME_FLEET_CHILD: '0' } }] };
  writeFileSync(parentRecipe, JSON.stringify(doc));
  const child = join(data, 'minion');
  const socket = join(child, 'ipc.sock');
  const parent = Bun.spawn([process.execPath, resolve('src/index.ts'), parentRecipe, '--headless'], {
    cwd, env, stdout: 'ignore', stderr: 'ignore',
  });
  try {
    const deadline = Date.now() + 15000;
    while (!existsSync(socket) && parent.exitCode === null && Date.now() < deadline) await Bun.sleep(25);
    expect(existsSync(socket)).toBe(true);
  } finally {
    parent.kill('SIGTERM');
    await parent.exited;
  }
  expect(parent.exitCode).toBe(0);
  expect(existsSync(socket)).toBe(false);
  expect(() => plan(null, child, destination)).toThrow('missing layout');
  expect(readFileSync(join(child, 'headless.log'), 'utf8')).toContain('Offline backup unavailable: unsupported profile');
}, 40000);

offlineTest('unsupported profiles never replace the binding; managed extra state belongs to this install', async () => {
  const { data, work, cwd, destination, recipe } = fixture();
  const { recordLayout, plan } = await import('../src/backup/layout');
  const doc = JSON.parse(readFileSync(recipe, 'utf8'));
  const start = { data, agent: 'agent', store: data, root: null, child: false, recipe: doc, codexHome: join(cwd, 'codex') };
  for (const overrides of [
    { child: true }, { source: 'https://example.invalid/recipe' },
    { recipe: { ...doc, modules: { fleet: {} } } }, { recipe: { ...doc, extensions: { custom: {} } } },
  ]) expect(() => recordLayout({ ...start, ...overrides })).toThrow('unsupported profile');
  const root = join(cwd, 'install');
  mkdirSync(root);
  writeFileSync(join(root, 'install.json'), JSON.stringify({ v: 1, dataDir: data, extraState: [work] }));
  const previous = process.cwd();
  try {
    process.chdir(cwd);
    recordLayout({ ...start, root, recipe: { ...doc, modules: { workspace: false } } });
  } finally { process.chdir(previous); }
  const layout = plan(root, data, destination);
  expect(layout.slots.some(s => s.path === work && s.role === 'extra')).toBe(true);
  expect(layout.protected).toContain(join(start.codexHome, 'auth.json'));
  expect(() => plan(null, data, destination)).toThrow('wrong installation');
  writeFileSync(join(root, 'install.json'), JSON.stringify({ v: 1, dataDir: data, extraState: [] }));
  expect(() => plan(root, data, destination)).toThrow('wrong installation');
}, 20000);

offlineTest('offline index follows the switched session and validates its import sidecar', async () => {
  const { data } = fixture();
  const { SessionManager } = await import('../src/session-manager');
  const { JsStore } = await import('@animalabs/chronicle');
  const { sessions } = await import('../src/backup/inventory');
  const manager = new SessionManager(data);
  const { id } = manager.createSession();
  JsStore.create({ path: manager.getStorePath(id) }).close();
  manager.setActiveSession(id);
  const sidecar = join(data, 'sessions', id + '.import-source.json');
  writeFileSync(sidecar, '{"branched":true,"summary":null}');
  expect(sessions(data).active).toBe(id);
  writeFileSync(sidecar, '{"branched":"false"}');
  expect(() => sessions(data)).toThrow('invalid import field');
}, 20000);
