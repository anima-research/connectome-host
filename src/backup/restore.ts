import {
  chmodSync, chownSync, lstatSync, mkdirSync, readFileSync, renameSync, rmdirSync, unlinkSync,
} from 'node:fs';
import { randomUUID } from 'node:crypto';
import { basename, dirname, join } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { z } from 'zod';
import { CONTROL, PENDING } from './guard.js';
import { copyFile, publish, withRoots } from './copy.js';
import { atomic, digest, identity, present, requireSafe, SafetyError, sync } from './files.js';
import { capture, inspect, match, verify, verifyPreimage } from './generation.js';
import { inventory, metadata, type Entry } from './inventory.js';
import { ensureControl, layoutSchema, plan, recoveryLayout, requestLayout, type Adoption, type Layout } from './layout.js';
import { key, keepRootModes, preflight } from './preview.js';

const intent = z.strictObject({
  v: z.literal(2), id: z.uuid(), layoutHash: z.hash('sha256'), preimage: z.string(), hash: z.hash('sha256'),
  layout: layoutSchema, changed: z.array(z.int().nonnegative()),
});
type Intent = z.infer<typeof intent>;
type Progress = (step: 'intent' | 'delete' | 'root' | 'post-check') => void;
export class CommitUnknown extends Error {}

function pending(data: string) {
  return join(data, CONTROL, PENDING);
}

function readIntent(data: string, recovering = false) {
  identity(data, true);
  const control = join(data, CONTROL);
  if (recovering) requireSafe(present(control), 'nothing pending');
  identity(control, true);
  const path = pending(data);
  if (recovering) requireSafe(present(path), 'nothing pending');
  try {
    return parseIntent(path);
  } catch (cause) {
    throw new SafetyError('invalid restore intent', { cause });
  }
}

function parseIntent(path: string) {
  const info = metadata(path);
  requireSafe(!info.dir && info.mode === 0o600, 'invalid restore intent');
  const record = intent.parse(JSON.parse(readFileSync(path, 'utf8')));
  match(join(dirname(record.preimage), 'preimage-' + record.id), record.preimage);
  match(digest(JSON.stringify([record.layout, record.changed])), record.layoutHash);
  requireSafe(record.changed.every(i => i < record.layout.slots.length), 'invalid restore intent');
  return record;
}

function recoveryIntent(root: string | null, data: string) {
  const record = readIntent(data, true);
  requireSafe(record.layout.root === root && record.layout.data === data, 'wrong recovery command');
  return record;
}

function commit(layout: Layout, expected: Intent) {
  match(readIntent(layout.data), expected);
  unlinkSync(pending(layout.data));
  try { sync(join(layout.data, CONTROL)); } catch { throw new CommitUnknown(); }
}

function temporary(root: string, layout: Layout, slot: number, id: string) {
  return join(layout.slots[slot]!.tree ? root : dirname(root), '.restore-' + id + '-' + slot);
}

function mirror(layout: Layout, roots: string[], id: string, dir: string, before: Entry[], after: Entry[], progress: Progress, selected: Set<number>) {
  const local = new Map(before.map(e => [key(e), e]));
  const wanted = new Map(after.map(e => [key(e), e]));
  for (const [slot, root] of roots.entries()) {
    if (!selected.has(slot)) continue;
    const temp = temporary(root, layout, slot, id);
    const original = before.filter(e => e.slot === slot && (e.path || !layout.slots[slot]!.tree));
    const incoming = after.filter(e => e.slot === slot && (e.path || !layout.slots[slot]!.tree));
    for (const entry of original.reverse()) {
      if (wanted.get(key(entry))?.type === entry.type) continue;
      const path = join(root, entry.path);
      if (entry.type === 'directory') rmdirSync(path);
      else unlinkSync(path);
      progress('delete');
    }
    for (const entry of incoming) {
      const current = local.get(key(entry));
      if (isDeepStrictEqual(current, entry)) continue;
      const path = join(root, entry.path);
      if (entry.type === 'directory') {
        if (current?.type !== 'directory') mkdirSync(path, { mode: 0o700 });
        chownSync(path, entry.uid, entry.gid);
        chmodSync(path, entry.mode);
      } else {
        copyFile(join(dir, 'items', String(slot), entry.path), temp, entry);
        renameSync(temp, path);
      }
    }
    for (const entry of incoming.reverse()) {
      if (entry.type === 'directory') sync(join(root, entry.path));
    }
    const target = layout.slots[slot]!;
    sync(target.tree ? target.path : dirname(target.path));
    progress('root');
  }
}

export function apply(layout: Layout, dir: string, progress: Progress = () => {}, prepared?: (path: string) => void, adopt?: Adoption) {
  const { data, root } = layout;
  return withRoots(layout, roots => {
    const { manifest, hash } = verify(layout, dir, 'backup', adopt);
    const before = inventory(layout);
    const parent = dirname(dir);
    const entries = adopt ? keepRootModes(manifest.entries, before) : manifest.entries;
    const { changed } = preflight(layout, before, entries, parent);
    const id = randomUUID();
    const preimage = join(parent, 'preimage-' + id);
    const saved = capture(layout, preimage, 'preimage', adopt);
    prepared?.(preimage);
    match(saved.manifest.entries, before);
    match(verify(layout, preimage, 'preimage', adopt).hash, saved.hash);
    match(verify(layout, dir, 'backup', adopt).hash, hash);
    match(plan(root, data, dir, adopt ?? true), layout);
    match(inventory(layout), before);
    for (const [slot, path] of roots.entries()) {
      const temp = temporary(path, layout, slot, id);
      requireSafe(!present(temp) && !entries.some(e => e.slot === slot && e.path === basename(temp)),
        'temporary collision');
    }
    const record: Intent = {
      v: 2, id, layout, changed: [...changed], preimage, hash: saved.hash,
      layoutHash: digest(JSON.stringify([layout, [...changed]])),
    };
    if (adopt) ensureControl(data);
    requireSafe(!present(pending(data)), 'restore pending');
    try { atomic(pending(data), record); }
    finally { if (present(pending(data))) progress('intent'); }
    match(readIntent(data), record);
    match(plan(root, data, dir, adopt ?? true), layout);
    mirror(layout, roots, id, dir, before, entries, progress, changed);
    progress('post-check');
    match(plan(root, data, dir, adopt ?? true), layout);
    match(inventory(layout), entries);
    match(inspect(layout, entries, data, parent), { index: manifest.index, probes: manifest.probes });
    match(verify(layout, dir, 'backup', adopt).hash, hash);
    match(inventory(layout), entries);
    match(plan(root, data, dir, adopt ?? true), layout);
    if (adopt) {
      requestLayout(data);
      atomic(join(data, CONTROL, 'layout.json'), layout);
    }
    commit(layout, record);
    return { generation: manifest.generation, digest: hash, preimage, entries: manifest.entries.length };
  });
}

type DeviceAdoption = {
  preview: boolean;
  report: (identities: { path: string; recorded: string; live: string }[]) => void;
};

export function rollback(root: string | null, data: string, progress: Progress = () => {}, adopt?: DeviceAdoption) {
  const record = recoveryIntent(root, data);
  const { preimage, hash, id } = record;
  const saved = verifyPreimage(preimage, hash);
  const bound = saved.layout;
  requireSafe(isDeepStrictEqual(bound, record.layout), 'intent mismatch');
  const selected = new Set(record.changed);
  const recover = () => recoveryLayout(bound, selected, Boolean(adopt));
  const layout = recover();
  const describe = (identity: string) => identity.slice(0, identity.lastIndexOf(':'));
  const identities = adopt && layout.slots.flatMap(({ path, identity }, i) => i === 0 || selected.has(i)
    ? [{ path, recorded: describe(bound.slots[i]!.identity), live: describe(identity) }] : []);
  const report = { preimage, digest: hash, identities };
  if (identities) adopt.report(identities);
  if (adopt?.preview) return report;
  const current = () => inventory(layout, undefined, selected);
  return withRoots(layout, roots => {
    for (const slot of selected) {
      const temp = temporary(roots[slot]!, layout, slot, id);
      if (!present(temp)) continue;
      requireSafe(lstatSync(temp).isFile() && lstatSync(temp).nlink === 1, 'unsafe temporary file');
      unlinkSync(temp);
    }
    const before = current();
    const entries = keepRootModes(saved.entries.filter(e => selected.has(e.slot)), before);
    preflight(layout, before, entries, null);
    match(readIntent(data), record);
    match(recover(), layout);
    mirror(layout, roots, id, preimage, before, entries, progress, selected);
    progress('post-check');
    verifyPreimage(preimage, hash);
    match(current(), entries);
    match(recover(), layout);
    commit(layout, record);
    return { ...report, entries: entries.length };
  }, selected);
}

export function abandon(root: string | null, data: string, id: string) {
  const record = recoveryIntent(root, data);
  requireSafe(record.id === id, 'wrong intent');
  const bound = record.layout;
  requireSafe(!present(record.preimage), 'preimage present');
  const inconsistent = record.changed.map(i => bound.slots[i]!.path);
  const audit = join(data, CONTROL, 'abandoned-' + id + '.json');
  match(readIntent(data), record);
  publish(pending(data), audit);
  try { sync(dirname(audit)); } catch { throw new CommitUnknown(); }
  return { id, audit, preimage: record.preimage, inconsistent };
}
