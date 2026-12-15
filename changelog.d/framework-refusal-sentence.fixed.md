- A start the framework refuses on purpose — its agent registry
  (`sessions/<id>/recovery/dendrite-registry.json`), usage totals, host mode,
  tool-result guards or another of its records can't be read or holds the
  wrong shape — is printed as the framework's one sentence and exit 1, as the
  host's own refusals are, once agent-framework throws it as
  `FrameworkStartRefusal`; before, it was `Fatal error:` with a source
  excerpt and a stack, the sentence in the middle, on every restart under a
  supervisor (#809).
