- `set-token` with a different token drops what was known of the old one's
  quota: the meter starts over and reads at once, and unless the provider
  rejects the new token, the retry-after waits stated to the old one are
  lifted. An old spent window no longer holds the agent until its reset.
  Any different token counts as another subscription's.
