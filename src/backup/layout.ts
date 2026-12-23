import { lstatSync, mkdirSync, readFileSync, realpathSync, statfsSync, unlinkSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { dirname, join, resolve } from 'node:path';
import { homedir } from 'node:os';
import { isDeepStrictEqual } from 'node:util';
import { z } from 'zod';
import { type Recipe, savedRecipePath } from '../recipe.js';
import { workspaceConfig } from '../workspace-mounts.js';
import { heartbeatOptionsFor } from '../heartbeat-options.js';
import { agentOverlayPath } from '../update/agent-overlay-path.js';
import { readInstallRecord } from '../update/launcher.js';
import { HOST_ROOT } from '../update/host.js';
import { readHostVersions } from '../bug-report.js';
import { CONTROL } from './guard.js';
import { atomic, canonical, fileHash, identity, inside, MissingRoot, mounts, overlap, present, requireSafe, sync } from './files.js';

const path = z.string().min(1);
export const layoutSchema = z.strictObject({
  v: z.literal(1), id: z.uuid(), data: path, root: path.nullable(), cwd: path, code: path,
  versions: path, agent: path, recipe: path.nullable(), launchHash: path.nullable(), savedHash: path.nullable(),
  mounts: z.array(z.strictObject({ name: path, path, mode: path, backend: path })),
  sockets: z.array(path), extra: z.array(path), protected: z.array(path),
  slots: z.array(z.strictObject({
    role: path, path, tree: z.boolean(), identity: z.string().regex(/^\d+:\d+:\d+:\d+:\d+$/), fsType: z.uint32(),
  })).min(1),
});
export type Layout = z.infer<typeof layoutSchema>;

function versions() {
  const { host, packages } = readHostVersions(HOST_ROOT, false);
  requireSafe(host.version && packages.every(p => p.version), 'unknown versions');
  return JSON.stringify([host.version, packages]);
}

export function readLayout(data: string): Layout {
  const dir = join(data, CONTROL);
  const file = join(dir, 'layout.json');
  requireSafe(present(dir) && present(file), 'missing layout');
  identity(dir, true);
  const stat = lstatSync(file);
  requireSafe(stat.isFile() && stat.uid === process.getuid!() && stat.nlink === 1 && !(stat.mode & 0o077), 'unsafe layout');
  return layoutSchema.parse(JSON.parse(readFileSync(file, 'utf8')));
}

export function ensureControl(data: string) {
  identity(data, true);
  const dir = join(data, CONTROL);
  if (!present(dir)) mkdirSync(dir, { mode: 0o700 });
  identity(dir, true);
  sync(data);
  return dir;
}

export function requestLayout(data: string) {
  const dir = ensureControl(data);
  const enabled = join(dir, 'enabled');
  if (present(enabled)) return;
  if (present(join(dir, 'layout.json'))) atomic(join(dir, 'stale'), true);
  atomic(enabled, true);
}

export function expireLayout(data: string) {
  if (!present(join(data, CONTROL, 'enabled'))) return null;
  const dir = join(realpathSync(data), CONTROL);
  identity(dir, true);
  const stale = join(dir, 'stale');
  const retry = present(stale);
  atomic(stale, true);
  return { retry };
}

interface Start {
  data: string;
  root: string | null;
  recipe: Recipe;
  source?: string;
  agent: string;
  store: string;
  codexHome: string;
  socket?: string;
  child: boolean;
}

export function recordLayout(start: Start) {
  const { root, recipe, source, agent, store, socket, child } = start;
  const data = resolve(start.data);
  const cwd = process.cwd();
  const dir = join(data, CONTROL);
  const stale = join(dir, 'stale');
  const modules = recipe.modules ?? {};
  const workspace = workspaceConfig(modules.workspace, store);
  const heartbeat = heartbeatOptionsFor(modules.heartbeat, data);
  const launch = source ? resolve(source) : null;
  const env = process.env;
  const extra = root ? readInstallRecord(root).extraState : [];
  const slots: Layout['slots'] = [];
  function add(role: string, path: string, tree: boolean) {
    canonical(path);
    if (slots.some(s => s.tree && inside(path, s.path) && !tree)) return;
    if (slots.some(s => s.path === path && s.tree === tree && s.role !== 'data')) return;
    requireSafe(!slots.some(s => overlap(s.path, path)), 'overlapping slots');
    const dir = tree ? path : dirname(path);
    slots.push({ role, path, tree, identity: identity(dir, role === 'data'), fsType: statfsSync(dir).type >>> 0 });
  }
  requireSafe(!child && !modules.fleet && !Object.keys(recipe.extensions ?? {}).length &&
    !recipe.agent.toolPresentation && workspace?.outsideMounts !== 'read-write' && !heartbeat?.importFrom &&
    !/^https?:/.test(source ?? ''), 'unsupported profile');
  add('data', data, true);
  const selected = (workspace?.mounts ?? []).filter(m => m.name !== '_config' || m.path !== resolve(store, 'config')).map(m => ({
    name: m.name, path: m.path, mode: m.mode ?? 'read-write', backend: m.backend ?? 'chronicle',
  }));
  for (const mount of selected) add('workspace', mount.path, true);
  for (const path of extra) if (lstatSync(path, { throwIfNoEntry: false })?.isDirectory()) add('extra', path, true);
  for (const path of extra) if (!slots.some(s => s.path === path)) add('extra', path, false);
  add('servers', join(cwd, 'mcpl-servers.json'), false);
  add('overlay', agentOverlayPath(cwd, env), false);
  if (modules.identity && env.IDENTITY_KEY_FILE) add('identity', resolve(env.IDENTITY_KEY_FILE), false);
  if (modules.webui && env.OBSERVERS_FILE) add('observers', resolve(env.OBSERVERS_FILE), false);
  if (heartbeat) add('heartbeat', String(heartbeat.statePath), false);
  const savedHash = fileHash(savedRecipePath(data));
  const launchHash = launch && fileHash(launch);
  requireSafe(!launch || launchHash, 'missing launch recipe');
  if (!present(dir)) mkdirSync(dir, { mode: 0o700 });
  identity(dir, true);
  const file = join(dir, 'layout.json');
  const previous = present(file) ? readLayout(data) : null;
  requireSafe(!previous?.root || previous.root === root, 'managed installation');
  const id = previous?.id ?? randomUUID();
  const layout = layoutSchema.parse({
    v: 1, id, data, root, cwd, code: HOST_ROOT, versions: versions(), agent,
    recipe: launch, savedHash, launchHash, extra, mounts: selected, slots,
    protected: [join(cwd, '.env'), join(homedir(), '.claude/.credentials.json'),
      resolve(start.codexHome, 'auth.json'),
      ...(env.ANTHROPIC_OAUTH_CREDENTIALS_FILE ? [resolve(env.ANTHROPIC_OAUTH_CREDENTIALS_FILE)] : [])],
    sockets: ['ipc.sock', 'idle-stop.sock', 'quarantine.sock'].map(name => join(data, name)).concat(socket ? [resolve(socket)] : []),
  });
  atomic(file, layout);
  if (present(stale)) unlinkSync(stale);
  sync(dir);
  sync(data);
}

function checkFilesystem(path: string, table: ReturnType<typeof mounts>) {
  const type = statfsSync(path).type >>> 0;
  requireSafe([0xef53, 0x58465342, 0x9123683e].includes(type), 'unsupported filesystem');
  requireSafe(!table.some(m => m.root !== '/' && inside(path, m.path)), 'bind mount');
  return type;
}

export function recoveryLayout(bound: Layout, selected: Set<number>, adoptDevice: boolean): Layout {
  const table = mounts();
  const slots = bound.slots.map((slot, i) => {
    if (i !== 0 && !selected.has(i)) return slot;
    const { path, tree } = slot;
    canonical(path);
    const dir = tree ? path : dirname(path);
    if (!present(dir)) throw new MissingRoot(dir);
    requireSafe(checkFilesystem(dir, table) === slot.fsType, 'changed root');
    requireSafe(!table.some(m => inside(m.path, path) && (path !== m.path || !tree || m.root !== '/')), 'nested mount');
    const current = identity(dir, i === 0);
    const recorded = slot.identity.split(':');
    const live = current.split(':');
    requireSafe(live[1] === recorded[1] && live[2] === recorded[2] && live[3] === recorded[3], 'changed root');
    requireSafe(adoptDevice || live[0] === recorded[0], 'changed device');
    return { ...slot, identity: current };
  });
  return { ...bound, slots };
}

export type Adoption = { generation: Layout; local: Layout | null };

function localLayout(data: string) {
  identity(data, true);
  const control = join(data, CONTROL);
  if (!present(control)) return null;
  identity(control, true);
  return present(join(control, 'layout.json')) ? readLayout(data) : null;
}

function binding({ id, slots, ...layout }: Layout) {
  return { ...layout, slots: slots.map(({ identity, ...slot }) => {
    return { ...slot, owner: identity.split(':').slice(2, 4) };
  }) };
}

export function sameBinding(left: Layout, right: Layout) {
  return isDeepStrictEqual(binding(left), binding(right));
}

export function adoption(data: string, generation: Layout): Adoption {
  const local = localLayout(data);
  if (local) requireSafe(sameBinding(local, generation), 'different binding');
  return { generation, local };
}

export function identities({ generation, local }: Adoption, live: Layout) {
  const describe = ({ id, slots }: Layout) => ({
    id, roots: slots.map(({ role, path, identity }) => ({ role, path, identity })),
  });
  return { generation: describe(generation), recorded: local && describe(local), live: describe(live) };
}

function rebind(data: string, { generation, local }: Adoption) {
  requireSafe(isDeepStrictEqual(localLayout(data), local), 'different binding');
  const slots = generation.slots.map(slot => ({
    ...slot, identity: identity(slot.tree ? slot.path : dirname(slot.path), slot.role === 'data'),
  }));
  const live = { ...generation, slots };
  requireSafe(sameBinding(live, generation), 'different binding');
  return live;
}

export function plan(root: string | null, data: string, destination: string, restore: boolean | Adoption = false, table = mounts()) {
  identity(data, true);
  const layout = typeof restore === 'object' ? rebind(data, restore) : readLayout(data);
  const { slots, recipe, cwd } = layout;
  requireSafe(layout.root === root && layout.data === data && slots[0]!.path === data && slots[0]!.tree &&
    layout.code === HOST_ROOT && layout.versions === versions() &&
    (!root || isDeepStrictEqual(layout.extra, readInstallRecord(root).extraState)), 'wrong installation');
  requireSafe(slots[0]!.role === 'data' && layout.protected.includes(join(cwd, '.env')) &&
    layout.protected.length >= 3 && slots.slice(1).every(slot => {
      if (slot.role === 'workspace') return slot.tree && layout.mounts.some(m => m.path === slot.path);
      if (slot.role === 'extra') return root && layout.extra.includes(slot.path);
      if (slot.role === 'servers') return !slot.tree && slot.path === join(cwd, 'mcpl-servers.json');
      return !slot.tree && ['overlay', 'identity', 'observers', 'heartbeat'].includes(slot.role);
    }), 'different binding');
  requireSafe(restore || !present(join(data, CONTROL, 'stale')), 'stale layout');
  requireSafe(!recipe || fileHash(recipe) === layout.launchHash, 'launch recipe changed');
  requireSafe(restore || fileHash(savedRecipePath(data)) === layout.savedHash, 'saved recipe changed');
  canonical(destination);
  requireSafe(present(dirname(destination)), 'missing vault');
  identity(dirname(destination), true);
  const reserved = [HOST_ROOT, ...layout.protected, ...(root ? [root] : []), ...(recipe ? [recipe] : [])];
  for (const path of [...layout.protected, cwd]) canonical(path);
  checkFilesystem(dirname(destination), table);
  for (const [i, slot] of slots.entries()) {
    const { path, tree } = slot;
    canonical(path);
    const dir = tree ? path : dirname(path);
    requireSafe(checkFilesystem(dir, table) === slot.fsType && identity(dir) === slot.identity, 'changed root');
    requireSafe(!slots.slice(0, i).some(s => overlap(path, s.path)), 'overlapping roots');
    requireSafe(!inside(cwd, path) && !inside(homedir(), path) && dirname(path) !== '/' &&
      !reserved.some(r => overlap(path, r)) && !overlap(destination, path), 'unsafe scope');
    requireSafe(!table.some(m => inside(m.path, path) && (path !== m.path || !tree || m.root !== '/')), 'nested mount');
  }
  requireSafe(!reserved.some(r => overlap(destination, r)) && !inside(cwd, destination) &&
    !table.some(m => inside(m.path, destination)), 'unsafe destination');
  for (const name of [...layout.sockets, ...['headless.pid', 'self-restart.json', 'fleet-children.json'].map(n => join(data, n))]) {
    requireSafe(!present(canonical(name)), 'runtime artifact');
  }
  return layout;
}
