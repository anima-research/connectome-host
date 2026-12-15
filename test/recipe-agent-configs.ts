import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { AgentFramework } from '@animalabs/agent-framework';
import type { Module } from '@animalabs/agent-framework';
import { Membrane, MockAdapter, NativeFormatter } from '@animalabs/membrane';
import { buildFrameworkAgentConfig, subagentModuleConfig } from '../src/framework-agent-config.js';
import { SubagentModule } from '../src/modules/subagent-module.js';
import { validateRecipe } from '../src/recipe.js';

type Config = Record<string, unknown> & { strategy: { config: Record<string, unknown> } };

/** The configs a recipe with this agent block gives its resident, a spawn and a fork. */
export async function recipeAgentConfigs(agent: Record<string, unknown>, launch: { model?: string } = {}) {
  const model = 'claude-opus-5-5';
  const recipe = validateRecipe({ name: 'r', agent: { systemPrompt: 'sys', ...agent }, modules: { subagents: true } });
  const subagent = new SubagentModule(subagentModuleConfig(recipe, 'parent', model, 'UTC'));
  const dir = mkdtempSync(join(tmpdir(), 'recipe-agent-configs-'));
  const framework = await AgentFramework.create({
    storePath: join(dir, 'store'),
    membrane: new Membrane(new MockAdapter({ defaultResponse: 'ok' }), { formatter: new NativeFormatter() }),
    agents: [{ name: 'parent', model, systemPrompt: 'sys' }],
    modules: [subagent as unknown as Module],
  });
  subagent.setFramework(framework);
  const inner = subagent as unknown as {
    resolveLaunch(kind: string, input: object, caller: string, depth: number): unknown;
    ephemeralAgentConfig(launch: unknown, name: string): Config;
  };
  const child = (kind: 'spawn' | 'fork') =>
    inner.ephemeralAgentConfig(inner.resolveLaunch(kind, { name: 'child', task: 't', systemPrompt: 'Look.', ...launch }, 'parent', 0), 'child-1');
  try {
    return { resident: buildFrameworkAgentConfig(recipe, 'parent', model, undefined) as unknown as Config, spawn: child('spawn'), fork: child('fork') };
  } finally {
    try { await framework.stop(); } finally { rmSync(dir, { recursive: true, force: true }); }
  }
}
