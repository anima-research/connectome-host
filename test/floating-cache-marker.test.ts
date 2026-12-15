import { describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { AgentFramework } from '@animalabs/agent-framework';
import type { Module } from '@animalabs/agent-framework';
import { Membrane, MockAdapter, NativeFormatter } from '@animalabs/membrane';
import { buildFrameworkAgentConfig, subagentModuleConfig } from '../src/framework-agent-config.js';
import { SubagentModule, describeSubagentLaunch } from '../src/modules/subagent-module.js';
import { validateRecipe } from '../src/recipe.js';

// #766: `agent.floatingCacheMarker` reaches agent-framework's AgentConfig as
// the recipe gives it, for the resident and for each subagent, and is left
// out where the recipe leaves it out.

const MODEL = 'claude-opus-5-5';
const loaded = (agent: Record<string, unknown> = {}) =>
  validateRecipe({ name: 'floating', agent: { systemPrompt: 'sys', ...agent }, modules: { subagents: true } });
const has = (o: object, key: string) => Object.prototype.hasOwnProperty.call(o, key);

describe('the resident', () => {
  test('true and false reach AgentConfig as given', () => {
    expect(buildFrameworkAgentConfig(loaded({ floatingCacheMarker: true }), 'agent', MODEL, undefined).floatingCacheMarker).toBe(true);
    expect(buildFrameworkAgentConfig(loaded({ floatingCacheMarker: false }), 'agent', MODEL, undefined).floatingCacheMarker).toBe(false);
  });

  test('on Bedrock too', () => {
    const config = buildFrameworkAgentConfig(
      loaded({ provider: 'bedrock', floatingCacheMarker: true }), 'agent', 'us.anthropic.claude-sonnet-4-20250514-v1:0', undefined,
    );
    expect(config.floatingCacheMarker).toBe(true);
  });

  test('left out, it is left out', () => {
    expect(has(buildFrameworkAgentConfig(loaded(), 'agent', MODEL, undefined), 'floatingCacheMarker')).toBe(false);
  });
});

describe('the recipe', () => {
  test('a non-boolean is refused at load, by name', () => {
    expect(() => loaded({ floatingCacheMarker: 'yes' }))
      .toThrow('Recipe agent.floatingCacheMarker must be true or false, got "yes".');
    expect(() => loaded({ floatingCacheMarker: 1 })).toThrow(/agent\.floatingCacheMarker must be true or false/);
  });
});

describe('subagents', () => {
  test('the module config carries it, and only where the recipe sets it', () => {
    expect(subagentModuleConfig(loaded({ floatingCacheMarker: true }), 'resident', MODEL, 'UTC').floatingCacheMarker).toBe(true);
    expect(subagentModuleConfig(loaded({ floatingCacheMarker: false }), 'resident', MODEL, 'UTC').floatingCacheMarker).toBe(false);
    expect(has(subagentModuleConfig(loaded(), 'resident', MODEL, 'UTC'), 'floatingCacheMarker')).toBe(false);
  });

  async function configsFor(floatingCacheMarker: boolean | undefined) {
    const recipe = loaded(floatingCacheMarker === undefined ? {} : { floatingCacheMarker });
    const membrane = new Membrane(new MockAdapter({ defaultResponse: 'ok' }), { formatter: new NativeFormatter() });
    const subagent = new SubagentModule({
      ...subagentModuleConfig(recipe, 'parent', MODEL, 'UTC'),
      defaultMaxTokens: 256,
      maxRetries: 0,
    });
    const dir = mkdtempSync(join(tmpdir(), 'sub-floating-'));
    try {
      const framework = await AgentFramework.create({
        storePath: join(dir, 'store'),
        membrane,
        agents: [{ name: 'parent', model: MODEL, systemPrompt: 'parent', maxTokens: 256 }],
        modules: [subagent as unknown as Module],
      });
      try {
        subagent.setFramework(framework);
        type Launch = Parameters<typeof describeSubagentLaunch>[0];
        const inner = subagent as unknown as {
          resolveLaunch(kind: 'spawn' | 'fork', input: Record<string, unknown>, caller: string, depth: number): Launch;
          ephemeralAgentConfig(launch: Launch, name: string): Record<string, unknown>;
        };
        const configOf = (kind: 'spawn' | 'fork', input: Record<string, unknown>) =>
          inner.ephemeralAgentConfig(inner.resolveLaunch(kind, { name: 'child', task: 't', ...input }, 'parent', 0), 'child-1');
        return [configOf('spawn', { systemPrompt: 'Look it up.' }), configOf('fork', {})];
      } finally {
        await framework.stop();
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }

  test('a spawn and a fork get true and false as given', async () => {
    for (const value of [true, false]) {
      for (const config of await configsFor(value)) expect(config.floatingCacheMarker).toBe(value);
    }
  });

  test('left out, a spawn and a fork leave it out', async () => {
    for (const config of await configsFor(undefined)) expect(has(config, 'floatingCacheMarker')).toBe(false);
  });
});
