/**
 * Whether the Pins panel says a pin's `level` holds (#876): for each recipe,
 * the snapshot's `levelHonored` is what the strategy the host builds from that
 * recipe does with a pin's level.
 */
import { describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { buildFrameworkStrategy } from '../src/framework-strategy.js';
import { validateRecipe } from '../src/recipe.js';
import { buildPinsSnapshot, type PanelAppRef } from '../src/web/panel-data.js';

const CASES: Array<[name: string, strategy: Record<string, unknown> | undefined, honored: boolean]> = [
  ['no strategy block', undefined, true],
  ['a strategy with no foldingStrategy', { type: 'autobiographical' }, true],
  ['frontdesk with no foldingStrategy', { type: 'frontdesk' }, true],
  ['kv-unified', { type: 'autobiographical', foldingStrategy: 'kv-unified' }, true],
  ['kv-stable', { type: 'autobiographical', foldingStrategy: 'kv-stable' }, true],
  ['flat-profile', { type: 'autobiographical', foldingStrategy: 'flat-profile' }, false],
  ['oldest-first', { type: 'autobiographical', foldingStrategy: 'oldest-first' }, false],
  ['no foldingStrategy, adaptive resolution off', { type: 'autobiographical', adaptiveResolution: false }, false],
  ['kv-stable, adaptive resolution off', { type: 'autobiographical', foldingStrategy: 'kv-stable', adaptiveResolution: false }, false],
  ['kv-unified, adaptive resolution off', { type: 'autobiographical', foldingStrategy: 'kv-unified', adaptiveResolution: false }, false],
];

describe("a pins snapshot's levelHonored", () => {
  test.each(CASES)('%s', (_name, strategy, honored) => {
    const recipe = validateRecipe({
      name: 'pin-levels',
      agent: { name: 'clerk', systemPrompt: 'sys', ...(strategy ? { strategy } : {}) },
    });
    const live = buildFrameworkStrategy(recipe, 'some-model', 'UTC') as unknown as { readsPinBounds(): boolean };
    const cm = { listPins: () => [], pinRange: () => 'pin-1' };
    const app = {
      framework: { getAgent: () => ({ name: 'clerk', getContextManager: () => cm }) },
      recipe,
    } as unknown as PanelAppRef;
    expect(buildPinsSnapshot(app, 'clerk').levelHonored).toBe(honored);
    expect(live.readsPinBounds()).toBe(honored);
  });

  test('the warning says both kinds of level pin stay raw, and names both solvers that read levels', () => {
    const panel = readFileSync(new URL('../web/src/Pins.tsx', import.meta.url), 'utf8');
    const warning = /<Show when=\{!props\.state!\.levelHonored\}>([\s\S]*?)<\/Show>/.exec(panel)![1]!
      .replace(/<[^>]*>/g, '').replace(/\s+/g, ' ');
    expect(warning).toContain('"at Lk" and "max Lk" pins keep their messages raw');
    expect(warning).toContain('Levels need kv-unified or kv-stable folding with adaptive resolution on.');
    expect(warning).not.toContain('Prefer');
  });
});
