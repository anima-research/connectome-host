- **A resident's `reasoning_effort` reaches Claude Haiku 5.5, and reaches a
  model released after this host, a new family name included, without a
  change to it.** The host sent `output_config.effort` only to models on a
  list of its own (Opus 4.5+, the 4.6 pair, Sonnet 5+, Fable, Mythos) and
  dropped it for the rest with a `[reasoning-effort] … does not accept
  effort` line; Haiku 5.5, which takes all five levels, wasn't on it, so a
  resident on Haiku 5.5 ran at the model's default whatever the recipe or
  `/reasoning` set, and the next family name (Fable and Mythos each arrived
  as one) would have too. Now the models known to refuse are the closed set
  that has shipped (nothing before 4.5 takes it; Haiku 4.5 and Sonnet 4.5
  don't; Opus 4.5 takes low/medium/high only; the 4.6 pair and Mythos Preview
  take everything but xhigh), read off the id in any of its spellings, and
  every other Claude id, Fable and Mythos 5.x included, gets the effort. Where the model does
  refuse it, with a 400 whose own message names the effort before anything
  streamed, the host sends the request again without it (a caller's own
  effort included), says so once per model and level (the refusal, then that
  the level isn't sent), and drops the level for that model for the life of
  the process, so a new model's first day needs no row here. A 400 about a
  per-turn effort inside a message, or one whose body names no message, is
  thrown as it is and teaches nothing. An id
  that isn't a Claude model's (a third-party model behind
  `ANTHROPIC_BASE_URL`) still gets no effort, as before: its 400 might never
  name the effort. A caller's own `output_config.effort` on a Claude id the process knows to refuse it, learned or in the closed set, is dropped before sending rather than refused on every request; on a non-Claude id, only a refusal the model gave is learned that way; where the host's own accepted level goes out, it replaces the caller's.
