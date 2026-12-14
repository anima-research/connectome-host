- A subagent's strategy takes the resident's compression refusal recovery
  settings (`compressionSourceOnlyFallback`, `compressionSplitFallback`,
  `compressionSplitPlaceholder`, `compressionSplitMaxCallsPerChunk`,
  `compressionSplitMaxCallsPer10Min`, `compressionRefusalCurveFallbacks`,
  `compressionContextBudgetTokens`), on a launch and a resume alike. Before,
  a subagent got none of them, so a chunk its compression model refused
  stayed unfolded however the recipe said to recover one. Its windows,
  compression model and prompts are still its own.
