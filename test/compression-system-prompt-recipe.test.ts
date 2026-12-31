import { describe, test, expect } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { AgentFramework } from '@animalabs/agent-framework';
import type { Module } from '@animalabs/agent-framework';
import { Membrane, MockAdapter, NativeFormatter } from '@animalabs/membrane';
import { buildFrameworkAgentConfig, subagentModuleConfig } from '../src/framework-agent-config.js';
import { SubagentModule } from '../src/modules/subagent-module.js';
import { validateRecipe } from '../src/recipe.js';

const recipeWith = (agent: Record<string, unknown>) =>
  validateRecipe({ name: 'r', agent: { systemPrompt: 'sys', ...agent }, modules: { subagents: true } });

/** The setting that a recipe with this agent block gives its resident, a spawn and a fork. */
async function settingOf(agent: Record<string, unknown>) {
  const model = 'claude-opus-5-5';
  const recipe = recipeWith(agent);
  const subagent = new SubagentModule(subagentModuleConfig(recipe, 'parent', model, 'UTC'));
  const dir = mkdtempSync(join(tmpdir(), 'compression-system-prompt-'));
  const framework = await AgentFramework.create({
    storePath: join(dir, 'store'),
    membrane: new Membrane(new MockAdapter({ defaultResponse: 'ok' }), { formatter: new NativeFormatter() }),
    agents: [{ name: 'parent', model, systemPrompt: 'sys' }],
    modules: [subagent as unknown as Module],
  });
  try {
    subagent.setFramework(framework);
    const inner = subagent as unknown as {
      resolveLaunch(kind: string, input: object, caller: string, depth: number): unknown;
      ephemeralAgentConfig(launch: unknown, name: string): { compressionSystemPrompt?: boolean };
    };
    const child = (kind: 'spawn' | 'fork') =>
      inner.ephemeralAgentConfig(inner.resolveLaunch(kind, { name: 'child', task: 't', systemPrompt: 'Look.' }, 'parent', 0), 'child-1');
    const resident = buildFrameworkAgentConfig(recipe, 'parent', model, undefined) as { compressionSystemPrompt?: boolean };
    return [resident, child('spawn'), child('fork')].map((c) => c.compressionSystemPrompt);
  } finally {
    try { await framework.stop(); } finally { rmSync(dir, { recursive: true, force: true }); }
  }
}

describe('agent.compressionSystemPrompt', () => {
  test('reaches the resident, a spawn and a fork as given', async () => {
    for (const value of [true, false]) expect(await settingOf({ compressionSystemPrompt: value })).toEqual([value, value, value]);
    expect(await settingOf({})).toEqual([undefined, undefined, undefined]);
  });

  test('is refused where it is no boolean', () => {
    expect(() => recipeWith({ compressionSystemPrompt: 'yes' })).toThrow(/compressionSystemPrompt/);
  });
});
