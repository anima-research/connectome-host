import type { AgentFramework, TraceEvent } from '@animalabs/agent-framework';
import type { RecordAppendedEvent, RecordChangedEvent } from '../modules/fleet-types.js';
import { retractionMarksRows } from '../state/turn-trace.js';
import { toWireEntry, type MessageLike, type WindowCapableCm } from './history.js';

const CHANGES_TOLD_TOGETHER_MS = 100;

export interface RecordFeed {
  /** Follow the framework that `app` runs now. */
  follow(): void;
  /** Say so if the host has moved to another session or branch. */
  tellMove(): void;
}

/**
 * Tells a headless host's client of its transcript agent's record: each row
 * as it is stored, and, for anything else that changes it, that it is to be
 * read again. The traces the client gets anyway carry neither.
 */
export function recordFeed(
  app: { framework: AgentFramework; frameworkSessionId: string },
  emit: (event: RecordAppendedEvent | RecordChangedEvent) => void,
  log: (line: string) => void,
): RecordFeed {
  let detach: Array<() => void> = [];
  let telling = false;

  const place = () => ({
    sessionId: app.frameworkSessionId,
    branchId: app.framework.getAllAgents()[0]?.getContextManager().currentBranch().id ?? '',
  });
  const guarded = (what: string, run: () => void): void => {
    try {
      run();
    } catch (error) {
      log(`${what} failed: ${error instanceof Error ? error.message : String(error)}`);
    }
  };
  const tellChanged = (): void => {
    if (telling) return;
    telling = true;
    setTimeout(() => {
      telling = false;
      guarded('record:changed', () => {
        const now = place();
        told = JSON.stringify(now);
        emit({ type: 'record:changed', ...now });
      });
    }, CHANGES_TOLD_TOGETHER_MS).unref();
  };

  const follow = (): void => {
    for (const off of detach) off();
    detach = [];
    const agent = app.framework.getAllAgents()[0];
    const cm = agent?.getContextManager() as unknown as WindowCapableCm | undefined;
    if (!agent || typeof cm?.onMessage !== 'function' || typeof cm.getMessageCount !== 'function') return;
    detach.push(cm.onMessage((event) => {
      const message = event.message as MessageLike | undefined;
      // A long body is stored as several rows, which a page shows as one.
      if (event.type !== 'add' || !message || message.bodyGroupId) return tellChanged();
      guarded('record:appended', () =>
        emit({ type: 'record:appended', ...place(), entry: toWireEntry(message, cm.getMessageCount() - 1) }));
    }));
    detach.push(app.framework.onTrace((event: TraceEvent) => {
      const { type, agentName, reason } = event as { type: string; agentName?: unknown; reason?: unknown };
      const undone = type === 'window:undone' || (type === 'presentation:retracted' && retractionMarksRows(reason));
      if (undone && agentName === agent.name) tellChanged();
    }));
  };

  let told = JSON.stringify(place());
  return {
    follow,
    tellMove: () => guarded('record:changed', () => { if (JSON.stringify(place()) !== told) tellChanged(); }),
  };
}
