import { describe, expect, test } from 'bun:test';
import { validateRecipe } from '../src/recipe-schema.js';
import { recipeFit } from '../src/recipe-fit.js';

const fit = (agent: Record<string, unknown>, subagents?: Record<string, unknown>) =>
  recipeFit(validateRecipe({ name: 't', agent: { name: 'A', systemPrompt: 's', model: 'claude-opus-5-5', ...agent }, ...(subagents ? { modules: { subagents } } : {}) }), 'claude-opus-5-5');

describe("a subagent's inherited maxTokens is fitted to its own model's output at start", () => {
  test("the agent's maxTokens, legal for the agent, over the subagent model's output is refused by name", () => {
    const result = fit({ maxTokens: 100_000 }, { defaultModel: 'claude-sonnet-4-5' });
    expect(result).toMatchObject({ checked: true, fits: false });
    const refusal = (result as { refusal: string }).refusal;
    expect(refusal).toStartWith('Recipe agent.maxTokens (100,000), which a subagent launched with no maxTokens of its own takes, is over claude-sonnet-4-5\'s maximum output of 64,000 tokens (modules.subagents.defaultModel)');
    expect(refusal).toContain('Set modules.subagents.defaultMaxTokens at or below 64,000.');
  });

  test('modules.subagents.defaultMaxTokens over the output is refused as that setting; at or below it, the recipe fits', () => {
    const over = fit({ maxTokens: 100_000 }, { defaultModel: 'claude-haiku-4-5', defaultMaxTokens: 70_000 });
    expect((over as { refusal: string }).refusal).toStartWith('Recipe modules.subagents.defaultMaxTokens (70,000) is over claude-haiku-4-5\'s maximum output of 64,000 tokens');
    expect(fit({ maxTokens: 100_000 }, { defaultModel: 'claude-haiku-4-5', defaultMaxTokens: 64_000 })).toEqual({ checked: true, fits: true });
  });

  test("the default maxTokens, a subagent model the host doesn't know, and a recipe with no default model all fit", () => {
    expect(fit({}, { defaultModel: 'claude-sonnet-4-5' })).toEqual({ checked: true, fits: true });
    expect(fit({ maxTokens: 100_000 }, { defaultModel: 'claude-3-5-haiku-20241022' })).toEqual({ checked: true, fits: true });
    expect(fit({ maxTokens: 100_000 }, {})).toEqual({ checked: true, fits: true });
    expect(fit({ maxTokens: 100_000 })).toEqual({ checked: true, fits: true });
  });

  test("the agent's own misfit is reported first", () => {
    const result = fit({ maxTokens: 200_000 }, { defaultModel: 'claude-sonnet-4-5' });
    expect((result as { refusal: string }).refusal).toStartWith('Recipe agent.maxTokens (200,000) is over claude-opus-5-5\'s maximum output');
  });
});
