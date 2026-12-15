import { afterEach, expect, test } from 'bun:test';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { ProviderAdapter, ProviderRequest } from '@animalabs/membrane';
import { LoggingProviderAdapter } from '../src/logging-provider-wrapper.js';

const dirs: string[] = [];
afterEach(() => { for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true }); });

async function logged(raw: unknown): Promise<{ record: Record<string, unknown>; returned: unknown }> {
  const dir = mkdtempSync(join(tmpdir(), 'logging-provider-echo-'));
  dirs.push(dir);
  const path = join(dir, 'llm-calls.jsonl');
  const response = { content: [], stopReason: 'end_turn', raw };
  const inner = { name: 'openai-responses', supportsModel: () => true, complete: async () => response } as unknown as ProviderAdapter;
  const request = { model: 'zz-model', maxTokens: 16, messages: [] } as unknown as ProviderRequest;
  const returned = (await new LoggingProviderAdapter(inner, path).complete(request)).raw;
  return { record: JSON.parse(readFileSync(path, 'utf8')), returned };
}

test('a Responses record keeps the response without the instructions and tools the API sends back', async () => {
  const answer = { id: 'resp_1', status: 'completed', output: [{ type: 'message' }], usage: { input_tokens: 7, output_tokens: 3 } };
  const raw = { ...answer, instructions: 'zz-instructions', tools: [{ type: 'function', name: 'zz-tool' }] };
  const { record, returned } = await logged(raw);
  expect(record.rawResponse).toEqual(answer);
  expect(returned).toBe(raw);
  expect(Object.keys(raw)).toContain('tools');
});

test('a raw response with nothing to leave out is recorded as it came', async () => {
  const raw = { choices: [{ finish_reason: 'stop' }], usage: { prompt_tokens: 7 } };
  expect((await logged(raw)).record.rawResponse).toEqual(raw);
  expect((await logged(undefined)).record.rawResponse).toBeNull();
});
