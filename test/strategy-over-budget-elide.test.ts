import { describe, test, expect } from 'bun:test';
import { buildFrameworkStrategy } from '../src/framework-strategy.js';
import { validateRecipe } from '../src/recipe.js';

const recipe = (strategy: Record<string, unknown>) => validateRecipe({ name: 'r', agent: { systemPrompt: 'sys', strategy } });

describe('agent.strategy.overBudgetElideOldest', () => {
  test('passes through to the strategy, and is true or false', () => {
    const strategy = buildFrameworkStrategy(recipe({ overBudgetElideOldest: true }), 'claude-opus-5-5', 'UTC') as unknown as { config: Record<string, unknown> };
    expect(strategy.config.overBudgetElideOldest).toBe(true);
    expect(() => recipe({ overBudgetElideOldest: 1 })).toThrow(/overBudgetElideOldest/);
  });
});
