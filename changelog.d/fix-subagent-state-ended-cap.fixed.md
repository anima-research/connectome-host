- The subagent module's persisted state keeps every running subagent but only
  the 100 most recently ended ones (`SubagentModule.PERSISTED_ENDED_LIMIT`).
  The state is rewritten whole on every status change, and keeping every
  subagent ever spawned, with its full task text, made each write grow with
  the resident's lifetime (2.8 MB per write, 16% of one long-lived resident's
  record log). The in-memory table and the agent registry are unchanged, so
  only a restart forgets the older ended entries.
