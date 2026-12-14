import { describe, test, expect } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { AgentFramework, KnowledgeStrategy } from '@animalabs/agent-framework';
import type { Module } from '@animalabs/agent-framework';
import { Membrane, MockAdapter, NativeFormatter } from '@animalabs/membrane';
import { subagentCompressionPolicy, subagentModuleConfig } from '../src/framework-agent-config.js';
import { SubagentModule } from '../src/modules/subagent-module.js';
import type { SubagentModuleConfig } from '../src/modules/subagent-module.js';
import { validateRecipe } from '../src/recipe.js';

// A subagent's strategy got none of the resident's compression refusal
// recovery settings, so a chunk its compression model refused was never
// folded, however the recipe said to recover one.

const RECOVERY = {
  compressionSourceOnlyFallback: true,
  compressionSplitFallback: true,
  compressionSplitPlaceholder: true,
  compressionSplitMaxCallsPerChunk: 3,
  compressionSplitMaxCallsPer10Min: 12,
  compressionContextBudgetTokens: 120_000,
} as const;

describe('subagentCompressionPolicy', () => {
  test('takes only the recovery settings the strategy sets', () => {
    const recipe = validateRecipe({
      name: 'r',
      agent: { systemPrompt: 'sys', strategy: { headWindowTokens: 9000, compressionModel: 'claude-haiku-5-5', ...RECOVERY } },
      modules: { subagents: true },
    });
    expect(subagentCompressionPolicy(recipe.agent.strategy)).toEqual(RECOVERY);
    expect(subagentModuleConfig(recipe, 'resident', 'claude-opus-5-5', 'UTC').compressionPolicy).toEqual(RECOVERY);
    expect(subagentCompressionPolicy(undefined)).toEqual({});
    expect(subagentCompressionPolicy({ compressionSplitFallback: false })).toEqual({ compressionSplitFallback: false });
  });
});

describe('a subagent strategy', () => {
  async function harness(config: Pick<SubagentModuleConfig, 'compressionPolicy'>) {
    const membrane = new Membrane(new MockAdapter({ defaultResponse: 'ok' }), { formatter: new NativeFormatter() });
    const subagent = new SubagentModule({
      ...config,
      parentAgentName: 'parent',
      defaultModel: 'claude-opus-5-5',
      defaultMaxTokens: 256,
      maxRetries: 0,
    });
    const dir = mkdtempSync(join(tmpdir(), 'sub-compression-'));
    const framework = await AgentFramework.create({
      storePath: join(dir, 'store'),
      membrane,
      agents: [{ name: 'parent', model: 'claude-opus-5-5', systemPrompt: 'parent', maxTokens: 256 }],
      modules: [subagent as unknown as Module],
    });
    subagent.setFramework(framework);
    const inner = subagent as unknown as {
      resolveLaunch(kind: 'spawn' | 'fork', input: Record<string, unknown>, caller: string, depth: number): unknown;
      ephemeralAgentConfig(launch: unknown, name: string): { strategy: unknown };
    };
    const strategyConfig = (kind: 'spawn' | 'fork') => {
      const launch = inner.resolveLaunch(kind, { name: 'child', task: 't', ...(kind === 'spawn' ? { systemPrompt: 'Look.' } : {}) }, 'parent', 0);
      return (inner.ephemeralAgentConfig(launch, 'child-1').strategy as { config: Record<string, unknown> }).config;
    };
    const stop = async () => {
      try { await framework.stop(); } finally { rmSync(dir, { recursive: true, force: true }); }
    };
    return { strategyConfig, stop };
  }

  test('takes the resident\'s recovery settings, for a spawn and a fork', async () => {
    const { strategyConfig, stop } = await harness({ compressionPolicy: RECOVERY });
    try {
      for (const kind of ['spawn', 'fork'] as const) {
        const config = strategyConfig(kind);
        for (const [key, value] of Object.entries(RECOVERY)) expect(config[key]).toBe(value);
        expect(config.compressionModel).toBe('claude-opus-5-5');
      }
    } finally {
      await stop();
    }
  });

  test('keeps the defaults when the resident sets none', async () => {
    const { strategyConfig, stop } = await harness({});
    try {
      const config = strategyConfig('spawn');
      const defaults = (new KnowledgeStrategy({ compressionModel: 'claude-opus-5-5' }) as unknown as { config: Record<string, unknown> }).config;
      for (const key of Object.keys(RECOVERY)) expect(config[key]).toEqual(defaults[key]);
    } finally {
      await stop();
    }
  });
});
