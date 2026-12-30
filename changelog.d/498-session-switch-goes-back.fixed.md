- When a session switch can't open the session it switches to, because its
  framework can't be made or doesn't start, the host opens the earlier session
  again and the switch says what failed (#498, #541). The host was left with no
  session running and the failed one marked active, so asking for it again
  answered `Already on session`, a restart opened it, and texts sent meanwhile
  got no answer. The earlier session's framework now answers them. If the
  earlier session can't be opened again either, the switch says both failures,
  and `/session switch` can try either one. In readline mode a failed switch no
  longer ends the host.
