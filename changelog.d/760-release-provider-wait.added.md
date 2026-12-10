- **`/release-provider-wait [agent] [model|*]`** lifts a provider wait (a
  lone `*` is every model of the host's agent): the
  stated retry-after agent-framework records for any provider error that
  states one (a usage limit, or an ordinary 429/529 retry-after) and keeps
  across restarts. It calls the framework's release, which records the
  override, the same release agent-framework's `host.releaseProviderWait` and
  `release-provider-wait` host command make. It lists what the release
  lifted. agent-framework also offers the release to the agent's compression
  lane, whose pause is most often its cached copy of the framework's own
  wait; when the lane lifts it, the answer says its pause was lifted too,
  without counting it as another wait, and a release that lifted only the
  lane's pause doesn't read as "nothing was released". If the lane's method
  can't be read or wrapped (a read-only method on the strategy), or throws,
  the release still goes ahead and says the lane's part is unknown. It is refused while a session switch
  is under way or the host is quiesced for a release switch. Only the host's console (TUI, readline, piped)
  and a full Web UI client can give it. A headless socket's client, a fleet
  parent and a read-only observer are refused, whatever their frame carries.
  A Web UI on loopback with no `basicAuth` is a full client without
  credentials, as it already is for every other command. agent-framework's
  own ways in are unchanged: its API's `host.releaseProviderWait`, and its
  `release-provider-wait` host command for an MCPL server the recipe gives
  `allowHostCommands: true`; those skip the host's switch refusals (#760).
- **Web UI:** agent-framework's `provider-wait` alert row now has Release
  buttons, and keeps agent-framework's words, including its alert on a run of
  short waits, until it is dismissed. It offers only the waits now holding
  the agent on the model its alert named, and any that agent-framework would
  alert on itself; each button names its model, and a change of buttons
  alone keeps the row's place in the strip. Where no such row has come (a page
  loaded after the alert), a wait agent-framework would alert on itself, one
  held until released or for more than an hour, gets a row of its own: the
  model, until when, and when it was set, read from the health snapshot. A
  shorter wait, a provider's ordinary retry-after, gets no row. That row
  goes once the snapshot lists no such wait for the agent. While the
  recorded waits can't be read, agent-framework holds every model, listed as
  a wait on `*`. agent-framework takes `*` as every model, so a wait on `*`
  has a "Release all models" button whose confirmation says every model.
  agent-framework marks that hold only by its words (held until released,
  and a reason starting "recorded provider waits could not be read (…"),
  and a provider's own error text can read the same, so the row quotes the
  wait's reason rather than saying the records can't be read. For a wait
  that reads so, the confirmation says that if it is that hold, the
  release lasts only until the host restarts, and that the host's answer
  tells which it was ("in-process override" for that hold, "recorded" for
  a recorded wait, or "pending", which a restart may undo, when the
  release's record has not landed yet).
  Provider-wait rows and Release answers are dropped when another session is
  shown, and the new session's are read at once. No provider-wait row is
  planned before the page's first welcome (the page reads health before the
  socket is welcomed, and that read may be another session's); the first
  welcome reads them. A health read without a session stamp (an observer
  without the `ops` scope reads `sessionId` blank) that was in flight when
  a welcome came plans no provider-wait row either; the next read does. The snapshot lists
  only agent-framework's own waits, not one that only the agent's
  compression lane holds; `/release-provider-wait` lifts that one too. A row for an agent the snapshot no
  longer lists (a disposed fork) keeps its words but has no Release button. A client the host has welcomed as
  full-authority gets a Release button on the row. The strip shows it only
  while the client is full-authority, so a page that has just loaded, or one
  that reconnected as an observer, shows none. The button sends the agent
  and model as recorded, so a model with a space in its name is released as
  itself. It also sends the session the row was read in (`/healthz` now
  carries `sessionId`; a `?scope=<child>` answer doesn't), and the host
  refuses it once another session is open. The host's answer, a release or
  a refusal, shows on a row of its own in the alert strip, so it is seen
  with chat hidden. There is one such row for each agent, and the agent's
  latest Release writes it: a Release of another of its models replaces
  it. If no answer comes within
  15 s, or the socket closes first, the row reads "No answer from the host
  yet; check the wait" rather than a refusal, since the host may still have
  released. An answer that comes later isn't written to the strip; it shows
  in the transcript as any command answer or error does, and the next health
  read shows whether the wait is still held. An answer to a Release clicked
  before the page last showed another session goes to neither, however
  many Releases came since. Every row of the alert strip,
  not just this one, now wraps a long message onto further lines instead of
  cutting it off. Its buttons, and the credential buttons in the Health
  panel, wrap too.
