- Recipe `agent.denyTools`: tools the agent, its subagents and its forks are
  refused at dispatch (agent-framework's `denyToolsAtDispatch`), also when they
  reach them through `channel-mode--set_channel_mode`. The start warns of a name
  the host doesn't list, which a server's dynamic tool is too, though it is
  refused. Extension module factories get the list as
  `ModuleFactoryContext.denyTools`.
