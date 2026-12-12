import type { Membrane } from '@animalabs/membrane';
import type { Recipe, RecipeAgent, RecipeModules } from './recipe.js';
import type { RetrievalModuleConfig } from './modules/retrieval-module.js';
import { SUBAGENT_MESSAGE_CAP } from './modules/subagent-module.js';
import { strategyMessageCap } from './framework-strategy.js';
import { auxiliaryModelOverride, auxiliaryRequest } from './auxiliary-model.js';
import { RETRIEVAL_MAX_TOKENS } from './modules/retrieval-module.js';

type RetrievalRecipeConfig = Exclude<RecipeModules['retrieval'], boolean | undefined>;

export function buildRetrievalModuleConfig(
  membrane: Membrane,
  retrieval: RecipeModules['retrieval'],
  provider: RecipeAgent['provider'] = 'anthropic',
): RetrievalModuleConfig {
  const config: RetrievalRecipeConfig = typeof retrieval === 'object' ? retrieval : {};
  if (config.reasoningEffort
      && provider !== 'openai-responses'
      && provider !== 'openai-codex') {
    throw new Error(
      'modules.retrieval.reasoningEffort requires agent.provider ' +
      '"openai-responses" or "openai-codex".',
    );
  }
  if (config.reasoningEffort
      && (typeof config.model !== 'string' || !config.model.trim())) {
    throw new Error(
      'modules.retrieval.model must be a non-empty string when ' +
      'modules.retrieval.reasoningEffort is configured.',
    );
  }
  const retrievalReasoning = config.reasoningEffort
    ? { effort: config.reasoningEffort }
    : undefined;

  return {
    membrane,
    retrievalModel: config.model,
    retrievalReasoning,
    maxInjectedLessons: config.maxInjected,
  };
}

export function retrievalModuleConfig(membrane: Membrane, recipe: Recipe): RetrievalModuleConfig {
  const config = buildRetrievalModuleConfig(membrane, recipe.modules?.retrieval, recipe.agent.provider);
  // Where the recipe names no model and either sets `auxiliaryModel` or the
  // provider doesn't serve the module's own Haiku default, the host's
  // auxiliary model, shaped as the
  // host's other small calls are (auxiliaryRequest): before, every turn's
  // concept extraction on Codex or OpenRouter sent the Haiku id, was
  // refused, and injected no lessons (#649). A model the host chose on the
  // Responses family gets a low effort, as the resident's own turns set one
  // (and would otherwise run at the server's default); where the host chose
  // the model, on any route, the calls send no temperature, which `gpt-5`+
  // and current Claude models refuse.
  // Shaped by who chose the model, not by the route (R3-1, R3-3): a model
  // the host steered the calls to gets the room and the parameters the
  // host's other small calls get; the module's Haiku default and a model the
  // recipe named under modules.retrieval.model keep temperature 0 and the
  // 500-token cap they always had.
  const hostChose = config.retrievalModel === undefined ? auxiliaryModelOverride(recipe) : undefined;
  const shaped = hostChose !== undefined ? auxiliaryRequest(recipe, RETRIEVAL_MAX_TOKENS) : undefined;
  return {
    ...config,
    retrievalModel: config.retrievalModel ?? hostChose,
    retrievalReasoning: config.retrievalReasoning
      ?? (shaped?.providerParams ? { effort: 'low' as const } : undefined),
    deterministic: hostChose === undefined,
    ...(shaped ? { maxTokens: shaped.config.maxTokens } : {}),
    maxMessageTokens: retrievalMessageCap(recipe),
  };
}

export function retrievalMessageCap(recipe: Recipe): number | undefined {
  const caps = [strategyMessageCap(recipe), recipe.modules?.subagents ? SUBAGENT_MESSAGE_CAP : undefined]
    .filter((cap): cap is number => cap !== undefined && cap > 0);
  return caps.length > 0 ? Math.min(...caps) : undefined;
}
