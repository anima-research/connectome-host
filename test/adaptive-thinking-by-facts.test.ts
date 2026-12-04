import { afterEach, describe, expect, test } from 'bun:test';
import { spyOn } from 'bun:test';
import { LoggingAnthropicAdapter, modelAcceptsAdaptiveThinking, sendsDropControl } from '../src/logging-adapter.js';
import { thinkingBindingSettings } from '../src/framework-agent-config.js';
import { probeThinkingBinding } from '../src/thinking-binding-probe.js';
import { adaptiveThinkingRefusal } from '../src/recipe.js';
import type { Recipe } from '../src/recipe.js';
import type { ProviderRequest } from '@animalabs/membrane';
import { clearModelFacts, installModelFacts } from '../src/model-facts.js';

afterEach(() => clearModelFacts());

describe('adaptive thinking goes by what the Models API said of the model, and by the list only without it', () => {
  test('a model the list refuses is sent adaptive thinking once the API says it takes it', () => {
    expect(modelAcceptsAdaptiveThinking('claude-sonnet-4-5-20250929')).toBe(false);
    installModelFacts('claude-sonnet-4-5-20250929', { id: 'claude-sonnet-4-5-20250929', readAt: '2026-12-03', thinking: { adaptive: true } });
    expect(modelAcceptsAdaptiveThinking('claude-sonnet-4-5-20250929')).toBe(true);
  });

  test('a model the list accepts is not sent it once the API says it does not', () => {
    expect(modelAcceptsAdaptiveThinking('claude-opus-5-5')).toBe(true);
    installModelFacts('claude-opus-5-5', { id: 'claude-opus-5-5-20260301', readAt: '2026-12-03', thinking: { adaptive: false } });
    expect(modelAcceptsAdaptiveThinking('claude-opus-5-5')).toBe(false);
    expect(modelAcceptsAdaptiveThinking('claude-opus-5-5-20260301')).toBe(false);
  });

  test('a new model with no row is sent it on the API\'s word alone, where the list would have dropped it', () => {
    expect(modelAcceptsAdaptiveThinking('claude-nova-6-0')).toBe(false);
    installModelFacts('claude-nova-6-0', { id: 'claude-nova-6-0', readAt: '2026-12-03', thinking: { adaptive: true, enabled: true } });
    expect(modelAcceptsAdaptiveThinking('claude-nova-6-0')).toBe(true);
  });

  test('the binding control and progress notes add no adaptive config to a model the API says refuses one', () => {
    installModelFacts('claude-opus-5-5', { id: 'claude-opus-5-5', readAt: '2026-12-03', thinking: { adaptive: false } });
    const adapter = new LoggingAnthropicAdapter({ apiKey: 'test' }, '/dev/null', () => ({ enabled: true, budgetTokens: 0 }));
    const request = { model: 'claude-opus-5-5', messages: [{ role: 'user', content: 'hi' }], maxTokens: 64 } as unknown as ProviderRequest;
    const inner = adapter as unknown as { withReasoning(r: ProviderRequest): ProviderRequest; withBinding(r: ProviderRequest): ProviderRequest; withProgressNotes(r: ProviderRequest): ProviderRequest };
    const shaped = inner.withProgressNotes(inner.withBinding(inner.withReasoning(request)));
    expect((shaped.extra as { thinking?: unknown } | undefined)?.thinking).toBeUndefined();
    clearModelFacts();
    // With reasoning off, the config can only come from the two shapers themselves.
    const off = new LoggingAnthropicAdapter({ apiKey: 'test' }, '/dev/null', () => ({ enabled: false, budgetTokens: 0 })) as unknown as typeof inner;
    const sent = off.withProgressNotes(off.withBinding(off.withReasoning(request)));
    const thinking = (sent.extra as { thinking?: { type?: string; display?: string; block_binding?: unknown } }).thinking;
    expect(thinking?.type).toBe('adaptive');
    expect(thinking?.block_binding).toBeDefined();
    expect(thinking?.display).toBe('updates');
  });

  test('the start refuses a recipe whose agent.thinking asks adaptive thinking of a model the API says takes none', () => {
    const recipe = (thinking: unknown) => ({ name: 't', agent: { name: 'A', systemPrompt: 's', thinking } }) as unknown as Recipe;
    installModelFacts('claude-opus-5-5', { id: 'claude-opus-5-5', readAt: '2026-12-04', thinking: { adaptive: false, enabled: true } });
    const refusal = adaptiveThinkingRefusal(recipe({ enabled: true, type: 'adaptive' }), 'claude-opus-5-5');
    expect(refusal).toStartWith('[fit] Recipe agent.thinking.type is "adaptive", and Anthropic\'s Models API lists no adaptive thinking type for claude-opus-5-5 (read 2026-12-04)');
    expect(adaptiveThinkingRefusal(recipe({ enabled: true, budgetTokens: 2048 }), 'claude-opus-5-5')).toBeUndefined();
    expect(adaptiveThinkingRefusal(recipe({ enabled: false, type: 'adaptive' }), 'claude-opus-5-5')).toBeUndefined();
    clearModelFacts();
    // The list alone never refuses a recipe's config: it goes as written.
    expect(adaptiveThinkingRefusal(recipe({ enabled: true, type: 'adaptive' }), 'claude-sonnet-4-5')).toBeUndefined();
  });

  test('the drop control goes by one predicate: the adapter, the agent config and the probe agree', async () => {
    expect(sendsDropControl('claude-opus-5-5')).toBe(true);
    expect(thinkingBindingSettings('claude-opus-5-5', 'anthropic').thinkingBinding?.dropBlock).toBe(true);
    installModelFacts('claude-opus-5-5', { id: 'claude-opus-5-5', readAt: '2026-12-04', thinking: { adaptive: false, enabled: true } });
    expect(sendsDropControl('claude-opus-5-5')).toBe(false);
    expect(thinkingBindingSettings('claude-opus-5-5', 'anthropic').thinkingBinding?.dropBlock).toBe(false);
    // The probe falls back to an explicit budget where the API lists an enabled type, and probes nothing where it lists neither.
    installModelFacts('claude-opus-5-5', { id: 'claude-opus-5-5', readAt: '2026-12-04', thinking: { adaptive: false, enabled: false } });
    const untouched = { complete: async () => { throw new Error('the probe should not have called'); } };
    const result = await probeThinkingBinding(untouched as never, 'claude-opus-5-5', 'A');
    expect(result.binding).toBeUndefined();
    expect(result.detail).toContain('neither an adaptive nor an enabled thinking type');
  });

  test('the [reasoning] line says which of the four readings refused, and whether a recipe config still goes', () => {
    const lines: string[] = [];
    const spy = spyOn(console, 'error').mockImplementation((...args: unknown[]) => { lines.push(args.map(String).join(' ')); });
    try {
      const run = (model: string, extra?: Record<string, unknown>) => {
        const adapter = new LoggingAnthropicAdapter({ apiKey: 'test' }, '/dev/null', () => ({ enabled: true, budgetTokens: 0 }));
        const request = { model, messages: [{ role: 'user', content: 'hi' }], maxTokens: 64, ...(extra ? { extra } : {}) } as unknown as ProviderRequest;
        (adapter as unknown as { withReasoning(r: ProviderRequest): ProviderRequest }).withReasoning(request);
        return lines.pop() ?? '';
      };
      installModelFacts('claude-opus-5-5', { id: 'claude-opus-5-5', readAt: '2026-12-04', thinking: { adaptive: false } });
      expect(run('claude-opus-5-5')).toContain("not sent (Anthropic's Models API lists no adaptive thinking type for it, read 2026-12-04;");
      expect(run('claude-opus-5-5', { thinking: { type: 'adaptive', enabled: true } })).toContain("the recipe's agent.thinking config goes as written, and reasoning_enabled adds nothing to it (Anthropic's Models API");
      installModelFacts('claude-haiku-4-5', { id: 'claude-haiku-4-5', readAt: '2026-12-04', thinking: { enabled: true } });
      expect(run('claude-haiku-4-5')).toContain("by the host's own list; the Models API's facts for it, read 2026-12-04, say nothing of adaptive thinking;");
      clearModelFacts();
      expect(run('claude-nova-6-0')).toContain("by the host's own list; no Models API facts for it;");
    } finally {
      spy.mockRestore();
    }
  });

  test('on the wire, through membrane and stream(), a model the API refuses is sent no thinking with reasoning on', async () => {
    const { Membrane } = await import('@animalabs/membrane');
    const wire = async (): Promise<unknown> => {
      const adapter = new LoggingAnthropicAdapter({ apiKey: 'sk-test', baseURL: 'http://127.0.0.1:9', maxRetries: 0 } as never,
        '/dev/null', () => ({ enabled: true, budgetTokens: 0, display: 'summarized', effort: 'default' }) as never);
      const membrane = new Membrane(adapter, { maxRetries: 0 } as never);
      let body: { thinking?: unknown } | undefined;
      try {
        await membrane.stream({ messages: [{ participant: 'user', content: [{ type: 'text', text: 'hi' }] }], config: { model: 'claude-opus-5-5', maxTokens: 512 } } as never,
          { onChunk() {}, onRequest(r: unknown) { body = r as { thinking?: unknown }; } } as never);
      } catch { /* the port is closed; the request was shaped before the send */ }
      return body?.thinking ?? null;
    };
    installModelFacts('claude-opus-5-5', { id: 'claude-opus-5-5', readAt: '2026-12-04', thinking: { adaptive: false, enabled: true } });
    expect(await wire()).toBeNull();
    clearModelFacts();
    expect(((await wire()) as { type?: string } | null)?.type).toBe('adaptive');
  }, 30000);

  test('facts that say nothing of thinking leave the list to decide', () => {
    installModelFacts('claude-haiku-4-5', { id: 'claude-haiku-4-5', readAt: '2026-12-03', maxInputTokens: 200000 });
    expect(modelAcceptsAdaptiveThinking('claude-haiku-4-5')).toBe(false);
    installModelFacts('claude-opus-4-6', { id: 'claude-opus-4-6', readAt: '2026-12-03', thinking: { enabled: true } });
    expect(modelAcceptsAdaptiveThinking('claude-opus-4-6')).toBe(true);
  });
});
