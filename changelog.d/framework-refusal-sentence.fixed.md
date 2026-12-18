- A start the framework refuses on purpose — its agent registry
  (`sessions/<id>/recovery/dendrite-registry.json`), usage totals, host mode,
  tool-result guards, deferred context writes, persisted agent settings,
  coalescing receipts, MCPL checkpoint trees or a server's host-managed state
  can't be read or holds the wrong shape — is printed as the framework's one
  sentence, with the cause's words on a second line where the sentence
  doesn't carry them, and exit 1, as the host's own refusals are, once
  agent-framework throws it as `FrameworkStartRefusal` (agent-framework#1109);
  before, it was `Fatal error:` with a source excerpt and a stack, the
  sentence in the middle, on every restart under a supervisor (#809).
