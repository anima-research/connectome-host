import { modelThinking } from './logging-adapter.js';

/**
 * What the host gives a recipe for the memory settings it leaves out. There
 * are two sets, and the model picks one.
 */
export interface MemoryDefaults {
  /** The compile budget, before the model's window holds it lower
   *  (recipe-fit.ts). */
  budgetTokens: number;
  /** The reply's max_tokens, for a recipe that leaves its budget out too
   *  (`effectiveMaxTokens` in recipe-fit.ts). */
  maxTokens: number;
  /** The most the verbatim tail comes to, which is otherwise 40% of the
   *  budget; Infinity where nothing caps it. */
  tailCapTokens: number;
  /** The fields of the standard kv-unified block that differ between the
   *  sets (`standardKvUnifiedConfig` in framework-strategy.ts). */
  solver: {
    budgetHighRatio: number;
    budgetOverLambda: number;
    adoptEpsilon: number;
    thinkingLambda?: number;
  };
}

/**
 * For a model that keeps its thinking across a fold: OpenAI's and Gemini's
 * models, and Claude up to Fable 5 and Opus 5. A fold costs it the cache
 * from the change on and nothing else, so the context folds a little at a
 * time under a budget that keeps each request small.
 */
const FOLDS_AS_IT_GOES: MemoryDefaults = {
  budgetTokens: 300_000,
  maxTokens: 16_384,
  tailCapTokens: Infinity,
  solver: { budgetHighRatio: 0.85, budgetOverLambda: 4_000, adoptEpsilon: 3_000 },
};

/**
 * For a model that binds a reply's thinking to the request it was minted in
 * (`modelThinking`'s `binds`). A fold changes the earlier conversation, so
 * the thinking behind every reply after the fold's first change is gone
 * from then on. So this set folds seldom, and far each time: the context
 * fills a large budget, the layout holds while recent thinking is live
 * (`thinkingLambda`, and a larger `adoptEpsilon`), and a fold then takes the
 * context to 60-71% of the budget, which puts the next fold a long way off.
 * The numbers are the ones the residents on Fable 5.1 and 5.2 run.
 */
const FOLDS_SELDOM: MemoryDefaults = {
  budgetTokens: 830_000,
  maxTokens: 32_000,
  tailCapTokens: 100_000,
  solver: { budgetHighRatio: 0.71, budgetOverLambda: 16_000, adoptEpsilon: 12_000, thinkingLambda: 4 },
};

/**
 * The set for `model`, by the model alone: what one account does with a
 * block whose earlier conversation changed (the start-up probe) doesn't
 * move it, so a resident's defaults are the same at every start. A Claude
 * model the thinking record doesn't list counts as binding, as it does
 * there.
 */
export function memoryDefaults(model: string): MemoryDefaults {
  return typeof model === 'string' && modelThinking(model).binds ? FOLDS_SELDOM : FOLDS_AS_IT_GOES;
}
