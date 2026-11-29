- If a subagent's context can't be compiled, peek reports `contextError`
  instead of an empty message count and snippet. The Web UI marks retained
  context previews stale after a failed refresh and disables rollback from a
  stale context document until it refreshes successfully.
