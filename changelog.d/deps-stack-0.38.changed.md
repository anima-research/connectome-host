- **Operators and packagers:** the host now depends on
  `@animalabs/agent-framework` `^0.38.0` (was `^0.37.2`),
  `@animalabs/context-manager` `^0.30.2` (was `^0.30.0`) and
  `@animalabs/chronicle` `^0.9.0` (was `^0.8.0`). An install holds one copy of
  each: context-manager 0.30.2 and agent-framework 0.38.0 are the first that
  admit chronicle 0.9.0. The membrane range is unchanged. chronicle 0.9.0
  opens a store that 0.8 wrote, and 0.8 opens a store it wrote; opening a
  store reads its log through a buffer, and an append to an indexed list no
  longer rewrites the field index file. Its history queries throw where the
  log can't be read. The changelogs of
  [chronicle 0.9.0](https://github.com/anima-research/chronicle/releases/tag/v0.9.0),
  context-manager 0.30.2 and agent-framework 0.38.0 list what each brings.
