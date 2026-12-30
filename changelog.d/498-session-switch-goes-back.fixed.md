- When a session switch can't open the session it switches to, because its
  framework can't be made or doesn't start, the host now tries to open the
  earlier session again, and the switch says what failed (#498, #541). The host
  was left with no session running and the failed one marked active, so asking
  for it again answered `Already on session`, a restart opened it, and texts
  sent to a headless host meanwhile waited for a switch back. If the earlier
  session can't be opened either, the switch says both failures, and
  `/session switch` can try either one. Readline mode goes on after a switch
  that went back, and refuses what is typed while a switch is under way, where
  each ended the host. A fleet parent's agent, whose commands carry no
  `corrId`, is told that a switch failed.
