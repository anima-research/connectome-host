- Recipe `agent.denyTools`: tools the agent, its subagents and its forks are
  refused at dispatch (agent-framework's `denyToolsAtDispatch`), also when they
  reach them through `channel-mode--set_channel_mode`. The start warns of a name
  no tool has. Extension module factories get the list as
  `ModuleFactoryContext.denyTools`.
