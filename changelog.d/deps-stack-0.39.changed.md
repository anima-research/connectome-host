- **Operators and packagers:** the host now depends on
  `@animalabs/agent-framework` `^0.39.0` (was `^0.38.0`),
  `@animalabs/context-manager` `^0.31.0` (was `^0.30.2`) and
  `@animalabs/membrane` `^0.11.0` (was `^0.10.4`). An install holds one copy
  of each: context-manager 0.31.0 and agent-framework 0.39.0 are the first
  that admit membrane 0.11.0. The chronicle range is unchanged. An agent on a
  passthrough strategy is no longer sent a tool result without its call, and
  on GPT-5.6 and later through the OpenAI API a request carries the cache
  breakpoints its strategy places. The first request after the upgrade can
  differ from the last one before it, which misses the provider's cache once.
  context-manager's new `compressionMergeSplitFallback` isn't a recipe key
  yet. The changelogs of
  [membrane 0.11.0](https://github.com/antra-tess/membrane/releases/tag/v0.11.0),
  context-manager 0.31.0 and agent-framework 0.39.0 list what each brings.
