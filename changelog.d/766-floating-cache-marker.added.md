- Recipes accept `agent.floatingCacheMarker` (`true` or `false`), passed to
  agent-framework as given for the resident and each subagent. `true` floats
  a cache marker onto the newest message of each tool round, so a turn's
  tool rounds are cached as they grow; it takes effect on kv-unified
  requests on membrane 0.10.0 and later (#766).
