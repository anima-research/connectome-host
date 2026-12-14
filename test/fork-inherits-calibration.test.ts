/**
 * A fork's copy of its parent's context is priced at the parent's
 * calibration multiplier from its first compile (context-manager#526's
 * inheritCalibration), not at the base estimate.
 */
import { describe, test, expect } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { AgentFramework, KnowledgeStrategy } from '@animalabs/agent-framework';
import type { Module, ToolCall } from '@animalabs/agent-framework';
import { Membrane, MockAdapter, NativeFormatter } from '@animalabs/membrane';
import { SubagentModule } from '../src/modules/subagent-module.js';
import { presentedRow } from './presented-host.js';

type Proto = { inheritCalibration?: (multiplier: number) => void };

async function forkWithParentMultiplier(multiplier: number | undefined): Promise<number[]> {
  const proto = KnowledgeStrategy.prototype as unknown as Proto;
  const had = Object.prototype.hasOwnProperty.call(proto, 'inheritCalibration');
  const original = proto.inheritCalibration;
  const inherited: number[] = [];
  // Released context-managers have no inheritCalibration yet: stand one in.
  proto.inheritCalibration = function (m: number) { inherited.push(m); };
  const tmpDir = mkdtempSync(join(tmpdir(), 'fork-calib-'));
  const subagent = new SubagentModule({ provider: 'mock', parentAgentName: 'parent', defaultModel: 'mock', maxRetries: 0 });
  const framework = await AgentFramework.create({
    storePath: join(tmpDir, 'store'),
    membrane: new Membrane(new MockAdapter({ defaultResponse: 'all done' }), { formatter: new NativeFormatter() }),
    agents: [{ name: 'parent', model: 'mock', systemPrompt: 'parent prompt', maxTokens: 256 }],
    modules: [subagent as unknown as Module],
  });
  subagent.setFramework(framework);
  framework.start();
  try {
    const parentCM = framework.getAgent('parent')!.getContextManager();
    const input = { name: 'probe', task: 'say done', model: 'mock-child', sync: true };
    presentedRow(parentCM as never, 'user', [{ type: 'text', text: 'look into the ledger' }]);
    presentedRow(parentCM as never, 'parent', [{ type: 'tool_use', id: 'toolu_probe', name: 'subagent--fork', input }]);
    (parentCM as unknown as { getRenderStats(): unknown }).getRenderStats = () =>
      (multiplier === undefined ? null : { calibration: { multiplier } });
    const res = await subagent.handleToolCall({ id: 'toolu_probe', name: 'fork', input, callerAgentName: 'parent' } as unknown as ToolCall);
    expect(res.success).toBe(true);
    return inherited;
  } finally {
    if (had) proto.inheritCalibration = original; else delete proto.inheritCalibration;
    await framework.stop().catch(() => {});
    rmSync(tmpDir, { recursive: true, force: true });
  }
}

describe("a fork's calibration", () => {
  test("starts at its parent's multiplier", async () => {
    expect(await forkWithParentMultiplier(0.63)).toEqual([0.63]);
  });

  test('is left alone when the parent has none, or prices at 1', async () => {
    expect(await forkWithParentMultiplier(undefined)).toEqual([]);
    expect(await forkWithParentMultiplier(1)).toEqual([]);
  });
});
