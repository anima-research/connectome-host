import { expect } from 'bun:test';
import { lstatSync, mkdirSync, readdirSync, unlinkSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { JsStore } from '@animalabs/chronicle';
import { SessionManager } from '../src/session-manager';
import { offlineTest, fixture, restore } from './backup-fixture';
import { capture } from '../src/backup/generation';
import { plan } from '../src/backup/layout';
import { digest } from '../src/backup/files';

function snapshot(paths: string[]) {
  const state = new Map<string, unknown>();
  function visit(path: string) {
    const stat = lstatSync(path, { bigint: true, throwIfNoEntry: false });
    if (!stat) return;
    const { ino, mode, ctimeNs, mtimeNs } = stat;
    state.set(path, { ino, mode, ctimeNs, mtimeNs, hash: stat.isFile() ? digest(readFileSync(path)) : null });
    if (stat.isDirectory()) for (const name of readdirSync(path)) visit(join(path, name));
  }
  paths.forEach(visit);
  return state;
}

offlineTest('preview lists deletions and replacements even with a damaged local index; never writes targets', () => {
  const { cwd, data, work, destination } = fixture();
  const layout = plan(null, data, destination);
  capture(layout, destination);
  writeFileSync(join(work, 'later'), 'N+1');
  writeFileSync(join(data, 'sessions.json'), '{');
  const targets = layout.slots.map(slot => slot.path);
  const before = snapshot(targets);
  const { status, json } = restore(cwd, data, '--from', destination);
  expect(status).toBe(0);
  expect(json.result).toBe('checked');
  expect(json.changes.delete).toContain(join(work, 'later'));
  expect(json.changes.replace).toContain(join(data, 'sessions.json'));
  expect(snapshot(targets)).toEqual(before);
  expect(restore(cwd, data, '--from', destination, '--force').status).toBe(2);
  renameSync(work, work + '-old');
  mkdirSync(work, { mode: 0o700 });
  expect(restore(cwd, data, '--from', destination).status).toBe(1);
}, 30000);

offlineTest('rejects recomputed digests for a foreign binding, traversal or version, and extra payload', () => {
  const { cwd, data, destination, work } = fixture();
  writeFileSync(join(work, 'content'), 'original');
  capture(plan(null, data, destination), destination);
  const file = join(destination, 'manifest.json');
  const original = readFileSync(file, 'utf8');
  function set(record: any) {
    const bytes = JSON.stringify(record);
    writeFileSync(file, bytes);
    writeFileSync(join(destination, 'COMPLETE'), digest(bytes));
  }
  for (const change of [(m: any) => m.layout.id = crypto.randomUUID(), (m: any) => m.v++,
    (m: any) => {
      const versions = JSON.parse(m.layout.versions);
      versions[0] = '99.0.0';
      m.layout.versions = JSON.stringify(versions);
    },
    (m: any) => m.entries[1].path = '../outside', (m: any) => m.entries.push(m.entries[1])]) {
    const record = JSON.parse(original);
    change(record);
    set(record);
    expect(restore(cwd, data, '--from', destination).status).toBe(1);
  }
  const local = join(data, '.host-backup/layout.json');
  const binding = readFileSync(local);
  const old = JSON.parse(original);
  const versions = JSON.parse(old.layout.versions);
  versions[0] = '0.1.0';
  old.layout.versions = JSON.stringify(versions);
  set(old);
  writeFileSync(local, JSON.stringify(old.layout));
  expect(restore(cwd, data, '--from', destination).json.reason).toBe('installation');
  writeFileSync(local, binding);
  set(JSON.parse(original));
  expect(restore(cwd, data, '--from', destination).json.result).toBe('checked');
  writeFileSync(join(destination, 'items/extra'), 'unexpected');
  expect(restore(cwd, data, '--from', destination).status).toBe(1);
  unlinkSync(join(destination, 'items/extra'));
  writeFileSync(join(destination, 'items/1/content'), 'tampered');
  expect(restore(cwd, data, '--from', destination).status).toBe(1);
}, 30000);

offlineTest('a live local Chronicle store blocks preview even without a running host', () => {
  const { cwd, data, destination } = fixture();
  capture(plan(null, data, destination), destination);
  const manager = new SessionManager(data);
  const store = JsStore.open({ path: manager.getStorePath(manager.getActiveSession()!.id) });
  try {
    expect(restore(cwd, data, '--from', destination)).toMatchObject({
      status: 1, json: { result: 'refused', reason: 'busy' },
    });
  } finally { store.close(); }
  expect(restore(cwd, data, '--from', destination).json.result).toBe('checked');
}, 30000);
