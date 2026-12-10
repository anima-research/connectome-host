- `connectome quarantine inspect | release | result` reads, and releases one
  record of, a named agent's keyed L1 compression quarantine on the running
  headless host, through a new `quarantine-request` on a socket of its own,
  `quarantine.sock`, so it never takes the place of a connected client. The host
  asks that agent's own strategy (context-manager 0.29.0's
  `inspectCompressionRefusalQuarantine` and
  `releaseCompressionRefusalQuarantine`), which stays the quarantine's only
  writer. A release clears only the generation it names, and only while the
  agent's branch is still the load that `inspect` read; it needs
  `--confirm "waive <key> <generation>"`. It starts no summary and no provider
  call. A release whose answer doesn't come, or that the host answers
  `uncertain`, the command never sends again: `result` reads that generation
  back. An agent whose strategy another agent also holds is refused.
- The compression-quarantine all-clear alert carries context-manager's
  `clearReason`. With `operator-waiver-requested`, it says that a waiver was
  requested during the episode, not that it emptied the quarantine.
