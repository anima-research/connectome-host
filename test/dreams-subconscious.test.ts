/**
 * Dreams and the subconscious.
 *
 * The persistent subconscious's strategy is agent-framework's, not one the
 * host builds, so the host's dreams filter on its own strategies doesn't
 * reach it. The host needs agent-framework's PersistentReaderConfig.viewFilter,
 * set as that strategy's own viewFilter, and context-manager's strategy
 * viewFilter (neither yet in a release); buildSubconsciousConfig hands it
 * keepNonDreams when dreams are in a block. Both packages must share one copy
 * of context-manager.
 */
import { afterEach, describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { JsStore } from '@animalabs/chronicle';
import { ContextManager, WindowedPassthroughStrategy } from '@animalabs/context-manager';
import { subconsciousContextOptions, type PersistentReaderConfig } from '@animalabs/agent-framework';
import { buildSubconsciousConfig } from '../src/framework-strategy.js';
import { keepNonDreams, strategyViewFilterSupported } from '../src/dreams/strategy.js';
import { importDreams, type DreamWriter } from '../src/dreams/import.js';
import { validateRecipe } from '../src/recipe.js';

const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

const MODE = 'You are the Subconscious.';
const recipe = (modules: Record<string, unknown>, subconscious: Record<string, unknown> = { enabled: true, systemPrompt: MODE }) =>
  validateRecipe({ name: 'dreams', agent: { name: 'mira', systemPrompt: 'sys' }, modules, subconscious });

describe("the stack composes a strategy's own viewFilter and the subconscious's", () => {
  test("context-manager composes a strategy's own viewFilter, and agent-framework's subconscious takes the host's", () => {
    expect(strategyViewFilterSupported()).toBe(true);
    const options = subconsciousContextOptions({ serves: 'mira', viewFilter: keepNonDreams });
    expect((options.strategy as { viewFilter?: unknown }).viewFilter).toBe(keepNonDreams);
  });

  test('one copy of context-manager: the strategy agent-framework builds is of the class the host imports', () => {
    expect(subconsciousContextOptions({ serves: 'mira' }).strategy).toBeInstanceOf(WindowedPassthroughStrategy);
  });
});

describe('buildSubconsciousConfig with dreams', () => {
  test('dreams in a block: the persistent reader gets the dreams filter', () => {
    const sub = buildSubconsciousConfig(recipe({ dreams: true }), 'm', 'UTC') as PersistentReaderConfig;
    expect(sub.viewFilter).toBe(keepNonDreams);
    expect(sub.systemPrompt).toBe(MODE);
  });

  test('dreams inline, or off: no filter, the block passes through as before', () => {
    expect((buildSubconsciousConfig(recipe({ dreams: { placement: 'inline' } }), 'm', 'UTC') as PersistentReaderConfig).viewFilter).toBeUndefined();
    const off = buildSubconsciousConfig(recipe({}), 'm', 'UTC') as PersistentReaderConfig;
    expect(off.viewFilter).toBeUndefined();
    expect(off).toEqual(recipe({}).subconscious as never);
  });

  test("reader forks: each fork's strategy (the host's) carries the filter", () => {
    const sub = buildSubconsciousConfig(recipe({ dreams: true }, { enabled: true, reader: 'forks', model: 'm', voice: 'v' }), 'm', 'UTC');
    const strategy = (sub as { strategyFactory: () => unknown }).strategyFactory();
    expect((strategy as { viewFilter?: unknown }).viewFilter).toBe(keepNonDreams);
  });

  test("end to end: the subconscious's view, opened as agent-framework opens it, compiles the events and not the dream", async () => {
    const dir = mkdtempSync(join(tmpdir(), 'dreams-subconscious-'));
    dirs.push(dir);
    const store = JsStore.openOrCreate({ path: join(dir, 'store') });
    // The residents' slot, written as the host writes it.
    const residents = await ContextManager.open({ store });
    residents.addMessage('User', [{ type: 'text', text: 'EVENT-TEXT' }]);
    importDreams(residents as unknown as DreamWriter, [{ id: 'S001', text: 'DREAM-TEXT' }]);
    const sub = buildSubconsciousConfig(recipe({ dreams: true }), 'm', 'UTC') as PersistentReaderConfig;
    const compileSubconscious = async (viewFilter?: PersistentReaderConfig['viewFilter']) => {
      const cm = await ContextManager.open({ store, ...subconsciousContextOptions({ serves: 'mira', ...(viewFilter ? { viewFilter } : {}) }) });
      try {
        cm.presentRows(cm.getUnpresentedMessages().map((m) => m.id));
        return JSON.stringify((await cm.compile(undefined, undefined, { dryRun: true } as never)).messages);
      } finally {
        await cm.close?.();
      }
    };
    try {
      const without = await compileSubconscious();
      expect(without).toContain('EVENT-TEXT');
      expect(without).toContain('DREAM-TEXT'); // premise: unfiltered, the reader sees the dream
      const filtered = await compileSubconscious(sub.viewFilter);
      expect(filtered).toContain('EVENT-TEXT');
      expect(filtered).not.toContain('DREAM-TEXT');
    } finally {
      await residents.close?.();
      store.close?.();
    }
  });
});
