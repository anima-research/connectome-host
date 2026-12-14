import { describe, test, expect } from 'bun:test';
import type { AgentFramework, TraceEvent } from '@animalabs/agent-framework';
import { SubagentModule } from '../src/modules/subagent-module.js';

// agent-framework#1087 names the calling agent on tool:started, tool:completed
// and tool:failed. A subagent's stream still gets its tool events, which are
// routed by call id, whether or not they carry agentName.

function harness() {
  let deliver!: (event: TraceEvent) => void;
  const subagent = new SubagentModule({ parentAgentName: 'parent' });
  subagent.setFramework({ onTrace: (cb: (event: TraceEvent) => void) => { deliver = cb; } } as unknown as AgentFramework);
  const inner = subagent as unknown as {
    liveSubagents: Map<string, unknown>;
    frameworkNameIndex: Map<string, string>;
    callIdIndex: Map<string, string>;
  };
  inner.frameworkNameIndex.set('scout-1', 'scout');
  inner.liveSubagents.set('scout', { displayName: 'scout', frameworkAgentName: 'scout-1', currentStream: '', pendingToolCalls: [], activeCallIds: new Set() });
  inner.callIdIndex.set('call-1', 'scout');
  const seen: Array<{ type: string }> = [];
  subagent.onPeekStream('scout', (event) => seen.push(event));
  return { deliver: (event: Record<string, unknown>) => deliver(event as unknown as TraceEvent), seen, inner };
}

describe("a subagent's stream", () => {
  for (const named of [false, true]) {
    test(`gets its tool events ${named ? 'that name the calling agent' : 'that name no agent'}`, () => {
      const { deliver, seen, inner } = harness();
      const agent = named ? { agentName: 'scout-1' } : {};
      deliver({ type: 'tool:started', callId: 'call-1', tool: 'web--fetch', input: { url: 'u' }, ...agent });
      deliver({ type: 'tool:completed', callId: 'call-1', tool: 'web--fetch', durationMs: 5, ...agent });
      expect(seen).toEqual([
        { type: 'tool:started', tool: 'web--fetch', input: { url: 'u' } },
        { type: 'tool:completed', tool: 'web--fetch', durationMs: 5 },
      ]);
      expect(inner.callIdIndex.has('call-1')).toBe(false);
    });
  }

  test("ignores a tool event of a call that isn't a subagent's", () => {
    const { deliver, seen } = harness();
    deliver({ type: 'tool:failed', callId: 'other', tool: 'x', error: 'no', agentName: 'parent' });
    expect(seen).toEqual([]);
  });
});
