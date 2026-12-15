import { describe, test, expect } from 'bun:test';
import { KnowledgeStrategy } from '@animalabs/agent-framework';
import { recipeAgentConfigs } from './recipe-agent-configs.js';

const MODEL = 'claude-opus-5-5';
const RECOVERY = {
  compressionRefusalCurveFallbacks: 0,
  compressionSourceOnlyFallback: true,
  compressionMergeSourceOnlyFallback: true,
  compressionToolProseFallback: { intoTool: 'journal', fromTools: ['think'] },
  compressionFallbackModel: 'claude-sonnet-5-5',
  compressionSplitFallback: true,
  compressionSplitPlaceholder: true,
  compressionSplitMaxCallsPerChunk: 3,
  compressionSplitMaxCallsPer10Min: 12,
};
const defaults = (new KnowledgeStrategy({ compressionModel: MODEL }) as unknown as { config: Record<string, unknown> }).config;

describe("a subagent's strategy, for a spawn and a fork", () => {
  test("takes the resident's recovery settings, and neither its model nor its request budget", async () => {
    const { spawn, fork } = await recipeAgentConfigs({
      strategy: { ...RECOVERY, compressionModel: 'claude-haiku-5-5', compressionContextBudgetTokens: 600_000 },
    });
    for (const { strategy } of [spawn, fork]) {
      expect(strategy.config).toMatchObject({
        ...RECOVERY, compressionModel: MODEL, compressionContextBudgetTokens: defaults.compressionContextBudgetTokens,
      });
    }
  });

  test('has no fallback to the model it compresses with', async () => {
    const { spawn, fork } = await recipeAgentConfigs({ strategy: RECOVERY }, { model: RECOVERY.compressionFallbackModel });
    for (const { strategy } of [spawn, fork]) {
      expect(strategy.config.compressionFallbackModel).toBeUndefined();
      expect(strategy.config.compressionSplitFallback).toBe(true);
    }
  });

  test("keeps context-manager's defaults where the recipe sets none", async () => {
    const { spawn, fork } = await recipeAgentConfigs({});
    for (const { strategy } of [spawn, fork]) {
      for (const key of Object.keys(RECOVERY)) expect(strategy.config[key]).toEqual(defaults[key]);
    }
  });
});
