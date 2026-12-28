export interface HistoryInfo {
  startIndex: number;
  totalCount: number;
}

/** A record's newest rows, `next`, under the older ones that the page shows of
 *  it. Those stay only where `next` reaches them: with rows missing between,
 *  the two would read as if nothing were. `shown` is null for another record. */
export function joinNewest<T extends { storeId?: string; index?: number }>(
  rows: readonly T[],
  shown: HistoryInfo | null,
  next: T[],
  history: HistoryInfo,
): { rows: T[]; history: HistoryInfo; joined: boolean } {
  const joined = shown !== null && history.startIndex <= shown.totalCount;
  if (!joined) return { rows: next, history: { ...history }, joined };
  const older = rows.filter((m) => m.storeId !== undefined && m.index !== undefined && m.index < history.startIndex);
  return {
    rows: [...older, ...next],
    history: { startIndex: Math.min(shown.startIndex, history.startIndex), totalCount: history.totalCount },
    joined,
  };
}
