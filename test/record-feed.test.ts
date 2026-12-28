import { expect, test } from 'bun:test';
import { recordFeed } from '../src/web/record-feed.js';
import { formatWireEvent } from '../src/tui.js';
import { formatStreamEvent } from '../src/web/stream-lines.js';

test('a row edited or removed in place is told as a change, changes close together once, and the next row is told as itself', async () => {
  let store: (event: object) => void = () => {};
  const agent = {
    name: 'scribe',
    getContextManager: () => ({
      currentBranch: () => ({ id: 'b1' }),
      getMessageCount: () => 4,
      onMessage: (listener: typeof store) => { store = listener; return () => {}; },
    }),
  };
  const told: Array<Record<string, any>> = [];
  const framework = { getAllAgents: () => [agent], onTrace: () => () => {} };
  recordFeed({ framework, frameworkSessionId: 's1' } as never, (event) => told.push(event), () => {}).follow();

  store({ type: 'remove', messageId: 'm3' });
  store({ type: 'edit', messageId: 'm2' });
  store({ type: 'add', message: { id: 'm4', participant: 'user', content: [{ type: 'text', text: 'merged' }] } });
  await Bun.sleep(200);
  expect(told).toEqual([
    { type: 'record:appended', sessionId: 's1', branchId: 'b1', entry: expect.objectContaining({ id: 'm4', index: 3, text: 'merged' }) },
    { type: 'record:changed', sessionId: 's1', branchId: 'b1' },
  ]);
});

test("a child's record events write no line in the terminal's fleet peek nor in the page's stream panel", () => {
  for (const type of ['record:appended', 'record:changed']) {
    expect(formatWireEvent({ type } as never)).toBeNull();
    expect(formatStreamEvent({ type })).toBeNull();
  }
});
