import { afterEach, expect, test } from 'bun:test';
import { createHash } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync, statSync, truncateSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { ProviderRequest } from '@animalabs/membrane';
import { LoggingAnthropicAdapter } from '../src/logging-adapter.js';
import { appendRecord, CALL_LOG_MAX_BYTES } from '../src/logging-record.js';
import { requestReader } from '../src/logging-request-parts.js';

const dirs: string[] = [];
afterEach(() => { for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true }); });
function logPath(): string {
  const dir = mkdtempSync(join(tmpdir(), 'llm-request-parts-'));
  dirs.push(dir);
  return join(dir, 'llm-calls.test.jsonl');
}
const lines = (path: string): string[] => readFileSync(path, 'utf8').split('\n').filter(Boolean);
const requests = (path: string): unknown[] => lines(path).map(requestReader()).map((record) => record.rawRequest);
const head = { type: 'call', kind: 'stream', timestamp: '2026-12-15T00:00:00.000Z', durationMs: 1 };
const message = (n: number, bytes = 40) => ({ role: n % 2 ? 'assistant' : 'user', content: `${n} ${'x'.repeat(bytes)}` });
const tools = [{ name: 'zz-tool', description: 'd'.repeat(2_000) }];

test('a request reads back as it was sent, and what repeats is written once', () => {
  const path = logPath();
  const sent = [
    { model: 'zz-model', max_tokens: 9, system: 's'.repeat(2_000), tools, messages: [message(0), message(1), message(2)] },
    // The next turn; then a fold of the oldest two; then another agent's call.
    { model: 'zz-model', max_tokens: 9, system: 's'.repeat(2_000), tools, messages: [message(0), message(1), message(2), message(3)] },
    { model: 'zz-model', max_tokens: 9, system: 's'.repeat(2_000), tools, messages: [message(99), message(2), message(3)] },
    { model: 'zz-other', max_tokens: 9, system: 'short', messages: [message(1), message(1), message(0)] },
  ];
  for (const request of sent) appendRecord(path, head, request);
  expect(requests(path)).toEqual(sent);
  expect(lines(path).map((line) => JSON.parse(line).parts.length)).toEqual([5, 1, 1, 0]);
});

test('a record that keeps its raw request whole lists no parts', () => {
  const path = logPath();
  const request = { model: 'zz-model', messages: [message(0)] };
  appendRecord(path, { ...head, rawRequest: request }, request);
  expect(JSON.parse(lines(path)[0]!)).toEqual({ ...head, rawRequest: request });
});

test('a log that rolls over starts again with the whole request', () => {
  const path = logPath();
  const request = { model: 'zz-model', messages: [message(0), message(1)] };
  appendRecord(path, head, request);
  truncateSync(path, CALL_LOG_MAX_BYTES);
  appendRecord(path, head, request);
  expect(statSync(path).size).toBeLessThan(1_000);
  expect(statSync(path).mode & 0o777).toBe(0o600);
  expect(requests(path)).toEqual([request]);
});

test('after a record that could not be written, or was cut, the next one holds its whole request', () => {
  const path = logPath();
  const request = { model: 'zz-model', messages: [message(0), message(1)] };
  appendRecord(path, head, request);
  expect(() => appendRecord(join(path, 'not-a-directory'), head, request)).toThrow();
  const cut = appendRecord(path, head, { model: 'zz-model', messages: [message(2, 17 * 1024 * 1024)] });
  expect(cut.kept).toBe('without-raw-bodies');
  appendRecord(path, head, { model: 'zz-model', messages: [message(1), message(2)] });
  expect(requests(path)).toEqual([request, undefined, { model: 'zz-model', messages: [message(1), message(2)] }]);
});

test('base64 media is recorded by its size and hash, and other data as it is', () => {
  const path = logPath();
  const bytes = Buffer.alloc(3_000, 7);
  const media = { sha256: createHash('sha256').update(bytes).digest('hex'), bytes: 3_000 };
  const data = bytes.toString('base64');
  const block = (value: unknown, url: unknown) => ({ role: 'user', content: [
    { type: 'image', source: { type: 'base64', media_type: 'image/png', data: value } },
    { type: 'image_url', image_url: { url } },
    { type: 'redacted_thinking', data },
  ] });
  appendRecord(path, head, { messages: [block(data, `data:image/png;base64,${data}`)] });
  expect(requests(path)).toEqual([{ messages: [block(media, media)] }]);
});

test('a request that can\'t be serialized costs the record only its request', () => {
  const path = logPath();
  const cycle: Record<string, unknown> = {};
  cycle.self = cycle;
  appendRecord(path, head, { messages: [cycle] });
  expect(JSON.parse(lines(path)[0]!)).toEqual(head);
});

test('an answered Anthropic call\'s record holds the request that went out', async () => {
  const path = logPath();
  const wire: unknown[] = [];
  const server = Bun.serve({
    hostname: '127.0.0.1', port: 0,
    async fetch(request) {
      wire.push(await request.json());
      return Response.json({ id: 'msg_1', type: 'message', role: 'assistant', model: 'claude-opus-4-6', content: [{ type: 'text', text: 'ok' }],
        stop_reason: 'end_turn', stop_sequence: null, usage: { input_tokens: 3, output_tokens: 1 } });
    },
  });
  try {
    const adapter = new LoggingAnthropicAdapter({ apiKey: 'test', baseURL: server.url.href, cacheKeepalive: { enabled: false } }, path);
    const request = (count: number) => ({
      model: 'claude-opus-4-6', maxTokens: 64, system: 'zz-system',
      messages: Array.from({ length: count }, (_, n) => ({ role: n % 2 ? 'assistant' : 'user', content: [{ type: 'text', text: `zz ${n}` }] })),
    }) as unknown as ProviderRequest;
    await adapter.complete(request(1));
    await adapter.complete(request(3));
  } finally {
    server.stop(true);
  }
  expect(wire).toHaveLength(2);
  expect(requests(path)).toEqual(wire);
});
