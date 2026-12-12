- Recipes accept `agent.floatingCacheMarker` (`true` or `false`), passed to
  agent-framework as given for the resident and each subagent. On
  `anthropic` and `bedrock`, with the native formatter and prompt caching
  on, `true` lets a kv-unified resident's tool loop float a cache marker
  onto the newest message of each round, where membrane's default leaves it
  off. Subagents never run kv-unified and float by default, so for them only
  `false` changes anything. Placement is best-effort, and at the default 1h
  TTL it pays off on turns with several tool rounds (#766).
