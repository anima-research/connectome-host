- The start refuses a recipe whose `agent.thinking` asks a thinking budget (`type: "enabled"`,
  or no `type`, which means the same) of a model Anthropic's Models API says takes none, such
  as Opus 5.6, and says what to write instead (#853). Until now the host started and every
  turn that sent the budget failed with a 400. It still starts, with a warning, when the session's saved
  `reasoning_enabled` setting is on and the model takes adaptive thinking, since that goes in
  the recipe's place; `/session new` and `/session switch` then refuse a session where it
  isn't on. Nothing changes where the Models API's facts aren't known (`MODEL_FACTS=off`,
  another provider), or where the block sends no budget: `enabled: false`, a budget under
  1,024, the `anthropic-xml` formatter, Fable and Mythos.
- The start's refusals of `agent.thinking` say when the model came from `MODEL` in the
  environment (#853).
- `scripts/evacuator.ts` writes adaptive thinking into the recipe for Opus 4.7 and later Opus 4
  models, which refuse the thinking budget it wrote (#853).
