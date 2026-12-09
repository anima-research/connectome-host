/**
 * The agent's compressed memories, for a dream of mode "memory"
 * (src/dreams/dreaming.ts): the summaries its memory strategy
 * (context-manager) has written, of any level, with the time each covers.
 *
 * Read through the agent's ContextManager: `getSummariesInRange({})` (every
 * summary, read past carried entries, with its span resolved to the first
 * and last message's timestamps; `[]` for a strategy without summaries,
 * such as passthrough), and `getSummary(id)` for the stored entry's
 * `witnessed` flag: a summary of inherited or witnessed record isn't the
 * agent's lived experience, so it isn't dreamt around.
 */
import type { DreamMemory } from './dreaming.js';

interface SummaryListing {
  id: string;
  level: number;
  content: string;
  startMs?: number;
  endMs?: number;
}

interface ManagerLike {
  getSummariesInRange?: (opts: { fromMs?: number; toMs?: number; level?: number }) => SummaryListing[];
  getSummary?: (id: string) => { witnessed?: boolean } | null;
}

const iso = (ms: number | undefined) =>
  typeof ms === 'number' && Number.isFinite(ms) ? new Date(ms).toISOString() : undefined;

/**
 * The summaries of an agent's memory strategy as memories to dream around:
 * L1 and up, with text, not witnessed. Undefined when the agent, its
 * context manager or the listing can't be had (no such agent, a manager
 * that predates the listing); `[]` when its strategy keeps none. Throws as
 * the listing does (a branch not loaded).
 */
export function summaryMemories(framework: unknown, agentName: string): DreamMemory[] | undefined {
  const fw = framework as { getAllAgents?: () => Array<{ name: string; getContextManager?: () => ManagerLike | null | undefined }> } | null;
  const agent = fw?.getAllAgents?.().find((a) => a.name === agentName);
  const manager = agent?.getContextManager?.();
  if (!manager || typeof manager.getSummariesInRange !== 'function') return undefined;
  return memoriesOf(manager);
}

/** A context manager's summaries as memories (summaryMemories). */
export function memoriesOf(manager: ManagerLike): DreamMemory[] {
  const listed = manager.getSummariesInRange?.({}) ?? [];
  const out: DreamMemory[] = [];
  for (const s of listed) {
    if (!s || typeof s.id !== 'string' || typeof s.content !== 'string' || !s.content.trim()) continue;
    if (!(s.level >= 1)) continue;
    let witnessed = false;
    try {
      witnessed = manager.getSummary?.(s.id)?.witnessed === true;
    } catch {
      witnessed = false;
    }
    if (witnessed) continue;
    const from = iso(s.startMs);
    const to = iso(s.endMs);
    out.push({ id: s.id, level: s.level, text: s.content, ...(from ? { from } : {}), ...(to ? { to } : {}) });
  }
  return out;
}
