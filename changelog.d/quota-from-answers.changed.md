- On a Claude subscription the quota comes with every model answer, from its
  rate-limit headers, and the host no longer polls Anthropic's usage endpoint.
  The header, the usage panel, the TUI and the spent-quota hold have the 5-hour,
  weekly and model-scoped windows after the first model call, also for tokens
  whose reads of that endpoint are always refused, and `quota-unreadable` is no
  longer raised for them. The endpoint is read only on a credential action
  (Re-check, Refresh token, Paste new token), once, and not before a
  `Retry-After` it gave has passed: an hour at most, and the check after Refresh
  token doesn't wait.
  - Each window shows its age: in the usage panel always, in the header and the
    TUI from ten minutes on. A window past its reset shows `–` until the next
    answer, and no longer keeps `quota-spent` standing.
  - Replacing the token drops the old one's quota, and a late answer to a call
    sent with the old token doesn't bring it back.
  - A successful answer ends the spent state of its model's windows, whatever
    percent it gives them, since a plan with extra usage goes on past 100%. A
    window refused without a percent shows the last one known, else `refused`.
  - Behind a gateway (`ANTHROPIC_BASE_URL`) the numbers are those of the account
    that answered last, and the header, the TUI, the usage panel and the
    `quota-spent` alert say so. A model's own window stays until that model
    answers again, so it may be another account's. A successful answer without
    the quota drops the other numbers. When no answer carries it, the UIs say
    "quota: not reported"; there is no alert for that, so a headless host doesn't
    tell you, and no spent-quota hold.
  - A window for something other than a known model is shown, but parks nobody.
  - While agents are parked on a spent window, each makes about one call an hour
    to ask whether the quota came back early (behind a gateway, one every ten
    minutes). Before, the usage endpoint was read every few minutes for that.
    After "Re-read quota" the next 10-minute slice to end lets a call ask.
  - `/quota` gains `now`, `fromAnswers`, `gateway` and `missing`, and its windows
    `readAt` and `spent`; a window refused with no known percent has no
    `utilization`. Codex quota is unchanged.
