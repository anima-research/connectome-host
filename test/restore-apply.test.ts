import { expect, spyOn } from 'bun:test';
import fs, {
  chmodSync, closeSync, existsSync, fstatSync, mkdirSync, openSync, readFileSync, renameSync, rmSync, statSync, writeFileSync,
} from 'node:fs';
import { join, resolve } from 'node:path';
import { JsStore } from '@animalabs/chronicle';
import { offlineTest, fixture, restore } from './backup-fixture';
import { plan } from '../src/backup/layout';
import { capture } from '../src/backup/generation';
import { inventory } from '../src/backup/inventory';
import { digest } from '../src/backup/files';
import { SessionManager } from '../src/session-manager';

offlineTest('in-place restore rewinds messages and dirty files together across a mock reboot', () => {
  const { cwd, data, destination, work, boot } = fixture();
  const manager = new SessionManager(data);
  const id = manager.getActiveSession()!.id;
  const path = manager.getStorePath(id);
  const store = JsStore.open({ path });
  const blob = store.storeBlob(Buffer.from('known'), 'text/plain');
  const messages = store.getStateJson('messages');
  const settings = store.getStateJson('modules/settings/state');
  const branch = store.currentBranch().id;
  store.close();
  expect(JSON.stringify(messages)).toContain('turn N');
  mkdirSync(join(work, '.git'));
  writeFileSync(join(work, '.git/HEAD'), 'ref: refs/heads/main\n');
  writeFileSync(join(work, 'dirty'), 'N', { mode: 0o640 });
  const layout = plan(null, data, destination);
  const { manifest } = capture(layout, destination);
  boot('turn N+1');
  writeFileSync(join(work, 'dirty'), 'N+1');
  writeFileSync(join(work, '.git/HEAD'), 'changed');
  writeFileSync(join(work, 'later'), 'remove');
  writeFileSync(join(cwd, 'mcpl-servers.agent.json'), '{}');
  const handles = [data, work].map(dir => openSync(dir, 'r'));
  try {
    const { json } = restore(cwd, data, '--apply', '--from', destination);
    expect(json.result).toBe('restored');
    expect(existsSync(json.preimage)).toBe(true);
    expect(restore(cwd, data, '--from', json.preimage).status).toBe(1);
    expect(restore(cwd, data, '--rollback').status).toBe(1);
    expect(handles.map(fd => fstatSync(fd).ino)).toEqual([data, work].map(dir => statSync(dir).ino));
  } finally { handles.forEach(fd => closeSync(fd)); }
  expect(inventory(layout)).toEqual(manifest.entries);
  expect(readFileSync(join(work, 'dirty'), 'utf8')).toBe('N');
  boot('after recovery');
  expect(manager.getActiveSession()!.id).toBe(id);
  const check = JsStore.open({ path });
  try {
    expect(check.currentBranch().id).toBe(branch);
    const now = check.getStateJson('messages');
    expect(JSON.stringify(now)).not.toContain('turn N+1');
    expect(digest(JSON.stringify(now.slice(0, messages.length)))).toBe(digest(JSON.stringify(messages)));
    expect(check.getStateJson('modules/settings/state')).toEqual(settings);
    expect(check.getBlob(blob)?.toString()).toBe('known');
  } finally { check.close(); }
}, 60000);

for (const step of ['delete', 'root', 'post-check']) {
  offlineTest('SIGKILL at ' + step + ' inhibits boot and interrupted rollback can be repeated', () => {
    const { data, work, destination, cwd, boot } = fixture();
    const layout = plan(null, data, destination);
    writeFileSync(join(work, 'dirty'), 'N');
    capture(layout, destination);
    writeFileSync(join(work, 'dirty'), 'N+1');
    writeFileSync(join(data, 'later'), 'later');
    writeFileSync(join(data, 'sessions.json'), '{');
    const before = inventory(layout);
    const interrupt = (action: 'apply' | 'rollback', at: string) => {
      const result = Bun.spawnSync([process.execPath, '-e', `
        import {apply,rollback} from '${resolve('src/backup/restore.ts')}';
        import {offline} from '${resolve('src/backup/offline.ts')}';
        import {plan} from '${resolve('src/backup/layout.ts')}';
        const stop = step => { if (step === '${at}') process.kill(process.pid, 'SIGKILL'); };
        offline(null, '${data}', () => ${action === 'apply'
          ? `apply(plan(null, '${data}', '${destination}', true), '${destination}', stop)`
          : `rollback(null, '${data}', stop)`}, ${action === 'rollback'});
      `]);
      expect(result.signalCode).toBe('SIGKILL');
    };
    interrupt('apply', step);
    expect(() => boot()).toThrow('restore pending');
    expect(restore(cwd, data, '--from', destination).status).toBe(1);
    interrupt('rollback', 'root');
    expect(() => boot()).toThrow('restore pending');
    expect(restore(cwd, data, '--rollback').json.result).toBe('rolled-back');
    const retry = restore(cwd, data, '--rollback');
    expect(retry).toMatchObject({ status: 1, json: { result: 'refused', reason: 'nothing-pending' } });
    expect(retry.stderr).not.toContain('--rollback');
    expect(inventory(layout)).toEqual(before);
    expect(existsSync(join(data, '.host-backup/pending.json'))).toBe(false);
  }, 60000);
}

offlineTest('a damaged preimage keeps the guard until moved aside for explicit abandonment', async () => {
  const { data, work, destination, cwd } = fixture();
  const layout = plan(null, data, destination);
  capture(layout, destination);
  writeFileSync(join(work, 'after'), 'N+1');
  const { apply } = await import('../src/backup/restore');
  const { offline } = await import('../src/backup/offline');
  expect(() => offline(null, data, () => apply(layout, destination, step => {
    if (step === 'post-check') throw new Error('injected');
  }))).toThrow('injected');
  const pending = join(data, '.host-backup/pending.json');
  const bytes = readFileSync(pending);
  const { preimage, id } = JSON.parse(bytes.toString());
  writeFileSync(join(preimage, 'items/1/after'), 'broken');
  const partial = inventory(layout);
  const failure = restore(cwd, data, '--rollback');
  expect(failure.json).toMatchObject({ result: 'failed', reason: 'verification' });
  const blocked = restore(cwd, data, '--abandon', id);
  expect(blocked.json).toMatchObject({ result: 'refused', reason: 'abandon' });
  for (const { stderr } of [failure, blocked]) {
    expect(stderr).not.toContain('--rollback');
    expect(stderr).toContain('move');
    expect(stderr).toContain('--abandon');
  }
  expect(inventory(layout)).toEqual(partial);
  expect(existsSync(pending)).toBe(true);
  for (const args of [['--apply'], ['--rollback', '--from', destination], ['--rollback', '--apply']]) {
    expect(restore(cwd, data, ...args).status).toBe(2);
  }
  const aside = preimage + '-damaged';
  renameSync(preimage, aside);
  const result = restore(cwd, data, '--abandon', id);
  expect(result).toMatchObject({ status: 0, json: { result: 'abandoned', id, inconsistent: [work] } });
  expect(readFileSync(result.json.audit)).toEqual(bytes);
  expect(readFileSync(join(aside, 'items/1/after'), 'utf8')).toBe('broken');
  expect(existsSync(pending)).toBe(false);
  expect(inventory(layout)).toEqual(partial);
}, 30000);

offlineTest('after preimage publication rollback needs target space but no writable vault or second preimage', async () => {
  const { data, work, destination, vault, boot } = fixture();
  const { apply, rollback } = await import('../src/backup/restore');
  const { offline } = await import('../src/backup/offline');
  const { preflight } = await import('../src/backup/preview');
  const layout = plan(null, data, destination);
  const file = join(work, 'large');
  writeFileSync(file, Buffer.alloc(8 * 1024 * 1024, 1));
  capture(layout, destination);
  writeFileSync(file, Buffer.alloc(8 * 1024 * 1024, 2));
  const before = inventory(layout);
  const pending = join(data, '.host-backup/pending.json');
  const stats = fs.statfsSync(vault, { bigint: true });
  const blocks = before.reduce((n, e) => n + 1n + (e.type === 'file' ? BigInt(e.size) / stats.bsize : 0n), 0n);
  const real = fs.statfsSync;
  let free = 3n * blocks + 128n;
  const stat = spyOn(fs, 'statfsSync').mockImplementation((path, options) =>
    options?.bigint ? { ...stats, bavail: free } : real(path));
  let reported = '';
  try {
    expect(() => offline(null, data, () => apply(layout, destination, step => {
      if (step === 'post-check') throw new Error('injected');
    }, path => { reported = path; free -= blocks; }))).toThrow('injected');
    const { preimage, id } = JSON.parse(readFileSync(pending, 'utf8'));
    expect(reported).toBe(preimage);
    expect(() => boot()).toThrow('restore pending');
    expect(() => preflight(layout, inventory(layout), before, vault)).toThrow('insufficient space');
    chmodSync(vault, 0o500);
    writeFileSync(join(work, '.restore-' + id + '-1'), 'partial');
    offline(null, data, () => rollback(null, data), true);
    expect(inventory(layout)).toEqual(before);
    expect(existsSync(pending)).toBe(false);
  } finally {
    stat.mockRestore();
    chmodSync(vault, 0o700);
  }
}, 30000);

offlineTest('an unwritable incoming directory refuses apply before intent', () => {
  const { cwd, data, work, destination } = fixture();
  const layout = plan(null, data, destination);
  mkdirSync(join(work, 'ro'), { mode: 0o555 });
  capture(layout, destination);
  writeFileSync(join(work, 'later'), 'untouched');
  const before = inventory(layout);
  expect(restore(cwd, data, '--apply', '--from', destination)).toMatchObject({
    status: 1, json: { result: 'refused', reason: 'permissions' },
  });
  expect(inventory(layout)).toEqual(before);
  expect(existsSync(join(data, '.host-backup/pending.json'))).toBe(false);
}, 30000);

offlineTest('ENOSPC while copying a preimage refuses without suggesting rollback', async () => {
  const { data, work, destination } = fixture();
  capture(plan(null, data, destination), destination);
  const marker = 'only-in-preimage';
  writeFileSync(join(work, 'later'), marker);
  const { restore } = await import('../src/cli/maintenance');
  const original = fs.writeSync;
  const write = spyOn(fs, 'writeSync').mockImplementation((fd, bytes) => {
    if (bytes.toString() === marker) throw Object.assign(new Error('full'), { code: 'ENOSPC' });
    return original(fd, bytes);
  });
  const errors: string[] = [];
  let result;
  try {
    expect(await restore({ root: null, argv: ['--from', destination, '--data-dir', data, '--apply'],
      out: line => { result = JSON.parse(line); }, err: line => errors.push(line) })).toBe(1);
  } finally { write.mockRestore(); }
  expect(result).toMatchObject({ result: 'refused', reason: 'space' });
  expect(errors.join(' ')).not.toContain('rollback');
  expect(existsSync(join(data, '.host-backup/pending.json'))).toBe(false);
  expect(readFileSync(join(work, 'later'), 'utf8')).toBe(marker);
}, 20000);

offlineTest('rollback uses the bound preimage despite changed launch, lost layout and missing untouched workspace', async () => {
  const { data, work, destination, cwd, recipe } = fixture();
  const layout = plan(null, data, destination);
  capture(layout, destination);
  const later = join(data, 'later');
  writeFileSync(later, 'preserve');
  const { apply } = await import('../src/backup/restore');
  expect(() => apply(layout, destination, step => {
    if (step === 'delete') throw new Error('injected');
  })).toThrow('injected');
  expect(existsSync(later)).toBe(false);
  writeFileSync(recipe, '{}');
  rmSync(join(data, '.host-backup/layout.json'));
  renameSync(work, work + '-away');
  expect(restore(cwd, data, '--rollback').json.result).toBe('rolled-back');
  expect(readFileSync(later, 'utf8')).toBe('preserve');
  expect(existsSync(work)).toBe(false);
}, 30000);

offlineTest('rollback refuses a substituted target, accepts a safe mode change on the original', async () => {
  const { cwd, data, work } = await interruptedDelete();
  renameSync(work, work + '-away');
  mkdirSync(work, { mode: 0o700 });
  expect(restore(cwd, data, '--rollback').status).toBe(1);
  expect(restore(cwd, data, '--rollback', '--adopt-layout').json.reason).toBe('identity');
  expect(existsSync(join(data, '.host-backup/pending.json'))).toBe(true);
  expect(existsSync(join(work, 'later'))).toBe(false);
  renameSync(work + '-away', work);
  chmodSync(work, 0o750);
  expect(restore(cwd, data, '--rollback').json.result).toBe('rolled-back');
  expect(readFileSync(join(work, 'later'), 'utf8')).toBe('preserve');
  expect(statSync(work).mode & 0o777).toBe(0o750);
}, 30000);

offlineTest('abandon requires a lost preimage and exact intent; archives without writing targets', async () => {
  const { data, work, destination, cwd, boot } = fixture();
  const layout = plan(null, data, destination);
  capture(layout, destination);
  writeFileSync(join(work, 'later'), 'preserve');
  const { apply } = await import('../src/backup/restore');
  expect(() => apply(layout, destination, step => {
    if (step === 'delete') throw new Error('injected');
  })).toThrow('injected');
  const pending = join(data, '.host-backup/pending.json');
  const bytes = readFileSync(pending);
  const { preimage, id } = JSON.parse(bytes.toString());
  const abandon = (...args: string[]) => restore(cwd, data, '--abandon', id, ...args);
  expect(abandon().status).toBe(1);
  rmSync(preimage, { recursive: true });
  const partial = inventory(layout);
  expect(restore(cwd, data, '--rollback').status).toBe(1);
  expect(restore(cwd, data, '--abandon', crypto.randomUUID()).status).toBe(1);
  expect(abandon('--rollback').status).toBe(2);
  expect(abandon('--from', destination).status).toBe(2);
  expect(() => boot()).toThrow('restore pending');
  const audit = join(data, '.host-backup/abandoned-' + id + '.json');
  writeFileSync(audit, 'prior');
  expect(abandon().status).toBe(1);
  expect(readFileSync(audit, 'utf8')).toBe('prior');
  rmSync(audit);
  const result = abandon();
  expect(result).toMatchObject({ status: 0, json: { result: 'abandoned', id, audit, inconsistent: [work] } });
  expect(result.stderr).toContain('WITHOUT rollback');
  expect(readFileSync(audit)).toEqual(bytes);
  expect(existsSync(pending)).toBe(false);
  expect(inventory(layout)).toEqual(partial);
  expect(abandon().status).toBe(1);
}, 30000);

offlineTest('interrupted adoption rolls back to empty roots without needing a local layout', async () => {
  const { data, work, destination, cwd } = fixture();
  const original = plan(null, data, destination);
  writeFileSync(join(work, 'known'), 'before');
  capture(original, destination);
  renameSync(data, data + '-old');
  mkdirSync(data, { mode: 0o700 });
  const { adoption } = await import('../src/backup/layout');
  const { apply } = await import('../src/backup/restore');
  const adopt = adoption(data, original);
  const layout = plan(null, data, destination, adopt);
  const before = inventory(layout);
  expect(() => apply(layout, destination, step => {
    if (step === 'post-check') throw new Error('injected');
  }, undefined, adopt)).toThrow('injected');
  expect(existsSync(join(data, '.host-backup/layout.json'))).toBe(false);
  expect(restore(cwd, data, '--rollback').json.result).toBe('rolled-back');
  expect(inventory(layout)).toEqual(before);
}, 30000);

offlineTest('neither rollback nor abandon consumes an unreleased v1 intent', async () => {
  const { data, work, destination, cwd } = fixture();
  const layout = plan(null, data, destination);
  capture(layout, destination);
  writeFileSync(join(work, 'later'), 'preserve');
  const { apply } = await import('../src/backup/restore');
  expect(() => apply(layout, destination, step => {
    if (step === 'delete') throw new Error('injected');
  })).toThrow('injected');
  const pending = join(data, '.host-backup/pending.json');
  const { preimage, hash, id } = JSON.parse(readFileSync(pending, 'utf8'));
  const legacy = JSON.stringify({ v: 1, id, preimage, hash, layoutHash: digest(JSON.stringify(layout)) });
  writeFileSync(pending, legacy);
  expect(restore(cwd, data, '--rollback').status).toBe(1);
  expect(existsSync(join(work, 'later'))).toBe(false);
  renameSync(preimage, preimage + '-aside');
  expect(restore(cwd, data, '--abandon', id).status).toBe(1);
  expect(readFileSync(pending, 'utf8')).toBe(legacy);
}, 30000);

offlineTest('rollback reports nothing pending even before layout opt-in', () => {
  const { cwd, data } = fixture(undefined, false);
  const retry = restore(cwd, data, '--rollback');
  expect(retry).toMatchObject({ status: 1, json: { result: 'refused', reason: 'nothing-pending' } });
  expect(retry.stderr).not.toContain('--rollback');
  expect(existsSync(join(data, '.host-backup'))).toBe(false);
}, 30000);

async function renumbered() {
  const { data, work, destination, cwd } = fixture();
  const layout = plan(null, data, destination);
  capture(layout, destination);
  for (const dir of [data, work]) writeFileSync(join(dir, 'later'), 'preserve');
  const before = inventory(layout);
  const { apply } = await import('../src/backup/restore');
  expect(() => apply(layout, destination, step => {
    if (step === 'delete') throw new Error('injected');
  })).toThrow('injected');
  const pending = join(data, '.host-backup/pending.json');
  const record = JSON.parse(readFileSync(pending, 'utf8'));
  const manifest = join(record.preimage, 'manifest.json');
  const saved = JSON.parse(readFileSync(manifest, 'utf8'));
  const rewrite = (alter?: (slot: typeof layout.slots[number]) => void) => {
    const bound = structuredClone(layout);
    for (const slot of bound.slots) {
      slot.identity = slot.identity.replace(/^\d+/, dev => String(BigInt(dev) + 1n));
    }
    alter?.(bound.slots[1]!);
    saved.layout = record.layout = bound;
    writeFileSync(manifest, JSON.stringify(saved));
    record.hash = digest(readFileSync(manifest));
    writeFileSync(join(record.preimage, 'COMPLETE'), record.hash);
    record.layoutHash = digest(JSON.stringify([bound, record.changed]));
    writeFileSync(pending, JSON.stringify(record));
    return bound;
  };
  const rollback = (...args: string[]) => restore(cwd, data, '--rollback', ...args);
  return { data, work, before, layout, pending, rewrite, rollback };
}

offlineTest('rollback previews and explicitly adopts renumbered devices after interruption', async () => {
  const { data, work, layout, pending, before, rewrite, rollback } = await renumbered();
  const bound = rewrite();
  const strict = rollback();
  expect(strict.json).toMatchObject({ result: 'failed', reason: 'identity' });
  expect(strict.stderr).toContain('--adopt-layout --preview');
  const { id } = JSON.parse(readFileSync(pending, 'utf8'));
  writeFileSync(join(work, '.restore-' + id + '-1'), 'partial');
  const partial = inventory(layout);
  const intent = readFileSync(pending);
  const preview = rollback('--adopt-layout', '--preview');
  expect(preview.json.result).toBe('checked');
  const identities = [data, work].map((path, i) => ({
    path, recorded: bound.slots[i]!.identity.split(':').slice(0, 4).join(':'),
    live: layout.slots[i]!.identity.split(':').slice(0, 4).join(':'),
  }));
  expect(preview.json.identities).toEqual(identities);
  expect(readFileSync(pending)).toEqual(intent);
  expect(inventory(layout)).toEqual(partial);
  expect(rollback().json.reason).toBe('identity');
  const recovered = rollback('--adopt-layout');
  expect(recovered.json).toMatchObject({ result: 'rolled-back', identities });
  expect(recovered.stderr).toContain(identities[1]!.live);
  expect(inventory(layout)).toEqual(before);
  expect(existsSync(pending)).toBe(false);
}, 30000);

offlineTest('rollback adoption still binds inode, uid, gid, filesystem type and safe modes', async () => {
  const { work, layout, pending, rewrite, rollback } = await renumbered();
  const partial = inventory(layout);
  for (const field of [1, 2, 3, 'filesystem'] as const) {
    rewrite(slot => {
      if (field === 'filesystem') {
        slot.fsType = fs.statfsSync(work).type === 0xef53 ? 0x58465342 : 0xef53;
      } else {
        const parts = slot.identity.split(':');
        parts[field] = String(BigInt(parts[field]!) + 1n);
        slot.identity = parts.join(':');
      }
    });
    const refusal = rollback('--adopt-layout');
    expect(refusal.json).toMatchObject({ result: 'failed', reason: 'identity' });
    expect(refusal.stderr).not.toContain('--adopt-layout');
    expect(existsSync(pending)).toBe(true);
    expect(inventory(layout)).toEqual(partial);
  }
  rewrite();
  chmodSync(work, 0o770);
  expect(rollback('--adopt-layout').json.reason).toBe('permissions');
  chmodSync(work, 0o750);
  expect(rollback('--adopt-layout').json.result).toBe('rolled-back');
  expect(statSync(work).mode & 0o777).toBe(0o750);
}, 30000);

async function interruptedDelete() {
  const { cwd, data, work, destination } = fixture();
  const layout = plan(null, data, destination);
  capture(layout, destination);
  writeFileSync(join(work, 'later'), 'preserve');
  const { apply } = await import('../src/backup/restore');
  expect(() => apply(layout, destination, step => {
    if (step === 'delete') throw new Error('injected');
  })).toThrow('injected');
  const pending = join(data, '.host-backup/pending.json');
  const bytes = readFileSync(pending);
  const record = JSON.parse(bytes.toString());
  return { cwd, data, work, pending, bytes, record };
}

offlineTest('missing and replaced roots lead to exact-ID abandonment with intact evidence', async () => {
  const { cwd, data, work, bytes, record: { id, preimage } } = await interruptedDelete();
  renameSync(work, work + '-away');
  const missing = restore(cwd, data, '--rollback');
  expect(missing.json).toMatchObject({ result: 'failed', reason: 'identity' });
  expect(missing.stderr).toContain(work);
  expect(missing.stderr).toContain('missing');
  expect(missing.stderr).not.toContain('damage');
  mkdirSync(work, { mode: 0o700 });
  const replaced = restore(cwd, data, '--rollback', '--adopt-layout', '--preview');
  const blocked = restore(cwd, data, '--abandon', id);
  for (const { status, stderr } of [missing, replaced, blocked]) {
    expect(status).toBe(1);
    expect(stderr).toContain('cannot be reinstated');
    expect(stderr).toContain('without overwriting');
    expect(stderr).toContain('--abandon');
    expect(stderr).toContain('manually');
  }
  const aside = preimage + '-saved';
  renameSync(preimage, aside);
  const result = restore(cwd, data, '--abandon', id);
  expect(result.json).toMatchObject({ result: 'abandoned', id, inconsistent: [work] });
  expect(readFileSync(result.json.audit)).toEqual(bytes);
  expect(readFileSync(join(aside, 'items/1/later'), 'utf8')).toBe('preserve');
  expect(existsSync(join(work, 'later'))).toBe(false);
}, 30000);

offlineTest('invalid or unreadable intent directs recovery to pending.json, not preimage removal', async () => {
  const { cwd, data, pending, bytes, record } = await interruptedDelete();
  for (const body of ['{', JSON.stringify({ ...record, changed: [] }), bytes]) {
    writeFileSync(pending, body);
    if (body === bytes) chmodSync(pending, 0);
    for (const args of [['--rollback'], ['--rollback', '--adopt-layout', '--preview'], ['--abandon', record.id]]) {
      const result = restore(cwd, data, ...args);
      expect(result.status).toBe(1);
      expect(result.stderr).toContain('pending.json');
      expect(result.stderr).toContain('docs/OFFLINE.md');
      expect(result.stderr).not.toContain('preimage');
    }
    chmodSync(pending, 0o600);
    expect(readFileSync(pending)).toEqual(Buffer.from(body));
  }
  writeFileSync(pending, JSON.stringify({ ...record, hash: '0'.repeat(64) }));
  const conflict = restore(cwd, data, '--rollback');
  expect(conflict.json.reason).toBe('verification');
  expect(conflict.stderr).toContain('pending.json');
  expect(conflict.stderr).not.toContain('move');
  writeFileSync(pending, bytes);
  expect(restore(cwd, data, '--rollback').json.result).toBe('rolled-back');
}, 30000);

offlineTest('standalone recovery against an installed intent names the matching command', async () => {
  const { cwd, data, pending, record } = await interruptedDelete();
  record.layout.root = cwd;
  record.layoutHash = digest(JSON.stringify([record.layout, record.changed]));
  writeFileSync(pending, JSON.stringify(record));
  for (const args of [['--rollback'], ['--abandon', record.id]]) {
    const result = restore(cwd, data, ...args);
    expect(result.json.reason).toBe('installation');
    expect(result.stderr).toContain('installed');
    expect(result.stderr).not.toContain('preimage');
  }
}, 30000);
