- An idle headless host can stop and leave a small process in its place that starts
  it again: run `src/sleeper.ts` in place of `src/index.ts`, with `sleep:
  { afterMinutes, wakeBy }` in the recipe. A message from a server in `wakeBy`, a
  heartbeat or reminder, or a connection to its web port or socket wakes it. Needs
  an agent-framework with `McplServerConfig.relay`. See "Sleeping while idle" in
  `docs/DEPLOYMENTS.md`.
