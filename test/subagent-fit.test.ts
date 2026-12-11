import { describe, expect, test } from 'bun:test';
import { validateRecipe } from '../src/recipe-schema.js';
import { recipeFit, subagentHoldLine } from '../src/recipe-fit.js';
import { heldToOutput } from '../src/modules/subagent-module.js';

const recipe = (agent: Record<string, unknown>, subagents?: unknown) =>
  validateRecipe({ name: 't', agent: { name: 'A', systemPrompt: 's', model: 'claude-opus-5-5', ...agent }, ...(subagents !== undefined ? { modules: { subagents } } : {}) });
const line = (agent: Record<string, unknown>, subagents?: unknown) => subagentHoldLine(recipe(agent, subagents), (agent.model as string | undefined) ?? 'claude-opus-5-5');

describe("a modules.subagents.defaultMaxTokens over the subagents' default model's output is said once at start, not refused", () => {
  test('the line names the setting, both numbers and what a launch gets; at or below the output there is none', () => {
    expect(line({ maxTokens: 100_000 }, { defaultModel: 'claude-haiku-4-5', defaultMaxTokens: 70_000 })).toBe(
      "[fit] Recipe modules.subagents.defaultMaxTokens (70,000) is over claude-haiku-4-5's maximum output of 64,000 tokens (modules.subagents.defaultModel): " +
      'a subagent launched on it with no maxTokens of its own gets 64,000. Set modules.subagents.defaultMaxTokens at or below 64,000 to say so in the recipe, unless it is set that high for calls that name a model with a larger output.');
    expect(line({ maxTokens: 100_000 }, { defaultModel: 'claude-haiku-4-5', defaultMaxTokens: 64_000 })).toBeUndefined();
    // The recipe still fits: the host runs.
    expect(recipeFit(recipe({ maxTokens: 100_000 }, { defaultModel: 'claude-haiku-4-5', defaultMaxTokens: 70_000 }), 'claude-opus-5-5')).toEqual({ checked: true, fits: true });
  });

  test('with no default model, the subagents run on the agent\'s model, and the line says so', () => {
    expect(line({ model: 'claude-haiku-4-5', maxTokens: 32_000 }, { defaultMaxTokens: 70_000 })).toContain("(the agent's model, which subagents run on with no modules.subagents.defaultModel)");
    expect(line({ model: 'claude-haiku-4-5', maxTokens: 32_000 }, { defaultModel: '', defaultMaxTokens: 70_000 })).toContain("over claude-haiku-4-5's maximum output");
    expect(line({ model: 'claude-haiku-4-5', maxTokens: 32_000 }, { defaultMaxTokens: 64_000 })).toBeUndefined();
  });

  test('an inherited agent.maxTokens, a model the host doesn\'t know, subagents: true and no subagents say nothing', () => {
    expect(line({ maxTokens: 100_000 }, { defaultModel: 'claude-sonnet-4-5' })).toBeUndefined();
    expect(line({ maxTokens: 100_000 }, { defaultModel: 'claude-3-5-haiku-20241022', defaultMaxTokens: 100_000 })).toBeUndefined();
    expect(line({ maxTokens: 100_000 }, true)).toBeUndefined();
    expect(line({ maxTokens: 100_000 })).toBeUndefined();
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
