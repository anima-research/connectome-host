import { expect, spyOn } from 'bun:test';
import fs, { appendFileSync, chmodSync, readdirSync, unlinkSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { JsStore } from '@animalabs/chronicle';
import { SessionManager } from '../src/session-manager';
import { offlineTest, fixture } from './backup-fixture';
import { plan } from '../src/backup/layout';
import { inventory } from '../src/backup/inventory';
import { capture, verify } from '../src/backup/generation';

offlineTest('copies independent bytes and probes both sessions without opening either master', () => {
  const { data, work, destination } = fixture({ mounts: [
    { name: 'one', path: './input', mode: 'read-only' },
    { name: 'two', path: './work', mode: 'read-write', backend: 'direct' },
  ] });
  const manager = new SessionManager(data);
  const { id } = manager.createSession();
  const store = JsStore.create({ path: manager.getStorePath(id) });
  store.createBranchAt('side', 'main', 0);
  store.storeBlob(Buffer.from('payload'), 'text/plain');
  store.close();
  writeFileSync(join(data, 'sessions', id + '.import-source.json'), '{"name":"two"}');
  mkdirSync(join(work, '.git'));
  writeFileSync(join(work, '.git/index'), 'dirty');
  writeFileSync(join(work, '.ignored'), 'ignored');
  const layout = plan(null, data, destination);
  const before = inventory(layout);
  const result = capture(layout, destination);
  expect(result.manifest.probes.length).toBe(2);
  expect(JSON.stringify(result.manifest.probes)).toContain('side');
  expect(verify(layout, destination)).toEqual(result);
  expect(inventory(layout)).toEqual(before);
  expect(() => capture(layout, destination)).toThrow();
  writeFileSync(join(work, '.ignored'), 'changed');
  expect(readFileSync(join(destination, 'items/2/.ignored'), 'utf8')).toBe('ignored');
  appendFileSync(join(destination, 'items/2/.ignored'), 'tampered');
  expect(() => verify(layout, destination)).toThrow();
}, 30000);

offlineTest('a torn log is neither repaired nor published', () => {
  const { data, work, destination, vault } = fixture();
  const ro = join(work, 'ro');
  mkdirSync(ro);
  writeFileSync(join(ro, 'file'), 'private');
  chmodSync(ro, 0o555);
  const manager = new SessionManager(data);
  const log = join(manager.getStorePath(manager.getActiveSession()!.id), 'records.log');
  appendFileSync(log, 'torn');
  const layout = plan(null, data, destination);
  try {
    expect(() => capture(layout, destination)).toThrow('store recovery');
    expect(readdirSync(vault)).toEqual([]);
  } finally { chmodSync(ro, 0o700); }
  expect(existsSync(destination)).toBe(false);
  expect(readFileSync(log).subarray(-4).toString()).toBe('torn');
}, 20000);

offlineTest('close failure leaves no publication and a competing empty destination is never replaced', async () => {
  const { data, destination, vault } = fixture(false);
  const layout = plan(null, data, destination);
  const close = JsStore.prototype.close;
  let called = false;
  try {
    JsStore.prototype.close = function () {
      close.call(this);
      called = true;
      throw new Error('injected close');
    };
    expect(() => capture(layout, destination)).toThrow('injected close');
  } finally { JsStore.prototype.close = close; }
  expect(called).toBe(true);
  expect(existsSync(destination)).toBe(false);
  const { publish, space } = await import('../src/backup/copy');
  const stage = join(vault, 'stage');
  mkdirSync(stage);
  mkdirSync(destination);
  expect(() => publish(stage, destination)).toThrow();
  expect(existsSync(stage)).toBe(true);
  expect(() => space(vault, [{ type: 'file', size: Number.MAX_SAFE_INTEGER } as never])).toThrow();
}, 30000);

offlineTest('a missing indexed store and a change during verification both prevent publication', () => {
  const { data, work, vault, destination } = fixture();
  const layout = plan(null, data, destination);
  const close = JsStore.prototype.close;
  try {
    JsStore.prototype.close = function () {
      close.call(this);
      writeFileSync(join(work, 'late'), 'changed');
    };
    expect(() => capture(layout, destination)).toThrow('verification mismatch');
    expect(readdirSync(vault)).toEqual([]);
  } finally { JsStore.prototype.close = close; }
  const manager = new SessionManager(data);
  unlinkSync(join(manager.getStorePath(manager.getActiveSession()!.id), 'MANIFEST'));
  expect(() => capture(layout, destination)).toThrow('missing store');
  expect(readdirSync(vault)).toEqual([]);
}, 30000);

offlineTest('copy compares the streamed hash even on a same-size change; COMPLETE binds exact bytes', async () => {
  const { copyFile } = await import('../src/backup/copy');
  const { data, work, vault, destination } = fixture();
  const layout = plan(null, data, destination);
  const file = join(work, 'file');
  writeFileSync(file, 'a');
  const entry = inventory(layout).find(e => e.path === 'file')!;
  if (entry.type !== 'file') throw new Error('missing fixture file');
  writeFileSync(file, 'b');
  expect(() => copyFile(file, join(vault, 'target'), entry)).toThrow('source changed');
  capture(layout, destination);
  writeFileSync(join(destination, 'COMPLETE'), '0'.repeat(64));
  expect(() => verify(layout, destination)).toThrow('verification mismatch');
}, 30000);

offlineTest('a completed stage left by SIGKILL before rename is not a generation', () => {
  const { data, vault, destination } = fixture(false);
  const layout = plan(null, data, destination);
  const before = inventory(layout);
  const child = Bun.spawnSync([process.execPath, '-e', `
    import { JsStore } from '@animalabs/chronicle';
    import { capture } from '${resolve('src/backup/generation.ts')}';
    const close = JsStore.prototype.close;
    let probes = 0;
    JsStore.prototype.close = function () {
      close.call(this);
      if (++probes === 2) process.kill(process.pid, 'SIGKILL');
    };
    capture(${JSON.stringify(layout)}, ${JSON.stringify(destination)});
  `]);
  expect(child.signalCode).toBe('SIGKILL');
  expect(existsSync(destination)).toBe(false);
  expect(inventory(layout)).toEqual(before);
  const stage = readdirSync(vault).map(name => join(vault, name)).find(path => existsSync(join(path, 'COMPLETE')))!;
  expect(readFileSync(join(stage, 'COMPLETE'), 'utf8')).toHaveLength(64);
  expect(() => verify(layout, stage)).toThrow('incomplete generation');
}, 30000);

offlineTest('dynamic inode counts allow capture; exhausted inodes and ENOSPC stop it', async () => {
  const { space } = await import('../src/backup/copy');
  const { data, vault, destination } = fixture(false);
  const layout = plan(null, data, destination);
  const before = inventory(layout);
  const stats = fs.statfsSync(vault, { bigint: true });
  const stat = spyOn(fs, 'statfsSync');
  try {
    stat.mockReturnValue({ ...stats, files: 0n, ffree: 0n });
    space(vault, before);
    stat.mockReturnValue({ ...stats, files: 100n, ffree: 0n });
    expect(() => space(vault, before)).toThrow('insufficient space');
  } finally { stat.mockRestore(); }
  const write = spyOn(fs, 'writeSync').mockImplementation(() => {
    throw Object.assign(new Error('disk full'), { code: 'ENOSPC' });
  });
  try {
    expect(() => capture(layout, destination)).toThrow('disk full');
  } finally { write.mockRestore(); }
  expect(readdirSync(vault)).toEqual([]);
  expect(inventory(layout)).toEqual(before);
}, 30000);

offlineTest('nested shared directories block both live and generation inventory', () => {
  const { data, work, destination } = fixture();
  const nested = join(work, 'one/two');
  mkdirSync(nested, { recursive: true });
  const layout = plan(null, data, destination);
  for (const mode of [0o770, 0o707]) {
    chmodSync(nested, mode);
    expect(() => capture(layout, destination)).toThrow('shared directory');
  }
  chmodSync(nested, 0o700);
  capture(layout, destination);
  chmodSync(join(destination, 'items/1/one/two'), 0o777);
  expect(() => verify(layout, destination)).toThrow('shared directory');
}, 20000);
