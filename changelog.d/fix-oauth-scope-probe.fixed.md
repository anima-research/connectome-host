- An inference-only Anthropic OAuth token (one from `claude setup-token`) is
  no longer reported as rejected. The usage endpoint answers such a token 403
  with `oauth_scope_insufficient`; the credential probe now takes that answer
  as an accepted token, so pasting one with "Use another token" or re-checking
  it no longer ends in `auth-rejected`. The quota meter still can't read its
  windows, and its error now says the token lacks the scope rather than only
  "HTTP 403".
