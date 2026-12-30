- When a session switch can't open the session it switches to, because its
  framework can't be made or doesn't start, the host now opens the earlier
  session again, and the switch says what failed (#498, #541). The host was
  left with no session running and the failed one marked active, so asking for
  it again answered `Already on session`, a restart opened it, and texts sent
  to a headless host meanwhile waited for a switch back. If the earlier
  session can't be opened either, the switch says both failures, and
  `/session switch` can try either one. Readline mode goes on after a switch
  that went back, where it ended. A batch run still ends at a failed switch.
- A session switched to is marked active once it has started. A host stopped
  during the switch opens the earlier session at its next start, not the one
  it was switching to.
- A session switch is refused, and the running session goes on, when
  `sessions.json` can't be written. It used to stop the running session first.
  If the file can't be written once the new session has started, that session
  stays open, and the switch and `/session` warn that a restart would open the
  earlier one.
