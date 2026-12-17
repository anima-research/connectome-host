- A spawned subagent gets its parent's context budget instead of the default,
  so its run no longer ends with "no summary covers" when large tool results
  are still waiting for their summaries, as far as that budget holds them. On
  Anthropic's own API it goes up to the subagent's model's window. On another
  provider, or for a model whose window isn't known, it goes up to the
  subagent launch cap. The recent window stays at 80,000 tokens.
