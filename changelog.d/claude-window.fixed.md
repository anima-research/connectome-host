- On provider `anthropic`, every Claude model whose window the host knows now
  has a turn's stream restarted from a new compile, between tool rounds,
  before its request would pass that window. Before, only Fable 5.1 and 5.2,
  Opus 5.5, Sonnet 5.5 and Haiku 5.5 got this. The others had only
  `maxStreamTokens`, which counts input the provider didn't serve from cache,
  so a long, well-cached turn could grow to the window and end on "prompt is
  too long". Two cases:
  - Models that don't bind their thinking (Opus 4.5 to 4.8, Sonnet 4.5 and
    4.6, Haiku 4.5, Fable 5, Opus 5, Sonnet 5) keep the break at
    `maxStreamTokens` and gain the window beside it.
  - **Models that bind (the Mythos models, and a Claude model the host knows
    only from the Models API) no longer break a turn at `maxStreamTokens`, a
    recipe's own value included.** The framework leaves that limit out for a
    binding model with a window, as it already did for the five above, since
    a compile mid-turn takes the turn's own reasoning out of its request. The
    window is the only mid-turn limit on their size.
  A subagent launched on one of these models gets it too, and a tune-out
  reader on a model of its own (`subconscious.model`) gets that model's
  window and binding in place of none or the resident's. The windows are the
  ones the start-up fit check uses.
