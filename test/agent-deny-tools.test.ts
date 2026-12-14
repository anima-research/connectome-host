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

const recipe = (agent: Record<string, unknown>) =>
  validateRecipe({ name: 'r', agent: { systemPrompt: 'sys', ...agent }, modules: { subagents: true } });
const DENIED = ['observers--grant', 'identity--accept_invite'];

describe('agent.denyTools', () => {
  test('reaches the resident and the subagent module, and is left out when unset', () => {
    const denying = recipe({ denyTools: DENIED });
    expect(buildFrameworkAgentConfig(denying, 'resident', 'claude-opus-5-5', { kind: 's' } as never).denyToolsAtDispatch).toEqual(DENIED);
    expect(subagentModuleConfig(denying, 'resident', 'claude-opus-5-5', 'UTC').denyTools).toEqual(DENIED);
    expect('denyToolsAtDispatch' in buildFrameworkAgentConfig(recipe({}), 'resident', 'claude-opus-5-5', { kind: 's' } as never)).toBe(false);
    expect(() => recipe({ denyTools: 'observers--grant' })).toThrow(/denyTools/);
  });

  test('reaches a spawn and a fork', async () => {
    const subagent = new SubagentModule({
      parentAgentName: 'parent', defaultModel: 'claude-opus-5-5', defaultMaxTokens: 256, maxRetries: 0, denyTools: DENIED,
    });
    const dir = mkdtempSync(join(tmpdir(), 'sub-deny-'));
    const framework = await AgentFramework.create({
      storePath: join(dir, 'store'),
      membrane: new Membrane(new MockAdapter({ defaultResponse: 'ok' }), { formatter: new NativeFormatter() }),
      agents: [{ name: 'parent', model: 'claude-opus-5-5', systemPrompt: 'parent', maxTokens: 256 }],
      modules: [subagent as unknown as Module],
    });
    subagent.setFramework(framework);
    const inner = subagent as unknown as {
      resolveLaunch(kind: 'spawn' | 'fork', input: Record<string, unknown>, caller: string, depth: number): unknown;
      ephemeralAgentConfig(launch: unknown, name: string): { denyToolsAtDispatch?: string[] };
    };
    try {
      for (const kind of ['spawn', 'fork'] as const) {
        const launch = inner.resolveLaunch(kind, { name: 'child', task: 't', ...(kind === 'spawn' ? { systemPrompt: 'Look.' } : {}) }, 'parent', 0);
        expect(inner.ephemeralAgentConfig(launch, 'child-1').denyToolsAtDispatch).toEqual(DENIED);
      }
    } finally {
      try { await framework.stop(); } finally { rmSync(dir, { recursive: true, force: true }); }
    }
  });
});
