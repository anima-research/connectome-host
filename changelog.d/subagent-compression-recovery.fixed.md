- A subagent takes the resident's compression recovery settings, so a chunk its
  model refuses is recovered as the recipe says instead of staying unfolded:
  `compressionRefusalCurveFallbacks`, `compressionFallbackModel`,
  `compressionToolProseFallback`, the source-only and merge source-only
  fallbacks, and `compressionSplitFallback` with its placeholder and limits.
  Each run counts its own calls: with the split fallback on, each can send
  `compressionSplitMaxCallsPer10Min` (default 80) in ten minutes, so five at
  once (the default) can send 400 beside the resident's own.
