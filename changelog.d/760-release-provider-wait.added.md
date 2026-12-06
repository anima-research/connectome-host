- **`/release-provider-wait [agent] [model|*]`** lifts a provider wait (a
  lone `*` is every model of the host's agent): the
  stated retry-after agent-framework records after a provider usage limit and
  keeps across restarts. It calls the framework's release, which records the
  override, the same release agent-framework's `host.releaseProviderWait` and
  `release-provider-wait` host command make. It lists what the release
  lifted, including a wait the agent's compression lane held, which the
  framework's receipt doesn't list. If the lane's method can't be read or
  wrapped (a read-only method on the strategy), the release still goes ahead
  and says the lane's part is unknown. It is refused while a session switch
  is under way or the host is quiesced for a release switch. Only the host's console (TUI, readline, piped)
  and a full Web UI client can give it. A headless socket's client, a fleet
  parent and a read-only observer are refused, whatever their frame carries.
  A Web UI on loopback with no `basicAuth` is a full client without
  credentials, as it already is for every other command (#760).
- **Web UI:** while a provider wait holds an agent, its alert row shows the
  model, until when, and when it was set, read from the health snapshot. The
  row goes once no wait holds the agent. A row for an agent the snapshot no
  longer lists (a disposed fork) keeps its words but has no Release button. A client the host has welcomed as
  full-authority gets a Release button on the row. The strip shows it only
  while the client is full-authority, so a page that has just loaded, or one
  that reconnected as an observer, shows none. The button sends the agent
  and model as recorded, so a model with a space in its name is released as
  itself. It also sends the session the row was read in (`/healthz` now
  carries `sessionId`), and the host refuses it once another session is
  open. The host's answer, a release or a refusal, shows as its own row in
  the alert strip, so it is seen with chat hidden. If no answer comes within
  15 s, or the socket closes first, the row reads "No answer from the host
  yet; check the wait" rather than a refusal, since the host may still have
  released. An answer that comes later isn't written to the strip; it shows
  in the transcript as any command answer or error does, and the next health
  read shows whether the wait is still held.
