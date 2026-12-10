/**
 * A fork carries its parent's context, so it compiles that context at the
 * parent's budget and runs under it with the parent's recent window. At
 * context-manager's 100k default, a parent whose unsummarized tail is over
 * 100k could never fork: the renderer refused to drop the messages no
 * summary covers.
 */
import { describe, test, expect } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { AgentFramework } from '@animalabs/agent-framework';
import type { Module, ToolCall } from '@animalabs/agent-framework';
import { KnowledgeStrategy } from '@animalabs/context-manager';
import { Membrane, MockAdapter, NativeFormatter } from '@animalabs/membrane';
import { SubagentModule } from '../src/modules/subagent-module.js';
import { presentedRow } from './presented-host.js';

async function harness() {
  const tmpDir = mkdtempSync(join(tmpdir(), 'sub-fork-budget-'));
  const adapter = new MockAdapter({ defaultResponse: 'all done' });
  const subagent = new SubagentModule({ provider: 'mock', parentAgentName: 'parent', defaultModel: 'mock', maxRetries: 0 });
  const framework = await AgentFramework.create({
    storePath: join(tmpDir, 'store'),
    membrane: new Membrane(adapter, { formatter: new NativeFormatter() }),
    agents: [{
      name: 'parent', model: 'mock', systemPrompt: 'parent prompt', maxTokens: 256,
      contextBudgetTokens: 300_000,
      strategy: new KnowledgeStrategy({ headWindowTokens: 1_000, recentWindowTokens: 200_000, compressionModel: 'mock' }),
    }],
    modules: [subagent as unknown as Module],
  });
  subagent.setFramework(framework);
  framework.start();
  return {
    adapter, subagent, framework,
    cleanup: async () => {
      await framework.stop().catch(() => {});
      rmSync(tmpDir, { recursive: true, force: true });
    },
  };
}

describe("a fork runs at its parent's context budget", () => {
  test('a parent whose unsummarized tail is over 100k forks, and the fork sees all of it', async () => {
    const h = await harness();
    try {
      const parentCM = h.framework.getAgent('parent')!.getContextManager() as unknown as Parameters<typeof presentedRow>[0];
      // About 120k tokens, none of it summarized: over the 100k default,
      // within the parent's 300k budget and 200k recent window.
      for (let i = 0; i < 20; i++) {
        presentedRow(parentCM, i % 2 ? 'parent' : 'user', [{ type: 'text', text: `row ${i}: ` + 'lorem ipsum dolor sit amet '.repeat(800) }]);
      }
      const input = { name: 'probe', task: 'say done', model: 'mock-child', sync: true };
      presentedRow(parentCM, 'parent', [{ type: 'tool_use', id: 'toolu_probe', name: 'subagent--fork', input }]);

      const res = await h.subagent.handleToolCall({ id: 'toolu_probe', name: 'fork', input, callerAgentName: 'parent' } as unknown as ToolCall);
      expect(res.error).toBeUndefined();
      expect(res.success).toBe(true);

      const request = h.adapter.getRequestLog().map((r) => r.request).find((r) => r.model === 'mock-child');
      expect(request).toBeDefined();
      const wire = JSON.stringify(request);
      expect(wire).toContain('row 0: ');
      expect(wire).toContain('row 19: ');
    } finally {
      await h.cleanup();
    }
  }, 60_000);
});
