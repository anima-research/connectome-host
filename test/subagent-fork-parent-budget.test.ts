import { describe, test, expect } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { AgentFramework } from '@animalabs/agent-framework';
import type { Module, ToolCall } from '@animalabs/agent-framework';
import { KnowledgeStrategy } from '@animalabs/context-manager';
import type { AutobiographicalStrategy, ContextStrategy } from '@animalabs/context-manager';
import { Membrane, MockAdapter, NativeFormatter } from '@animalabs/membrane';
import { buildFrameworkStrategy } from '../src/framework-strategy.js';
import { SubagentModule } from '../src/modules/subagent-module.js';
import type { Recipe } from '../src/recipe.js';
import { presentedRow } from './presented-host.js';

interface Parent {
  budget?: number;
  maxTokens: number;
  strategy: ContextStrategy;
  rows: number;
  /** Of each row, as context-manager prices it at a multiplier of 1. */
  rowTokens: number;
  summarized?: boolean;
  multiplier?: number;
  fork?: { model?: string; maxTokens?: number };
}

/** A resident as the host builds one: adaptive resolution, with a 120k recent window at this budget. */
const resident = () => ({
  budget: 300_000,
  maxTokens: 16_384,
  strategy: buildFrameworkStrategy({ name: 'r', agent: { name: 'parent', systemPrompt: 'p', contextBudgetTokens: 300_000 } } as Recipe, 'mock', 'UTC'),
});
const knowledge = (recentWindowTokens: number) => new KnowledgeStrategy({ headWindowTokens: 1_000, recentWindowTokens, compressionModel: 'mock' });

/** Forks `parent`, and gives the error if it was refused, the rows its request holds word for word, its context budget and recent window, and what a peek at it reads while it runs. */
async function fork(parent: Parent) {
  const dir = mkdtempSync(join(tmpdir(), 'sub-fork-budget-'));
  const adapter = new MockAdapter({ defaultResponse: 'all done' });
  const model = parent.fork?.model ?? 'mock-child';
  const subagent = new SubagentModule({ provider: 'mock', parentAgentName: 'parent', defaultModel: 'mock', maxRetries: 0 });
  const framework = await AgentFramework.create({
    storePath: join(dir, 'store'),
    membrane: new Membrane(adapter, { formatter: new NativeFormatter() }),
    agents: [{
      name: 'parent', model: 'mock', systemPrompt: 'parent prompt', maxTokens: parent.maxTokens, strategy: parent.strategy,
      ...(parent.budget ? { contextBudgetTokens: parent.budget } : {}),
    }],
    modules: [subagent as unknown as Module],
  });
  subagent.setFramework(framework);
  framework.start();
  let budget: number | undefined;
  let recentWindow = 0;
  const create = framework.createEphemeralAgent.bind(framework);
  framework.createEphemeralAgent = (config, spec) => {
    budget = config.contextBudgetTokens;
    recentWindow = (config.strategy as unknown as { config: { recentWindowTokens: number } }).config.recentWindowTokens;
    return create(config, spec);
  };
  let peek = 'none';
  const stream = adapter.stream.bind(adapter);
  adapter.stream = async (request, ...rest) => {
    if (request.model === model) peek = (await subagent.peek('probe'))[0]!.contextError ?? 'read';
    return stream(request, ...rest);
  };
  try {
    const cm = framework.getAgent('parent')!.getContextManager();
    for (let i = 0; i < parent.rows; i++) {
      presentedRow(cm, i % 2 ? 'parent' : 'user', [{ type: 'text', text: `row ${i}: ${'lorem ipsum dolor sit amet '.repeat(Math.round(parent.rowTokens * 2.9 / 27))}` }]);
    }
    const live = () => cm.compile({ maxTokens: parent.budget ?? 100_000, reserveForResponse: parent.maxTokens });
    if (parent.summarized) {
      await live().catch(() => {}); // over budget until its summaries land
      while (cm.getPendingWork()) { await cm.tick(); await Bun.sleep(5); }
    }
    if (parent.multiplier !== undefined) {
      const { renderStats } = await live();
      (parent.strategy as AutobiographicalStrategy).reportRealInputTokens(Math.round(renderStats!.total.tokens * parent.multiplier));
      expect((await live()).renderStats!.calibration!.multiplier).toBeCloseTo(parent.multiplier, 2);
    }
    const input = { name: 'probe', task: 'say done', model, sync: true, ...(parent.fork?.maxTokens ? { maxTokens: parent.fork.maxTokens } : {}) };
    const res = await subagent.handleToolCall({ id: 'toolu_probe', name: 'fork', input, callerAgentName: 'parent' } as unknown as ToolCall);
    const requests = adapter.getRequestLog().map((r) => r.request).filter((r) => r.model === model);
    const verbatim = Math.max(0, ...requests.map((r) => new Set(JSON.stringify(r.messages).match(/row \d+: lorem/g)).size));
    return { error: res.error, verbatim, budget, recentWindow, peek };
  } finally {
    await framework.stop().catch(() => {});
    rmSync(dir, { recursive: true, force: true });
  }
}

describe("a fork's room for its parent's context", () => {
  test('a parent holding more than the default budget, none of it summarized, forks with all of it', async () => {
    // A resident's recent window alone, and more than the fork's own recent window.
    expect(await fork({ ...resident(), rows: 17, rowTokens: 7_000 })).toMatchObject({ error: undefined, verbatim: 17, peek: 'read' });
    expect(await fork({ budget: 300_000, maxTokens: 256, strategy: knowledge(200_000), rows: 24, rowTokens: 7_400 }))
      .toMatchObject({ error: undefined, verbatim: 24, peek: 'read' });
  }, 60_000);

  test("a resident over the launch cap folds to what the fork can hold, inside the fork's own model's window", async () => {
    const run = await fork({ ...resident(), rows: 37, rowTokens: 7_400, summarized: true, fork: { model: 'claude-haiku-4-5', maxTokens: 32_000 } });
    expect(run.error).toBeUndefined();
    expect(run.verbatim).toBeGreaterThanOrEqual(16);
    expect(run.budget).toBeGreaterThan(130_000);
    expect(run.budget).toBeLessThan(200_000);
  }, 120_000);

  test("a resident that prices its context below 1 folds to the fork's recent window as the fork prices it, so the fork summarizes none of it again", async () => {
    const run = await fork({ ...resident(), rows: 60, rowTokens: 7_400, summarized: true, multiplier: 0.63 });
    expect(run.error).toBeUndefined();
    expect(run.verbatim * 7_400).toBeLessThan(run.recentWindow);
  }, 120_000);

  test('a parent with no budget of its own, or a fork with a larger output limit, takes no room from the messages', async () => {
    expect(await fork({ maxTokens: 32_000, strategy: knowledge(90_000), rows: 11, rowTokens: 7_450 }))
      .toMatchObject({ error: undefined, verbatim: 11 });
    expect(await fork({ budget: 80_000, maxTokens: 4_096, strategy: knowledge(70_000), rows: 9, rowTokens: 7_450, fork: { maxTokens: 32_000 } }))
      .toMatchObject({ error: undefined, verbatim: 9 });
  }, 60_000);

  test('many short messages are counted as context-manager counts them', async () => {
    expect(await fork({ budget: 300_000, maxTokens: 256, strategy: knowledge(200_000), rows: 2_100, rowTokens: 60 }))
      .toMatchObject({ error: undefined, verbatim: 2_100 });
  }, 120_000);
});
