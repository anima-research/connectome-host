- A subagent's stream routes its `tool:started`, `tool:completed` and
  `tool:failed` events by call id before it reads a trace's `agentName`, so
  it keeps showing a subagent's tool calls when agent-framework names the
  calling agent on those events (agent-framework#1087).
