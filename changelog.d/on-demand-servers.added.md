- A recipe's `mcpServers` entry, or one in `mcpl-servers.json`, accepts
  `onDemand: true`: agent-framework stops that stdio server after five idle
  minutes and starts it again at the next call. Set it only for a server that
  keeps nothing, and does nothing, between calls. Needs an agent-framework
  with `McplServerConfig.onDemand`; an older one ignores it.
