import { describe, test, expect } from 'bun:test';
import { LoggingAnthropicAdapter, claudeVersion, modelKnownToAcceptEffort, modelAcceptsEffort, effortModelKey } from '../src/logging-adapter.js';
import { cacheLineageKey, Membrane, NativeFormatter } from '@animalabs/membrane';
import type { ProviderCallRecord } from '../src/call-ledger.js';
import type { ProviderRequest, ProviderResponse } from '@animalabs/membrane';
import type { ModuleContext } from '@animalabs/agent-framework';
import { SettingsModule } from '../src/modules/settings-module.js';
import { validateRecipe } from '../src/recipe.js';
import { buildFrameworkAgentConfig } from '../src/framework-agent-config.js';
import { mkdtempSync, writeFileSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

// membrane's Anthropic adapter merges `request.extra` into the API params,
// which is how the reasoning setting's `thinking` reaches the API.

const baseRequest: ProviderRequest = {
  messages: [],
  model: 'claude-opus-4-6',
  maxTokens: 1024,
};

const enabled = () => ({ enabled: true, budgetTokens: 0 });
const disabled = () => ({ enabled: false, budgetTokens: 0 });

describe('LoggingAnthropicAdapter.withReasoning', () => {
  test('injects adaptive thinking into request.extra when reasoning enabled', () => {
    const adapter = new LoggingAnthropicAdapter({ apiKey: 'test' }, '/dev/null', enabled);
    const out = (adapter as unknown as { withReasoning(r: ProviderRequest): ProviderRequest })
      .withReasoning(baseRequest);
    expect((out.extra as Record<string, { type?: string }> | undefined)?.thinking?.type).toBe('adaptive');
    expect((baseRequest as { extra?: unknown }).extra).toBeUndefined();
  });

  test('preserves pre-existing extra keys', () => {
    const adapter = new LoggingAnthropicAdapter({ apiKey: 'test' }, '/dev/null', enabled);
    const req = { ...baseRequest, extra: { normalizedMessages: 'keep-me' } } as ProviderRequest;
    const out = (adapter as unknown as { withReasoning(r: ProviderRequest): ProviderRequest })
      .withReasoning(req);
    const extra = out.extra as Record<string, unknown>;
    expect(extra.normalizedMessages).toBe('keep-me');
    expect((extra.thinking as { type?: string }).type).toBe('adaptive');
  });

  test('adds nothing when reasoning is disabled', () => {
    const adapter = new LoggingAnthropicAdapter({ apiKey: 'test' }, '/dev/null', disabled);
    const given = structuredClone(baseRequest);
    const out = (adapter as unknown as { withReasoning(r: ProviderRequest): ProviderRequest })
      .withReasoning(baseRequest);
    expect(out).toEqual(given);
  });

  test('adds nothing when no reasoning getter is wired', () => {
    const adapter = new LoggingAnthropicAdapter({ apiKey: 'test' }, '/dev/null');
    const given = structuredClone(baseRequest);
    const out = (adapter as unknown as { withReasoning(r: ProviderRequest): ProviderRequest })
      .withReasoning(baseRequest);
    expect(out).toEqual(given);
  });

  test.each([
    'claude-haiku-4-5-20251001', 'claude-haiku-4-5', 'claude-sonnet-4-5', 'claude-opus-4-5',
    'claude-opus-4-1', 'anthropic.claude-haiku-4-5', 'claude-opus-4-5@20251101',
    'claude-haiku-5-50', 'claude-haiku-5-6', 'claude-haiku-5-5-1',
  ])('no thinking for %s (rejects adaptive)', (model) => {
    const adapter = new LoggingAnthropicAdapter({ apiKey: 'test' }, '/dev/null', enabled);
    const req = { ...baseRequest, model };
    const out = (adapter as unknown as { withReasoning(r: ProviderRequest): ProviderRequest })
      .withReasoning(req);
    expect(out).toBe(req);
  });

  test.each([
    'claude-opus-4-6', 'claude-sonnet-4-6', 'claude-opus-4-7', 'claude-opus-4-8', 'claude-opus-5',
    'claude-opus-5-5', 'claude-sonnet-5', 'claude-sonnet-5-5', 'claude-fable-5', 'claude-fable-5-1', 'claude-fable-5-2',
    'claude-mythos-5-1', 'claude-mythos-5-2', 'anthropic.claude-opus-5-5', 'claude-haiku-5-5', 'claude-haiku-5-5-20260301',
  ])('adaptive thinking for %s', (model) => {
    const adapter = new LoggingAnthropicAdapter({ apiKey: 'test' }, '/dev/null', enabled);
    const out = (adapter as unknown as { withReasoning(r: ProviderRequest): ProviderRequest })
      .withReasoning({ ...baseRequest, model });
    expect((out.extra as Record<string, { type?: string }> | undefined)?.thinking?.type).toBe('adaptive');
  });
});

describe('LoggingAnthropicAdapter.withEffort', () => {
  type WithEffort = { withEffort(r: ProviderRequest): ProviderRequest };
  const fable: ProviderRequest = { ...baseRequest, model: 'claude-fable-5-1' };
  const withEffort = (effort: string | undefined, req: ProviderRequest = fable) => {
    const getter = () => ({ enabled: false, budgetTokens: 0, effort }) as ReturnType<
      NonNullable<ConstructorParameters<typeof LoggingAnthropicAdapter>[2]>
    >;
    const adapter = new LoggingAnthropicAdapter({ apiKey: 'test' }, '/dev/null', getter);
    return (adapter as unknown as WithEffort).withEffort(req);
  };

  test('sends output_config.effort even with reasoning_enabled false', () => {
    const out = withEffort('low');
    expect((out.extra as { output_config?: unknown }).output_config).toEqual({ effort: 'low' });
    expect((fable as { extra?: unknown }).extra).toBeUndefined();
  });

  test("adds no effort for 'default' or for unset", () => {
    const given = structuredClone(fable);
    expect(withEffort('default')).toEqual(given);
    expect(withEffort(undefined)).toEqual(given);
  });

  test('merges into an existing output_config instead of replacing it', () => {
    const req = { ...fable, extra: { output_config: { format: { type: 'json_schema' } }, keep: 1 } } as ProviderRequest;
    const extra = withEffort('max', req).extra as Record<string, unknown>;
    expect(extra.output_config).toEqual({ format: { type: 'json_schema' }, effort: 'max' });
    expect(extra.keep).toBe(1);
  });

  test('drops levels the model is known to reject rather than bricking its turns, by generation, not by a row per model', () => {
    expect(withEffort('high', { ...baseRequest, model: 'claude-haiku-4-5' }).extra).toBeUndefined();
    expect(withEffort('low', { ...baseRequest, model: 'claude-haiku-4-5-20251001' }).extra).toBeUndefined();
    expect(withEffort('low', { ...baseRequest, model: 'claude-sonnet-4-5-20250929' }).extra).toBeUndefined();
    expect(withEffort('low', { ...baseRequest, model: 'claude-sonnet-4-20250514' }).extra).toBeUndefined();
    expect(withEffort('low', { ...baseRequest, model: 'claude-opus-4-1-20250805' }).extra).toBeUndefined();
    expect(withEffort('low', { ...baseRequest, model: 'claude-3-5-sonnet-20241022' }).extra).toBeUndefined();
    expect(withEffort('xhigh', { ...baseRequest, model: 'claude-opus-4-6' }).extra).toBeUndefined();
    expect(withEffort('xhigh', { ...baseRequest, model: 'claude-sonnet-4-6' }).extra).toBeUndefined();
    expect(withEffort('max', { ...baseRequest, model: 'claude-opus-4-5' }).extra).toBeUndefined();
    expect(withEffort('xhigh', { ...baseRequest, model: 'claude-opus-4-5-20251101' }).extra).toBeUndefined();
    expect(withEffort('high', { ...baseRequest, model: 'claude-opus-4-5-20251101' }).extra).toBeDefined();
    expect(withEffort('max', { ...baseRequest, model: 'claude-opus-4-6' }).extra).toBeDefined();
    expect(withEffort('xhigh', { ...baseRequest, model: 'claude-opus-4-7' }).extra).toBeDefined();
    expect(withEffort('xhigh', { ...baseRequest, model: 'claude-opus-4-8' }).extra).toBeDefined();
    expect(withEffort('xhigh', { ...baseRequest, model: 'claude-opus-5-5' }).extra).toBeDefined();
    // Haiku 5.5 takes all five (Anthropic's effort page), and needed no row to.
    for (const level of ['low', 'medium', 'high', 'xhigh', 'max']) {
      expect(withEffort(level, { ...baseRequest, model: 'claude-haiku-5-5' }).extra).toEqual({ output_config: { effort: level } });
    }
    expect(withEffort('max', { ...baseRequest, model: 'us.anthropic.claude-haiku-5-5-v1:0' }).extra).toBeDefined();
    expect(withEffort('low', { ...baseRequest, model: 'us.anthropic.claude-haiku-4-5-20251001-v1:0' }).extra).toBeUndefined();
  });

  test('claudeVersion reads the version off the id as a pair, in any of the spellings the host meets', () => {
    const cases: Array<[string, [number, number] | undefined]> = [
      ['claude-haiku-4-5-20251001', [4, 5]], ['claude-sonnet-4-5-20250929', [4, 5]], ['claude-opus-4-5-20251101', [4, 5]],
      ['claude-opus-4-20250514', [4, 0]], ['claude-sonnet-4-20250514', [4, 0]], ['claude-opus-4-1-20250805', [4, 1]],
      ['claude-3-5-sonnet-20241022', [3, 5]], ['claude-3-haiku-20240307', [3, 0]], ['claude-v2', [2, 0]], ['claude-instant-1.2', [2, 0]],
      ['claude-opus-4-6', [4, 6]], ['claude-sonnet-4-6', [4, 6]], ['claude-opus-4-7', [4, 7]], ['claude-opus-4-8', [4, 8]],
      ['claude-sonnet-5', [5, 0]], ['claude-haiku-5-5', [5, 5]], ['claude-opus-5-5', [5, 5]], ['claude-opus-4-10', [4, 10]],
      ['Claude-Opus-5-5', [5, 5]], ['anthropic/claude-opus-4.7', [4, 7]], ['us.anthropic.claude-haiku-4-5-20251001-v1:0', [4, 5]],
      ['claude-opus-5-5[1m]', [5, 5]],
      // Fable and Mythos place as generation 5, Mythos Preview as [5, 0]; a family the rule has never heard of doesn't (R2-3).
      ['claude-fable-5-1', [5, 1]], ['claude-mythos-5-2', [5, 2]], ['claude-mythos-preview', [5, 0]], ['claude-newfamily-6', undefined],
      ['gpt-5.6-sol', undefined], ['', undefined],
    ];
    for (const [model, version] of cases) expect([model, claudeVersion(model)]).toEqual([model, version]);
  });

  test('a Claude id the rule cannot place gets the effort (stream() recovers from a refusal); a non-Claude id does not', () => {
    // New family names, mixed case, a dotted version, a two-digit minor: all sent (R1-1).
    for (const model of ['claude-newfamily-6', 'claude-fable-5-1', 'claude-mythos-5-2', 'Claude-Opus-5-5', 'anthropic/claude-opus-4.7', 'claude-opus-4-10', 'claude-opus-5-5[1m]']) {
      expect([model, withEffort('xhigh', { ...baseRequest, model }).extra]).toEqual([model, { output_config: { effort: 'xhigh' } }]);
    }
    // The refusals hold in every spelling.
    expect(withEffort('low', { ...baseRequest, model: 'Claude-Haiku-4-5' }).extra).toBeUndefined();
    expect(withEffort('xhigh', { ...baseRequest, model: 'anthropic/claude-opus-4.6' }).extra).toBeUndefined();
    // A third-party model behind the Anthropic route: its 400 may never name the effort, so fail closed, as on main.
    expect(withEffort('low', { ...baseRequest, model: 'gpt-5.6-sol' }).extra).toBeUndefined();
    expect(withEffort('low', { ...baseRequest, model: 'llama-4' }).extra).toBeUndefined();
    // Off stream(), where nothing recovers, only a model the rule places and accepts counts as known.
    expect(modelKnownToAcceptEffort('claude-haiku-5-5', 'max')).toBe(true);
    expect(modelKnownToAcceptEffort('claude-opus-4-6', 'max')).toBe(true);
    expect(modelKnownToAcceptEffort('claude-opus-4-6', 'xhigh')).toBe(false);
    expect(modelKnownToAcceptEffort('claude-newfamily-6', 'low')).toBe(false);
    expect(modelAcceptsEffort('claude-newfamily-6', 'low')).toBe(true);
    expect(modelKnownToAcceptEffort('claude-haiku-4-5', 'low')).toBe(false);
    // One key per model across its spellings.
    for (const spelling of ['Claude-Opus-4-7', 'anthropic/claude-opus-4.7', 'claude-opus-4-7-20260301', 'claude-opus-4-7@20260301', 'us.anthropic.claude-opus-4-7-20260301-v1:0', 'claude-opus-4-7[1m]']) {
      expect([spelling, effortModelKey(spelling)]).toEqual([spelling, 'claude-opus-4-7']);
    }
  });

  test('never sends a level outside the known set, whatever the model', () => {
    const given = structuredClone(fable);
    expect(withEffort('minimal')).toEqual(given);
    expect(withEffort('minimal', { ...baseRequest, model: 'claude-opus-4-6' }).extra).toBeUndefined();
  });
});

describe('LoggingAnthropicAdapter.withProgressNotes', () => {
  type WithProgressNotes = { withProgressNotes(r: ProviderRequest): ProviderRequest };
  const adapter = new LoggingAnthropicAdapter({ apiKey: 'test' }, '/dev/null');
  const notes = (req: ProviderRequest) => (adapter as unknown as WithProgressNotes).withProgressNotes(req);
  const thinkingOf = (req: ProviderRequest) => (req.extra as { thinking?: unknown } | undefined)?.thinking;
  const opus55: ProviderRequest = { ...baseRequest, model: 'claude-opus-5-5' };

  test.each([
    'claude-fable-5', 'claude-fable-5-1', 'claude-fable-5-2', 'claude-mythos-5-1', 'claude-mythos-5-2', 'claude-opus-5-5', 'claude-sonnet-5-5',
    'anthropic.claude-opus-5-5', 'anthropic/claude-sonnet-5-5', 'claude-opus-5-5[1m]',
    'claude-opus-5-5-20260301', 'claude-sonnet-5-5-20260101', 'claude-fable-5-1-20261001', 'claude-fable-5-2-20261109', 'claude-opus-5-5@20260301',
  ])('sends adaptive thinking with display updates to %s when no config would be sent', (model) => {
    const req = { ...baseRequest, model };
    expect(thinkingOf(notes(req))).toEqual({ type: 'adaptive', display: 'updates' });
    expect((req as { extra?: unknown }).extra).toBeUndefined();
  });

  test.each([
    'claude-opus-4-8', 'claude-opus-5', 'claude-sonnet-5', 'claude-haiku-5-5', 'claude-haiku-4-5',
    'claude-mythos-5', 'claude-fable-5-3', 'claude-mythos-5-3', 'claude-opus-5-6', 'claude-opus-5-50',
    'claude-fable-5-10', 'claude-fable-5-1-1', 'claude-fable-5-2-1', 'claude-mythos-5-12', 'claude-mythos-5-22',
  ])('leaves %s untouched (same reference)', (model) => {
    const req = { ...baseRequest, model };
    expect(notes(req)).toBe(req);
  });

  test("turns an explicit 'omitted', in extra or top-level, into 'updates', keeping the config's other fields", () => {
    const viaExtra = { ...opus55, extra: { keep: 1, thinking: { type: 'adaptive', display: 'omitted' } } } as ProviderRequest;
    const out = notes(viaExtra);
    expect(thinkingOf(out)).toEqual({ type: 'adaptive', display: 'updates' });
    expect((out.extra as Record<string, unknown>).keep).toBe(1);
    const binding = { prefix_mismatch_behavior: 'drop_block' };
    const topLevel = { ...opus55, thinking: { type: 'adaptive', display: 'omitted', block_binding: binding } } as ProviderRequest;
    expect(thinkingOf(notes(topLevel))).toEqual({ type: 'adaptive', display: 'updates', block_binding: binding });
    const noDisplay = { ...opus55, thinking: { type: 'adaptive', block_binding: binding } } as ProviderRequest;
    expect(thinkingOf(notes(noDisplay))).toEqual({ type: 'adaptive', block_binding: binding, display: 'updates' });
  });

  test('extra.thinking wins over request.thinking, as in the adapter', () => {
    const req = {
      ...opus55,
      thinking: { type: 'adaptive', display: 'summarized' },
      extra: { thinking: { type: 'adaptive', display: 'omitted' } },
    } as ProviderRequest;
    expect(thinkingOf(notes(req))).toEqual({ type: 'adaptive', display: 'updates' });
  });

  test("leaves 'summarized' and 'updates' alone: both return the notes", () => {
    for (const display of ['summarized', 'updates']) {
      const req = { ...opus55, extra: { thinking: { type: 'adaptive', display } } } as ProviderRequest;
      expect(notes(req)).toBe(req);
    }
  });

  test("leaves a config of another type alone ('disabled', 'between_tools')", () => {
    for (const type of ['disabled', 'between_tools']) {
      const req = { ...baseRequest, model: 'claude-sonnet-5-5', extra: { thinking: { type } } } as ProviderRequest;
      expect(notes(req)).toBe(req);
    }
  });

  const wireAdapter = (reasoning: () => { enabled: boolean; budgetTokens: number; display?: 'summarized' | 'omitted' }) => {
    const bodies: Array<Record<string, unknown>> = [];
    const headers: Array<Record<string, string> | undefined> = [];
    const live = new LoggingAnthropicAdapter({ apiKey: 'test', cacheKeepalive: { enabled: false } }, '/dev/null', reasoning);
    (live as unknown as { client: unknown }).client = {
      withOptions() { return this; },
      messages: {
        stream: async (body: Record<string, unknown>, opts?: { headers?: Record<string, string> }) => {
          bodies.push(body);
          headers.push(opts?.headers);
          return {
            controller: { abort() {} },
            async *[Symbol.asyncIterator]() {
              yield { type: 'message_start', message: { model: body.model, usage: { input_tokens: 1 } } };
              yield { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } };
              yield { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'ok' } };
              yield { type: 'content_block_stop', index: 0 };
              yield { type: 'message_delta', delta: { stop_reason: 'end_turn' }, usage: { output_tokens: 1 } };
            },
          };
        },
      },
    };
    const send = (model: string) => live.stream(
      { ...baseRequest, model, messages: [{ role: 'user', content: [{ type: 'text', text: 'hi' }] }] } as ProviderRequest,
      { onChunk: () => {} },
    );
    const betas = (i: number) => (headers[i]?.['anthropic-beta'] ?? '').split(',').filter(Boolean);
    return { bodies, betas, send, live };
  };

  test('with reasoning off, the wire request still asks for updates, with the beta that needs (stream lane, through the real adapter)', async () => {
    const wire = wireAdapter(disabled);
    await wire.send('claude-opus-5-5');
    await wire.send('claude-fable-5-1');
    await wire.send('claude-opus-4-8');
    await wire.send('claude-fable-5');
    expect(wire.bodies).toHaveLength(4);
    for (const i of [0, 1, 3]) {
      // membrane >= 0.7.0 adds the beta 'updates' needs; without it the API refuses the value.
      expect(wire.betas(i)).toContain('thinking-display-updates-2026-08-18');
    }
    for (const i of [0, 1]) {
      expect(wire.bodies[i]?.thinking).toEqual({ type: 'adaptive', display: 'updates', block_binding: { prefix_mismatch_behavior: 'drop_block' } });
      expect(wire.betas(i)).toContain('thinking-binding-controls-2026-08-01');
    }
    expect(wire.bodies[3]?.thinking).toEqual({ type: 'adaptive', display: 'updates' });
    expect(wire.betas(3)).not.toContain('thinking-binding-controls-2026-08-01');
    expect(wire.bodies[2]?.thinking).toBeUndefined();
    expect(wire.betas(2)).not.toContain('thinking-display-updates-2026-08-18');
    expect(wire.betas(2)).not.toContain('thinking-binding-controls-2026-08-01');
  });

  test("with reasoning on, stream() applies the reasoning setting before the progress-note step", async () => {
    const wire = wireAdapter(() => ({ enabled: true, budgetTokens: 0, display: 'omitted' as const }));
    await wire.send('claude-opus-5-5');
    await wire.send('claude-opus-4-8');
    expect(wire.bodies).toHaveLength(2);
    expect(wire.bodies[0]?.thinking).toEqual({ type: 'adaptive', display: 'updates', block_binding: { prefix_mismatch_behavior: 'drop_block' } });
    expect(wire.betas(0)).toContain('thinking-display-updates-2026-08-18');
    expect(wire.bodies[1]?.thinking).toEqual({ type: 'adaptive', display: 'omitted' });
    const summarized = wireAdapter(() => ({ enabled: true, budgetTokens: 0, display: 'summarized' as const }));
    await summarized.send('claude-opus-5-5');
    await summarized.send('claude-fable-5-1');
    expect(summarized.bodies).toHaveLength(2);
    for (const i of [0, 1]) {
      // Membrane applies extra.thinking in place of its own config, control included.
      expect(summarized.bodies[i]?.thinking).toEqual({ type: 'adaptive', display: 'summarized', block_binding: { prefix_mismatch_behavior: 'drop_block' } });
      expect(summarized.betas(i)).not.toContain('thinking-display-updates-2026-08-18');
      expect(summarized.betas(i)).toContain('thinking-binding-controls-2026-08-01');
    }
  });

  test("through membrane, a recipe's 'summarized' goes as 'updates' wherever membrane sends no config for it, as chosen where it sends one, and the reasoning setting decides over it", async () => {
    // membrane sends the Fable and Mythos family a thinking config only for
    // binding controls or 'updates' (buildThinkingParam), and another model one
    // only when the recipe's `enabled` is true.
    const recipeSend = (membrane: Membrane, model: string, enabled = true) => membrane.stream({
      messages: [{ participant: 'user', content: [{ type: 'text', text: 'hi' }] }],
      config: { model, maxTokens: 64, thinking: { enabled, type: 'adaptive', display: 'summarized' } },
    }, { onChunk: () => {} });
    const updates = { type: 'adaptive', display: 'updates' };
    const bound = { prefix_mismatch_behavior: 'drop_block' };
    const off = wireAdapter(disabled);
    const viaOff = new Membrane(off.live, { formatter: new NativeFormatter() });
    for (const model of ['claude-fable-5', 'claude-fable-5-1', 'claude-mythos-5-1']) await recipeSend(viaOff, model);
    await recipeSend(viaOff, 'claude-opus-5-5', false);
    await recipeSend(viaOff, 'claude-opus-5-5');
    await recipeSend(viaOff, 'claude-mythos-5');
    expect(off.bodies).toHaveLength(6);
    for (const i of [0, 1, 2, 3]) {
      expect(off.bodies[i]?.thinking).toEqual(i === 1 || i === 3 ? { ...updates, block_binding: bound } : updates);
      expect(off.betas(i)).toContain('thinking-display-updates-2026-08-18');
    }
    expect(off.bodies[4]?.thinking).toEqual({ type: 'adaptive', display: 'summarized', block_binding: bound });
    expect(off.betas(4)).not.toContain('thinking-display-updates-2026-08-18');
    expect(off.bodies[5]?.thinking).toBeUndefined();
    const on = wireAdapter(() => ({ enabled: true, budgetTokens: 0, display: 'omitted' as const }));
    await recipeSend(new Membrane(on.live, { formatter: new NativeFormatter() }), 'claude-opus-4-8');
    expect(on.bodies).toHaveLength(1);
    expect(on.bodies[0]?.thinking).toEqual({ type: 'adaptive', display: 'omitted' });
  });

  test('complete() gets no progress-note step, and the reasoning setting still applies there', async () => {
    const oneShot = (reasoning: () => { enabled: boolean; budgetTokens: number; display?: 'summarized' | 'omitted' }) => {
      const bodies: Array<Record<string, unknown>> = [];
      const live = new LoggingAnthropicAdapter({ apiKey: 'test', cacheKeepalive: { enabled: false } }, '/dev/null', reasoning);
      (live as unknown as { client: unknown }).client = {
        withOptions() { return this; },
        messages: {
          create: async (body: Record<string, unknown>) => {
            bodies.push(body);
            return { content: [{ type: 'text', text: 'ok' }], stop_reason: 'end_turn', model: 'claude-opus-5-5', usage: { input_tokens: 1, output_tokens: 1 } };
          },
        },
      };
      const send = () => live.complete({ ...opus55, messages: [{ role: 'user', content: [{ type: 'text', text: 'hi' }] }] } as ProviderRequest);
      return { bodies, send };
    };
    const off = oneShot(disabled);
    await off.send();
    expect(off.bodies).toHaveLength(1);
    expect(off.bodies[0]?.thinking).toBeUndefined();
    const on = oneShot(() => ({ enabled: true, budgetTokens: 0, display: 'omitted' as const }));
    await on.send();
    expect(on.bodies).toHaveLength(1);
    expect(on.bodies[0]?.thinking).toEqual({ type: 'adaptive', display: 'omitted' });
  });
});

describe('LoggingAnthropicAdapter initial recipe effort', () => {
  test("a host started from its recipe sends the recipe's effort on its first request, with no settings update", async () => {
    const dir = mkdtempSync(join(tmpdir(), 'chost-initial-effort-'));
    let server: ReturnType<typeof Bun.serve> | undefined;
    let child: ReturnType<typeof Bun.spawn> | undefined;
    try {
      const recipePath = join(dir, 'recipe.json');
      let first: Record<string, unknown> | undefined;
      server = Bun.serve({
        hostname: '127.0.0.1', port: 0,
        async fetch(request) {
          if (new URL(request.url).pathname === '/v1/messages') first ??= await request.json() as Record<string, unknown>;
          return Response.json({ error: { type: 'invalid_request_error', message: 'local request fixture' } }, { status: 400 });
        },
      });
      writeFileSync(recipePath, JSON.stringify({
        name: 'Initial effort startup',
        agent: { model: baseRequest.model, systemPrompt: 'Answer briefly.', thinking: { enabled: false, effort: 'medium' } },
        modules: { subagents: false, lessons: false, retrieval: false, wake: false, workspace: false },
      }));
      const host = Bun.spawn([process.execPath, resolve(import.meta.dir, '../src/index.ts'), recipePath, '--no-tui'], {
        cwd: dir,
        env: { ...process.env, DATA_DIR: join(dir, 'data'), ANTHROPIC_API_KEY: 'sk-ant-effort-test', ANTHROPIC_BASE_URL: server.url.href },
        stdin: new Blob(['hello\n']), stdout: 'ignore', stderr: 'ignore',
      });
      child = host;
      const deadline = Date.now() + 10_000;
      while (first === undefined && host.exitCode === null && Date.now() < deadline) await Bun.sleep(20);
      expect(first).toMatchObject({ output_config: { effort: 'medium' } });
    } finally {
      child?.kill('SIGKILL');
      await child?.exited;
      server?.stop(true);
      rmSync(dir, { recursive: true, force: true });
    }
  }, 15_000);

  test('first stream builds medium effort on the wire without a settings update', async () => {
    const recipe = validateRecipe({
      name: 'initial-effort-test',
      agent: { systemPrompt: 'sys', thinking: { enabled: false, effort: 'medium' } },
    });
    const settings = new SettingsModule(recipe.agent.thinking?.effort);
    await settings.start({ getState: () => undefined } as unknown as ModuleContext);
    const config = buildFrameworkAgentConfig(recipe, 'agent', baseRequest.model, undefined);
    let wire: unknown;
    let requests = 0;
    const server = Bun.serve({
      hostname: '127.0.0.1', port: 0,
      async fetch(request) {
        requests += 1;
        wire = await request.json();
        return Response.json({ error: { type: 'invalid_request_error', message: 'local request fixture' } }, { status: 400 });
      },
    });
    try {
      const adapter = new LoggingAnthropicAdapter(
        { apiKey: 'test', baseURL: server.url.href, cacheKeepalive: { enabled: false } },
        '/dev/null', () => settings.getReasoning(),
      );
      await expect(adapter.stream(baseRequest, {})).rejects.toThrow(/local request fixture/);
      expect(requests).toBe(1);
      expect(wire).toMatchObject({ output_config: { effort: 'medium' }, stream: true });
      expect(config.thinking).toEqual({ enabled: false });
      expect((wire as { thinking?: unknown }).thinking).toBeUndefined();
    } finally {
      server.stop(true);
    }
  });
});

describe('LoggingAnthropicAdapter cache lineage', () => {
  test("a stream call's row and its live ledger record name the wire request's cache lineage", async () => {
    let wire: Record<string, unknown> | undefined;
    const server = Bun.serve({
      hostname: '127.0.0.1', port: 0,
      async fetch(request) {
        wire = await request.json() as Record<string, unknown>;
        return Response.json({ error: { type: 'invalid_request_error', message: 'local request fixture' } }, { status: 400 });
      },
    });
    const dir = mkdtempSync(join(tmpdir(), 'stream-lineage-'));
    const seen: ProviderCallRecord[] = [];
    try {
      const adapter = new LoggingAnthropicAdapter(
        { apiKey: 'test', baseURL: server.url.href, cacheKeepalive: { enabled: false } },
        join(dir, 'llm-calls.test.jsonl'), undefined, (call) => { seen.push(call); },
      );
      const request = { ...baseRequest, system: 'You are a fixture.', tools: [{ name: 'shell', description: 'run a command', inputSchema: { type: 'object', properties: {} } }] } as ProviderRequest;
      await expect(adapter.stream(request, {})).rejects.toThrow(/local request fixture/);
      expect(wire).toMatchObject({ tools: [{ name: 'shell' }] });
      expect(JSON.stringify(wire!.system)).toContain('You are a fixture.');
      const row = JSON.parse(readFileSync(join(dir, 'llm-calls.test.jsonl'), 'utf8').trim());
      expect(row.kind).toBe('stream');
      expect(typeof row.requestSummary.lineage).toBe('string');
      expect(row.requestSummary.lineage).toBe(cacheLineageKey(wire!));
      expect(seen.map((call) => [call.kind, call.lineage])).toEqual([['stream', row.requestSummary.lineage]]);
    } finally {
      server.stop(true);
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('LoggingAnthropicAdapter request logging', () => {
  const adapter = new LoggingAnthropicAdapter({ apiKey: 'test' }, '/dev/null');
  const internals = adapter as unknown as {
    requestSummary(r: ProviderRequest, raw?: unknown): Record<string, unknown>;
    retainedRawRequest(r: ProviderResponse, raw: unknown): unknown;
  };

  test('summarizes requests without retaining message content', () => {
    const request = {
      ...baseRequest,
      messages: [{ role: 'user', content: [{ type: 'text', text: 'large context' }] }],
      tools: [{ name: 'shell', description: 'run a command', inputSchema: {} }],
    } as ProviderRequest;

    expect(internals.requestSummary(request)).toEqual({
      model: 'claude-opus-4-6',
      maxTokens: 1024,
      messages: 1,
      tools: 1,
    });
  });

  test('summarizes provider cache markers without retaining prompt content', () => {
    const raw = {
      messages: [{
        role: 'user',
        content: [{ type: 'text', text: 'do not log me', cache_control: { type: 'ephemeral', ttl: '1h' } }],
      }],
    };
    expect(internals.requestSummary(baseRequest, raw)).toMatchObject({
      cacheBreakpoints: 1,
      cacheTtls: ['1h'],
    });
    expect(JSON.stringify(internals.requestSummary(baseRequest, raw))).not.toContain('do not log me');
  });

  test('of calls that get a response, retains the raw request only for refusals', () => {
    const rawRequest = { messages: ['forensic context'] };
    const success = { raw: { stop_reason: 'end_turn' } } as unknown as ProviderResponse;
    const refusal = { raw: { stop_reason: 'refusal' } } as unknown as ProviderResponse;

    expect(internals.retainedRawRequest(success, rawRequest)).toBeUndefined();
    expect(internals.retainedRawRequest(refusal, rawRequest)).toBe(rawRequest);
  });

  test('LLM_CALLS_FULL_PAYLOADS=1 retains the raw request on every call', () => {
    const prev = process.env.LLM_CALLS_FULL_PAYLOADS;
    process.env.LLM_CALLS_FULL_PAYLOADS = '1';
    try {
      const full = new LoggingAnthropicAdapter({ apiKey: 'test' }, '/dev/null');
      const fi = full as unknown as typeof internals;
      const rawRequest = { messages: ['forensic context'] };
      const success = { raw: { stop_reason: 'end_turn' } } as unknown as ProviderResponse;
      const refusal = { raw: { stop_reason: 'refusal' } } as unknown as ProviderResponse;
      expect(fi.retainedRawRequest(success, rawRequest)).toBe(rawRequest);
      expect(fi.retainedRawRequest(refusal, rawRequest)).toBe(rawRequest);
    } finally {
      if (prev === undefined) delete process.env.LLM_CALLS_FULL_PAYLOADS;
      else process.env.LLM_CALLS_FULL_PAYLOADS = prev;
    }
  });

  test('LLM_CALLS_FULL_PAYLOADS off-values keep refusal-only behavior', () => {
    const prev = process.env.LLM_CALLS_FULL_PAYLOADS;
    try {
      for (const off of ['', '0', 'false', 'FALSE']) {
        process.env.LLM_CALLS_FULL_PAYLOADS = off;
        const a = new LoggingAnthropicAdapter({ apiKey: 'test' }, '/dev/null');
        const ai = a as unknown as typeof internals;
        const success = { raw: { stop_reason: 'end_turn' } } as unknown as ProviderResponse;
        expect(ai.retainedRawRequest(success, { m: 1 })).toBeUndefined();
      }
    } finally {
      if (prev === undefined) delete process.env.LLM_CALLS_FULL_PAYLOADS;
      else process.env.LLM_CALLS_FULL_PAYLOADS = prev;
    }
  });

  test('forwards authoritative billing buckets from the provider response', () => {
    const calls: ProviderCallRecord[] = [];
    const observed = new LoggingAnthropicAdapter(
      { apiKey: 'test' },
      '/dev/null',
      undefined,
      (call) => calls.push(call),
    ) as unknown as {
      observeCall(
        kind: 'complete' | 'stream',
        timestamp: string,
        durationMs: number,
        request: ProviderRequest,
        rawRequest: unknown,
        outcome: { response: ProviderResponse },
        errorText: undefined,
      ): void;
    };
    const response = {
      usage: { inputTokens: 2, outputTokens: 10, cacheCreationTokens: 100, cacheReadTokens: 50 },
      raw: {
        usage: {
          cache_creation: {
            ephemeral_5m_input_tokens: 25,
            ephemeral_1h_input_tokens: 75,
          },
          service_tier: 'standard',
          inference_geo: 'global',
        },
      },
    } as unknown as ProviderResponse;

    observed.observeCall('stream', '2026-07-13T00:00:00Z', 10, baseRequest, {}, { response }, undefined);
    expect(calls[0]).toMatchObject({
      cacheWriteTokens: 100,
      cacheWrite5mTokens: 25,
      cacheWrite1hTokens: 75,
      cacheWriteBucketsAuthoritative: true,
      serviceTier: 'standard',
      inferenceGeo: 'global',
    });
  });
});
