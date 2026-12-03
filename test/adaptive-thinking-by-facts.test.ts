import { afterEach, describe, expect, test } from 'bun:test';
import { LoggingAnthropicAdapter, modelAcceptsAdaptiveThinking } from '../src/logging-adapter.js';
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
    const sent = inner.withProgressNotes(inner.withBinding(inner.withReasoning(request)));
    expect(((sent.extra as { thinking?: { type?: string } }).thinking)?.type).toBe('adaptive');
  });

  test('facts that say nothing of thinking leave the list to decide', () => {
    installModelFacts('claude-haiku-4-5', { id: 'claude-haiku-4-5', readAt: '2026-12-03', maxInputTokens: 200000 });
    expect(modelAcceptsAdaptiveThinking('claude-haiku-4-5')).toBe(false);
    installModelFacts('claude-opus-4-6', { id: 'claude-opus-4-6', readAt: '2026-12-03', thinking: { enabled: true } });
    expect(modelAcceptsAdaptiveThinking('claude-opus-4-6')).toBe(true);
  });
});
