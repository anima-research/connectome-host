import { accessSync, constants, statSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { space, withRoots } from './copy.js';
import { requireSafe } from './files.js';
import { match, verify } from './generation.js';
import { inventory, type Entry } from './inventory.js';
import { plan, type Adoption, type Layout } from './layout.js';

export function key(entry: Entry) {
  return entry.slot + ':' + entry.path;
}

export function keepRootModes(entries: Entry[], before: Entry[]) {
  const modes = new Map(before.filter(e => !e.path && e.type === 'directory').map(e => [e.slot, e.mode]));
  return entries.map(e => !e.path && e.type === 'directory' ? { ...e, mode: modes.get(e.slot)! } : e);
}

export function differences(layout: Layout, before: Entry[], after: Entry[]) {
  const local = new Map(before.map(e => [key(e), e]));
  const changes = { add: [] as string[], replace: [] as string[], delete: [] as string[] };
  const changed = new Set<number>();
  function change(action: keyof typeof changes, entry: Entry) {
    const slot = layout.slots[entry.slot]!;
    requireSafe(!slot.tree || entry.path, 'root metadata differs');
    changes[action].push(join(slot.path, entry.path));
    changed.add(entry.slot);
  }
  for (const entry of after) {
    const old = local.get(key(entry));
    if (!old) change('add', entry);
    else if (!isDeepStrictEqual(old, entry)) change('replace', entry);
    local.delete(key(entry));
  }
  for (const extra of local.values()) change('delete', extra);
  return { changes, changed };
}

export function preflight(layout: Layout, before: Entry[], after: Entry[], vault: string | null) {
  const { changes, changed } = differences(layout, before, after);
  const writable = (dir: string) => accessSync(dir, constants.W_OK | constants.X_OK);
  const devices = new Map<bigint, { path: string; entries: Entry[] }>();
  function reserve(path: string, entries: Entry[]) {
    const dev = statSync(path, { bigint: true }).dev;
    const need = devices.get(dev) ?? { path, entries: [] };
    for (const entry of entries) need.entries.push(entry);
    devices.set(dev, need);
  }
  if (vault !== null) {
    writable(vault);
    reserve(vault, before);
    reserve(vault, after);
  }
  const local = new Map(before.map(e => [key(e), e]));
  for (const slot of changed) {
    const { path, tree } = layout.slots[slot]!;
    const parent = tree ? path : dirname(path);
    writable(parent);
    const target = after.filter(e => e.slot === slot);
    for (const entry of target) {
      if (entry.type === 'directory') requireSafe((entry.mode & 0o700) === 0o700, 'directory not writable');
    }
    for (const entry of before) {
      if (entry.slot === slot && entry.type === 'directory') writable(join(path, entry.path));
    }
    const needed = vault === null ? target.filter(e => !isDeepStrictEqual(local.get(key(e)), e)) : target;
    if (needed.length) reserve(parent, needed);
  }
  for (const { path, entries } of devices.values()) space(path, entries);
  return { changes, changed };
}

export function preview(layout: Layout, dir: string, adopt?: Adoption) {
  return withRoots(layout, () => {
    const { manifest, hash } = verify(layout, dir, 'backup', adopt);
    const before = inventory(layout);
    const entries = adopt ? keepRootModes(manifest.entries, before) : manifest.entries;
    const { changes } = preflight(layout, before, entries, dirname(dir));
    match(plan(layout.root, layout.data, dir, adopt ?? true), layout);
    return {
      generation: manifest.generation, digest: hash, sessions: manifest.index.ids.length, active: manifest.index.active,
      roots: layout.slots.map(({ role, path, tree }) => ({ role, path, tree })), changes,
    };
  });
}
