- On provider `anthropic`, every Claude model whose window the host knows now
  has a turn's stream restarted from a new compile before its request would
  pass that window. Before, only the models that bind their thinking and whose
  window a refusal had shown got this (Fable 5.1 and 5.2, Opus 5.5, Sonnet 5.5,
  Haiku 5.5). Opus 4.5 to 4.8, Sonnet 4.5 and 4.6, Haiku 4.5, Fable 5, Opus 5,
  Sonnet 5 and the Mythos models had only `maxStreamTokens`, which counts
  input the provider didn't serve from cache, so a long, well-cached turn
  could grow to the window and end on "prompt is too long". Subagents get it
  too, including the 200,000-token window of the fallback subagent model.
  The windows are the ones the start-up fit check already uses.
