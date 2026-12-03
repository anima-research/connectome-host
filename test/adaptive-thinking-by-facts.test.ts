import { afterEach, describe, expect, test } from 'bun:test';
import { modelAcceptsAdaptiveThinking } from '../src/logging-adapter.js';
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

  test('facts that say nothing of thinking leave the list to decide', () => {
    installModelFacts('claude-haiku-4-5', { id: 'claude-haiku-4-5', readAt: '2026-12-03', maxInputTokens: 200000 });
    expect(modelAcceptsAdaptiveThinking('claude-haiku-4-5')).toBe(false);
    installModelFacts('claude-opus-4-6', { id: 'claude-opus-4-6', readAt: '2026-12-03', thinking: { enabled: true } });
    expect(modelAcceptsAdaptiveThinking('claude-opus-4-6')).toBe(true);
  });
});
