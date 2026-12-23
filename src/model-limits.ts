import { modelFacts } from './model-facts.js';

/** A model's window and maximum output, in tokens, as its provider's API enforces them. */
export interface ModelLimits {
  maxContextTokens: number;
  maxOutputTokens: number;
}

interface LimitsRow extends ModelLimits {
  id: string;
}

const ONE_M: ModelLimits = { maxContextTokens: 1_000_000, maxOutputTokens: 128_000 };
const TWO_HUNDRED_K: ModelLimits = { maxContextTokens: 200_000, maxOutputTokens: 64_000 };

// From Anthropic's docs, read 2026-10-26 (claude-mythos-preview's row 2026-10-27):
// https://platform.claude.com/docs/en/build-with-claude/context-windows names
// the 1M-window models and their 128k output, and puts every other model at
// 200k; https://platform.claude.com/docs/en/models/sonnet-4-5/overview gives
// Sonnet 4.5's 64k output. The API refuses a prompt over the window, and a
// max_tokens over the maximum output. Anthropic retired Sonnet 4.5's 1M beta,
// `context-1m-2025-08-07`, on 2026-04-30: the header has no effect, and a
// request past 200k is refused
// (https://platform.claude.com/docs/en/release-notes/overview), so its row is
// 200k whatever betas a recipe sends.
//
// Claude Fable 5.2's row is from Anthropic's models API (`max_input_tokens`
// and `max_tokens`), and Claude Mythos 5.2's from its docs page
// (https://platform.claude.com/docs/en/models/mythos-5-2/overview), since the
// models API didn't list it for the key it was read with; the page says it
// requires verification. Both read 2026-11-09.
export const LIMITS_TABLE: readonly LimitsRow[] = [
  { id: 'claude-fable-5-2', ...ONE_M },
  { id: 'claude-fable-5-1', ...ONE_M },
  { id: 'claude-fable-5', ...ONE_M },
  { id: 'claude-mythos-5-2', ...ONE_M },
  { id: 'claude-mythos-5-1', ...ONE_M },
  { id: 'claude-mythos-5', ...ONE_M },
  { id: 'claude-mythos-preview', ...ONE_M },
  { id: 'claude-opus-5-5', ...ONE_M },
  { id: 'claude-opus-5', ...ONE_M },
  { id: 'claude-sonnet-5-5', ...ONE_M },
  { id: 'claude-sonnet-5', ...ONE_M },
  { id: 'claude-haiku-5-5', ...ONE_M },
  { id: 'claude-opus-4-8', ...ONE_M },
  { id: 'claude-opus-4-7', ...ONE_M },
  { id: 'claude-opus-4-6', ...ONE_M },
  { id: 'claude-sonnet-4-6', ...ONE_M },
  { id: 'claude-opus-4-5', ...TWO_HUNDRED_K },
  { id: 'claude-sonnet-4-5', ...TWO_HUNDRED_K },
  { id: 'claude-haiku-4-5', ...TWO_HUNDRED_K },
];

/**
 * The window and maximum output Anthropic's API enforces for `modelId`: what
 * the Models API said of it (`max_input_tokens`, `max_tokens`, read at start
 * and kept in the data directory; model-facts.ts), else the row whose id it
 * is, alone or followed by a snapshot date (`-YYYYMMDD`); undefined for any
 * other id. The table holds Claude models on Anthropic's own API, as read on
 * the dates above, and stands where the API couldn't be read: other
 * providers' limits for the same id can differ.
 */
export function getDefaultModelLimits(modelId: string): ModelLimits | undefined {
  const read = modelFacts(modelId);
  if (read?.maxInputTokens !== undefined && read.maxOutputTokens !== undefined) {
    return { maxContextTokens: read.maxInputTokens, maxOutputTokens: read.maxOutputTokens };
  }
  const row = LIMITS_TABLE.find((r) =>
    modelId === r.id || (modelId.startsWith(`${r.id}-`) && /^\d{8}$/.test(modelId.slice(r.id.length + 1))));
  return row && { maxContextTokens: row.maxContextTokens, maxOutputTokens: row.maxOutputTokens };
}

// Windows of the Codex backend (provider "openai-codex"), measured against
// it, since nothing published states them. #628 sent prompts of a known size
// through the host's own adapter on 2026-11-08: gpt-6.1-sol accepted 912,515
// input tokens and refused 925,015 with `context_length_exceeded`. A
// gpt-6-astra tool loop was accepted at 921,080 input tokens on 2026-12-11
// and refused on its next round. So the window is between 921,080 and 925,015;
// the figure here sits about 12,000 under the lowest accepted size, 912,515.
// That margin is for the framework's projection, which adds an estimate of the
// tool results not yet counted by the backend (about four characters a token,
// low for dense or non-Latin text) and `agent.maxTokens`, which this backend
// doesn't hold a reply to. The maximum output is unmeasured.
const CODEX_WINDOW_TOKENS = 900_000;

const CODEX_WINDOW_MODELS: readonly string[] = ['gpt-6.1-sol', 'gpt-6-astra'];

/**
 * A prompt size under what the Codex backend is known to accept for
 * `modelId`, in tokens; undefined for a model nobody measured there. A lower
 * bound on the window, not the window: enough to stop a request before the backend refuses
 * it, not to say how large a budget could be.
 */
export function codexWindowTokens(modelId: string): number | undefined {
  return CODEX_WINDOW_MODELS.includes(modelId) ? CODEX_WINDOW_TOKENS : undefined;
}
