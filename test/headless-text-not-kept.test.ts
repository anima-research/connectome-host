import { test, expect } from 'bun:test';
import { textNotKept, StoreOutage } from '../src/headless-text-not-kept.js';

// The completion a headless host relayed for a text sent while its disk was full (#831), trimmed.
const notKept = {
  type: 'process:completed',
  processEvent: { type: 'external-message', source: 'headless', content: 'msg full-disk', metadata: { corrId: 'c-7' } },
  responses: [
    { moduleName: 'tui', response: { addMessages: [{ participant: 'user', content: [{ type: 'text', text: 'msg full-disk' }] }], requestInference: true },
      threw: { at: 'adding message 1 of 1', error: 'IO error: No space left on device (os error 28)' } },
    { moduleName: 'time', response: {} },
  ],
};

test('a completion whose message-adding response threw at the store is the text not kept, with its corrId', () => {
  expect(textNotKept(notKept)).toEqual({ content: 'msg full-disk', corrId: 'c-7', at: 'adding message 1 of 1', error: 'IO error: No space left on device (os error 28)' });
  const noCorr = { ...notKept, processEvent: { ...notKept.processEvent, metadata: {} } };
  expect(textNotKept(noCorr)).toEqual({ content: 'msg full-disk', at: 'adding message 1 of 1', error: 'IO error: No space left on device (os error 28)' });
});

test("a completion that kept the message isn't: every response applied, a throw after the add, another event's completion, another event", () => {
  expect(textNotKept({ ...notKept, responses: [{ moduleName: 'tui', response: {} }] })).toBeNull();
  expect(textNotKept({ ...notKept, responses: [{ moduleName: 'tui', response: {}, threw: { at: 'module state update', error: 'x' } }] })).toBeNull();
  expect(textNotKept({ ...notKept, processEvent: { type: 'inference-request' } })).toBeNull();
  expect(textNotKept({ type: 'inference:completed' })).toBeNull();
  expect(textNotKept(null)).toBeNull();
});

test('the operator hears of an outage once, and once more when the store takes writes again, with the count lost between', () => {
  const lines: string[] = [];
  let tick = 0;
  const outage = new StoreOutage((line) => lines.push(line), () => new Date(Date.UTC(2026, 11, 17, 16, 13, tick++)));
  outage.kept();
  expect(lines).toEqual([]);
  outage.failed('IO error: No space left on device (os error 28)');
  outage.failed('IO error: No space left on device (os error 28)');
  outage.failed('IO error: No space left on device (os error 28)');
  expect(lines).toEqual(['[host] the store refused a message (IO error: No space left on device (os error 28)); it and every message until the store takes writes again are not kept']);
  outage.kept();
  outage.kept();
  expect(lines[1]).toBe('[host] the store takes writes again; 3 messages since 2026-12-17T16:13:00.000Z were not kept');
  expect(lines).toHaveLength(2);
  outage.failed('EIO');
  outage.kept();
  expect(lines[3]).toBe('[host] the store takes writes again; 1 message since 2026-12-17T16:13:01.000Z was not kept');
});
