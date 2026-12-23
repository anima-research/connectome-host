import { test, expect, afterEach } from 'bun:test';
import { symlinkSync, mkdtempSync, mkdirSync, rmSync, writeFileSync, readdirSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { GuardRefusal, lockData } from '../src/backup/guard';
import { constants, tmpdir } from 'node:os';
import { decide, machineOps } from '../src/update/launcher';

const dirs: string[] = [];
function fixture() {
  const root = mkdtempSync(join(tmpdir(), 'guard-'));
  dirs.push(root);
  const data = join(root, 'data');
  mkdirSync(data);
  writeFileSync(join(root, 'install.json'), JSON.stringify({ v: 1, dataDir: data, extraState: [] }));
  return { root, data };
}
afterEach(() => { for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }); });

function host(data: string, ...args: string[]) {
  return Bun.spawnSync([process.execPath, resolve('src/index.ts'), ...args], {
    cwd: data, env: { ...process.env, DATA_DIR: data }, timeout: 5000,
  }).stderr.toString();
}

test('even malformed restore intent prevents a direct start, audit and launcher recovery', async () => {
  const { root, data } = fixture();
  mkdirSync(join(data, '.host-backup'), { mode: 0o700 });
  writeFileSync(join(data, '.host-backup/pending.json'), '');
  const refusal = host(data, '--recipe', 'absent');
  expect(refusal).toContain('restore --rollback');
  expect(refusal).toContain('docs/OFFLINE.md');
  expect(host(data, '--audit-stores', data)).toContain('restore pending');
  await expect(decide(root, { ...machineOps(), dataDir: () => data })).rejects.toThrow('restore pending');
  expect(readdirSync(data)).toEqual(['.host-backup']);
});

test.skipIf(process.platform !== 'linux')('a competing process excludes starts and audits until death', async () => {
  const { root, data } = fixture();
  mkdirSync(join(root, 'copy.prev'));
  const module = resolve('src/backup/guard.ts');
  const child = Bun.spawn([process.execPath, '-e',
    `import { lockData } from '${module}'; lockData('${data}'); console.log("ready"); setInterval(()=>{},1000)`],
    { stdout: 'pipe' });
  try {
    expect((await child.stdout.getReader().read()).done).toBe(false);
    const refusal = host(data, '--recipe', 'absent');
    expect(refusal).toContain('data directory busy');
    expect(refusal).toContain(data);
    expect(refusal).not.toContain('Fatal error');
    await expect(decide(root, { ...machineOps(), dataDir: () => data }, true)).rejects.toThrow('data directory busy');
    expect(readdirSync(root)).toContain('copy.prev');
    for (const mode of ['offline', 'rollback'] as const) expect(() => lockData(data, mode)).toThrow('busy');
    expect(host(data, '--audit-stores', data)).toContain('data directory busy');
    expect(readdirSync(data)).toEqual([]);
  } finally {
    child.kill(9);
    await child.exited;
  }
  expect(host(data, '--audit-stores', data)).not.toContain('data directory busy');
});

test.skipIf(process.platform !== 'linux')('unsupported locking permits starts only after checking intent', () => {
  const { data } = fixture();
  for (const acquire of [() => { throw new Error('missing libc'); }, () => constants.errno.ENOLCK]) {
    lockData(data, 'start', acquire)();
    for (const mode of ['offline', 'rollback'] as const) expect(() => lockData(data, mode, acquire)).toThrow();
  }
  mkdirSync(join(data, '.host-backup'));
  writeFileSync(join(data, '.host-backup/pending.json'), '');
  expect(() => lockData(data, 'start', () => { throw new Error('missing libc'); })).toThrow('restore pending');
  expect(() => lockData(data, 'offline')).toThrow('restore pending');
  lockData(data, 'rollback')();
});

test.skipIf(process.platform !== 'linux')('an unrelated child does not retain the directory lock', async () => {
  const { data } = fixture();
  const release = lockData(data, 'offline');
  const child = Bun.spawn(['sleep', '30']);
  release();
  try {
    expect(child.exitCode).toBeNull();
    lockData(data, 'offline')();
  } finally {
    child.kill();
    await child.exited;
  }
});

test.skipIf(process.platform !== 'linux')('manual audit locks a directory only once across aliases', () => {
  const { root, data } = fixture();
  const alias = join(root, 'alias');
  symlinkSync(data, alias);
  const stderr = host(data, '--audit-stores', data, alias);
  expect(stderr).not.toContain('busy');
  expect(stderr).toContain(data);
  const unlock = lockData(data);
  try { expect(host(data, '--audit-stores', alias, data)).toContain('busy'); }
  finally { unlock(); }
});

test('operator messages distinguish pending recovery from waiting for installed maintenance', async () => {
  const { root, data } = fixture();
  const { installPaths } = await import('../src/update/contract');
  const { maintenanceError } = await import('../src/cli/maintenance-errors');
  const lock = installPaths(root).lock;
  writeFileSync(lock, JSON.stringify({ v: 1, pid: process.ppid, bootId: null, at: 'now' }));
  const ops = { ...machineOps(), dataDir: () => data, pidAlive: () => true };
  await expect(decide(root, ops)).rejects.toThrow(/maintenance job.*Do not remove a live lock/);
  rmSync(lock);
  mkdirSync(join(data, '.host-backup'));
  writeFileSync(join(data, '.host-backup/pending.json'), '{}');
  await expect(decide(root, ops)).rejects.toThrow('restore --rollback');
  expect(maintenanceError(new GuardRefusal('pending', ''), 'exclusion').remedy).toContain('restore --rollback');
});

test('manual audit rejects a missing path before auditing any supplied directory', () => {
  const { root, data } = fixture();
  const missing = join(root, 'missing');
  const stderr = host(data, '--audit-stores', data, missing);
  expect(stderr).toContain(missing);
  expect(stderr).toContain("isn't there");
  expect(stderr).not.toContain(join(data, 'store'));
  writeFileSync(missing, 'file');
  const notDir = host(data, '--audit-stores', data, missing);
  expect(notDir).toContain("isn't a directory");
  expect(notDir).not.toContain(join(data, 'store'));
});

test.skipIf(process.platform !== 'linux')('a directory disappearing before open is not unsupported flock', () => {
  const { data } = fixture();
  rmSync(data, { recursive: true });
  expect(() => lockData(data)).toThrow('ENOENT');
});
