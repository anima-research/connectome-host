import { expect, test } from 'bun:test';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { ProviderAdapter, ProviderRequest } from '@animalabs/membrane';
import { LoggingProviderAdapter } from '../src/logging-provider-wrapper.js';

test('a Responses record keeps the response without the instructions and tools the API sends back', async () => {
  const answer = { id: 'resp_1', status: 'completed', output: [{ type: 'message' }], usage: { input_tokens: 7, output_tokens: 3 } };
  const raw = { ...answer, instructions: 'zz-instructions', tools: [{ type: 'function', name: 'zz-tool' }] };
  const inner = { name: 'openai-responses', complete: async () => ({ content: [], stopReason: 'end_turn', raw }) } as unknown as ProviderAdapter;
  const request = { model: 'zz-model', maxTokens: 16, messages: [] } as unknown as ProviderRequest;
  const dir = mkdtempSync(join(tmpdir(), 'logging-provider-echo-'));
  try {
    const path = join(dir, 'llm-calls.jsonl');
    const returned = await new LoggingProviderAdapter(inner, path).complete(request);
    expect(JSON.parse(readFileSync(path, 'utf8')).rawResponse).toEqual(answer);
    expect(returned.raw).toBe(raw);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
