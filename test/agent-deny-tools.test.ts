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

const DENIED = ['observers--grant', 'identity--accept_invite'];
const recipeWith = (agent: Record<string, unknown>) =>
  validateRecipe({ name: 'r', agent: { systemPrompt: 'sys', ...agent }, modules: { subagents: true } });

/** What a recipe with this agent block has its resident, a spawn and a fork refused. */
async function deniedTo(agent: Record<string, unknown>) {
  const model = 'claude-opus-5-5';
  const recipe = recipeWith(agent);
  const subagent = new SubagentModule(subagentModuleConfig(recipe, 'parent', model, 'UTC'));
  const dir = mkdtempSync(join(tmpdir(), 'agent-deny-tools-'));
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
      ephemeralAgentConfig(launch: unknown, name: string): { denyToolsAtDispatch?: string[] };
    };
    const child = (kind: 'spawn' | 'fork') =>
      inner.ephemeralAgentConfig(inner.resolveLaunch(kind, { name: 'child', task: 't', systemPrompt: 'Look.' }, 'parent', 0), 'child-1');
    return [buildFrameworkAgentConfig(recipe, 'parent', model, undefined), child('spawn'), child('fork')].map((c) => c.denyToolsAtDispatch);
  } finally {
    try { await framework.stop(); } finally { rmSync(dir, { recursive: true, force: true }); }
  }
}

describe('agent.denyTools', () => {
  test('reaches the resident, a spawn and a fork', async () => {
    expect(await deniedTo({ denyTools: DENIED })).toEqual([DENIED, DENIED, DENIED]);
    expect(await deniedTo({})).toEqual([undefined, undefined, undefined]);
  });

  test('is refused at load when it could not deny what it says', () => {
    for (const name of ['observers--*', DENIED.join(','), ' observers--grant', '']) {
      expect(() => recipeWith({ denyTools: [name] })).toThrow(/agent\.denyTools\[0\] must be the full name of one tool/);
    }
    expect(() => recipeWith({ denyTools: 'observers--grant' })).toThrow(/agent\.denyTools must be a list of tool names/);
  });
});
