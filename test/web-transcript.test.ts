import { describe, expect, test } from 'bun:test';
import { joinNewest } from '../web/src/transcript.js';

const rows = (from: number, to: number) =>
  Array.from({ length: to - from }, (_, i) => ({ storeId: `r${from + i}`, index: from + i }));
const ids = (list: Array<{ storeId?: string }>) => list.map((m) => m.storeId);

describe('the rows a page keeps above the newest ones it is sent', () => {
  test('all it has, where the new ones reach them, and none of what only the page made', () => {
    const shown = [...rows(2, 6), { text: 'a command' }];
    const next = joinNewest(shown, { startIndex: 2, totalCount: 6 }, rows(5, 8), { startIndex: 5, totalCount: 8 });
    expect(ids(next.rows)).toEqual(['r2', 'r3', 'r4', 'r5', 'r6', 'r7']);
    expect(next).toMatchObject({ history: { startIndex: 2, totalCount: 8 }, joined: true });
    expect(joinNewest(shown, { startIndex: 2, totalCount: 6 }, rows(6, 8), { startIndex: 6, totalCount: 8 }).joined).toBe(true);
  });

  test('none over a gap, so that older ones load from the new start', () => {
    const next = joinNewest(rows(2, 6), { startIndex: 2, totalCount: 6 }, rows(7, 9), { startIndex: 7, totalCount: 9 });
    expect(ids(next.rows)).toEqual(['r7', 'r8']);
    expect(next).toMatchObject({ history: { startIndex: 7, totalCount: 9 }, joined: false });
  });

  test('none of another record', () => {
    const next = joinNewest(rows(0, 6), null, rows(3, 5), { startIndex: 3, totalCount: 5 });
    expect(ids(next.rows)).toEqual(['r3', 'r4']);
    expect(next.history.startIndex).toBe(3);
  });
});
