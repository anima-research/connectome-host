import { chmodSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { JsStore } from '@animalabs/chronicle';
import { copyEntries, publish, space, withRoots } from './copy.js';
import { digest, fileHash, identity, present, requireSafe, SafetyError, sync } from './files.js';
import { inventory, metadata, names, sessions, type Entry } from './inventory.js';
import { layoutSchema, plan, sameBinding, type Adoption, type Layout } from './layout.js';
import { CONTROL } from './guard.js';

type Kind = 'backup' | 'preimage';
const staging = '.connectome-part-';
const uuid = /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/;

export class PublicationUnknown extends Error {}

function discard(dir: string) {
  function unlock(path: string) {
    chmodSync(path, 0o700);
    for (const child of readdirSync(path, { withFileTypes: true })) {
      if (child.isDirectory()) unlock(join(path, child.name));
    }
  }
  try {
    unlock(dir);
    rmSync(dir, { recursive: true, force: true });
  } catch {
    console.warn('Check the private vault for leftover .connectome-part- directories.');
  }
}

export function match(a: unknown, b: unknown) {
  requireSafe(isDeepStrictEqual(a, b), 'verification mismatch');
}

function openProbe(path: string) {
  const store = JsStore.open({ path });
  try {
    requireSafe(store.recovery() === null, 'store recovery');
    const branches = store.listBranches().map(({ id, name, head }) => {
      requireSafe(Number.isSafeInteger(head), 'unsupported branch head');
      return { id, name, head };
    }).sort((a, b) => a.id < b.id ? -1 : a.id > b.id ? 1 : 0);
    const sequence = store.currentSequence();
    const current = store.currentBranch().id;
    requireSafe(branches.some(b => b.id === current) && Number.isSafeInteger(sequence), 'invalid branch');
    return { current, sequence, branches };
  } finally {
    store.close();
    requireSafe(store.isClosed(), 'close failed');
  }
}

export function inspect(layout: Layout, entries: Entry[], data: string, parent: string) {
  match(fileHash(join(data, '.recipe.json')), layout.savedHash);
  const index = sessions(data);
  const probes = index.ids.map(id => {
    const prefix = 'sessions/' + id;
    const files = entries.filter(e => !e.slot && (e.path === prefix || e.path.startsWith(prefix + '/')));
    const scratch = mkdtempSync(join(parent, staging));
    try {
      const path = (e: Entry) => join(scratch, e.path.slice('sessions/'.length));
      copyEntries(files, e => join(data, e.path), path);
      for (const entry of files) {
        const { dir, size, mode, uid, gid, mtime } = metadata(path(entry));
        match([dir, mode, uid, gid], [entry.type === 'directory', entry.mode, entry.uid, entry.gid]);
        if (entry.type === 'file') match([size, mtime, fileHash(path(entry))], [entry.size, entry.mtime, entry.hash]);
      }
      return { id, ...openProbe(join(scratch, id)) };
    } finally { discard(scratch); }
  });
  return { index, probes };
}

function manifest(layout: Layout, items: string, parent: string, generation: string, started: string, ended: string, kind: Kind) {
  requireSafe(typeof generation === 'string' && uuid.test(generation) && new Date(started).toISOString() === started &&
    new Date(ended).toISOString() === ended && started <= ended, 'invalid generation');
  identity(items, true);
  const entries = inventory(layout, items);
  const roots = entries.filter(e => !e.path).map(e => String(e.slot));
  match(names(items), roots.sort());
  const absent = layout.slots.map((_, i) => i).filter(i => !roots.includes(String(i)));
  const excluded = [CONTROL, 'headless.pid', '.connectome-update', ...layout.sockets];
  const checked = kind === 'backup' ? inspect(layout, entries, join(items, '0'), parent)
    : { index: { ids: [], active: '' }, probes: [] };
  return { v: 1, kind, generation, started, ended, layout, absent, excluded, entries, ...checked };
}

function privateFile(path: string) {
  const { dir, mode } = metadata(path);
  requireSafe(!dir && mode === 0o600, 'unsafe generation file');
  return readFileSync(path);
}

export function generationHeader(dir: string, kind: Kind) {
  identity(dir, true);
  match(names(dir), ['COMPLETE', 'items', 'manifest.json']);
  const bytes = privateFile(join(dir, 'manifest.json'));
  const hash = digest(bytes);
  match(privateFile(join(dir, 'COMPLETE')).toString(), hash);
  const record = JSON.parse(bytes.toString());
  match(record.kind, kind);
  return { bytes, hash, record, layout: layoutSchema.parse(record.layout) };
}

function check(layout: Layout, dir: string, kind: Kind) {
  const { bytes, hash, record } = generationHeader(dir, kind);
  if (!isDeepStrictEqual(record.layout, layout)) {
    throw new SafetyError(sameBinding(record.layout, layout) ? 'different identity' : 'different binding');
  }
  const actual = manifest(layout, join(dir, 'items'), dirname(dir), record.generation, record.started, record.ended, kind);
  match(bytes, Buffer.from(JSON.stringify(actual)));
  return { manifest: actual, hash };
}

export function verifyPreimage(dir: string, hash: string) {
  const header = generationHeader(dir, 'preimage');
  requireSafe(header.hash === hash, 'intent mismatch');
  const saved = check(header.layout, dir, 'preimage');
  match(saved.hash, hash);
  match(inventory(header.layout, join(dir, 'items')), saved.manifest.entries);
  return saved.manifest;
}

export function verify(layout: Layout, dir: string, kind: Kind = 'backup', adopt?: Adoption) {
  requireSafe(!basename(dir).startsWith(staging), 'incomplete generation');
  match(plan(layout.root, layout.data, dir, adopt ?? true), layout);
  const result = check(adopt && kind === 'backup' ? adopt.generation : layout, dir, kind);
  match(inventory(layout, join(dir, 'items')), result.manifest.entries);
  return result;
}

export function capture(layout: Layout, destination: string, kind: Kind = 'backup', adopt?: Adoption) {
  requireSafe(!basename(destination).startsWith(staging) && !present(destination), 'destination exists or reserved');
  match(plan(layout.root, layout.data, destination, adopt ?? (kind === 'preimage')), layout);
  return withRoots(layout, roots => {
    const parent = dirname(destination);
    const started = new Date().toISOString();
    const entries = inventory(layout);
    if (kind === 'backup') sessions(layout.data);
    space(parent, entries, 2);
    const stage = mkdtempSync(join(parent, staging));
    let published = false;
    try {
      const items = join(stage, 'items');
      mkdirSync(items, { mode: 0o700 });
      copyEntries(entries, e => join(roots[e.slot]!, e.path), e => join(items, String(e.slot), e.path));
      sync(items);
      const record = manifest(layout, items, parent, randomUUID(), started, new Date().toISOString(), kind);
      match(record.entries, entries);
      const bytes = JSON.stringify(record);
      for (const [file, value] of [['manifest.json', bytes], ['COMPLETE', digest(bytes)]] as const) {
        const path = join(stage, file);
        writeFileSync(path, value, { flag: 'wx', mode: 0o600 });
        sync(path);
      }
      sync(stage);
      const result = check(layout, stage, kind);
      match(plan(layout.root, layout.data, destination, adopt ?? (kind === 'preimage')), layout);
      match(inventory(layout), entries);
      publish(stage, destination);
      published = true;
      try { sync(parent); } catch { throw new PublicationUnknown(); }
      return result;
    } finally {
      if (!published) discard(stage);
    }
  });
}
