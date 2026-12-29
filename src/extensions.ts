/**
 * Recipe extensions — the loading seam for deployment-specific code.
 *
 * A recipe may declare an `extensions` block mapping a name to a local
 * TypeScript/JavaScript module that registers custom context strategies
 * and/or framework modules:
 *
 *   "extensions": {
 *     "zk-strategy": {
 *       "kind": "strategy",
 *       "path": "./extensions/zk-strategy/index.ts",
 *       "config": { "floodWindowMs": 250 }
 *     }
 *   }
 *
 * The entry module must export a `register` function (named or default):
 *
 *   export function register(api: ExtensionApi, config: Record<string, unknown>) {
 *     api.registerStrategy('zk', (ctx) => new ZkStrategy({ ...ctx.config }));
 *     api.registerModule((ctx) => new ZkFeederModule(config));
 *   }
 *
 * It resolves nothing, fetches nothing, and negotiates no versions — it
 * imports a local path and calls `register`. The invariant "this path
 * exists and is compatible with the host's dependency tree" is established
 * at install time by build tooling (connectome-cook), not here. Extensions
 * run in-process. One whose imports resolve to the host's node_modules
 * gets the exact @animalabs/* versions the host ships, so `extends
 * AutobiographicalStrategy` resolves against them; nothing here checks
 * that they do.
 *
 * `kind` declares the extension's primary purpose. It gates recipe
 * validation (a non-built-in `agent.strategy.type` is only accepted when at
 * least one `kind: "strategy"` extension is declared) and informs build
 * tooling; it does NOT restrict what `register` may call — a strategy
 * extension may also register a companion module.
 */

import { isAbsolute } from 'node:path';
import { pathToFileURL } from 'node:url';
import { types } from 'node:util';
import type { ContextStrategy, Module } from '@animalabs/agent-framework';
import type { Recipe, RecipeExtension, RecipeStrategy } from './recipe.js';
import type { ExtensionHold } from './web/update-text.js';

export interface StrategyFactoryContext {
  /** The recipe's `agent.strategy` block as the load gives it, with every
   *  key and value it holds — including keys the built-in schema doesn't
   *  know about. */
  config: RecipeStrategy & Record<string, unknown>;
  /** Resolved agent model id (recipe/env fallback chain already applied). */
  model: string;
  /** Resolved IANA time zone for the session. */
  timeZone: string;
}

/** Must build a new instance for each call: the agent and each fork of it need
 *  one of their own. */
export type StrategyFactory = (ctx: StrategyFactoryContext) => ContextStrategy;

export interface ModuleFactoryContext {
  timeZone: string;
  /** Session store path (Chronicle data dir) — same value createFramework uses. */
  storePath: string;
  /** Resolved agent model id. */
  model: string;
  /** The recipe's `agent.denyTools`. A module that sets `denyToolsAtDispatch`
   *  on an agent it derives replaces the inherited list, so it should add these.
   *  An entry of its own passes to that agent's subagents only if the tool is in
   *  the tool list when they start. A server's dynamic (toolset) tools, and the
   *  tools of a server that connects later, aren't. */
  denyTools: readonly string[];
  /** The declaring extension entry's `config` blob, verbatim. */
  config: Record<string, unknown>;
  /** The name the framework runs the recipe's agent under. */
  agentName: string;
  /** A new instance of the agent's context strategy for each call, voiced as
   *  the agent: for a fork `deriveAgent` makes in its default `shared` mode,
   *  one call per fork. The host's compression alerts don't watch it. */
  strategyFactory: () => ContextStrategy;
}

export type ModuleFactory = (ctx: ModuleFactoryContext) => Module;

export interface ExtensionApi {
  /** Register a context-strategy factory under a `agent.strategy.type` name.
   *  Built-in names and duplicate registrations are rejected. */
  registerStrategy(type: string, factory: StrategyFactory): void;
  /** Register a framework-module factory. Instantiated after the built-in
   *  module list is assembled; if the instance has a `setFramework` method
   *  it is called after framework creation (same duck-typed contract the
   *  built-in modules use). */
  registerModule(factory: ModuleFactory): void;
  /** Tell the host how much work the extension has under way, over all its
   *  instances; what to count is in docs/fleet-protocol.md §1.3. While it is
   *  above 0, `connectome stop-if-idle` is refused as busy, and a restart or an
   *  update that an agent armed, and `--exit-when-idle`, wait, with no time
   *  limit. No other stop, no restart a person asks for and no session switch
   *  waits for this work. A function that throws or returns no count refuses
   *  stop-if-idle, but holds none of those that wait: the host logs it and goes
   *  ahead. Call it before `register()` returns or, if it returns a Promise, as
   *  an async one does, before that settles. It throws once `register()` has
   *  returned anything else, another thenable included, or once the host has
   *  seen the Promise settle, which can be a few microtasks later. Absent on
   *  older hosts, so call `api.reportWork?.(…)`. */
  reportWork(count: () => number): void;
  /** True once a stop that heeds `reportWork` has begun, which is before any
   *  module's `stop()` runs: start no work from then on. Those are stop-if-idle,
   *  a restart or an update that an agent armed, and `--exit-when-idle`. Any
   *  other stop leaves it false. Read it from `api` each time. */
  readonly stopClaimed: boolean;
}

export interface RegisteredModule {
  /** Name of the extension entry that registered this factory. */
  extensionName: string;
  factory: ModuleFactory;
  /** The extension entry's `config`, passed to the factory context. */
  config: Record<string, unknown>;
}

export interface ExtensionRegistry {
  strategies: Map<string, StrategyFactory>;
  modules: RegisteredModule[];
}

export interface LoadedExtension {
  extensionName: string;
  reporters: Array<() => unknown>;
}

export interface ExtensionWork {
  loaded: LoadedExtension[];
  stopClaimed: boolean;
}

export function newExtensionWork(): ExtensionWork {
  return { loaded: [], stopClaimed: false };
}

export function extensionsWithoutReport(declared: string[], work: ExtensionWork): string[] {
  const loaded = new Set(work.loaded.map((each) => each.extensionName));
  const silent = work.loaded.filter((each) => each.reporters.length === 0).map((each) => each.extensionName);
  return [...new Set([...declared.filter((name) => !loaded.has(name)), ...silent])];
}

export function extensionAtWork(work: ExtensionWork): string | null {
  let atWork: string | null = null;
  for (const { extensionName, reporters } of work.loaded) {
    for (const report of reporters) {
      if (readReport(extensionName, report) > 0) atWork ??= extensionName;
    }
  }
  return atWork;
}

export interface ExtensionReports {
  atWork: string[];
  unreadable: Array<{ extensionName: string; why: string }>;
}

export function readExtensionReports(work: ExtensionWork): ExtensionReports {
  const atWork = new Set<string>();
  const unreadable: ExtensionReports['unreadable'] = [];
  for (const { extensionName, reporters } of work.loaded) {
    for (const report of reporters) {
      try {
        if (readReport(extensionName, report) > 0) atWork.add(extensionName);
      } catch (err) {
        unreadable.push({ extensionName, why: err instanceof Error ? err.message : 'its reportWork function failed' });
      }
    }
  }
  return { atWork: [...atWork], unreadable };
}

export const EXTENSION_QUIET_MS = 500;

export class ExtensionHolds {
  private request: string | null = null;
  private readonly held = new Map<string, { since: string; seenAt: number; idleAt: number | null }>();
  private readonly unreadableNamed = new Set<string>();

  constructor(private readonly work: ExtensionWork, private readonly monotonic: () => number = () => performance.now()) {}

  look(request: string): ExtensionReports & { holds: ExtensionHold[] } {
    if (request !== this.request) {
      this.held.clear();
      this.unreadableNamed.clear();
    }
    this.request = request;
    const reports = readExtensionReports(this.work);
    const now = this.monotonic();
    for (const name of reports.atWork) {
      this.held.set(name, { since: this.held.get(name)?.since ?? new Date().toISOString(), seenAt: now, idleAt: null });
    }
    const notIdle = new Set([...reports.atWork, ...reports.unreadable.map((each) => each.extensionName)]);
    for (const [name, hold] of this.held) {
      if (notIdle.has(name)) continue;
      hold.idleAt ??= now;
      if (now - hold.idleAt >= EXTENSION_QUIET_MS) this.held.delete(name);
    }
    const holding = [...this.held].filter(([, { seenAt }]) => now - seenAt < EXTENSION_QUIET_MS);
    return { ...reports, holds: holding.map(([extension, { since }]) => ({ extension, since })) };
  }

  firstUnreadable(extensionName: string): boolean {
    if (this.unreadableNamed.has(extensionName)) return false;
    this.unreadableNamed.add(extensionName);
    return true;
  }
}

function readReport(extensionName: string, report: () => unknown): number {
  let count: unknown;
  try {
    count = report();
  } catch (err) {
    throw new Error(
      `extension "${extensionName}": its reportWork function threw: ${err instanceof Error ? err.message : String(err)}`,
      { cause: err },
    );
  }
  if (typeof count === 'number' && Number.isInteger(count) && count >= 0) return count;
  if (count instanceof Promise) count.catch(() => {});
  throw new Error(
    `extension "${extensionName}": its reportWork function returned ${typeof count === 'number' ? count : `a value of type ${typeof count}`}, not a count`,
  );
}

export const BUILTIN_STRATEGY_TYPES = ['autobiographical', 'passthrough', 'frontdesk'] as const;

export function isBuiltinStrategyType(type: string): boolean {
  return (BUILTIN_STRATEGY_TYPES as readonly string[]).includes(type);
}

/** `build`, refusing an instance it already returned: a strategy holds the
 *  state of one context manager, and detaching it from one detaches it from
 *  all, so a shared one would stop the agent's compression with its fork's. */
export function freshStrategies(build: () => ContextStrategy): () => ContextStrategy {
  const returned = new WeakSet<ContextStrategy>();
  return () => {
    const strategy = build();
    if (returned.has(strategy)) {
      throw new Error('the strategy factory an extension registered returned an instance already in use; it must build a new one for each call');
    }
    returned.add(strategy);
    return strategy;
  };
}

export function emptyExtensionRegistry(): ExtensionRegistry {
  return { strategies: new Map(), modules: [] };
}

export async function loadExtensions(recipe: Recipe, work: ExtensionWork = newExtensionWork()): Promise<ExtensionRegistry> {
  const registry = emptyExtensionRegistry();
  for (const [name, ext] of Object.entries(recipe.extensions ?? {})) {
    await loadOneExtension(name, ext, registry, work);
  }
  return registry;
}

async function loadOneExtension(
  name: string,
  ext: RecipeExtension,
  registry: ExtensionRegistry,
  work: ExtensionWork,
): Promise<void> {
  if (!isAbsolute(ext.path)) {
    throw new Error(
      `extension "${name}": path "${ext.path}" is not absolute. ` +
      `Relative paths are resolved by loadRecipe against the recipe file's directory; ` +
      `URL-loaded recipes must use absolute extension paths.`,
    );
  }

  let mod: Record<string, unknown>;
  try {
    mod = await import(pathToFileURL(ext.path).href) as Record<string, unknown>;
  } catch (err) {
    throw new Error(
      `extension "${name}": failed to import ${ext.path}: ` +
      `${err instanceof Error ? err.message : String(err)}`,
      { cause: err },
    );
  }

  const register = (mod.register ?? mod.default) as unknown;
  if (typeof register !== 'function') {
    throw new Error(
      `extension "${name}" (${ext.path}) must export a "register" function ` +
      `(named export or default export); got ${typeof register}.`,
    );
  }

  const config = ext.config ?? {};
  const loaded: LoadedExtension = { extensionName: name, reporters: [] };
  let registering = true;
  const api: ExtensionApi = {
    registerStrategy(type, factory) {
      if (typeof type !== 'string' || !type) {
        throw new Error(`extension "${name}": registerStrategy requires a non-empty type name`);
      }
      if (isBuiltinStrategyType(type)) {
        throw new Error(
          `extension "${name}": strategy type "${type}" collides with a built-in strategy`,
        );
      }
      if (registry.strategies.has(type)) {
        throw new Error(
          `extension "${name}": strategy type "${type}" is already registered by another extension`,
        );
      }
      if (typeof factory !== 'function') {
        throw new Error(`extension "${name}": registerStrategy("${type}") requires a factory function`);
      }
      registry.strategies.set(type, factory);
    },
    registerModule(factory) {
      if (typeof factory !== 'function') {
        throw new Error(`extension "${name}": registerModule requires a factory function`);
      }
      registry.modules.push({ extensionName: name, factory, config });
    },
    reportWork(count) {
      if (!registering) {
        throw new Error(`extension "${name}": reportWork was called after register() had finished; call it from register(), once for all instances`);
      }
      if (typeof count !== 'function') {
        throw new Error(`extension "${name}": reportWork requires a function that returns a count`);
      }
      loaded.reporters.push(count);
    },
    get stopClaimed() {
      return work.stopClaimed;
    },
  };

  work.loaded.push(loaded);
  try {
    const result = (register as (api: ExtensionApi, config: Record<string, unknown>) => unknown)(api, config);
    registering = types.isPromise(result);
    await Promise.resolve(result);
  } catch (err) {
    throw new Error(
      `extension "${name}" (${ext.path}): register() threw: ` +
      `${err instanceof Error ? err.message : String(err)}`,
      { cause: err },
    );
  } finally {
    registering = false;
  }
}
