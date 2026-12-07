import { describe, expect, test } from 'bun:test';
import { validateRecipe } from '../src/recipe-schema.js';
import { recipeFit } from '../src/recipe-fit.js';
import { runningFit } from '../src/recipe.js';
import { heldToOutput } from '../src/modules/subagent-module.js';

const recipe = (agent: Record<string, unknown>, subagents?: unknown) =>
  validateRecipe({ name: 't', agent: { name: 'A', systemPrompt: 's', model: 'claude-opus-5-5', ...agent }, ...(subagents !== undefined ? { modules: { subagents } } : {}) });
const fit = (agent: Record<string, unknown>, subagents?: unknown) => recipeFit(recipe(agent, subagents), (agent.model as string | undefined) ?? 'claude-opus-5-5');
const refusalOf = (result: unknown) => (result as { refusal: string }).refusal;

describe("modules.subagents.defaultMaxTokens is fitted to the subagents' default model's output at start", () => {
  test('over the default model\'s output it is refused as that setting, naming the model; at or below it, the recipe fits', () => {
    const over = fit({ maxTokens: 100_000 }, { defaultModel: 'claude-haiku-4-5', defaultMaxTokens: 70_000 });
    expect(over).toMatchObject({ checked: true, fits: false, subagent: 'claude-haiku-4-5' });
    expect(refusalOf(over)).toBe('Recipe modules.subagents.defaultMaxTokens (70,000) is over claude-haiku-4-5\'s maximum output of 64,000 tokens (modules.subagents.defaultModel), which Anthropic\'s API refuses on every reply of a subagent launched with no maxTokens of its own. Set modules.subagents.defaultMaxTokens at or below 64,000.');
    expect(fit({ maxTokens: 100_000 }, { defaultModel: 'claude-haiku-4-5', defaultMaxTokens: 64_000 })).toEqual({ checked: true, fits: true });
  });

  test('with no default model, the subagents run on the agent\'s model, and the setting is fitted to that', () => {
    const over = fit({ model: 'claude-haiku-4-5', maxTokens: 32_000 }, { defaultMaxTokens: 70_000 });
    expect(over).toMatchObject({ checked: true, fits: false, subagent: 'claude-haiku-4-5' });
    expect(refusalOf(over)).toContain("over claude-haiku-4-5's maximum output of 64,000 tokens (the agent's model, which subagents run on with no modules.subagents.defaultModel)");
    expect(fit({ model: 'claude-haiku-4-5', maxTokens: 32_000 }, { defaultModel: '', defaultMaxTokens: 70_000 })).toMatchObject({ fits: false, subagent: 'claude-haiku-4-5' });
    expect(fit({ model: 'claude-haiku-4-5', maxTokens: 32_000 }, { defaultMaxTokens: 64_000 })).toEqual({ checked: true, fits: true });
  });

  test('an inherited agent.maxTokens, a model the host doesn\'t know, and no subagents all fit at start', () => {
    expect(fit({ maxTokens: 100_000 }, { defaultModel: 'claude-sonnet-4-5' })).toEqual({ checked: true, fits: true });
    expect(fit({ maxTokens: 100_000 }, { defaultModel: 'claude-3-5-haiku-20241022', defaultMaxTokens: 100_000 })).toEqual({ checked: true, fits: true });
    expect(fit({ maxTokens: 100_000 }, true)).toEqual({ checked: true, fits: true });
    expect(fit({ maxTokens: 100_000 })).toEqual({ checked: true, fits: true });
  });

  test('it is checked on its own: reported where the agent\'s fit can\'t be, and appended where both misfit', () => {
    const unknownAgent = fit({ model: 'claude-opus-9-9', maxTokens: 32_000 }, { defaultModel: 'claude-haiku-4-5', defaultMaxTokens: 70_000 });
    expect(unknownAgent).toMatchObject({ checked: true, fits: false, subagent: 'claude-haiku-4-5' });
    expect(fit({ model: 'claude-opus-9-9', maxTokens: 32_000 }, { defaultModel: 'claude-haiku-4-5', defaultMaxTokens: 64_000 })).toMatchObject({ checked: false });
    const both = fit({ maxTokens: 200_000 }, { defaultModel: 'claude-haiku-4-5', defaultMaxTokens: 70_000 });
    expect(refusalOf(both)).toStartWith('Recipe agent.maxTokens (200,000) is over claude-opus-5-5\'s maximum output');
    expect(refusalOf(both)).toContain('Recipe modules.subagents.defaultMaxTokens (70,000) is over claude-haiku-4-5\'s maximum output');
    expect((both as { subagent?: string }).subagent).toBeUndefined();
  });

  test('MODEL is named only where it chose the model the refusal is about', () => {
    const named = refusalOf(runningFit(recipe({ maxTokens: 32_000 }, { defaultModel: 'claude-haiku-4-5', defaultMaxTokens: 70_000 }), 'claude-sonnet-4-5'));
    expect(named).not.toContain('MODEL in the environment');
    const agents = refusalOf(runningFit(recipe({ maxTokens: 32_000 }, { defaultMaxTokens: 70_000 }), 'claude-haiku-4-5'));
    expect(agents).toContain("over claude-haiku-4-5's maximum output");
    expect(agents).toContain('claude-haiku-4-5 is MODEL in the environment, which the host runs in place of agent.model.');
  });
});

describe("a launch's inherited maxTokens is held to its own model's output", () => {
  test('over the output it is the output; at or below, a model the host doesn\'t know, or another provider, it is itself', () => {
    expect(heldToOutput(100_000, 'claude-sonnet-4-5', 'anthropic')).toBe(64_000);
    expect(heldToOutput(100_000, 'claude-haiku-4-5', undefined)).toBe(64_000);
    expect(heldToOutput(64_000, 'claude-sonnet-4-5', 'anthropic')).toBe(64_000);
    expect(heldToOutput(100_000, 'claude-opus-5-5', 'anthropic')).toBe(100_000);
    expect(heldToOutput(100_000, 'claude-3-5-haiku-20241022', 'anthropic')).toBe(100_000);
    expect(heldToOutput(100_000, 'claude-sonnet-4-5', 'openai')).toBe(100_000);
  });
});
