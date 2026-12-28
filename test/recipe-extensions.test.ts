import { describe, test, expect, beforeEach, afterEach } from 'bun:test';
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { loadRecipe, validateRecipe, type Recipe } from '../src/recipe.js';
import {
  loadExtensions,
  ExtensionHolds,
  extensionAtWork,
  extensionsWithoutReport,
  freshStrategies,
  emptyExtensionRegistry,
  newExtensionWork,
  readExtensionReports,
  isBuiltinStrategyType,
} from '../src/extensions.js';
import { buildFrameworkStrategy } from '../src/framework-strategy.js';

let dir: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'recipe-ext-'));
});
afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

function baseRecipe(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    name: 'Ext Test',
    agent: { systemPrompt: 'x' },
    ...overrides,
  };
}

function writeExtension(filename: string, body: string): string {
  const path = join(dir, filename);
  writeFileSync(path, body, 'utf-8');
  return path;
}

describe('validateRecipe extensions block', () => {
  test('accepts a well-formed extensions block', () => {
    const recipe = validateRecipe(baseRecipe({
      extensions: {
        zk: { kind: 'strategy', path: './ext.ts', config: { a: 1 } },
        feeder: { kind: 'module', path: '/abs/feeder.ts' },
      },
    }));
    expect(Object.keys(recipe.extensions!)).toEqual(['zk', 'feeder']);
  });

  test('rejects bad kind', () => {
    expect(() => validateRecipe(baseRecipe({
      extensions: { zk: { kind: 'plugin', path: './ext.ts' } },
    }))).toThrow(/kind must be "strategy" or "module"/);
  });

  test('rejects missing path', () => {
    expect(() => validateRecipe(baseRecipe({
      extensions: { zk: { kind: 'strategy' } },
    }))).toThrow(/path must be a non-empty string/);
  });

  test('rejects non-object config', () => {
    expect(() => validateRecipe(baseRecipe({
      extensions: { zk: { kind: 'strategy', path: './e.ts', config: [1] } },
    }))).toThrow(/config must be an object/);
  });

  test('rejects array extensions block', () => {
    expect(() => validateRecipe(baseRecipe({ extensions: [] })))
      .toThrow(/must be an object mapping names/);
  });

  test('custom strategy type without a strategy-kind extension is rejected', () => {
    expect(() => validateRecipe(baseRecipe({
      agent: { systemPrompt: 'x', strategy: { type: 'zk' } },
    }))).toThrow('Recipe agent.strategy.type must be "autobiographical", "passthrough", "frontdesk" or a type that a "kind": ' +
      '"strategy" extension registers (none is declared), got "zk".');
  });

  test('custom strategy type with only module-kind extensions is rejected', () => {
    expect(() => validateRecipe(baseRecipe({
      agent: { systemPrompt: 'x', strategy: { type: 'zk' } },
      extensions: { feeder: { kind: 'module', path: './f.ts' } },
    }))).toThrow('Recipe agent.strategy.type must be "autobiographical", "passthrough", "frontdesk" or a type that a "kind": ' +
      '"strategy" extension registers (none is declared), got "zk".');
  });

  test('custom strategy type with a strategy-kind extension is accepted', () => {
    const recipe = validateRecipe(baseRecipe({
      agent: { systemPrompt: 'x', strategy: { type: 'zk' } },
      extensions: { zk: { kind: 'strategy', path: './e.ts' } },
    }));
    expect(recipe.agent.strategy?.type).toBe('zk');
  });

  test('built-in strategy types still validate without extensions', () => {
    const recipe = validateRecipe(baseRecipe({
      agent: { systemPrompt: 'x', strategy: { type: 'frontdesk' } },
    }));
    expect(recipe.agent.strategy?.type).toBe('frontdesk');
  });
});

describe('loadRecipe extension path resolution', () => {
  test('relative extension paths resolve against the recipe dir', async () => {
    const recipePath = join(dir, 'r.json');
    writeFileSync(recipePath, JSON.stringify(baseRecipe({
      extensions: { zk: { kind: 'module', path: './exts/zk.ts' } },
    })), 'utf-8');
    const recipe = await loadRecipe(recipePath);
    expect(recipe.extensions!.zk!.path).toBe(join(dir, 'exts', 'zk.ts'));
  });

  test('absolute extension paths pass through', async () => {
    const recipePath = join(dir, 'r.json');
    writeFileSync(recipePath, JSON.stringify(baseRecipe({
      extensions: { zk: { kind: 'module', path: '/opt/zk/index.ts' } },
    })), 'utf-8');
    const recipe = await loadRecipe(recipePath);
    expect(recipe.extensions!.zk!.path).toBe('/opt/zk/index.ts');
  });
});

describe('loadExtensions', () => {
  test('empty when no extensions declared', async () => {
    const recipe = validateRecipe(baseRecipe());
    const registry = await loadExtensions(recipe);
    expect(registry.strategies.size).toBe(0);
    expect(registry.modules.length).toBe(0);
  });

  test('collects strategy and module registrations, passing config', async () => {
    const path = writeExtension('combo.mjs', `
      export function register(api, config) {
        api.registerStrategy('zk', (ctx) => ({ kind: 'zk-strategy', opts: ctx }));
        api.registerModule((ctx) => ({ name: 'zk-feeder', ctx }));
        if (config.marker !== 'hello') throw new Error('config not passed');
      }
    `);
    const recipe = validateRecipe(baseRecipe({
      extensions: { zk: { kind: 'strategy', path, config: { marker: 'hello' } } },
    }));
    const registry = await loadExtensions(recipe);
    expect(registry.strategies.has('zk')).toBe(true);
    expect(registry.modules.length).toBe(1);
    expect(registry.modules[0]!.extensionName).toBe('zk');
    expect(registry.modules[0]!.config).toEqual({ marker: 'hello' });
  });

  test('reportWork collects every function of every load, also from an extension that registers nothing else', async () => {
    const path = writeExtension('work.mjs', `
      let loads = 0;
      export function register(api) {
        const load = ++loads;
        api.reportWork(() => 0);
        api.reportWork(() => (load === 1 ? globalThis.__firstLoadWork ?? 0 : 0));
      }
    `);
    const recipe = validateRecipe(baseRecipe({ extensions: { a: { kind: 'module', path } } }));
    const work = newExtensionWork();
    expect(extensionsWithoutReport(['a'], work)).toEqual(['a']);
    for (let load = 0; load < 2; load++) {
      const registry = await loadExtensions(recipe, work);
      expect([registry.strategies.size, registry.modules.length]).toEqual([0, 0]);
    }
    expect(extensionsWithoutReport(['a'], work)).toEqual([]);
    expect(work.loaded.map((each) => each.reporters.length)).toEqual([2, 2]);
    expect(extensionAtWork(work)).toBeNull();
    try {
      (globalThis as { __firstLoadWork?: number }).__firstLoadWork = 1;
      expect(extensionAtWork(work)).toBe('a');
    } finally {
      delete (globalThis as { __firstLoadWork?: number }).__firstLoadWork;
    }
  });

  test('ExtensionHolds keeps when each hold began, through a gap in the looks and a break one look saw, and starts anew once looks 500 ms apart saw it idle or for another request', () => {
    const work = newExtensionWork();
    const counts: Record<string, number> = { a: 1, b: 0 };
    for (const extensionName of ['a', 'b']) work.loaded.push({ extensionName, reporters: [() => counts[extensionName]!] });
    let now = 1_000;
    const holds = new ExtensionHolds(work, () => now);
    const names = (request = 'r1') => holds.look(request).holds.map((hold) => hold.extension);
    const began = holds.look('r1').holds;
    expect(began).toEqual([{ extension: 'a', since: expect.any(String) }]);
    now += 3_600_000;
    Bun.sleepSync(5);
    expect(holds.look('r1').holds).toEqual(began);
    Object.assign(counts, { a: 0, b: 1 });
    now += 499;
    expect(names()).toEqual(['a', 'b']);
    now += 1;
    expect(names()).toEqual(['b']);
    const sinceOfA = () => holds.look('r1').holds.find((hold) => hold.extension === 'a')!.since;
    counts.a = 1;
    expect(sinceOfA()).toBe(began[0]!.since);
    counts.a = 0;
    now += 600_000;
    expect(names()).toEqual(['b']);
    counts.a = 1;
    now += 10;
    expect(sinceOfA()).toBe(began[0]!.since);
    counts.a = 0;
    for (const wait of [10, 499, 1]) {
      now += wait;
      names();
    }
    counts.a = 1;
    expect(sinceOfA() > began[0]!.since).toBe(true);
    counts.a = 0;
    expect(names('r2')).toEqual(['b']);
  });

  test('ExtensionHolds takes a look that can\'t read the count for neither work nor idleness, however long that lasts, until another request', () => {
    const work = newExtensionWork();
    let count: number | null = 1;
    work.loaded.push({ extensionName: 'a', reporters: [() => {
      if (count === null) throw new Error('the save failed');
      return count;
    }] });
    let now = 0;
    const holds = new ExtensionHolds(work, () => now);
    const lookAt = (at: number, reported: number | null, request = 'r1') => {
      now = at;
      count = reported;
      Bun.sleepSync(2);
      const { unreadable, holds: held } = holds.look(request);
      expect(unreadable.length).toBe(reported === null ? 1 : 0);
      return held[0]?.since;
    };
    const began = lookAt(0, 1)!;
    expect(began).toEqual(expect.any(String));
    expect([lookAt(600, null), lookAt(1_100, null)]).toEqual([undefined, undefined]);
    expect(lookAt(1_101, 1)).toBe(began);

    for (let hour = 1; hour <= 48; hour++) expect(lookAt(hour * 3_600_000, null)).toBeUndefined();
    const later = 49 * 3_600_000;
    expect(lookAt(later, 1)).toBe(began);

    lookAt(later + 600, null);
    lookAt(later + 1_200, 0);
    lookAt(later + 1_300, null);
    expect(lookAt(later + 1_400, 1)).toBe(began);
    lookAt(later + 2_000, 0);
    lookAt(later + 2_300, null);
    lookAt(later + 2_500, 0);
    const second = lookAt(later + 2_501, 1)!;
    expect(second > began).toBe(true);

    lookAt(later + 3_100, null);
    lookAt(later + 3_200, null, 'r2');
    expect(lookAt(later + 3_300, 1, 'r2')! > second).toBe(true);
  });

  test('ExtensionHolds says once for each request that an extension\'s count can\'t be read, and keeps none of it for a request that is over', () => {
    const holds = new ExtensionHolds(newExtensionWork());
    const first = (request: string) => {
      holds.look(request);
      return ['a', 'b', 'a'].map((name) => holds.firstUnreadable(name));
    };
    expect([first('r1'), first('r1'), first('r2'), first('r1')]).toEqual([
      [true, true, false], [false, false, false], [true, true, false], [true, true, false],
    ]);
  });

  test('readExtensionReports names each extension at work once, and an unreadable count hides no other', () => {
    const work = newExtensionWork();
    work.loaded.push(
      { extensionName: 'broken', reporters: [() => { throw new Error('the save failed'); }, () => 1] },
      { extensionName: 'silent', reporters: [] },
      { extensionName: 'idle', reporters: [() => 0] },
      { extensionName: 'busy', reporters: [() => 2, () => 1] },
      { extensionName: 'busy', reporters: [() => 1] },
      { extensionName: 'other', reporters: [() => '1'] },
    );
    expect(readExtensionReports(work)).toEqual({
      atWork: ['broken', 'busy'],
      unreadable: [
        { extensionName: 'broken', why: 'extension "broken": its reportWork function threw: the save failed' },
        { extensionName: 'other', why: 'extension "other": its reportWork function returned a value of type string, not a count' },
      ],
    });
    expect(readExtensionReports(newExtensionWork())).toEqual({ atWork: [], unreadable: [] });
  });

  test('stopClaimed follows the host for every load, and reportWork takes only a function', async () => {
    const path = writeExtension('claim.mjs', `
      export function register(api, config) {
        config.apis.push(api);
        api.reportWork(config.bad ? 0 : () => 0);
      }
    `);
    const apis: Array<{ stopClaimed: boolean }> = [];
    const work = newExtensionWork();
    const recipeWith = (config: object) => ({ ...validateRecipe(baseRecipe()), extensions: { a: { kind: 'module', path, config } } }) as unknown as Recipe;
    await loadExtensions(recipeWith({ apis }), work);
    await loadExtensions(recipeWith({ apis }), work);
    expect(apis.map((api) => api.stopClaimed)).toEqual([false, false]);
    work.stopClaimed = true;
    expect(apis.map((api) => api.stopClaimed)).toEqual([true, true]);
    await expect(loadExtensions(recipeWith({ apis, bad: true }), work)).rejects.toThrow(/extension "a": reportWork requires a function/);
    expect(extensionsWithoutReport(['a'], work)).toEqual(['a']);
  });

  test('a microtask that register() queued is too late for reportWork, unless register() returned a Promise that has not settled', async () => {
    const path = writeExtension('microtask-report.mjs', `
      export function register(api, config) {
        const attempt = Promise.resolve().then(() => api.reportWork(() => 1)).then(() => 'accepted', (err) => err.message);
        config.attempts.push(attempt);
        if (config.returns === 'promise') return attempt;
        if (config.returns === 'own then') return Object.defineProperty(attempt, 'then', { value: undefined });
        if (config.returns === 'thenable') return { then: (resolve, reject) => attempt.then(resolve, reject) };
        return config.returns;
      }
    `);
    for (const returns of [undefined, null, 1, {}, 'thenable', 'promise', 'own then']) {
      const work = newExtensionWork();
      const attempts: Array<Promise<string>> = [];
      await loadExtensions(
        { ...validateRecipe(baseRecipe()), extensions: { a: { kind: 'module', path, config: { attempts, returns } } } } as unknown as Recipe, work);
      const waits = returns === 'promise' || returns === 'own then';
      expect(await Promise.prototype.then.call(attempts[0]!, (said) => said)).toMatch(waits ? /^accepted$/ : /extension "a": reportWork was called after register\(\) had finished/);
      expect(extensionsWithoutReport(['a'], work)).toEqual(waits ? [] : ['a']);
    }
  });

  test('a then getter on what register() returned runs once, when reportWork is already closed, and the load waits for the thenable', async () => {
    const path = writeExtension('then-getter.mjs', `
      export function register(api, config) {
        return {
          get then() {
            try { api.reportWork(() => 1); config.seen.push('accepted'); }
            catch (err) { config.seen.push(err.message); }
            return (resolve) => setTimeout(() => { config.seen.push('resolved'); resolve(); }, 5);
          },
        };
      }
    `);
    const work = newExtensionWork();
    const seen: string[] = [];
    await loadExtensions(
      { ...validateRecipe(baseRecipe()), extensions: { a: { kind: 'module', path, config: { seen } } } } as unknown as Recipe, work);
    expect(seen).toEqual([expect.stringMatching(/reportWork was called after register\(\) had finished/), 'resolved']);
    expect(extensionsWithoutReport(['a'], work)).toEqual(['a']);
  });

  test('reportWork throws once register() has settled, whether it returned, resolved or rejected, and a later load can still report', async () => {
    const path = writeExtension('late-report.mjs', `
      export function register(api, config) {
        config.apis.push(api);
        if (config.how === 'returns') { api.reportWork(() => 0); return; }
        return (async () => {
          await Bun.sleep(5);
          api.reportWork(() => 0);
          if (config.how === 'rejects') throw new Error('no database');
        })();
      }
    `);
    const work = newExtensionWork();
    const apis: Array<{ reportWork(count: () => number): void }> = [];
    const load = (how: string) => loadExtensions(
      { ...validateRecipe(baseRecipe()), extensions: { a: { kind: 'module', path, config: { apis, how } } } } as unknown as Recipe, work);
    const allLate = () => {
      for (const api of apis) expect(() => api.reportWork(() => 1)).toThrow(/extension "a": reportWork was called after register\(\) had finished/);
    };
    await load('returns');
    allLate();
    const second = load('resolves');
    while (apis.length < 2) await Bun.sleep(1);
    expect(() => apis[0]!.reportWork(() => 1)).toThrow(/after register\(\) had finished/);
    await second;
    allLate();
    await expect(load('rejects')).rejects.toThrow(/register\(\) threw: no database/);
    allLate();
    expect(work.loaded.map((each) => each.reporters.length)).toEqual([1, 1, 1]);
    expect(extensionAtWork(work)).toBeNull();
  });

  test('freshStrategies builds a strategy per call and refuses a registered factory that returns one again', async () => {
    const path = writeExtension('memo.mjs', `
      export function register(api) {
        let one;
        api.registerStrategy('memo', (ctx) => (one ??= { config: ctx.config }));
      }
    `);
    const strategies = async (type: string) => {
      const recipe = validateRecipe(baseRecipe({ agent: { systemPrompt: 'x', strategy: { type } }, extensions: { m: { kind: 'strategy', path } } }));
      const registry = await loadExtensions(recipe);
      return freshStrategies(() => buildFrameworkStrategy(recipe, 'claude-sonnet-4-5', 'UTC', registry));
    };
    const builtin = await strategies('autobiographical');
    const resident = builtin();
    expect(builtin()).not.toBe(resident);
    const memo = await strategies('memo');
    memo();
    expect(memo).toThrow(/already in use/);
  });

  test('accepts a default-export register function', async () => {
    const path = writeExtension('default.mjs', `
      export default function (api) {
        api.registerStrategy('dflt', () => ({ kind: 'dflt' }));
      }
    `);
    const recipe = validateRecipe(baseRecipe({
      extensions: { d: { kind: 'strategy', path } },
    }));
    const registry = await loadExtensions(recipe);
    expect(registry.strategies.has('dflt')).toBe(true);
  });

  test('supports async register', async () => {
    const path = writeExtension('async.mjs', `
      export async function register(api) {
        await Promise.resolve();
        api.registerModule(() => ({ name: 'late' }));
      }
    `);
    const recipe = validateRecipe(baseRecipe({
      extensions: { a: { kind: 'module', path } },
    }));
    const registry = await loadExtensions(recipe);
    expect(registry.modules.length).toBe(1);
  });

  test('rejects a module without a register function', async () => {
    const path = writeExtension('bad.mjs', `export const nothing = 1;`);
    const recipe = validateRecipe(baseRecipe({
      extensions: { bad: { kind: 'module', path } },
    }));
    await expect(loadExtensions(recipe)).rejects.toThrow(/must export a "register" function/);
  });

  test('rejects relative paths at load time', async () => {
    const recipe = validateRecipe(baseRecipe({
      extensions: { rel: { kind: 'module', path: './never-resolved.ts' } },
    }));
    await expect(loadExtensions(recipe)).rejects.toThrow(/not absolute/);
  });

  test('rejects registering a built-in strategy name', async () => {
    const path = writeExtension('builtin-clash.mjs', `
      export function register(api) {
        api.registerStrategy('autobiographical', () => ({}));
      }
    `);
    const recipe = validateRecipe(baseRecipe({
      extensions: { clash: { kind: 'strategy', path } },
    }));
    await expect(loadExtensions(recipe)).rejects.toThrow(/collides with a built-in/);
  });

  test('rejects duplicate strategy registrations across extensions', async () => {
    const p1 = writeExtension('one.mjs', `
      export function register(api) { api.registerStrategy('zk', () => ({})); }
    `);
    const p2 = writeExtension('two.mjs', `
      export function register(api) { api.registerStrategy('zk', () => ({})); }
    `);
    const recipe = validateRecipe(baseRecipe({
      extensions: {
        one: { kind: 'strategy', path: p1 },
        two: { kind: 'strategy', path: p2 },
      },
    }));
    await expect(loadExtensions(recipe)).rejects.toThrow(/already registered/);
  });

  test('wraps import failures with the extension name', async () => {
    const path = writeExtension('boom.mjs', `throw new Error('kaboom at import');`);
    const recipe = validateRecipe(baseRecipe({
      extensions: { boom: { kind: 'module', path } },
    }));
    await expect(loadExtensions(recipe)).rejects.toThrow(/extension "boom".*failed to import/);
  });
});

describe('buildFrameworkStrategy with extensions', () => {
  test('dispatches a custom type through the registry with full config', async () => {
    const path = writeExtension('strat.mjs', `
      export function register(api) {
        api.registerStrategy('zk', (ctx) => ({
          kind: 'zk',
          model: ctx.model,
          timeZone: ctx.timeZone,
          customKnob: ctx.config.customKnob,
        }));
      }
    `);
    const recipe = validateRecipe(baseRecipe({
      agent: {
        systemPrompt: 'x',
        strategy: { type: 'zk', customKnob: 42 },
      },
      extensions: { zk: { kind: 'strategy', path } },
    })) as Recipe;
    const registry = await loadExtensions(recipe);
    const strategy = buildFrameworkStrategy(recipe, 'test-model', 'UTC', registry) as unknown as Record<string, unknown>;
    expect(strategy.kind).toBe('zk');
    expect(strategy.model).toBe('test-model');
    expect(strategy.timeZone).toBe('UTC');
    expect(strategy.customKnob).toBe(42);
  });

  test('throws a precise error when a declared type was never registered', () => {
    const recipe = validateRecipe(baseRecipe({
      agent: { systemPrompt: 'x', strategy: { type: 'ghost' } },
      extensions: { zk: { kind: 'strategy', path: '/tmp/unused.ts' } },
    })) as Recipe;
    expect(() => buildFrameworkStrategy(recipe, 'm', 'UTC', emptyExtensionRegistry()))
      .toThrow(/"ghost" is not built-in and no loaded extension registered it/);
  });

  test('built-in dispatch is unaffected by an empty registry', () => {
    const recipe = validateRecipe(baseRecipe()) as Recipe;
    const strategy = buildFrameworkStrategy(recipe, 'm', 'UTC', emptyExtensionRegistry());
    expect(strategy).toBeDefined();
  });
});

describe('isBuiltinStrategyType', () => {
  test('recognizes the three built-ins and nothing else', () => {
    expect(isBuiltinStrategyType('autobiographical')).toBe(true);
    expect(isBuiltinStrategyType('passthrough')).toBe(true);
    expect(isBuiltinStrategyType('frontdesk')).toBe(true);
    expect(isBuiltinStrategyType('zk')).toBe(false);
  });
});
