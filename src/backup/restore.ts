import {
  chmodSync, chownSync, lstatSync, mkdirSync, readFileSync, renameSync, rmdirSync, unlinkSync,
} from 'node:fs';
import { randomUUID } from 'node:crypto';
import { basename, dirname, join } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { z } from 'zod';
import { CONTROL, PENDING } from './guard.js';
import { copyFile, withRoots } from './copy.js';
import { atomic, digest, identity, present, requireSafe, sync } from './files.js';
import { capture, inspect, match, verify } from './generation.js';
import { inventory, metadata, type Entry } from './inventory.js';
import { plan, type Layout } from './layout.js';
import { key, preflight } from './preview.js';

const intent = z.strictObject({
  v: z.literal(1), id: z.uuid(), layoutHash: z.hash('sha256'), preimage: z.string(), hash: z.hash('sha256'),
});
type Intent = z.infer<typeof intent>;
type Progress = (step: 'intent' | 'delete' | 'root' | 'post-check') => void;
export class CommitUnknown extends Error {}

function pending(data: string) {
  return join(data, CONTROL, PENDING);
}

function readIntent(data: string) {
  identity(join(data, CONTROL), true);
  const path = pending(data);
  const info = metadata(path);
  requireSafe(!info.dir && info.mode === 0o600, 'invalid restore intent');
  return intent.parse(JSON.parse(readFileSync(path, 'utf8')));
}

function commit(layout: Layout, expected: Intent) {
  match(readIntent(layout.data), expected);
  unlinkSync(pending(layout.data));
  try { sync(join(layout.data, CONTROL)); } catch { throw new CommitUnknown(); }
}

function temporary(root: string, layout: Layout, slot: number, id: string) {
  return join(layout.slots[slot]!.tree ? root : dirname(root), '.restore-' + id + '-' + slot);
}

function mirror(layout: Layout, roots: string[], id: string, dir: string, before: Entry[], after: Entry[], progress: Progress) {
  const local = new Map(before.map(e => [key(e), e]));
  const wanted = new Map(after.map(e => [key(e), e]));
  for (const [slot, root] of roots.entries()) {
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

export function apply(layout: Layout, dir: string, progress: Progress = () => {}, prepared?: (path: string) => void) {
  const { data, root } = layout;
  return withRoots(layout, roots => {
    const { manifest, hash } = verify(layout, dir);
    const before = inventory(layout);
    const parent = dirname(dir);
    preflight(layout, before, manifest.entries, parent);
    const id = randomUUID();
    const preimage = join(parent, 'preimage-' + id);
    const saved = capture(layout, preimage, 'preimage');
    prepared?.(preimage);
    match(saved.manifest.entries, before);
    match(verify(layout, preimage, 'preimage').hash, saved.hash);
    match(verify(layout, dir).hash, hash);
    match(plan(root, data, dir, true), layout);
    match(inventory(layout), before);
    for (const [slot, path] of roots.entries()) {
      const temp = temporary(path, layout, slot, id);
      requireSafe(!present(temp) && !manifest.entries.some(e => e.slot === slot && e.path === basename(temp)),
        'temporary collision');
    }
    const record: Intent = { v: 1, id, layoutHash: digest(JSON.stringify(layout)), preimage, hash: saved.hash };
    requireSafe(!present(pending(data)), 'restore pending');
    try { atomic(pending(data), record); }
    finally { if (present(pending(data))) progress('intent'); }
    match(readIntent(data), record);
    match(plan(root, data, dir, true), layout);
    mirror(layout, roots, id, dir, before, manifest.entries, progress);
    progress('post-check');
    match(plan(root, data, dir, true), layout);
    match(inventory(layout), manifest.entries);
    match(inspect(layout, manifest.entries, data, parent), { index: manifest.index, probes: manifest.probes });
    match(verify(layout, dir).hash, hash);
    match(inventory(layout), manifest.entries);
    match(plan(root, data, dir, true), layout);
    commit(layout, record);
    return { generation: manifest.generation, digest: hash, preimage, entries: manifest.entries.length };
  });
}

export function rollback(root: string | null, data: string, progress: Progress = () => {}) {
  const record = readIntent(data);
  const { preimage, hash, id } = record;
  const layout = plan(root, data, preimage, true);
  match(digest(JSON.stringify(layout)), record.layoutHash);
  match(join(dirname(preimage), 'preimage-' + id), preimage);
  return withRoots(layout, roots => {
    const saved = verify(layout, preimage, 'preimage');
    match(saved.hash, hash);
    const { entries } = saved.manifest;
    for (const [slot, path] of roots.entries()) {
      const temp = temporary(path, layout, slot, id);
      if (!present(temp)) continue;
      requireSafe(lstatSync(temp).isFile() && lstatSync(temp).nlink === 1, 'unsafe temporary file');
      unlinkSync(temp);
    }
    const before = inventory(layout);
    preflight(layout, before, entries, null);
    match(plan(root, data, preimage, true), layout);
    mirror(layout, roots, id, preimage, before, entries, progress);
    progress('post-check');
    match(plan(root, data, preimage, true), layout);
    match(verify(layout, preimage, 'preimage').hash, hash);
    match(inventory(layout), entries);
    match(plan(root, data, preimage, true), layout);
    commit(layout, record);
    return { preimage, digest: hash, entries: entries.length };
  });
}
