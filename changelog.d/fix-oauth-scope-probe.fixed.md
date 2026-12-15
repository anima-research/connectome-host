- An inference-only Anthropic OAuth token (`claude setup-token`) is no longer
  reported as rejected when the usage endpoint answers it 403
  `oauth_scope_insufficient`: a check says that only the next model call can
  verify it, and the quota meter's error says it lacks the scope to read quota.
