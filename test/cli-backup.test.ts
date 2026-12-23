import { expect, test } from 'bun:test';
import { existsSync, chmodSync, cpSync, mkdirSync, readFileSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { offlineTest, fixtureDisk, fixture, restore } from './backup-fixture';
import { lockData } from '../src/backup/guard';
import { installPaths } from '../src/update/contract';
import { RELEASE_HOST, machineOps, releaseLock, takeLock } from '../src/update/launcher';
import { writeInstallCommand } from '../src/cli/install-command';

const cli = resolve('src/cli/connectome.ts');
function run(cwd: string, entry: string, ...args: string[]) {
  const result = Bun.spawnSync([process.execPath, entry, 'backup', ...args], { cwd });
  return { status: result.exitCode, stderr: result.stderr.toString(), json: JSON.parse(result.stdout.toString()) };
}

offlineTest('package backup parses before lookup, refuses a racing start and never overwrites', () => {
  const { data, cwd, destination } = fixture();
  const backup = (...args: string[]) => run(cwd, cli, '--data-dir', data, ...args);
  for (const args of [[], ['--to', '.'], ['--to', destination, '--force'], ['--to', destination, '--to', destination]]) {
    expect(backup(...args).status).toBe(2);
  }
  const unlock = lockData(data);
  try {
    expect(backup('--to', destination)).toMatchObject({ status: 1, json: { result: 'refused', reason: 'busy' } });
  } finally { unlock(); }
  const result = backup('--to', destination);
  expect(result.status).toBe(0);
  expect(result.json.digest).toBe(readFileSync(join(destination, 'COMPLETE'), 'utf8'));
  expect(backup('--to', destination)).toMatchObject({ status: 1, json: { result: 'refused', reason: 'destination' } });
}, 30000);

offlineTest('the installed wrapper binds its current release and data; bare access and update marks refuse', () => {
  const { data, cwd, env, recipe, destination, vault } = fixture(false);
  const root = join(cwd, 'install');
  const release = join(root, 'releases/0.32.0');
  const host = join(release, RELEASE_HOST);
  mkdirSync(host, { recursive: true });
  cpSync('src', join(host, 'src'), { recursive: true });
  cpSync('package.json', join(host, 'package.json'));
  symlinkSync(resolve('node_modules'), join(host, 'node_modules'));
  symlinkSync(release, join(root, 'current'));
  writeFileSync(join(root, 'install.json'), JSON.stringify({ v: 1, dataDir: data, extraState: [join(cwd, 'extra')] }));
  writeFileSync(join(cwd, 'extra'), 'also state');
  const command = writeInstallCommand(root).path;
  const script = join(root, 'start.ts');
  writeFileSync(script,
    `import {launch} from '${host}/src/update/launcher.ts'; await launch('${root}', ['${recipe}'])`);
  const start = Bun.spawnSync([process.execPath, script],
    { cwd, env, stdin: Buffer.from('installed\n'), timeout: 15000 });
  if (start.exitCode !== 0) throw new Error(start.stderr.toString());
  expect(run(cwd, command, '--data-dir', cwd, '--to', destination).status).toBe(1);
  expect(run(cwd, cli, '--data-dir', data, '--to', destination).json.reason).toBe('installation');
  expect(run(cwd, command, '--to', destination).status).toBe(0);
  expect(readFileSync(join(destination, 'items/1'), 'utf8')).toBe('also state');
  const { mark, journal } = installPaths(root);
  const attempt = () => run(cwd, command, '--to', join(vault, 'another')).json.reason;
  takeLock(root, machineOps());
  try { expect(attempt()).toBe('busy'); } finally { releaseLock(root); }
  writeFileSync(mark, '{}');
  expect(attempt()).toBe('update');
  unlinkSync(mark);
  for (const step of ['trial-start', 'go-back']) {
    writeFileSync(journal, JSON.stringify({ v: 1, at: new Date().toISOString(), step, to: '0.33.0', outcome: 'ok' }) + '\n');
    expect(attempt()).toBe('update');
  }
  writeFileSync(journal, '{');
  expect(attempt()).toBe('update');
}, 40000);

test('the scheduling example skips busy and separates copy and start failures', () => {
  const script = readFileSync('docs/OFFLINE.md', 'utf8').split('```sh\n')[1]!.split('```')[0]!;
  const run = (stop: number, copy: number, safe: number, start: number) => Bun.spawnSync(['sh', '-c', script + `
    command=fake
    fake() { if test "$1" = stop-if-idle; then return ${stop}; fi; echo copy; return ${copy}; }
    confirmed_clean() { return 0; }
    safe_to_start() { return ${safe}; }
    start_service() { echo start; return ${start}; }
    scheduled_cut
  `]);
  for (const [stop, copy, safe, start, status] of [[3,0,0,0,3], [2,0,0,0,2], [1,0,0,0,1], [0,1,0,0,1], [0,0,1,0,1], [0,0,0,1,1], [0,0,0,0,0]]) {
    expect(run(stop, copy, safe, start).exitCode).toBe(status);
  }
  expect(run(3, 0, 0, 0).stdout.toString()).toBe('');
  expect(run(2, 0, 0, 0).stdout.toString()).toBe('');
  expect(run(1, 0, 0, 0).stdout.toString()).toBe('');
  expect(run(0, 1, 0, 0).stdout.toString()).toBe('copy\nstart\n');
  expect(run(0, 0, 1, 0).stdout.toString()).toBe('copy\n');
  expect(run(0, 0, 0, 1).stderr.toString()).toContain('backup=0 restart=1');
});

offlineTest('refusals give distinct remedies without printing untrusted contents', () => {
  const { data, cwd, vault, destination } = fixture(false);
  const check = (reason: string, remedy: string) => {
    const result = run(cwd, cli, '--data-dir', data, '--to', destination);
    expect(result).toMatchObject({ status: 1, json: { result: 'refused', reason } });
    expect(result.stderr).toContain(remedy);
    expect(JSON.stringify(result)).not.toContain('private marker');
  };
  chmodSync(vault, 0o755);
  check('permissions', '0700');
  chmodSync(vault, 0o700);
  for (const [name, reason, remedy] of [
    ['headless.pid', 'runtime', 'clean exit'],
    ['.host-backup/stale', 'stale-layout', 'Start normally'],
    ['.host-backup/pending.json', 'pending', 'restore --rollback'],
  ]) {
    writeFileSync(join(data, name), 'private marker');
    check(reason, remedy);
    unlinkSync(join(data, name));
  }
}, 30000);

test('an overlay-only machine has no offline fixture disk; missing candidates are skipped', () => {
  expect(fixtureDisk(() => ({ type: 0x794c7630 } as never))).toBeUndefined();
  expect(fixtureDisk(() => { throw new Error('missing'); })).toBeUndefined();
});

offlineTest('empty Go back parents are excluded and preserved, but real areas block maintenance', () => {
  const { data, cwd, destination, vault } = fixture();
  const scratch = join(data, '.connectome-update');
  const backup = (to: string) => run(cwd, cli, '--data-dir', data, '--to', to);
  for (const name of ['set-aside', 'staging']) mkdirSync(join(scratch, name), { recursive: true });
  expect(backup(destination).status).toBe(0);
  expect(existsSync(join(destination, 'items/0/.connectome-update'))).toBe(false);
  expect(restore(cwd, data, '--apply', '--from', destination).status).toBe(0);
  for (const name of ['set-aside', 'staging']) {
    const area = join(scratch, name, 'mark.tmp');
    writeFileSync(area, 'kept');
    const result = backup(join(vault, 'next'));
    expect(result.json.reason).toBe('go-back');
    expect(result.stderr).toContain('Go back');
    expect(restore(cwd, data, '--from', destination).json.reason).toBe('go-back');
    unlinkSync(area);
  }
}, 30000);

test('older glibc gets the offline floor before loading generation code', async () => {
  const { checkPlatform } = await import('../src/cli/maintenance');
  const { maintenanceError } = await import('../src/cli/maintenance-errors');
  checkPlatform('2.28');
  checkPlatform('3.0');
  expect(() => checkPlatform('2.27')).toThrow('glibc 2.28');
  expect(maintenanceError(new Error(), 'platform').remedy).toContain('glibc 2.28');
});

offlineTest('starts do no layout work until the first offline backup requests it', () => {
  const { data, cwd, destination, boot } = fixture(false, false);
  const control = join(data, '.host-backup');
  expect(existsSync(control)).toBe(false);
  mkdirSync(control, { mode: 0o700 });
  const file = join(control, 'layout.json');
  writeFileSync(file, 'not enabled');
  chmodSync(control, 0o770);
  boot();
  expect(readFileSync(file, 'utf8')).toBe('not enabled');
  expect(existsSync(join(control, 'stale'))).toBe(false);
  chmodSync(control, 0o700);
  unlinkSync(file);
  const backup = () => run(cwd, cli, '--data-dir', data, '--to', destination);
  const first = backup();
  expect(first).toMatchObject({ status: 1, json: { result: 'refused', reason: 'missing-layout' } });
  expect(first.stderr).toContain('Start normally');
  expect(existsSync(destination)).toBe(false);
  boot();
  expect(existsSync(file)).toBe(true);
  expect(backup().status).toBe(0);
}, 30000);
