- **Operators and packagers:** the host now depends on
  `@animalabs/agent-framework` `^0.37.2` (was `^0.36.0`) and
  `@animalabs/context-manager` `^0.30.0` (was `^0.29.0`). An install holds one
  copy of each: agent-framework 0.37.2 is the first published 0.37 release
  that admits context-manager 0.30.0 (0.37.0 was tagged and never published,
  and 0.37.1 takes only 0.29). Chronicle and membrane ranges are unchanged.
  The changelogs of agent-framework 0.37.x and context-manager 0.30.0 list
  what each brings; in context-manager 0.30.0, a provider's policy block of a
  compression request is handled as a refusal and the work moves to
  `compressionFallbackModel`.
