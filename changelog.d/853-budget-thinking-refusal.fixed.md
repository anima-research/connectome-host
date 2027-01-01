- The start refuses a recipe whose `agent.thinking` asks a thinking budget (`type: "enabled"`,
  or no `type`, which means the same) of a model Anthropic's Models API says takes none, such
  as Opus 5.6, and says what to write instead (#853). Until now the host started and every
  turn that sent the budget failed with a 400. Nothing changes where the block sends no budget:
  `enabled: false`, a budget under 1,024 once it is kept 1,024 below `maxTokens`, the
  `anthropic-xml` formatter, Fable and Mythos. Nor does anything change where the Models API's
  facts aren't known: another provider, `MODEL_FACTS=off`, or `ANTHROPIC_BASE_URL` set without
  `MODEL_FACTS=on` and no facts kept in the data directory from an earlier read. There the host
  still starts, and the turns still fail.
- Such a recipe still starts, with a warning, when the session's saved `reasoning_enabled`
  setting is on and the model takes adaptive thinking, since that goes in the recipe's place
  (#853). To keep it on, `agent_settings` refuses to turn it off and a reset leaves it as it is;
  `/session new`, `/session switch`, `/checkout` and `/restore` to a branch's head refuse a
  session or branch where it isn't on. After a rollback to a point where it was off, a
  `reasoning-off` ops alert says so and how to turn it on again. Reading the setting
  costs such a recipe one more open of the session's store at the start and at `/session switch`.
- The start's refusals of `agent.thinking` say when the model came from `MODEL` in the
  environment (#853).
- `scripts/evacuator.ts` writes adaptive thinking into the recipe for Opus 4.7 and later Opus 4
  models, which refuse the thinking budget it wrote (#853).
