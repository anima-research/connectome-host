- On a Claude subscription the quota comes with every model answer, from its
  rate-limit headers, and the host no longer polls Anthropic's usage endpoint.
  The header, the usage panel, the TUI and the spent-quota hold have the 5-hour,
  weekly and model-scoped windows after the first model call, also for tokens
  whose reads of that endpoint are always refused, and `quota-unreadable` is no
  longer raised for them. The endpoint is read only on a credential action
  (Re-check, Refresh token, Paste new token), once, and not before a
  `Retry-After` it gave has passed.
  - Each window shows its age: in the usage panel always, in the header and the
    TUI from ten minutes on. A window past its reset shows `–` until the next
    answer, and no longer keeps `quota-spent` standing.
  - Replacing the token drops the old one's quota, and a late answer to a call
    sent with the old token doesn't bring it back.
  - Behind a gateway (`ANTHROPIC_BASE_URL`) the numbers are those of the account
    that answered last, and the usage panel says so. A model's own window stays
    until that model answers again, so it may be another account's. When the
    gateway's answers carry no quota, the UIs say that.
  - A window for something other than a known model is shown, but parks nobody.
  - While an agent is parked on a spent window, about one call an hour asks
    whether the quota came back early (behind a gateway, one every ten minutes).
    Before, the usage endpoint was read every few minutes for that.
  - `/quota` gains `now`, `fromAnswers`, `gateway` and `missing`, and its windows
    `readAt` and `spent`. Codex quota is unchanged.
