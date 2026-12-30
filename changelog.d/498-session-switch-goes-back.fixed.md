- When a session switch can't open the session it switches to, because its
  framework can't be made or doesn't start, the host now tries to open the
  earlier session again, and says what failed (#498, #541). The host was
  left with no session running and the failed one marked active, so asking for
  it again answered `Already on session`, a restart opened it, and texts sent
  to a headless host meanwhile waited for a switch back. If the earlier
  session can't be opened either, the switch says both failures, and
  `/session switch` can try either one. Readline mode goes on after a switch
  that went back, where it ended. A batch host still opens nothing again: a
  failed switch in its input ends the run, and one from its Web UI is reported
  to the page.
- A session switched to is marked active once it has started. A host stopped
  before the switch has installed the new framework opens the earlier session
  at its next start, not the one it was switching to.
- A session switch is refused before the running session is stopped when
  `sessions.json` is missing or can't be opened for writing. `/session switch`
  used to stop the running session before it failed on a read-only file, and
  `/session new` replaced a missing file with one that listed only the new
  session. If the choice can't be saved once the new session has started, that
  session stays open, and the switch and `/session` warn that a restart
  wouldn't open it.
- `/session delete` refuses a session while the host still holds the store it
  opened for it, as after a switch to it that failed or a framework that didn't
  stop.
