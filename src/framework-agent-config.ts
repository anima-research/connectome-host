import { AgentFramework } from '@animalabs/agent-framework';
import { nearestKey } from './recipe-schema.js';
import { noteRecipeWarning } from './recipe-warnings.js';
import type { Recipe, RecipeStrategy } from './recipe.js';
import type { SubagentModuleConfig } from './modules/subagent-module.js';
import { DEFAULT_RECIPE_CLOCK, resolveProvider } from './recipe.js';
import { effectiveContextBudgetTokens, effectiveMaxTokens } from './recipe-fit.js';
import { leavesOutChangedThinking, modelThinking, sendsDropControl } from './logging-adapter.js';
import { getDefaultModelLimits } from './model-limits.js';

type AgentConfig = Parameters<typeof AgentFramework.create>[0]['agents'][number];

/**
 * An agent-framework that predates `agent.autoContinue` (agent-framework#744)
 * passes the key through and builds the agent without it, so turns end as
 * before with no other sign. One that supports it gives the built agent
 * (framework.getAgent) `autoContinue`, resolved.
 */
export function autoContinueSupportWarning(recipe: Recipe, agent: object | undefined): string | undefined {
  if (!recipe.agent.autoContinue || !agent) return undefined;
  if ((agent as { autoContinue?: unknown }).autoContinue !== undefined) return undefined;
  return '[agent-settings] agent.autoContinue is set, but the installed agent-framework predates it ' +
    '(agent-framework#744): turns end as before, without continuing, until it is upgraded.';
}

/**
 * The settings each OpenAI provider reads and the other drops: the host sends
 * `agent.responses.serviceTier` and `compactThreshold` on `openai-responses`
 * only, and reads `agent.codex.fastMode` on `openai-codex` only. A recipe that moves
 * between the two keeps the keys and loses their effect with no other sign,
 * so the start names them, and, for a `priority` tier or `fastMode`, the
 * other provider's way of asking for the same thing (#644). Pure:
 * `warnTransportSettings` emits it.
 */
export function responsesTransportSettingsWarning(recipe: Recipe): string | undefined {
  const provider = resolveProvider(recipe);
  if (provider === 'openai-codex') {
    const set = [
      ...(recipe.agent.responses?.serviceTier !== undefined ? ['agent.responses.serviceTier'] : []),
      ...(recipe.agent.responses?.compactThreshold !== undefined ? ['agent.responses.compactThreshold'] : []),
    ];
    if (set.length === 0) return undefined;
    // The pointer only where fast mode isn't already asked for.
    const fast = recipe.agent.responses?.serviceTier === 'priority' && recipe.agent.codex?.fastMode !== true
      ? ' (priority processing on Codex is agent.codex.fastMode, or /fast on at runtime)' : '';
    return `[agent-settings] ${set.join(' and ')} ${set.length === 1 ? 'is' : 'are'} sent on provider "openai-responses" only: ` +
      `provider "openai-codex" doesn't send ${set.length === 1 ? 'it' : 'them'}${fast}.`;
  }
  // Keyed on the one setting the host reads, not on the block: `codex: {}`
  // left from a template, or a block of keys no provider reads, drops nothing.
  if (recipe.agent.codex?.fastMode !== undefined) {
    const priority = recipe.agent.codex.fastMode === true && provider === 'openai-responses' && recipe.agent.responses?.serviceTier !== 'priority'
      ? ' (priority processing on openai-responses is agent.responses.serviceTier: "priority")' : '';
    return `[agent-settings] agent.codex.fastMode is read on provider "openai-codex" only: provider "${provider}" doesn't read it${priority}.`;
  }
  return undefined;
}

/** Says the warning at start, where the operator can see it: on stderr, and
 *  in the recipe-warning queue the TUI and headless runtimes write to their
 *  logs (`takeRecipeWarnings`), since the start's stderr is covered by the
 *  TUI's alternate screen and isn't the runtimes' log. Returns what it said. */
export function warnTransportSettings(recipe: Recipe): string | undefined {
  const warning = responsesTransportSettingsWarning(recipe);
  if (warning) {
    console.warn(warning);
    noteRecipeWarning(warning);
  }
  return warning;
}

/** `names`, with both names of each heartbeat tool among them: agent-framework runs `heartbeat--x` and
 *  `mcpl--heartbeat--x` as one tool, but refuses only the name that a deny list holds (agent-framework#1125). */
export function withHeartbeatNames(names: readonly string[]): string[] {
  return [...new Set(names.flatMap((name) => {
    const tool = /^(?:mcpl--)?heartbeat--(.+)$/.exec(name)?.[1];
    return tool === undefined ? [name] : [`heartbeat--${tool}`, `mcpl--heartbeat--${tool}`];
  }))];
}

/** Says at start which `agent.denyTools` entries name no tool in `offered`: a misspelled one refuses nothing, with no other
 *  sign. A server's dynamic tool isn't in the list, and is refused all the same. */
export function warnUnknownDeniedTools(recipe: Recipe, offered: readonly string[]): string[] {
  const known = new Set(withHeartbeatNames(offered));
  const warnings = (recipe.agent.denyTools ?? []).filter((name) => !known.has(name)).map((name) => {
    const near = nearestKey(name, offered);
    return `[agent-settings] agent.denyTools names ${JSON.stringify(name)}, but this host lists no tool of that name now` +
      `${near ? ` (did you mean "${near}"?)` : ''}. The entry refuses something only if it names a tool that a server adds later or offers through its toolsets.`;
  });
  for (const warning of warnings) {
    console.warn(warning);
    noteRecipeWarning(warning);
  }
  return warnings;
}

export function serverBoundModuleWarnings(recipe: Recipe, configuredServerIds: readonly string[]): string[] {
  const configured = new Set(configuredServerIds);
  const servers = configuredServerIds.length === 0
    ? 'it has no MCPL servers'
    : `its servers: ${configuredServerIds.map((id) => JSON.stringify(id)).join(', ')}`;
  const gc = recipe.modules?.subscriptionGc;
  const tts = recipe.modules?.ttsRelay;
  return [
    ...(typeof gc === 'object' && gc.serverId !== undefined && !configured.has(gc.serverId)
      ? [`[agent-settings] modules.subscriptionGc.serverId is ${JSON.stringify(gc.serverId)}, and this host has no server ` +
        `${JSON.stringify(gc.serverId)} (${servers}), so subscription cleanup closes no channel. Name the server it is to ` +
        'watch, or set modules.subscriptionGc to false.']
      : []),
    ...(typeof tts === 'object' && tts.editServerId !== undefined && !configured.has(tts.editServerId)
      ? [`[agent-settings] modules.ttsRelay.editServerId is ${JSON.stringify(tts.editServerId)}, and this host has no server ` +
        `${JSON.stringify(tts.editServerId)} (${servers}), so the relay voices none of the agent's published messages. ` +
        'Name the server whose messages it is to voice.']
      : []),
  ];
}

export function warnServerBoundModules(recipe: Recipe, configuredServerIds: readonly string[]): string[] {
  const warnings = serverBoundModuleWarnings(recipe, configuredServerIds);
  for (const warning of warnings) {
    console.warn(warning);
    noteRecipeWarning(warning);
  }
  return warnings;
}

export type FrameworkAgentConfig = AgentConfig & {
  refusalHandling?: Recipe['agent']['refusalHandling'];
  sameRoundThinkTextPolicy?: 'public' | 'private';
  autoContinue?: Recipe['agent']['autoContinue'];
  primaryWaitsForAuxiliary?: boolean;
  sendSilencing?: boolean;
  thinkingBinding?: { binds?: boolean; dropBlock?: boolean };
};

/** The drop control and the window go only on the Anthropic route, the one
 *  they were tried on (anima-research/context-manager#155). Where the start-up
 *  probe found the account still shows the model a block whose earlier
 *  conversation changed, neither the binding nor the control goes: the
 *  thinking is the model's to read, and the control would have it dropped. */
export function thinkingBindingSettings(model: string, provider: string | undefined): {
  thinkingBinding?: { binds: true; dropBlock: boolean };
  physicalWindowTokens?: number;
} {
  const facts = modelThinking(model);
  if (!facts.binds) return {};
  const direct = provider === 'anthropic';
  const window = direct && facts.windowShownByRefusal ? getDefaultModelLimits(model)?.maxContextTokens : undefined;
  return {
    ...(leavesOutChangedThinking(model) ? { thinkingBinding: { binds: true as const, dropBlock: direct && sendsDropControl(model) } } : {}),
    ...(window !== undefined ? { physicalWindowTokens: window } : {}),
  };
}

/** The paragraph hosts 0.16.0 to 0.20.x appended to a binding model's system
 *  prompt about folds taking an agent's earlier reasoning. The host no longer
 *  adds it: an agent isn't told about the mechanics of its own memory or
 *  reasoning in standing text. */
const LEGACY_FOLD_LINE =
  'When your context folds, the reasoning behind your earlier replies leaves it, though their words stay, ' +
  'so a reply of yours that shows no reasoning may still have had some.';

/** The system prompt an agent is given: the recipe's (or a launch's), with the
 *  legacy fold paragraph taken off where a prompt still carries it, such as a
 *  fork's copy of a parent's prompt from a host that added it. */
export function systemPromptFor(systemPrompt: string): string {
  if (systemPrompt === LEGACY_FOLD_LINE) return '';
  return systemPrompt.endsWith(`\n\n${LEGACY_FOLD_LINE}`)
    ? systemPrompt.slice(0, -(LEGACY_FOLD_LINE.length + 2))
    : systemPrompt;
}

/**
 * agent-framework's `codeExecution` option as `AgentFramework.create` takes it:
 * the recipe's block when it has one, and nothing otherwise, so an agent-framework without the option reads nothing it
 * doesn't know.
 */
export function codeExecutionOption(recipe: Recipe): { codeExecution?: NonNullable<Recipe['codeExecution']> } {
  return recipe.codeExecution ? { codeExecution: recipe.codeExecution } : {};
}

/**
 * Prompt caching went GA on Bedrock in April 2025 for 3.5 Haiku, 3.7 Sonnet,
 * and Claude 4+, but not for 3.5 Sonnet (either version): 1022 ("3.6") was
 * in the Dec 2024 preview and was dropped at GA, and Bedrock refuses it with
 * an account-level "your request did not allow prompt caching".
 */
export function bedrockModelSupportsPromptCaching(model: string): boolean {
  const id = model.toLowerCase();
  if (!id.includes('claude')) return false;
  return !/claude-(v2|instant|3-(opus|sonnet|haiku)|3-5-sonnet)(?![a-z0-9])/.test(id);
}

/**
 * What a recipe says about prompt caching, as the host hands it to any agent
 * it builds from that recipe: the resident, and each subagent the subagent
 * module launches. The subagent module keeps a copy, since it has the recipe's
 * values and not the recipe.
 */
export interface RecipeCacheSettings {
  /** The recipe's explicit `agent.promptCaching`, when it sets one. */
  promptCaching?: boolean;
  /** The recipe's `agent.cacheTtl`, when it sets one. */
  cacheTtl?: Recipe['agent']['cacheTtl'];
  /** The recipe's explicit `agent.floatingCacheMarker`, when it sets one. */
  floatingCacheMarker?: boolean;
  /** The recipe's provider; Bedrock gates caching per model and takes no TTL. */
  provider?: string;
}

/**
 * The prompt-caching setting an agent on `model` gets: the recipe's explicit
 * `promptCaching`, else Bedrock's per-model gate, else undefined, which
 * leaves agent-framework its default (on: it sets `promptCaching` on every
 * request the agent sends, so membrane's own default isn't consulted there).
 * Shared by the resident's config and each subagent's, so the gate applies
 * to the model each of them runs.
 */
export function promptCachingFor(settings: RecipeCacheSettings, model: string): boolean | undefined {
  if (settings.promptCaching !== undefined) return settings.promptCaching;
  if (settings.provider === 'bedrock') return bedrockModelSupportsPromptCaching(model);
  return undefined; // agent-framework's default (on)
}

/**
 * The cache-related agent config fields an agent on `model` gets:
 * `promptCaching` where the recipe or Bedrock's gate decides one,
 * `cacheTtl` where the recipe sets one and the provider takes it, and
 * `floatingCacheMarker` as the recipe gives it. Bedrock offers only the
 * default 5m cache, so cacheTtl isn't forwarded there; agent-framework
 * sends its own default ('1h') when the host omits it.
 */
export function cacheSettingsFor(
  settings: RecipeCacheSettings,
  model: string,
): { promptCaching?: boolean; cacheTtl?: Recipe['agent']['cacheTtl']; floatingCacheMarker?: boolean } {
  const promptCaching = promptCachingFor(settings, model);
  return {
    ...(settings.cacheTtl && settings.provider !== 'bedrock' && { cacheTtl: settings.cacheTtl }),
    ...(promptCaching !== undefined && { promptCaching }),
    ...(settings.floatingCacheMarker !== undefined && { floatingCacheMarker: settings.floatingCacheMarker }),
  };
}

export function recipeCacheSettings(recipe: Recipe): RecipeCacheSettings {
  return {
    ...(recipe.agent.promptCaching !== undefined && { promptCaching: recipe.agent.promptCaching }),
    ...(recipe.agent.cacheTtl && { cacheTtl: recipe.agent.cacheTtl }),
    ...(recipe.agent.floatingCacheMarker !== undefined && { floatingCacheMarker: recipe.agent.floatingCacheMarker }),
    ...(recipe.agent.provider && { provider: recipe.agent.provider }),
  };
}

export function resolvePromptCaching(recipe: Recipe, model: string): boolean | undefined {
  return promptCachingFor(recipeCacheSettings(recipe), model);
}

/**
 * The subagent module's config from the recipe: the recipe's cache
 * settings (#339), the resolved provider, and `modules.subagents`' own
 * fields. One function, so what the host passes the module is testable
 * without booting index.ts.
 */
export function subagentModuleConfig(
  recipe: Recipe,
  agentName: string,
  model: string,
  timeZone: string,
): SubagentModuleConfig {
  const subagentConfig = typeof recipe.modules?.subagents === 'object' ? recipe.modules.subagents : {};
  return {
    parentAgentName: agentName,
    denyTools: recipe.agent.denyTools,
    ...recipeCacheSettings(recipe),
    provider: resolveProvider(recipe),
    formatter: recipe.agent.formatter,
    defaultModel: subagentConfig.defaultModel || model,
    defaultMaxTokens: subagentConfig.defaultMaxTokens,
    ...(subagentConfig.orientation ? { orientation: subagentConfig.orientation } : {}),
    ...(subagentConfig.lifecycleReach ? { lifecycleReach: subagentConfig.lifecycleReach } : {}),
    ...(subagentConfig.resumeAfterRestart ? { resumeAfterRestart: true } : {}),
    compressionPolicy: subagentCompressionPolicy(recipe.agent.strategy),
    ...(recipe.agent.compressionSystemPrompt !== undefined ? { compressionSystemPrompt: recipe.agent.compressionSystemPrompt } : {}),
    timeZone,
  };
}

/** How a refused compression is recovered: the strategy settings a subagent shares with the resident. */
const SUBAGENT_COMPRESSION_KEYS = [
  'compressionSourceOnlyFallback',
  'compressionSplitFallback',
  'compressionSplitPlaceholder',
  'compressionSplitMaxCallsPerChunk',
  'compressionSplitMaxCallsPer10Min',
  'compressionRefusalCurveFallbacks',
  'compressionContextBudgetTokens',
] as const satisfies ReadonlyArray<keyof RecipeStrategy>;

export type SubagentCompressionPolicy = Pick<RecipeStrategy, typeof SUBAGENT_COMPRESSION_KEYS[number]>;

export function subagentCompressionPolicy(strategy: RecipeStrategy | undefined): SubagentCompressionPolicy {
  const policy: Record<string, unknown> = {};
  for (const key of SUBAGENT_COMPRESSION_KEYS) {
    if (strategy?.[key] !== undefined) policy[key] = strategy[key];
  }
  return policy as SubagentCompressionPolicy;
}

/**
 * Callers inside the agent's strategy, such as context-manager's
 * autobiographical compression and merge, send requests that don't set
 * promptCaching, which membrane's defaultPromptCaching then decides, so a
 * recipe's override is set at both layers.
 */
export function membraneCachingOverride(
  recipe: Recipe,
  model: string,
): { defaultPromptCaching?: boolean } {
  const promptCaching = resolvePromptCaching(recipe, model);
  return promptCaching === undefined ? {} : { defaultPromptCaching: promptCaching };
}

function withoutNullAutoRewind(
  { autoRewind, ...settings }: Exclude<NonNullable<Recipe['agent']['refusalHandling']>, false>,
): NonNullable<AgentConfig['refusalHandling']> {
  return autoRewind === null || autoRewind === undefined ? settings : { ...settings, autoRewind };
}

export function buildFrameworkAgentConfig(
  recipe: Recipe,
  agentName: string,
  model: string,
  strategy: FrameworkAgentConfig['strategy'],
): FrameworkAgentConfig {
  const contextBudgetTokens = effectiveContextBudgetTokens(recipe, model);
  let thinking: FrameworkAgentConfig['thinking'];
  if (recipe.agent.thinking) {
    // Effort is a host setting sent as output_config.effort, never as thinking.effort.
    const { effort: _hostEffort, ...providerThinking } = recipe.agent.thinking;
    thinking = providerThinking;
  }
  return {
    name: agentName,
    ...(recipe.agent.toolPresentation ? {toolPresentation: recipe.agent.toolPresentation} : {}),
    model,
    systemPrompt: systemPromptFor(recipe.agent.systemPrompt),
    ...(recipe.agent.allowedTools !== undefined
      ? { allowedTools: recipe.agent.allowedTools }
      : {}),
    denyToolsAtDispatch: recipe.agent.denyTools && withHeartbeatNames(recipe.agent.denyTools),
    ...(recipe.agent.compressionSystemPrompt !== undefined ? { compressionSystemPrompt: recipe.agent.compressionSystemPrompt } : {}),
    maxTokens: effectiveMaxTokens(recipe, model),
    maxStreamTokens: recipe.agent.maxStreamTokens
      ?? (recipe.agent.contextBudgetTokens === undefined ? contextBudgetTokens + 20_000 : 150_000),
    contextBudgetTokens,
    ...cacheSettingsFor(recipeCacheSettings(recipe), model),
    ...(recipe.agent.prefillUserMessage && { prefillUserMessage: recipe.agent.prefillUserMessage }),
    ...((recipe.agent.provider === 'openai-responses' || recipe.agent.provider === 'openai-codex') && {
      providerParams: {
        reasoning: {
          effort: recipe.agent.responses?.reasoningEffort ?? 'high',
          context: recipe.agent.responses?.reasoningContext ?? 'all_turns',
        },
        ...(recipe.agent.provider === 'openai-responses' ? {
          ...(recipe.agent.responses?.serviceTier ? {
            service_tier: recipe.agent.responses.serviceTier,
          } : {}),
          ...(recipe.agent.responses?.compactThreshold ? {
            context_management: [{
              type: 'compaction',
              compact_threshold: recipe.agent.responses.compactThreshold,
            }],
          } : {}),
        } : {}),
      },
    }),
    strategy,
    ...(thinking && { thinking }),
    ...thinkingBindingSettings(model, resolveProvider(recipe)),
    ...(recipe.agent.refusalHandling && { refusalHandling: withoutNullAutoRewind(recipe.agent.refusalHandling) }),
    ...(recipe.agent.sameRoundThinkTextPolicy !== undefined
      ? { sameRoundThinkTextPolicy: recipe.agent.sameRoundThinkTextPolicy }
      : {}),
    ...(recipe.agent.sameRoundSkipReplyTextPolicy !== undefined
      ? { sameRoundSkipReplyTextPolicy: recipe.agent.sameRoundSkipReplyTextPolicy }
      : {}),
    ...(recipe.agent.proseRouting !== undefined
      ? { proseRouting: recipe.agent.proseRouting }
      : {}),
    ...(recipe.agent.proseLock !== undefined
      ? { proseLock: recipe.agent.proseLock }
      : {}),
    ...(recipe.agent.toolWrapperProseGuard !== undefined
      ? { toolWrapperProseGuard: recipe.agent.toolWrapperProseGuard }
      : {}),
    ...(recipe.agent.primaryWaitsForAuxiliary !== undefined
      ? { primaryWaitsForAuxiliary: recipe.agent.primaryWaitsForAuxiliary }
      : {}),
    ...(recipe.agent.sendSilencing !== undefined
      ? { sendSilencing: recipe.agent.sendSilencing }
      : {}),
    ...(recipe.agent.autoContinue !== undefined
      ? { autoContinue: recipe.agent.autoContinue }
      : {}),
    ...(recipe.agent.clock === false ? {} : { clock: recipe.agent.clock ?? { ...DEFAULT_RECIPE_CLOCK } }),
  };
}
