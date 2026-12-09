/**
 * The Context page's makeup: a row per segment of the last live compile
 * (head, summaries by level, raw middle, tail, as the strategy's render
 * stats give them) and one per module system injection the latest turn
 * carried (the dreams block, the future block, …; the stats leave them out,
 * so they are added to the total), each row's share of that total.
 */

interface Seg { messages: number; tokens: number }
export interface MakeupStats {
  head: Seg;
  tail: Seg;
  middleRaw: Seg;
  summaries: { l1: { count: number; tokens: number }; l2: { count: number; tokens: number }; l3: { count: number; tokens: number } };
  pending: { chunks: number; merges: number };
  total: Seg;
}

/** A module's system injection, as /debug/context/makeup gives it. */
export interface ModuleInjectionSegment {
  module: string;
  namespace: string;
  label: string;
  chars: number;
  tokens: number;
  gatheredAt: string;
}

export type MakeupRow = {
  key: string;
  label: string;
  /** Messages in the segment; null for a system injection, which is no message. */
  messages: number | null;
  tokens: number;
  color: string;
  /** Its share of the total, in percent. */
  percent: number;
  title?: string;
};

const INJECTION_COLORS: Record<string, string> = { dreams: '#c084fc', future: '#f472b6' };
const OTHER_INJECTION_COLORS = ['#a3e635', '#fb7185', '#2dd4bf', '#e879f9', '#facc15'];

export function makeupRows(
  stats: MakeupStats,
  injections: readonly ModuleInjectionSegment[] = [],
): { rows: MakeupRow[]; totalTokens: number; totalMessages: number } {
  const totalTokens = stats.total.tokens + injections.reduce((sum, i) => sum + i.tokens, 0);
  const pct = (tokens: number) => (tokens / Math.max(1, totalTokens)) * 100;
  let other = 0;
  const injectionRows: MakeupRow[] = injections.map((i) => ({
    key: `injection:${i.module}:${i.namespace}`,
    label: `Module injection · ${i.label}`,
    messages: null,
    tokens: i.tokens,
    color: INJECTION_COLORS[i.namespace] ?? OTHER_INJECTION_COLORS[other++ % OTHER_INJECTION_COLORS.length]!,
    percent: pct(i.tokens),
    title: `module ${i.module} · ${i.chars.toLocaleString()} chars · gathered ${i.gatheredAt}`,
  }));
  const segments = [
    { key: 'head', label: 'Head (oldest, verbatim)', messages: stats.head.messages, tokens: stats.head.tokens, color: '#64748b' },
    { key: 'l1', label: 'Summaries · L1', messages: stats.summaries.l1.count, tokens: stats.summaries.l1.tokens, color: '#06b6d4' },
    { key: 'l2', label: 'Summaries · L2', messages: stats.summaries.l2.count, tokens: stats.summaries.l2.tokens, color: '#3b82f6' },
    { key: 'l3', label: 'Summaries · L3', messages: stats.summaries.l3.count, tokens: stats.summaries.l3.tokens, color: '#6366f1' },
    { key: 'middleRaw', label: 'Middle (raw, verbatim)', messages: stats.middleRaw.messages, tokens: stats.middleRaw.tokens, color: '#f59e0b' },
    { key: 'tail', label: 'Recent tail (verbatim)', messages: stats.tail.messages, tokens: stats.tail.tokens, color: '#10b981' },
  ].filter((r) => r.tokens > 0 || r.messages > 0).map((r) => ({ ...r, percent: pct(r.tokens) }));
  // The system prompt goes before the conversation: its injections first.
  return {
    rows: [...injectionRows.filter((r) => r.tokens > 0), ...segments],
    totalTokens,
    totalMessages: stats.total.messages,
  };
}
