- An inference-only Anthropic OAuth token (`claude setup-token`) is no longer
  reported as rejected when the usage endpoint answers it 403
  `oauth_scope_insufficient`; the quota meter's error now names the missing scope.
