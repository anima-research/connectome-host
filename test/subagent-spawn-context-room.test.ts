import { describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { AgentFramework } from '@animalabs/agent-framework';
import type { Module, ToolCall } from '@animalabs/agent-framework';
import { Membrane, NativeFormatter } from '@animalabs/membrane';
import type { ProviderAdapter, ProviderRequest, ProviderResponse, StreamCallbacks } from '@animalabs/membrane';
import { buildFrameworkAgentConfig } from '../src/framework-agent-config.js';
import { buildFrameworkStrategy } from '../src/framework-strategy.js';
import { SubagentModule } from '../src/modules/subagent-module.js';
import type { Recipe } from '../src/recipe.js';

/** About 7,400 tokens as context-manager counts them, under the 10,000 a subagent keeps of one message. */
const page = (n: number) => `page ${n}: ${'lorem ipsum dolor sit amet '.repeat(795)}`;

/** Reads a page a call, then answers. The last read passes the stream's token limit, so the answer's context is
 *  compiled afresh, and no summary arrives before that answer. */
class SlowSummaries implements ProviderAdapter {
  readonly name = 'slow-summaries';
  calls = 0;
  answered: ProviderRequest | undefined;
  release!: () => void;
  private readonly released = new Promise<void>((resolve) => { this.release = resolve; });
  constructor(private readonly reads: number) {}

  supportsModel(): boolean { return true; }
  async complete(request: ProviderRequest): Promise<ProviderResponse> {
    await this.released;
    return this.reply(request, [{ type: 'text', text: 'We read some pages.' }], 'end_turn', 1);
  }
  async stream(request: ProviderRequest, callbacks: StreamCallbacks): Promise<ProviderResponse> {
    if (++this.calls <= this.reads) {
      return this.reply(request, [{ type: 'tool_use', id: `read-${this.calls}`, name: 'book--read', input: {} }], 'tool_use', this.calls === this.reads ? 500_001 : 1);
    }
    this.answered = request;
    this.release();
    callbacks.onChunk('read it all');
    return this.reply(request, [{ type: 'text', text: 'read it all' }], 'end_turn', 1);
  }
  private reply(request: ProviderRequest, content: ProviderResponse['content'], stopReason: ProviderResponse['stopReason'], inputTokens: number): ProviderResponse {
    return { content, stopReason, usage: { inputTokens, outputTokens: 1 }, model: request.model, rawRequest: request, raw: {} };
  }
}

class Book implements Module {
  readonly name = 'book';
  private pages = 0;
  async start() {}
  async stop() {}
  async onProcess() { return {}; }
  getTools() { return [{ name: 'read', description: 'Read the next page.', inputSchema: { type: 'object' as const, properties: {} } }]; }
  async handleToolCall(_call: ToolCall) { return { success: true, data: page(++this.pages) }; }
}

/** A resident as the host builds one from its recipe, which names a context budget or leaves it to the host's default. */
function resident(contextBudgetTokens: number | undefined) {
  const recipe = { name: 'r', agent: { name: 'parent', systemPrompt: 'parent', ...(contextBudgetTokens === undefined ? {} : { contextBudgetTokens }) } } as Recipe;
  return buildFrameworkAgentConfig(recipe, 'parent', 'mock', buildFrameworkStrategy(recipe, 'mock', 'UTC'));
}

/** Runs a spawn that reads `reads` pages, and gives its error, the pages its last request lacks, and its context budget and recent window. */
async function spawn(recipeBudget: number | undefined, reads: number, input: { model?: string; maxTokens?: number } = {}, provider = 'anthropic') {
  const dir = mkdtempSync(join(tmpdir(), 'sub-spawn-room-'));
  const adapter = new SlowSummaries(reads);
  const subagent = new SubagentModule({ provider, parentAgentName: 'parent', defaultModel: 'mock', maxRetries: 0 });
  const framework = await AgentFramework.create({
    storePath: join(dir, 'store'),
    membrane: new Membrane(adapter, { formatter: new NativeFormatter() }),
    agents: [resident(recipeBudget)],
    modules: [new Book(), subagent as unknown as Module],
  });
  let budget: number | undefined;
  let recentWindow = 0;
  const create = framework.createEphemeralAgent.bind(framework);
  framework.createEphemeralAgent = (config, spec) => {
    budget = config.contextBudgetTokens;
    recentWindow = (config.strategy as unknown as { config: { recentWindowTokens: number } }).config.recentWindowTokens;
    return create(config, spec);
  };
  subagent.setFramework(framework);
  framework.start();
  try {
    const call = { id: 'toolu_reader', name: 'spawn', input: { name: 'reader', systemPrompt: 'Read the book.', task: 'Read every page.', sync: true, ...input }, callerAgentName: 'parent' };
    const res = await subagent.handleToolCall(call as unknown as ToolCall);
    const sent = JSON.stringify(adapter.answered?.messages ?? []);
    const missing = Array.from({ length: reads }, (_, i) => i + 1).filter((n) => !sent.includes(page(n)));
    return { error: res.error, missing, budget, recentWindow };
  } finally {
    adapter.release();
    await framework.stop().catch(() => {});
    rmSync(dir, { recursive: true, force: true });
  }
}

describe("a spawn's room for messages that wait for their summary", () => {
  test("a spawn whose tool results outrun its summaries goes on with all of them, where the resident's recipe names no budget", async () => {
    expect(await spawn(undefined, 18)).toMatchObject({ error: undefined, missing: [], recentWindow: 80_000 });
  }, 60_000);

  test("a parent with no more than the default room leaves its spawn at the default", async () => {
    expect(await spawn(100_000, 1)).toEqual({ error: undefined, missing: [], budget: undefined, recentWindow: 80_000 });
  }, 60_000);

  test("a spawn gets its parent's budget as far as its own model's window allows, or the launch cap where that isn't known", async () => {
    const large = await spawn(400_000, 1, { model: 'claude-opus-4-6' });
    expect(large).toEqual({ error: undefined, missing: [], budget: 400_000, recentWindow: 80_000 });

    const small = await spawn(400_000, 1, { model: 'claude-haiku-4-5', maxTokens: 32_000 });
    expect(small).toMatchObject({ error: undefined, missing: [], recentWindow: 80_000 });
    expect(small.budget).toBeGreaterThan(180_000);
    expect(small.budget).toBeLessThan(200_000);

    // On its parent's own model, whose window holds that budget, whoever the provider is.
    expect(await spawn(400_000, 1, { model: 'mock' }, 'openrouter')).toEqual({ error: undefined, missing: [], budget: 400_000, recentWindow: 80_000 });

    for (const [model, provider] of [['another-model', 'anthropic'], ['claude-opus-4-6', 'openrouter']] as const) {
      const unknown = await spawn(400_000, 1, { model, maxTokens: 32_000 }, provider);
      expect(unknown).toMatchObject({ error: undefined, missing: [], recentWindow: 80_000 });
      expect(unknown.budget).toBeGreaterThan(200_000);
      expect(unknown.budget).toBeLessThan(190_000 + 32_000);
    }
  }, 60_000);
});
