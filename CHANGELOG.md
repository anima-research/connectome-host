# Changelog

Entries land with the change that causes them, as fragment files in
[`changelog.d/`](changelog.d/) that are folded into a version section at
release time — see [CONTRIBUTING.md](CONTRIBUTING.md#changelog).

## Unreleased

## 0.33.0 — 2026-12-21

### Added

- Recipe `agent.denyTools`: tools the agent, its subagents and its forks are
  refused at dispatch (agent-framework's `denyToolsAtDispatch`), also when they
  reach them through `channel-mode--set_channel_mode`. The start warns of a name
  the host doesn't list, which a server's dynamic tool is too, though it is
  refused. Extension module factories get the list as
  `ModuleFactoryContext.denyTools`.

- Recipe `mcpServers.<id>.tokenCommand`: a program and its arguments that
  prints a `url` server's token. It runs for every connection to a ws(s)
  server, so a single-use token works there, and for an http(s) server at first
  use and after a 401, or up to three times a request while it fails and no
  `token` is set. An agent's own overlay can't set it.

- A module factory's context carries `agentName` and `strategyFactory()`, which
  builds a new instance of the agent's context strategy, so a module that forks
  the agent can give the fork the agent's folding.

### Changed

- **Operators and packagers:** the host now depends on
  `@animalabs/agent-framework` `^0.38.0` (was `^0.37.2`),
  `@animalabs/context-manager` `^0.30.2` (was `^0.30.0`) and
  `@animalabs/chronicle` `^0.9.0` (was `^0.8.0`). An install holds one copy of
  each: context-manager 0.30.2 and agent-framework 0.38.0 are the first that
  admit chronicle 0.9.0. The membrane range is unchanged. chronicle 0.9.0
  opens a store that 0.8 wrote, and 0.8 opens a store it wrote; opening a
  store reads its log through a buffer, and an append to an indexed list no
  longer rewrites the field index file. Its history queries throw where the
  log can't be read. The changelogs of
  [chronicle 0.9.0](https://github.com/anima-research/chronicle/releases/tag/v0.9.0),
  context-manager 0.30.2 and agent-framework 0.38.0 list what each brings.

### Fixed

- A shared instructions document (`modules.instructions`) longer than `maxBytes` is no longer cut quietly. The injected block now opens, after its header, with a notice that only the first N of the M bytes of the named file follow, so the agent reads it before the partial text (the `[truncated: first N of M bytes]` marker at the end stays), and the host writes one log line and raises one `instructions-truncated` ops alert in a session while the file is over the cap, a status-tier notice by default, which `instructions-truncated-clear` stands down once the file fits again. Before, the end marker was the only sign, so a document mostly past the cap could go unnoticed for days (#840).

- A fork whose parent runs a context budget over 100k gets room for that
  parent's context up to the subagent launch cap and its own model's window,
  so a resident whose recent window is over 100k can fork. The copy is sized
  as the fork prices it, so it isn't summarized again at launch when the
  parent can fold it to the fork's recent window.

- A spawned subagent gets its parent's context budget instead of the default,
  so its run no longer ends with "no summary covers" when large tool results
  are still waiting for their summaries, as far as that budget holds them. On
  Anthropic's own API it goes up to the subagent's model's window. On another
  provider, or for a model whose window isn't known, it goes up to the
  subagent launch cap. The recent window stays at 80,000 tokens.

- The fleet's flap window, its reopen window and the armed update's retry are measured on the monotonic clock. Before, all three compared wall-clock stamps with now, so a step back by D (a first NTP sync, a restore from a snapshot, a manual correction) kept the auto-restart attempts still counted at the step "within 60s" for D longer: a child restarted three times within a minute before the step that crashed again within D was left down as having flapped, with a `fleet--status` reason that wasn't what happened, and any child restarted before the step waited 3 s or 10 s for its next restart instead of 1 s; a child whose connection closed long after the host had connected to it again was treated as having closed again within 30 s, and left closed; and an armed update switch tried once waited D longer than its interval for the next try, while a step forward brought it sooner. Now attempts, the reconnect and the last try are stamped on the monotonic clock, and the headless host's idle confirmations, which the armed try waits behind, are read on it too (#764).

## 0.32.0 — 2026-12-16

### Breaking

- **Operators and recipe authors whose MCPL server `access` or `modules.identity.audience` names, after its `@`, a home that is none of the host's (`modules.identity.home` and `homes`):** the host now refuses to start on such a recipe, naming the server, the access, the homes it has and the way out, before extensions load or the binding probe sends anything; `mcpl_deploy` refuses such an access before saving, in the agent's words; and an entry an earlier `mcpl_deploy` saved in the agent overlay is named by a `[mcpl]` line at start, not refused, since the agent can deploy it again. Before, such an access (a typo like `docs@id.exmaple`, or `svc@`) loaded, the identity module refused it at every dial, and the server was dialled without it, with its `token` or none (only one with `credentialRequired: true` failed), which nothing said at start (#754). **Migration:** correct the home after the `@`, drop it for the default home (`modules.identity.home`; with none there, `IDENTITY_HOME`, else `id.animalabs.ai`), or add the home to `modules.identity.homes`. **Unchanged:** hosts without `modules.identity`, every access naming one of the host's homes or none, a stdio (`command`) server, whose access agent-framework never uses, at start, in the overlay line and in `mcpl_deploy`, a server the agent overlay unloads or replaces (the overlay's entry is what the boot reads), a server the recipe names by id alone still loads (its definition is read from `mcpl-servers.json` as at every start), and its access is checked like any other's, and `""` as an access or audience.

### Added

- Recipes accept `agent.floatingCacheMarker` (`true` or `false`), passed to
  agent-framework as given for the resident and each subagent. On
  `anthropic` and `bedrock`, with the native formatter and prompt caching
  on, `true` lets a kv-unified resident's tool loop float a cache marker
  onto the newest message of each round, where membrane's default leaves it
  off. Subagents never run kv-unified and float by default, so for them only
  `false` changes anything. Placement is best-effort, and at the default 1h
  TTL it pays off on turns with several tool rounds (#766).

### Fixed

- Adaptive thinking goes by what Anthropic's Models API said of the model at start (#696's facts, `thinking.types.adaptive`) where the host decides it: the config `reasoning_enabled` sends, the drop control and the progress-notes display the host adds to a request that carries none, and the thinking-binding probe. The host's own list stands in for a model the facts don't cover: the read failed, `MODEL_FACTS=off`, another provider, or a model the start's read doesn't name (a subagent's model override, a strategy's `compressionModel`, the judge's and `modules.fetch`'s models). A recipe's `agent.thinking` goes to the model as written, as it always did; one that asks `type: "adaptive"` of a model the facts say takes none is refused at start by `[fit]`, with a way out the same facts allow, where before every call got a 400 (except on Fable and Mythos ids, where membrane sends none of the block and there is nothing to refuse). The drop control is one decision across the adapter, the agent config and the probe, so a model that can't carry it is told `dropBlock: false` rather than sent a config to refuse; the probe makes no call for a model the API lists no thinking type for, unless the host's table says it thinks with no config, in which case it is probed with none. The `[reasoning] … not sent` line says which reading refused (the API lists no adaptive type; the API's facts say nothing of it; no facts at all), and says instead that a recipe's config goes as written where one does.

- **A headless host's `console.error` and `console.warn` lines reach
  `data/headless.log`**, where `/bug` reads a headless host's error tags and
  shapes from, from the moment the data directory is set up: agent-framework's `Failed to
  connect MCPL server …`, `[mcpl] … tools/list failed`, `[gate]` and
  `[inference-failed]` lines, the host's own `[mcpl]` warnings, and
  `[update]`'s warnings and errors among them, which Bun's console writes past
  the stderr redirect, to the supervisor's stderr only. Lines said before the
  log is open are held (up to 1,000 console calls, with a count of any more)
  and written after the run's session marker, so `/bug` counts them as this
  run's; a host that fails before its headless runtime is up leaves its lines
  on stderr, as before. Before, that file held the runtime's own lines alone
  and a `/bug` report from a headless host said `tags: none` whatever the host
  had been through. The lines still print to the supervisor, and to a fleet
  child's `startup.log`, as they did; `console.log`, `info` and `debug` go
  there alone, as before. Since the file now takes the warnings and errors said
  from then on,
  it is rolled over to `headless.log.1` (one generation kept) past 64 MiB, at
  a start and live; an exit right after a live rollover still waits for the
  retired file's last lines, a log deleted or moved from under the host is
  opened anew within a MiB of lines (the host renames only the file it is
  writing, so a rotator's file is never moved over the rotated one), a
  reopen that fails is tried again a MiB on, a file truncated under the host
  is counted from its real size within a MiB (so a `copytruncate` rotation
  doesn't make the host roll over a small file onto the rotated copy), a
  start whose `headless.log` can't be opened runs with its lines on stderr
  (each line once) and says so once rather than failing, and `/bug` reads
  `headless.log.1` back to its marker after a live rollover, within the
  same 4 MiB, saying when that cut the run short — and says so too when the
  session opened after a reopen with no rollover, since the run's earlier
  lines are then elsewhere. Nothing rotated
  the file before.

## 0.31.0 — 2026-12-10

### Breaking

- **Operators and recipe authors whose identity home (`modules.identity.home`, `homes` or `IDENTITY_HOME`) isn't spelled as a host name, or whose `modules.identity.audience` or an MCPL server's `access` is `"@<home>"`:** the host now refuses to start on such a value, naming it and what it takes, where before it started and the identity calls or the dials failed later. A home is a host name as it stands in `https://<home>/`: a URL, a path, an `@`, upper case, a default `:443` or a Unicode domain is refused (for upper case, `:443` and a Unicode name the refusal says what the spelling reaches); an audience or access of `"@<home>"` names no service. Before, an empty home wrote a key pair for a home that doesn't exist and sent the agent's registration to `https:///enroll`, and a URL-shaped home sent it to `https://https://<home>/enroll`, each telling the agent to call again; a home with an `@` could never be addressed. An empty `IDENTITY_HOME` now takes the default, `id.animalabs.ai`; before, it was taken as the home `""`. `mcpl_deploy` refuses an `access` of `"@<home>"` when called, and an access saved by an earlier `mcpl_deploy` is named by a `[mcpl]` line at start. **Migration:** spell the home as the refusal names it; a registration recorded under the old spelling stays with that spelling, so after changing it, enrol again with a new invitation. Give an access or audience its service name before the `@`. **Unchanged:** a host name as `https://<home>/` gives it back (a port other than 443 included), every registration recorded under such a spelling, `""` as an access or audience (none), and every access or audience with a name before its `@`.

- **Operators of a resident on a Claude model that binds its thinking (Fable 5.1 and 5.2, Opus 5.5, Sonnet 5.5, Haiku 5.5, the Mythos models, or a Claude model the host doesn't list), whose recipe leaves memory settings out:** the host's defaults for those models changed, to the settings that such residents run. On an account that enforces the binding, such a model loses the thinking behind every reply after a fold's first change, so the new defaults fold seldom, and far each time. Each applies only where the recipe doesn't set the value itself:
  - `agent.contextBudgetTokens` is 830k (was 300k) where the host knows the model's window, on Anthropic's API, held under the window less the system prompt and 32k for the tools as before. Elsewhere it stays 300k. So once the conversation is that long, a request carries about 800k tokens of it, with the system prompt and the tools on top. With prompt caching on, nearly all of that is read from the cache. `agent.maxStreamTokens`, which is the budget plus 20k when the budget is left out too, follows it.
  - `agent.maxTokens` is 32,000 (was 16,384) where the recipe leaves `agent.contextBudgetTokens` out too. Beside a budget of its own it stays 16,384, so that budget keeps the room it had. A subagent launched with no `maxTokens`, under a recipe with no `modules.subagents.defaultMaxTokens`, takes its parent's, so it gets the 32,000 too, whatever its own model.
  - `agent.strategy.recentWindowTokens` is 40% of the budget up to 100k (was 40% of the budget, 120k at 300k).
  - The standard `kvUnified` block has `policy.budgetHighRatio` 0.71 (was 0.85), `policy.budgetOverLambda` 16,000 (was 4,000), `adoptEpsilon` 12,000 (was 3,000) and `thinkingLambda` 4 (was unset). The layout holds while recent thinking is live, and a fold lands at 60-71% of the budget.
  A resident's layout can change at its first compile after the upgrade, which writes its prompt cache once. To keep what it had, set `"contextBudgetTokens": 300000` and `"maxStreamTokens": 320000` under `agent`, `"recentWindowTokens": 120000` under `agent.strategy`, and a whole `kvUnified` block there: every field as `standardKvUnifiedConfig` in `src/framework-strategy.ts` gives it for the model, with those four set back and no `thinkingLambda`. With the budget set, `maxTokens` is 16,384 again, and the stream ceiling needs its own line since its default beside a set budget is 150k. Every other model's defaults are unchanged: OpenAI's and Gemini's, and Claude up to Fable 5 and Opus 5.

### Added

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

- Add opt-in `modules.notices.home`: fixed Zulip status/incident topics through
  the existing authenticated MCP connection, without model turns or locus/open
  changes. Includes explicit operator-attested/unverified realm and self-echo
  preflight declarations, bounded private delivery state and per-record no-retry
  uncertainty. New observations queue during delivery, including possible
  connector echoes; overload drops only newly arriving work while at capacity.
  Inference completion can close a matching hard-down or context-maintenance
  failure. No turn closes the process-wide off-path refusal: it is keyed
  apart from every agent subject and shown as `subject=host`, repeats count
  on one incident, and it stays tracked until an explicit clear, eviction,
  restart or session switch, with no recovery post otherwise. An ended
  agent's tracked incidents close with a `subject-ended` record each, not a
  recovery. Alerts arriving after the agent ends can stay tracked, and an
  ending child can close a same-named unknown-kind server incident;
  `mcpl-down` incidents stay open.
  Framework-wide incidents are keyed apart from every agent and
  survive agent turns and ends, even for an agent named `framework`; so does
  the `host` off-path refusal, even for an agent named `host`.
  Status reports tracked incidents, including after delayed incident delivery
  or an uncertain status, not routine turns.
  The host gives accepted work a bounded drain before framework teardown, while
  the connector is still open. Sends share five seconds; if the drain is still
  pending after about six seconds, framework teardown starts and closes MCP
  connections in parallel with module stops. The timeout does not cancel
  a pending write or send. Stopping an installed framework waits for pending
  journal I/O. Failed setup or an abandoned switch gives the new home the
  same drain, then uses a five-second budget for each of the framework's
  teardown waits and the store cleanup from [#715](https://github.com/anima-research/connectome-host/pull/715).
  Incident tracking and delivery evidence use finite retention windows;
  long subject labels repeated in status snapshots can
  push a save over the 2 MiB cap and disable home delivery for the run. Host
  startup and session switch rename existing journal and staging entries aside
  without following symlinks or reading journal contents. Incident IDs start fresh:
  an incident may be reported again, and its later clear may not match.
  The journal, Zulip display and attachment use only fixed labels, dates, IDs
  and counts, never diagnostic free text, plus subject labels; the one
  exception is a refusal post's text, which passes the provider's refusal
  category through verbatim when it is at most 64 characters of
  `[A-Za-z0-9._-]` (not in the journal or attachment). That category shows
  in a code span, so no autolink or mention can form; any other value reads
  "invalid or too long", and a missing one "No provider category supplied.".
  A main-turn `refusal` whose category is `unknown` adds "(older Agent
  Framework releases also send this when none was supplied)". Off-path
  refusals read "Background model request refused.". The configured
  host agent name and known MCP server IDs can appear verbatim, including
  agent-deployed server IDs loaded from the runtime MCP overlay after a
  restart. Framework-wide incidents and a child named `framework` both
  show as `subject=framework`
  but have distinct incident keys. Missing subjects show as `none`; other
  names show as `unlisted-` and a 12-hex-digit incident-key prefix. Status
  lists each tracked incident's kind and subject. A receipt whose attachment
  URLs are not on `declaredRealm` is recorded uncertain. Supported connectors:
  upstream `anima-research/zulip_mcp` `main` at `bd500ba8`, and the
  `theaspirational/zulip_mcp` fork at `61298a12` (nullable schemas and tagged
  receipt IDs). Legacy notices are unchanged when home is omitted;
  live connector/realm/echo qualification and activation remain operator work.
  Known limits: on macOS 26, the drain's five-second send budget can exhaust
  launchd's five-second service exit window, so SIGKILL can land before
  framework teardown begins. A connector that reconnects while handling every
  home send, with every send uncertain, repeats status sends with no retry limit (the
  status topic can show repeated posts and stderr logs each uncertain send) until a
  status is acknowledged, the reconnects stop or the host stops. A `refusal` or
  `context-refusal` incident is not closed by `inference:completed` alone, as
  it is in legacy notices; it stays in the tracked incident IDs of later status
  posts until a matching turn end or clear, eviction, restart or session switch.
- Recognize home-notice log prefixes in bug reports.

- `connectome quarantine inspect | release | result` reads, and releases one
  record of, a named agent's keyed L1 compression quarantine on the running
  headless host, through a new `quarantine-request` on a socket of its own,
  `quarantine.sock`, so it never takes the place of a connected client. The host
  asks that agent's own strategy (context-manager 0.29.0's
  `inspectCompressionRefusalQuarantine` and
  `releaseCompressionRefusalQuarantine`), which stays the quarantine's only
  writer. A release clears only the generation it names, and only while the
  agent's branch is still the load that `inspect` read; it needs
  `--confirm "waive <key> <generation>"`. It starts no summary and no provider
  call. A release whose answer doesn't come, or that the host answers
  `uncertain`, the command never sends again: `result` reads that generation
  back. An agent whose strategy another agent also holds is refused.
- The compression-quarantine all-clear alert carries context-manager's
  `clearReason`. With `operator-waiver-requested`, it says that a waiver was
  requested during the episode, not that it emptied the quarantine.

- A recipe's `kvUnified` block takes `pressureMergeMaxCandidates`, the
  context-manager 0.30 cap on the merge what-ifs a pick evaluates when no cut
  fits the nominal budget: a whole number of 0 or more, 16 unless set, and 0
  turns pressure merges off.

### Changed

- **Operators and packagers:** the host now depends on
  `@animalabs/agent-framework` `^0.37.2` (was `^0.36.0`) and
  `@animalabs/context-manager` `^0.30.0` (was `^0.29.0`). An install holds one
  copy of each: agent-framework 0.37.2 is the first published 0.37 release
  that admits context-manager 0.30.0 (0.37.0 was tagged and never published,
  and 0.37.1 takes only 0.29). Chronicle and membrane ranges are unchanged.
  The changelogs of agent-framework 0.37.x and context-manager 0.30.0 list
  what each brings; in context-manager 0.30.0, a provider's policy block of a
  compression request is handled as a refusal and the work moves to
  `compressionFallbackModel`.

- Off-path refusal alert messages no longer end with "— likely
  compression/summarizer": the shared adapter cannot tell which caller made
  the request. This reaches every host, with or without Service Home, wherever
  the alert message shows (TUI, Web UI health, `failures.log`, ops webhook).

### Fixed

- Stop the new framework with a five-second shutdown budget when post-create
  setup fails during a session switch or at boot, including when committing the
  release at boot fails. If the stop fails or times out, log it and close the
  store if still open, without hiding the original error (#714).

- The subagent module's persisted state keeps every running subagent but only
  the 100 most recently ended ones (`SubagentModule.PERSISTED_ENDED_LIMIT`).
  The state is rewritten whole on every status change, and keeping every
  subagent ever spawned, with its full task text, made each write grow with
  the resident's lifetime (2.8 MB per write, 16% of one long-lived resident's
  record log). The in-memory table and the agent registry are unchanged, so
  only a restart forgets the older ended entries.

## 0.30.0 — 2026-12-02

### Added

- `modules.identity.homes` lists further home nodes beside `home`, and the
  agent can register with each: every home has a key and a registration
  record of its own (`identity-key.<home>.pem` and `.json` beside the first
  home's). An MCPL server's `access` and an `identity--request` service are
  of `home` unless they name another home, as `"<name>@<home>"`. With
  several homes `identity--accept_invite` takes `home`, and
  `identity--status` shows the agent's standing with each. With one home,
  the identity tools' descriptions and what they answer are worded as
  before.

- Add autobiographical-only `compressionInstructions.templates` with shared
  Context Manager validation; templates need no preset and omitted slots
  preserve built-ins. Frontdesk and passthrough reject this option. Unrelated
  strategy keys retain existing admission and retired-field warnings.
  When this option is present, construction rejects separate host/framework
  Context Manager classes with a deduplication error rather than silently
  dropping templates. Custom extension factories keep their own contract.
  See `docs/compression-instructions.md` for slot usage, scope and dependency
  compatibility.
- The agent memory guide keeps its advice for residents on the default
  instructions and advises residents whose recipes set `compressionInstructions`
  to read summaries with the recipe's framing in mind. The built-in
  instructions are unchanged for recipes without templates.

### Changed

- A recipe with `modules.instructions` at `position: "beforeUser"`, deprecated
  in 0.25.0, gets a `[deprecated]` line at start saying so and what the
  position costs (a request rebuilt mid-turn can put the block between a tool
  call and its result; it moves as `"afterUser"` does, missing the prompt cache
  whenever a newer user message arrives), as `modules.mcplAdmin.surface` and
  `conversations` do. Until now the README, the changelog and the recipe type
  said so, but startup didn't.

- An identity registration stays with the home that holds it. The key file
  (`IDENTITY_KEY_FILE`, or `identity-key.pem` in the data dir) belongs to
  the home its record names, so a recipe whose `modules.identity.home`
  changes no longer pairs the old home's key and record with the new home:
  the new home gets a key of its own and can be registered with, and the
  old registration is used again once the recipe names its home, as `home`
  or in `homes`.
- In an MCPL server's `access`, in `modules.identity.audience` and in an
  `identity--request` service, what follows the last `@` names the home.
  A name that held an `@` for another reason was sent whole to the one
  home, and is now refused unless what follows the `@` is one of the
  host's homes.
- Only a host whose home is `id.animalabs.ai` knows the `orrery` and
  `eidoverse` services before the home's directory answers. A host with
  another home lists what that home's directory lists, where it used to
  list those two at their animalabs addresses as well. Where that
  directory hasn't answered and nothing else is known of the home's
  services, `identity--request` says its service list couldn't be read,
  not that there's no such service.

### Fixed

- `/budget` refuses an argument that doesn't come to a whole number of
  tokens, naming it, as it refused `-5` and `abc`: it takes digits with an
  optional decimal part, an optional leading `+` and an optional `k`/`m`
  (`200000`, `150k`, `1.5m`, `.5k`, `200000.0`); exponents (`1e5`), other
  signs, separators (`200,000`, `200 000`, `200_000`) and trailing words are
  refused, the whole argument with them. Before, `parseInt` read `1e5` as 1,
  `200,000` as 200 and `150abc` as 150, and `200 000` lost everything after
  its first word, and the command set that for every agent, confirming it as
  a success. The confirmation and the listing show the exact count beside the
  rounded one where rounding hid it (`1.0k (1,001)`).

- If a subagent's context can't be compiled, peek reports `contextError`
  instead of an empty message count and snippet. The Web UI marks retained
  context previews stale after a failed refresh and disables rollback from a
  stale context document until it refreshes successfully.

- **A model's window and maximum output are read from Anthropic's Models API
  at start**, once per model the recipe names (the resident's, the subagents'
  default, retrieval's), and kept in `data/model-facts.json`. The recipe loads
  against the host's own table alone; then the kept facts are loaded, this
  start's read replaces what it could read, and the fit is decided once, on
  those: a recipe whose budget passes the model's window is refused at that
  start, and where the refusal rests on the kept file rather than this
  start's read, the line names the file, the read's date and `MODEL_FACTS=off`
  as the way to start without it. So the `[fit]` check and the default
  context budget know a model released after this host from its first start,
  where before they knew only the models in the host's own table
  (`model-limits.ts`, with the dates someone read the docs in its comment),
  and a new model ran with no known window until a row landed (#693). The
  table stands where the API can't be read: no credential, a gateway that
  doesn't serve it, a model it doesn't know, or no network, each said once;
  a kept entry is checked as the API's answer is, so a damaged file doesn't
  stand in for the table. The read also keeps what the API says of the
  model's effort levels, thinking types and lifecycle; a model past `active`
  is said at start with its retirement date. `MODEL_FACTS=off` turns the load
  and the read off; behind a gateway (`ANTHROPIC_BASE_URL`), which may not
  serve the endpoint, the read runs only with `MODEL_FACTS=on`.

- A subagent's own requests now carry the recipe's prompt-caching settings
  as the resident's do: an explicit `agent.promptCaching` reaches every spawn
  and fork, a Bedrock subagent on a model the caching gate denies sends no
  `cache_control` on its turns, and `agent.cacheTtl` is forwarded where the
  provider takes it (#339). Before, spawn and fork built their agent config
  without either, so agent-framework's default (caching on) applied to
  subagents under a caching-off recipe. A subagent's compression calls still
  take the host's one membrane default, set from the resident's model.

- **In TUI mode, `console.error` and `console.warn` lines reach
  `data/tui-error.log`** (#670), as readline mode's reach
  `readline-error.log`: the host's recipe and MCPL warnings, agent-framework's
  `[gate]`, `[framework]` and `[inference-failed]` lines among them, which
  `/bug` reads from that file. Before, none did: Bun's console writes to the
  terminal's descriptor itself, past the `process.stderr.write` the TUI
  redirects, and OpenTUI's renderer then keeps console lines in an in-memory
  overlay shown only under `SHOW_CONSOLE`. The overlay still gets its copy.

- The Web UI's scrollbars are dark, like the rest of the page. The page set
  no `color-scheme`, so browsers drew its scrollbars, and the native parts of
  its inputs and selects, in the light scheme: a white bar beside every
  scrolling panel. It now declares `color-scheme: dark`, and colours
  scrollbars from the theme's neutral palette.

## 0.29.0 — 2026-11-28

### Breaking

- **Operators: with chronicle 0.8.0, a session's store that has lost its
  `records.log` no longer opens.** chronicle refuses to open it, so the host
  can't start that session, and the store audit before an update refuses it
  too. In an update, the new release opens the store of each of its sessions,
  and those of the fleet children that its recipe names, before it commits. So
  one such store keeps it from taking, and the next start goes back to the
  release before. A fleet child that the recipe doesn't name isn't opened
  then. The error names the missing file and says what to restore. A store
  that an earlier release wrote, with all its files in place, opens with its
  records. Before, chronicle 0.7 wrote an empty `records.log` and the store
  opened without its records, or refused with words about a torn tail. A store
  that an earlier release opened that way holds an empty `records.log`. Where
  its `state.bin` holds a state head, it is refused as well, with words that
  call the log empty. **Who needs to act:** an operator whose session store
  lost its log. `scripts/connectome-doctor` reports a missing `records.log`
  for the active session's store. It doesn't flag an empty one, and
  `connectome doctor` checks neither. **Migration:** restore `records.log`
  from a copy. Where no copy exists, the error says which files to move out of
  the store so that it starts over without its records and keeps its blobs.
- **Operators of the Web UI, and residents with a reply judge, forked
  subagents or conversation forks: with context-manager 0.29.0, a dry compile
  under adaptive resolution can be refused where it used to pass.** The
  autobiographical and frontdesk strategies take adaptive resolution unless a
  recipe turns it off. The refusal happens when the strategy's fold plan
  doesn't fit the budget while the context that it emits would. A turn's own
  compile can still recover where a dry compile is refused. **Who needs to
  act:** nobody has to change a setting. A resident that set `onError` to
  `skip` stays unwoken by its judge rules while its previews are refused. With
  `wake`, the default, such a batch is delivered to the resident, as when its
  judge fails in any other way. These meet the refusal:
  - the Web UI's views of the agent's context (its debug context, its context
    makeup and its context curve), which then fail with it;
  - the Web UI's settings preview, which then shows the plan's figures with no
    entries;
  - a surgery's rollback or suppression in the Web UI, which still succeeds
    but shows no last visible message;
  - a resident's reply judge, which reads a preview of the context. The gate
    counts the refusal as a failure of the judge and does what
    `modules.wake.judge.onError` says: with `skip`, that batch wakes nobody;
  - a subagent forked with its parent's context, which then doesn't start. The
    host compiles the parent's context for the fork at context-manager's
    default budget of 100,000 tokens;
  - a new conversation fork, which then isn't made. agent-framework compiles
    its template's context at that default budget too.

### Changed

- The host takes agent-framework `^0.36.0` (was `^0.35.3`), context-manager
  `^0.29.0` (was `^0.28.0`) and chronicle `^0.8.0` (was `^0.7.0`), with both
  lockfiles at those releases and one copy of each. Each package's changelog
  lists its changes: agent-framework's for 0.35.4 and 0.36.0,
  context-manager's for 0.29.0, and chronicle's for 0.7.1 and 0.8.0.
  - **Stores:** after a failed fsync of a store's log, the next write of a
    record or a state retries it on the same open store, so a session can go
    on without a restart. A call that changes a store's branches or
    registrations undoes its change on the open store when its checkpoint
    fails. chronicle 0.8.0 opens a store that 0.7 wrote. The checks that 0.8.0
    saves in `state.bin` don't keep 0.7 from opening a store, so a host can go
    back to the release before this one. chronicle 0.7.1's
    `tools/compact-set-states.py` refuses a `state.bin` that holds those
    checks.
  - **What chronicle 0.8.0's checks cost:** in a store that an earlier release
    wrote, chronicle 0.8.0 reads each list whole once, at the list's first
    use, to check its count. Each open now fsyncs the log before it returns.
    On Unix, the first `sync()` or close of each open store also syncs the
    store's directory, `blobs/` and each shard directory, and the directories
    that hold the store. The store audit before an update opens and closes
    each store that it audits, so it meets these costs too. A fleet child's
    audit stops after 5 minutes, unless `CONNECTOME_FLEET_CHILD_AUDIT_MINUTES`
    gives another number of minutes. On macOS, chronicle's changelog says that
    the cost of the directory syncs on a Mac's own disk isn't measured.
  - **What a resident meets** is in agent-framework's changelog for 0.35.4 and
    0.36.0. It covers an over-long tool result, which keeps its tail as well
    as its head, the new `[output-limit]`, `[inference-failed]` and
    `[no-grant]` notes, held drafts that are set aside, and a failed send in
    the same round as `skip_reply`. `history--extract` leaves out private
    thinking that it can recognize.
  - **Prompt cache:** the new tool descriptions of `drafts` and
    `history--extract` can cost each resident that has those tools one
    prompt-cache miss after the update.
  - **Piped mode** can print two lines for one event: agent-framework 0.36.0
    writes its own stderr line when a deadline cuts a call that it will retry,
    and when a stop ends a turn in that wait or cancels its stream.
  - **Recipes:** the built-in autobiographical and frontdesk strategies don't
    pass context-manager 0.29.0's `compressionInstructions` on from a recipe.
    A custom strategy's factory still gets the recipe's strategy keys whole.
  - **The Web UI's quarantine alert:** when the compression quarantine
    empties, it now says "compression quarantine EMPTY; alarm stands down." It
    no longer says that all debt is paid, since context-manager 0.29.0 says
    that an empty quarantine is not evidence of paid debt.

### Fixed

- Subscription cleanup (`modules.subscriptionGc`) is on by default, and it
  watches one server: `discord`, unless `serverId` names another (#634). A
  host can lack that server, as a Portal host does when the recipe leaves
  `serverId` out. On such a host, cleanup now writes an `[agent-settings]`
  line for each other server. The line comes at that server's first ambient
  event with text and a channel, such as a message or a reaction. The line
  says that cleanup closes nothing there. `agent_settings` answers now carry
  `channel_idle_server`. Where the host has at least one MCPL server, they
  also carry a `channel_idle_warning`. The old `set_channel_idle_limit` and
  `pin_channel_idle_limit` add a sentence to their message.
  `list_channel_idle_limits` reports `active` and `serverId`. Before, cleanup
  said nothing.
- The host now checks two settings at start: `modules.subscriptionGc.serverId`
  and `modules.ttsRelay.editServerId`. If either names a missing server, the
  start writes an `[agent-settings]` line.
- Take a host that has `discord` and another chat server, with `serverId` left
  out. Cleanup still watches only `discord` there. A line now says so, once
  for each other server. When `serverId` names `discord`, cleanup works as
  before, and that line doesn't come.
- Cleanup no longer counts a message tagged `chat:addressed` toward a
  channel's idle limit. Such a message is a mention, a reply or a DM. The
  change matters for a server that sets neither `isMention` nor `isDM`, such
  as GitHub's server.
- agent-framework can answer a close with `already closed`. Cleanup then no
  longer adds an `Auto-closed` notice to the resident's context, and it sends
  no `subscription-gc-close` ops record. When cleanup closes a channel, the
  notice and the ops record name the server.
- With `modules.subscriptionGc: false` and the wake gate on,
  `set_channel_mode` no longer reports a failed pin step. Before, each call
  reported a failed pin step (`Module not found: subscription-gc`) after the
  channel had already opened or closed. Channel mode now skips the pin in one
  case: the host has no cleanup module, and the recipe leaves
  `channelMode.gcModuleName` out. A recipe can name a `gcModuleName`. Channel
  mode then always calls that module, so a wrong name still makes each pin
  step fail.

## 0.28.0 — 2026-11-28

### Breaking

- **Recipe authors:** every host now has a module named `about`, so two
  recipes stop the host at its start:
  - One that gives an MCPL server the `toolPrefix` `about`. agent-framework
    refuses a server's `toolPrefix` that meets a module's name, with
    `MCPL server "<id>" toolPrefix "about" collides with module "about"`.
    To migrate, give that server another `toolPrefix`.
  - One that loads an extension module named `about`. agent-framework
    refuses a second module of one name, with `Module already registered:
    about`. To migrate, rename that module.

  Unchanged: a server with no `toolPrefix` gets `mcpl--<id>`, which is
  never `about`, and no shipped recipe sets `about` or loads an extension.

- **Recipe authors and operators:** `channel-mode--set_channel_mode` takes
  each call's MCPL server from the prefix of its channel id (the text before
  the first `:`), not from `modules.channelMode.serverId`. The open, the
  debounce rule's `source` and the close all use that server, so
  `zulip:backend` now opens, gates and closes on `zulip` rather than on
  `discord` (#613). The prefix must name an MCPL server the host knows,
  connected or not. An id with no prefix, or with an unknown one, is refused
  before any step, and the message shows the expected `<serverId>:<channel>`
  form. So is an id containing `*`, which the gate would read as a wildcard
  matching other servers or channels. Nothing else chooses the server: not
  the channel registry, not the config, and not a default. A second call for
  a channel id while the first is still running is refused before any step.
  See `docs/ATTENTION-AND-GATING.md`.
  - **Discord-only hosts:** calls with `discord:<guildId>:<channelId>` ids
    run the same steps as before, including while Discord is disconnected.
    One difference: a second call for an id while the first is still running
    is now refused, where both used to run. Calls with an unprefixed id, such
    as a raw channel snowflake, are now refused. Before, a debounced call
    tried the open on `discord`, set a rule for the raw id and pinned it. That
    rule could match push events, whose `channelId` can be the raw id, but
    not the channel's messages, which carry `discord:<guildId>:<channelId>`.
    Migration: pass the channel's registered id, as `channel_list` shows it.
    An agent removes a rule such a call left with `wake_remove_rule`
    `{ "name": "channel-mode:debounced:<id>" }`. Its pin can't be removed
    with an agent tool or `/puppet`: host code removes it with
    `framework.executeToolCall`, naming the pin tool of the module that
    `modules.channelMode.gcModuleName` names (by default
    `subscription-gc--pin_channel_idle_limit`), with input
    `{ "channelId": "<id>", "pinned": false }`.
  - **Recipe authors:** `modules.channelMode.serverId` is ignored, and a
    startup line says so. If it named a server whose id differs from its
    channels' prefix (say `discord-bot` serving `discord:…` ids), those calls
    now go to the server the prefix names. With no `discord` server they are
    refused as unknown. With one, they run there: for a channel only
    `discord-bot` registers, the open fails, but the rule and pin steps
    still run. Migration: give the MCPL server the id its channel ids
    carry, then drop `serverId` from `modules.channelMode`. If
    `modules.subscriptionGc.serverId` named the old id, change it to the new
    one too: subscription GC watches only that server, so otherwise it stops
    counting and auto-closing the renamed server's channels.
  - **Known limit:** a channel id's prefix must equal its MCPL server id;
    nothing checks it against the server that registered the channel, and
    there is no `serverId` parameter or other override. A server whose id
    differs from its channels' prefix (such as `discord-bot` above), or whose
    id contains `:` (for `chat:west` registering `chat:west:room`, the prefix
    is `chat`), can't be used with channel mode until its id matches.
  - **Operators:** a rule an earlier release set for a prefixed id with
    `source: "discord"` stays until that channel's mode is set again. The next
    debounced call replaces it, and the next mentions call removes it.
    Reapply the mode on affected channels, and remove any hand-written rules
    that worked around this.
- **Operators:** the `set_channel_mode` tool description and schema change on
  upgrade. Each resident whose requests carry the tool (not hidden by its tool
  allowlist) and use prompt caching rewrites its prompt cache in full on its
  first such request, even if it never invokes the tool. A resident with
  `promptCaching: false`, or on a model without prompt caching, has no cache
  to rewrite.

- **Recipe authors:** a recipe key `ownSettings` now has a meaning. Before
  this change, the host warned that it ignores the key, and the recipe
  loaded with any value there. Now the recipe loads only where the value is
  `"all"`, `"read"` or a non-empty list of setting names, and where no
  workspace mount is named `_settings`. To migrate, remove the key, or give
  it one of those values and rename such a mount. Where the agent may call
  the new utility `settings--own` and uses prompt caching, its summariser
  requests, which carry each utility that the agent may call, miss their
  prompt cache once at the upgrade.

- **Recipe authors:** the recipe's type and its checks now come from one
  schema. The load now checks every setting that the host itself reads. Some
  recipes that loaded before are now refused. A refusal lists each fault
  that the schema finds.
  - **A saved recipe:** the host keeps a copy of its recipe in its data
    directory. When you start the host without naming a recipe, it resumes
    that copy. If the load refuses the copy, the host stops. A service unit
    names a recipe file. A start that names a recipe file loads that file,
    and then saves it as the new copy.
  - **An update on trial:** the trial loads each recipe that a start would
    load. A refusal stops the trial before its commit. The next start then
    goes back to the earlier release and its data.
  - **To migrate:** give each named setting the value that the refusal asks
    for. Where the refusal says so, you can also leave the key out.
  - **Servers in `mcpl-servers.json`:** the file gives a server's values.
    The server's entry in `mcpServers` can replace its policy and transport
    values, such as `toolPrefix`, `enabledTools` or `url`, and not its
    `command`, `args` or `env`. Before, a `null` in the entry replaced the
    file's value for such a key. Now, if you leave the key out, the server
    takes the file's value. To run without the file's value, write the value
    that you want in the recipe, for a key that the entry can replace, or
    change `mcpl-servers.json`.

  Newly refused:
  - **A wrong value at a setting that had no check:** a value of the wrong
    kind, a word outside the setting's list of words, or `null`. These
    settings had no check:
    - At the top level: `description`, `version`, and `mcpServers` itself.
      Before, the load took a list there, and named its servers `0`, `1` and
      so on. Give each server a name.
    - In `agent`: `name`, `model`, `formatter`, `prefillUserMessage`,
      `maxTokens`, `anthropicBetas`, `cacheKeepalive.enabled`, and
      `strategy` itself.
    - In `agent.strategy`, under every strategy type, a custom one too:
      `headWindowTokens`, `recentWindowTokens`, `compressionModel`,
      `compressionMaxTokens`, `maxMessageTokens`, `overBudgetGraceRatio`,
      `enforceBudget`, `maxSpeculativeL1s`, `positionedRecallPairs`,
      `recallHeaderTemplate`, `targetChunkTokens`, `mergeThreshold`,
      `mergeMaxSourceSpanMessages`, `summaryTargetTokens`,
      `productionBudgetTokens`, `l1BudgetTokens`, `l2BudgetTokens`,
      `l3BudgetTokens`, `toolResultMaxLastN`, `toolUseInputMaxTokens`,
      `adaptiveResolution`, `kvStableReachTokens`,
      `kvStableQualityGapRatio`, `compressionSlackRatio`,
      `speculativeProduction`, `l1HoldbackChunks`, `summaryParticipant`,
      `summarySystemPrompt`, `summaryUserPrompt`, `summaryContextLabel`,
      `witnessedBeforeSequence`, `witnessedInstruction`, `identityReminder`
      and `witnessedIdentityReminder`. So an extension can count on the
      host's kind of value at these keys. The host passed some of these
      `null`s on to context-manager, where a `null` replaced the default. So
      leaving such a key out can change what runs. A `null`
      `overBudgetGraceRatio` ran as `0`, and its default is `0.02`.
    - In `agent.refusalHandling`: `retries`, `maxRewinds` and
      `announceHumanTurns`.
    - In an `mcpServers` entry: `env`, `transport`, `token`, `access`,
      `toolPrefix`, `enabledFeatureSets`, `disabledFeatureSets`,
      `reconnect`, `reconnectIntervalMs`, `reconnectMaxIntervalMs`,
      `channelSubscription`, `source.url` and `source.npm`. Also
      agent-framework's `protocol`, `tokenTransport`, `credentialRequired`,
      `allowHostCommands`, `enabledCapabilities`, `disabledCapabilities`,
      `scopes` (with each scope's `whitelist` and `blacklist`) and
      `autofetch` (with its `maxBytes` and `maxTotalBytes`).
    - Each of these itself: `modules.subagents`, `modules.lessons`,
      `modules.wake`, `modules.activity`, `modules.mcplAdmin`,
      `modules.identity`, `modules.fleet`, `modules.webui`,
      `modules.subscriptionGc`, `modules.channelMode` and `sessionNaming`.
    - Within them: `modules.subagents.defaultModel` and `defaultMaxTokens`;
      `modules.retrieval.model` and `maxInjected`;
      `modules.activity.channels`; `modules.mcplAdmin.surface`;
      `modules.identity.home` and `audience`; a fleet child's `dataDir`,
      `env` and `autoRestart`; `modules.webui.port`, `host`,
      `observersSurface`, and `basicAuth.username` and `password`;
      `modules.ttsRelay.botId`, `userId`, `username`, `reconnectIntervalMs`
      and `notifyOnInterruption`;
      `modules.subscriptionGc.defaultLimitChars`, `serverId` and
      `toolPrefix`; `modules.channelMode.serverId`, `toolPrefix`,
      `gcModuleName` and `defaultDebounceMs`; `sessionNaming.examples`.
  - **An element of the wrong kind** in a list: `agent.anthropicBetas`; an
    `mcpServers` entry's `channelSubscription`, `enabledFeatureSets`,
    `disabledFeatureSets`, `enabledCapabilities` and `disabledCapabilities`;
    a scope's `whitelist` and `blacklist`; `modules.activity.channels`; a
    fleet child's `subscription`; `modules.webui.allowedOrigins`; and
    `sessionNaming.examples`. Also a value of the wrong kind in the map form
    of `agent.strategy.toolResultMaxLastN`.
  - **`null`, a list or an object** as an element of an `mcpServers` entry's
    `args`, or as a value of its `env` or of a fleet child's `env`.
  - **A value of the wrong kind other than `null`** at
    `agent.contextBudgetTokens`, `modules.webui.basicAuth` and
    `modules.webui.allowedOrigins`.
  - **A list in place of an object** at `agent`, `agent.cacheKeepalive` or
    an `mcpServers` entry.
  - **`agent.responses.reasoningEffort` as a list,** such as `["low"]`. It
    loaded before, because its text matched one of the setting's words.
  - **`agent.strategy.type` as `0`, `""` or `false`.** With a strategy
    extension, the load also refuses a number, `true`, a list or an object
    there.
  - **`agent.refusalHandling` as `0` or `""`.**
  - **A wrong value at a setting that went unchecked in some cases.** These
    are `agent.strategy.maxLiveImages`, `imageStripDepthTokens` and
    `maxLiveImageBytes` under a `passthrough` or custom strategy. They are
    also `codeExecution`'s `yieldMs`, `maxYieldMs`, `scriptLifetimeMs`,
    `maxRunningScripts`, `maxScriptChildren`, `toolCallTimeoutMs`,
    `wakeMinIntervalMs`, `maxWakesPerScript` and `memoryMaxBytes` when
    `enabled` is `false`.
  - **`modules.webui.basicAuth` without `username` or `password`.** The Web
    UI refused it at its start.
  - **An `mcpServers` entry's `id` other than the entry's own name.**
    Before, the `id` replaced the server's name. It did nothing if
    `mcpl-servers.json` had a server of the entry's name. Remove `id`, or
    rename the entry.
  - **A number that isn't finite,** such as `1e400`, at a setting that takes
    a number.
  - **A number or `true`/`false` from the environment** at a setting that
    had no check, such as `"port": "${PORT}"`. Substitution gives text, and
    these settings now check the kind of value.

  Unchanged: a recipe that loads gets the same parsed recipe as before, with
  one exception. A saved recipe of the older form has no `$unresolved` key.
  Such a recipe now loses each key named `__proto__`, such as a server of
  that name in `mcpServers`. A recipe file already lost such a key at
  substitution. `null` keeps its meaning at `agent.systemPrompt`,
  `agent.contextBudgetTokens`, `agent.refusalHandling` and its `autoRewind`,
  `agent.strategy.type`, and `modules.webui.basicAuth` and `allowedOrigins`.
  A number or `true`/`false` still loads in an `mcpServers` entry's `args`
  and `env`, and in a fleet child's `env`.
- **TypeScript callers:** the exported `Recipe*` types now come from the
  schema, and they say what the load gives. Where the interfaces of 0.27.1
  said otherwise, the types changed. For example:
  - `Recipe`'s `agent.cacheTtl` is always present, since the load writes it.
  - `RecipeStrategy.type` may be absent or `null`.
  - The types take `null` at `agent.contextBudgetTokens`,
    `agent.refusalHandling`, `modules.webui.basicAuth` and `allowedOrigins`.
    They take a number or `true`/`false` among a server's `args`, and in the
    `env` of a server or a fleet child. They also take `"http"` as an
    entry's `transport`, the map form of
    `agent.strategy.toolResultMaxLastN`, and `false` at
    `agent.refusalHandling` and `modules.ttsRelay`.
  - `RecipeWake`'s `policies` and `default` are `unknown`, since the load
    doesn't check the wake gate's rules.

  Code that builds a `Recipe` by hand may need a change. Code that reads one
  of these settings as its old type may need a change too. `validateRecipe`
  now returns a new object and leaves its argument as it was. Before, it
  wrote `agent.systemPrompt` and `agent.cacheTtl` into its argument and
  returned the argument. `src/tool-lifecycle-config.ts` no longer exports
  `validateToolLifecycle` and `validateToolClassTable`. The schema checks a
  recipe's `toolLifecycle` and `toolClassOverrides`, and
  `parseToolLifecycle` checks a `toolLifecycle` value from elsewhere and
  returns it.

- **Operators:** the host now refuses a session's store directory that holds
  no store. A start, `/session switch` and the store audit each refuse it.
  This covers a mount point whose volume isn't mounted, and a link to a
  directory that isn't there. Each refusal names the directory and why no
  store opened, and the host writes nothing there. A start also refuses an
  empty `<data>/store`, where hosts before sessions kept their one store. If
  such a refusal comes during an update's trial, the update doesn't commit.
  The launcher then starts the release that ran before. From 0.23.0 on, that
  release still makes an empty store in a directory that is still empty.
  From 0.23.0 until now, a start, a switch and the audit each made an empty
  store in an empty directory. The resident then began that session with no
  past, and the audit printed `opens`. Before 0.23.0, a start and the audit
  failed on an empty directory. A start and the audit now also refuse a
  store that Chronicle left half made, with no `MANIFEST`. They used to
  complete it. `scripts/warmup-session.ts` now makes no store at all. It
  exits 1 when the session's store directory is absent or holds no store.
  **Migration:** mount the volume that holds the store. If the session
  should begin empty, remove the directory instead. **Unchanged:** a first
  start, `/session new` and the importers work as they did. When a session's
  directory is absent, a start or a switch still makes its store.

### Added

- **`about--versions` gives an agent the versions that its host runs.**
  Every host has it, as a utility of the built-in `settings` toolset, so
  no agent request's tool list carries it: an agent opens the toolset with
  `toolsets--open {"toolset": "settings"}` and calls it with
  `toolsets--act {"tool": "about--versions", "args": {}}`. An agent without
  the `settings` toolset calls it by its own name, and an agent whose
  `allowedTools` leaves it out can't call it. Its answer has the host's line
  and the Connectome packages' line, as `/bug` prints them, as the host
  started with them, such as `connectome-host 0.28.0`, with
  the commit and whether it's modified for a host that runs from a git
  checkout, and `agent-framework … · membrane … · context-manager … ·
  chronicle …`. Then one line for each MCPL server that the host has
  loaded, by its id, with the server's own name and version as the last
  handshake of its connection gave them. A server that isn't connected now
  shows those, with `(not connected now)`, or says that its name and
  version aren't known. Agent Framework 0.35.2 is the first release whose
  server rows carry a server's own name and version.
  At the upgrade, the summariser requests of each agent that may call it
  and uses prompt caching miss their prompt cache once: they carry every
  tool that the agent may call, utilities included, so they now carry this
  one too.
- **`mcpl-admin--mcpl_list` gives each loaded server's own name and
  version** in its line, as `server="<name> <version>"`, or
  `server=unknown` where the host doesn't know them.

- `docs/DEPLOYMENTS.md` has a new section, "Moving from a clone to an install". Its steps move a host from a clone of connectome-host to an install of the package. An install has the `connectome` command, and it can update itself. The section also says how to go back to the clone. Four texts now name the section: setup's refusal of a clone, `connectome` in a directory with no install, `/update` on a host that runs from a clone, and a refused restart on a host with no install. The update tool no longer tells the agent that setup makes a clone an install. Setup refuses a clone.

- `CODEX_REQUIRE_EXISTING_LOGIN=1` lets local `openai-codex` auth require an existing file-backed ChatGPT login on first token acquisition (a model call or an earlier `/auth refresh`) without starting device-code login or logging out through host login actions. Refusals identify the configured CLI and credential directory; after an external login, restart the host process (or its service), then retry, including when an existing session becomes unusable. Supplied `CodexAppServerAuth` instances inherit the policy; custom token callbacks own their internal auth policy. Existing-session refresh and default interactive login remain available. Refresh remains available until account or file inspection establishes that it is unavailable. Missing accounts and unusable files do not offer token refresh, and unrecognized flag values warn while retaining the off behavior.

- A recipe's new key `ownSettings` lets the resident read some of its own
  settings, and change some of them. It takes `"all"`, `"read"`, or a list
  of names from the table of 20 settings in `src/own-settings-table.ts`. The
  resident writes its settings into `own-settings/own.json` in the data
  directory. If it may change a setting and the workspace is on, it reaches
  the file through the mount `_settings`. The host applies the file at each
  start. It checks each entry alone first, and then checks the recipe with
  the entry in it. An entry that fails is left out, and the others still
  apply. A numeric setting in the file takes a whole number, up to the
  largest safe integer. If the setting's words say what 0 does, the number
  can be 0. Otherwise it must be 1 or more. `summaryTargetTokens` takes at
  most 10666, and the three text settings take at most 64, 200 and 2000
  characters. A value in the file gets no `${VAR}` substitution, and the saved
  recipe never holds one. The utility `settings--own` shows the resident its
  settings, and what its file changes at the next start. The host tells the
  resident when its file doesn't take effect as written. The host parks the
  file as `own.not-used.json` when the recipe stops letting the resident
  change settings. A later grant of a change brings the file back, if there
  is no `own.json` and the host can read the parked file as a plain file of
  5 MiB or less. `connectome doctor` prints what the next start would do
  with the file. A recipe without `ownSettings` runs as before, with one
  exception: a start parks an `own.json` that an earlier grant left, and
  tells the resident. A name in a list that the table doesn't hold grants
  nothing, and the start's log and `connectome doctor` name it.

- `modules.workspace.outsideMounts` lets the workspace's `read` and `read_image` take an absolute path, or one that starts with `~/`, for a file outside every mount (`"read-only"`), and `write` too (`"read-write"`). Left out, every path is a mount's, as before. Such a file is read and written as the host's own user, through no mount's boundary, so the setting gives the agent every file that user reaches. The workspace keeps no copy of it, and what the agent reads of it is in its history as any tool result is. An absolute path that lies in a mount is that mount's file. `fetch` with `local` reads through the workspace's `read`, so it takes such a path too. The file viewers, the Web UI's and the control socket's, show the mounts' files only, and refuse one. The tools' descriptions say what the setting allows, so setting it changes them. The setting came in agent-framework 0.35.3, where this host's dependency range now starts.

### Changed

- **Compression quarantine:** the alert, the status-channel notice and the Health tab no longer tell an operator to "inspect refusing content; branch, pin, or clear". They say that held spans stay whole and take room in the context budget, and where to read the status. A new section of `docs/DEPLOYMENTS.md`, "Compression quarantine", says how to read the status and what the host offers. A program that matched the alert's old words stops matching. Its kind and data are unchanged.

- The Context tab no longer asks for an exact count on a host with no Anthropic
  credential and no gateway at `ANTHROPIC_BASE_URL`. Before, it sent the agent's
  next request to Anthropic's API with an empty key. `/debug/context/makeup`
  now reports `countSource: "count_tokens_no_credential"` for such a host whenever
  there is a model to count with. That model is either the agent's own Claude
  model or `COUNT_TOKENS_MODEL`. A new
  `countHost` field names the host that a count was asked at. The Context
  tab shows it under an exact count, and beside the reason when a count fails.
  In the document view, a tooltip on "(exact)" names it.

- `fetch` with a `prompt` says that its separate model's call failed, where its error gave that call's error message, which can hold the provider's own words. The error keeps its lead-in, what the model had asked to see and its advice. The host's record of model calls keeps the provider's message for whoever runs the host.

- `/auth` that a fleet parent sends through `fleet--command` leaves out the credential state's message and its last action's message, which can hold the provider's own words. A parent agent read them in `fleet--peek`. The fields that it keeps are the ones that the Web UI keeps for an observer without `ops`, and the credential-unsaved warning. So a parent still reads the state's kind, its expiry, a pending login's address and code, and the actions, and it can still run each form of `/auth`. An action's line says whether it worked, in the host's own sentence, from a new field of the last action, `said`. Where the message quotes the error that the action met, `said` leaves that error out. A person who runs `/auth` still reads both messages.

- `fleet--peek` returns a child's events without the text of the fields that a failure fills, which can hold a provider's error text or a refusal's category. A parent agent read it there. The tool's description is unchanged, and the result's `note` says what is left out. The child's event buffer keeps each event that it holds whole.
  - An `error` or `attemptError` at any depth that holds text or an object, such as a failed node's in a tree snapshot, reads `"left out"`, so a parent still sees that something failed. That holds for the host's own errors too. A failed tool call's own `error`, the top-level one of a `tool:failed` event, shows, since the child's own agent reads it as its tool result; its `stack` is left out.
  - An event's `stack` and `providerErrorCode`, an `ops:alert`'s `message` and `data`, and an `errorType` of `safety` are left out. Everything else in each event stays, such as its type and time, `errorType`, `httpStatus`, `retryable`, `shownReason`, speech and tool calls.
  - A child's event buffer no longer keeps streamed chunks (`inference:tokens`), since they carry a child's text before the provider may refuse it. The host assembles each round's text from the chunks instead, and when a round with text ends, it puts the text into the buffer as an `inference:round_text`, just before the event that ended the round. Where the child then sends an `inference:speech` for that round, the speech takes its place. So peek shows the text of a round that ends in tool calls, of a silent round, of a subagent's round, and a reply that a subscription without `inference:speech` leaves out, for a child of any release. A round whose start this host didn't see, such as one under way when it connected, has no such entry. A reply that the provider refuses at its end, with no retry, can still show in either event, as it showed on earlier releases, since nothing in a child's events marks it. The host now names the events that it assembles from in its own list of forced events. Every child sent them before too, since the fleet's tree reads them. `fleet--list` and `fleet--status` no longer count chunks in `eventCount`.
  - A child's event buffer no longer holds panel answers (`panel-response`). They carry the data of the Web UI's panels, a credential panel's rejection text among it, and no agent's tool asks for one. Each still reaches the Web UI or console that asked for it. They no longer push the child's own events out of the buffer, and `fleet--list` and `fleet--status` no longer count them in `eventCount` or `lastEventAt`.
  - Fields with other names pass as they came, such as an MCPL server's `detail` or `stderrTail`, and a command's output.

- A bare `/newtopic` that a fleet parent sends, and whose transition summary can't be written, says so without the summary's error, which can hold a provider's words. The child writes the error to its own log, in one line. For any other requester, the line still gives the error.

- A recipe's refusal now names each fault that the schema finds, one per
  line. Before, it named only the first fault. A wrong value reads `Recipe
  <path> must be <what it takes>, got <value>.` The refusal prints no value
  that came from the environment, and names the `${VAR}` reference instead.
  Some older releases saved a recipe with its values filled in, and for such
  a recipe the refusal prints no text value, only that it is a string. A refusal of an
  unknown key lists the keys that its object takes.
- The warning of keys that the host does not read now covers more objects,
  such as `agent.thinking`, `codeExecution`, an `mcpServers` entry and
  `modules.fleet`. Before, a misspelt key in these objects loaded without a
  warning. The key still loads. Some objects still take any key without a
  warning, such as the wake gate's rules and an extension's `config`.
  Everything under a custom strategy goes whole to its extension, so it gets
  no warning either. The warning gives the recipe's name as its author wrote
  it. The warning gives no name for a recipe that an older release saved.

- A status channel's notice names the alert's kind and says what happened in a fixed line for that kind ("context-refusal: its context couldn't be compiled for a request"), where it carried the alert's own message, up to 500 characters. A clear names the kind that cleared and, where others stay open, the one most in force, with no cause. The alert's message, which can carry a provider's error text, stays on the TUI's alert line, the Web UI, failures.log and the webhook, so neither a status channel's readers nor the agent's `[host-notice]` marker take it in.

- When the host refuses a recipe for unknown keys, it now names the first
  20 of them in each object of the recipe, and gives the count of the
  others there. Before, it named every unknown key.

### Fixed

- A recipe that sets what the other OpenAI provider reads is told at start-up,
  in an `[agent-settings]` line on stderr and in the runtime's log (#644): on
  `openai-codex`, `agent.responses.serviceTier` and `compactThreshold`, which
  the host sends on `openai-responses` only, with `agent.codex.fastMode` (or
  `/fast on`) named for a `priority` tier; on any other provider,
  `agent.codex.fastMode`, which the host reads on `openai-codex` only, with
  `agent.responses.serviceTier: "priority"` named for `fastMode: true` on
  `openai-responses`. The other provider's setting is named only where the
  recipe doesn't already ask for priority processing. Before, each was accepted and dropped with
  no sign.

- **Web UI health:** a compression quarantine that a resident's strategy marks `unreadable` no longer clears a standing quarantine alert. `/healthz` now treats such a status as a failed read: the agent has no entry in `compressionQuarantine`, and `readFailures` names it. A page that shows the alert keeps it while the status is unreadable, and the Health tab says the quarantine couldn't be read. A page opened while the status is unreadable shows no quarantine alert. A reader of `/healthz` that looked for `unreadable` in `compressionQuarantine` reads `readFailures` instead.

- `/history <n>` refuses a count that isn't written as a whole number above 0
  in decimal digits, naming it (`1e309`, `abc`, `0`, `-5`, `2.5`, `0x10`, `1e3`; `20`, `+20` and
  `20.0` are read), and shows at most 500 messages: `/history 1e309` read as
  `Infinity` and printed the whole store, one line per message, in the
  command's result (4,590 lines on one store), and `abc`, `0` or `-5` showed
  the default 20 without a word. Where the 500 cap held rows back, a last line
  says how many the store holds; `/find <text>` searches them all.

- Attribute unknown-caller off-path refusal alerts to the process (`host`), using fixed status wording while call diagnostics stay in existing alert observers and logs. Coalesce bursts and floor successfully acknowledged process posts per configured channel by renotifyMs (30 minutes by default), across consumed notices and reconnects. Consume each notice after all configured status channels acknowledge it, and deliver later refusals afresh after the floor. Retain failed delivery for a later event, such as an alert, reconnect, module being added, MCPL server connecting or changing its tools, framework replacement, or another status channel's delayed delivery, under an at-least-once retry policy: a successful send whose response is lost can be duplicated, outside the acknowledged rate bound. Isolate process identity from an agent named host. Keep these notices out of agent replies and context markers, cap reply overrides at status, and emit no recovery line for an auxiliary call (#148).

## 0.27.1 — 2026-11-20

### Added

- **`agent.sameRoundSkipReplyTextPolicy`** is passed to Agent Framework's
  policy of the same name. Its values are `"private"`, the default, and
  `"ask"`. Any other value is refused.
  - Under `"ask"`, plain text beside a `skip_reply` becomes a draft. With
    native tools, the framework may refuse the turn's first such
    `skip_reply` once. It refuses only if the text would otherwise have been
    posted or bounced. The refusal names the drafts and asks where they
    should go.
  - With the XML formatter, nothing is refused, and all of the turn's unsent
    text is held when the turn ends.
  - Nothing is held while `proseRouting` is `"disabled"`.
  - The agent can see and change its own value through `agent_settings`.
    Agent Framework's range now starts at 0.35.1, the first release with
    both features.
  - At the upgrade, the text of Agent Framework's `agent_settings` tool
    changes, so every resident that has that tool misses its prompt cache
    once.

## 0.27.0 — 2026-11-19

### Breaking

- **With agent-framework 0.35.0, three things an agent did without being
  asked now need a recipe key, and one notice changes its tag.** Nothing in
  a recipe has to change for it to load.
  - **An explicit send no longer holds back the agent's plain text.** Until
    now a `send_message`, `channel_publish`, `reply_message`, `send_dm`,
    `say`, `whisper` or `drafts` resend held, as drafts, the plain text the
    agent wrote in the same round and in the turn's later rounds, where
    that text would have landed where the send may have posted. Now that
    text is posted. **Who needs to act:** a host whose agent writes a note
    beside its sends ("sent", a summary of the message). **Migration:** set
    `agent.sendSilencing: true`, or let the agent set `send_silencing`
    through `agent_settings`.
  - **A turn no longer waits for the agent's compression call in flight.**
    It starts beside it, so its request can be larger by what that call's
    summary would have folded. **Who needs to act:** a host with an agent
    whose provider refuses a large call for how fast its input tokens per
    minute grow (Claude 3 Opus), or whose budget leaves its model's window
    no room for a chunk not yet summarized. **Migration:** set
    `agent.primaryWaitsForAuxiliary: true`.
  - **A turn whose context doesn't fit its budget while compression is
    pending waits for it** and tries again, where it ended with a failure.
    The wait has no time limit and is not kept across a restart. The agent
    is told once it has waited, in a `[budget-hold]` note.
  - **The note that marks turns set aside after a refusal opens
    `[turns-set-aside]`**, where it opened `[refusal-rewind]`. A host or
    tool that finds the note by its tag needs the new one.

### Added

- **`agent.strategy.carryStrandedSummaries`** (off by default) passes
  context-manager's option of the same name: a summary no merge can take,
  alone between summaries of other levels or too wide for its level, is
  carried up a level unchanged and with no model call until it stands beside
  summaries of its level, where the ordinary merge takes it. A carried entry
  is never rendered, so a compile does not change at a carry. The recipe
  refuses a value that isn't a boolean. It takes context-manager 0.28.0, which
  this release's dependency range starts at.

- **`agent.strategy.compressionFallbackModel`** (unset by default) passes
  context-manager's option of the same name: once `compressionModel` has
  refused a compression or a merge on every rung that keeps it writing the
  memory in full, the canonical request goes once more to the named model,
  before the split rung and before quarantine. The recipe refuses a value
  that isn't a non-empty string. It takes context-manager 0.28.0, which this
  release's dependency range starts at.

- **`modules.fetch.images`: the model that answers a fetch `prompt` can look at
  a page's images.** Off by default. On, a page keeps the address of each image
  worth looking at, one with no alt text too, and the answering model gets a
  `view_image` tool for them: up to four a call, PNG, JPEG, GIF or WebP, only
  addresses the page itself names, under the same address guard as the page.
  The result says which images it looked at. The model is told to look only
  where a request needs what an image shows. With or without the option, a
  prompted reply that reaches its length limit with nothing written is now
  reported as that, not as an empty reply.

### Changed

- The host takes agent-framework `^0.35.0` (was `^0.33.3`), context-manager
  `^0.28.0` (was `^0.25.3`), membrane `^0.10.4` (was `^0.8.1`) and chronicle
  `^0.7.0` (was `^0.6.0`), with both lockfiles at those releases and one
  copy of each. Each package's changelog lists its changes: agent-framework's
  for 0.34.0 and 0.35.0, context-manager's for 0.26.0 to 0.28.0 (what its
  0.25.2 and 0.25.3 added is in 0.28.0 too), membrane's for 0.9.0 to 0.10.4,
  and chronicle's for 0.7.0. chronicle 0.7.0 opens and reads a store 0.6.0
  wrote, and nothing in the stack stores a chunked blob, so a store this
  release writes still opens on the release before it.
- When a turn's context cannot fit while compression is pending, the
  framework can hold the turn until it can try the compile again. The Web
  UI's Health panel and `/status` say that the agent is waiting for
  compression, health observers receive the hold's start and end without
  the refusal text unless they also hold `ops`, and the TUI names the wait
  and how it ended. If the hold takes unsent injections out of the agent's
  window, the Web UI and TUI update their window marks. Before, the host
  installed the 0.33 line, where a refused compile went to the error
  policy without this wait.
- When a subagent's model call fails, its caller reads the framework's
  reason in the result or failure mail. Before, the caller could read the
  provider's error message there. The host still reads the original error
  for retry and rate-limit decisions, and a stated wait that the framework
  declines to sleep still ends the run without a restart or a throttle.

## 0.26.0 — 2026-11-19

### Added

- `connectome doctor` checks an install in five steps:
  - **The service:** the units that `connectome service install` names, the shell daemon's included, and the state of each, as systemd or launchd gives it.
  - **The host:** whether a host answers on the install's socket, with its pid and recipe. The host takes one client at a time. So doctor's connection to it closes another command's connection.
  - **The recipe:** with a host, the recipe that the host loaded. With no host, whether the recipe that the service's unit names loads. Doctor loads it with `.env`'s values, its own environment over them, and the install's data directory as `DATA_DIR` over both, as the service's unit sets it.
  - **The model calls:** the host's counts of each agent's failed model calls in a row, and of its refusals, with the command that lists the failures in the host's log. Doctor prints no failure's text, since that text can quote the model provider.
  - **The Discord token:** whether Discord accepts the `DISCORD_TOKEN` in `.env`.

  Each check prints a line. The service check prints one for each of its units. The model-calls check prints one for each agent that it names, and one plain line more for an agent's refusals. A check's line starts with ✓ where the check found no problem. It starts with ✗ where the check found one, and then a `Next:` line gives one next step. It starts with – where the check wasn't made, and then says why. Doctor ends with how many problems it found. With no problem on a systemd install, it then gives the command that runs `scripts/connectome-doctor`, which shows where an incoming message stops. Doctor exits 1 when it finds a problem. Run as root on an install that another user owns, it prints one refusal and exits 1.
- `connectome doctor` hides, in every line it prints, each secret of 8 characters or more that setup stored. Setup tells the person when it stores a shorter secret. Where doctor can't read those secrets, it says why and runs no check.

- `bunx @animalabs/connectome-host setup discord`, typed on a terminal, sets a resident up on Discord.
  - **Where:** it works in the directory that it starts in, if that directory is empty or is already setup's. Otherwise it works in `~/resident`. It says which directory first. If `~/resident` holds other files and isn't setup's either, it stops and says so.
  - **A user of its own:** on Linux with sudo and systemd, before it installs anything, it advises a user of the resident's own. Then it asks whether to go on as the user who ran it.
  - **What it does:** it installs the host and `@animalabs/discord-mcpl`, and makes the install. It starts the install's host once, with a test setup that calls no model. It checks the Anthropic key with one call, and keeps the key in `.env`, which only the person can read. Then it starts the host's own setup agent, which talks with the person in the terminal.
  - **Run again,** the agent picks up where it stopped.
- `connectome shell install` is an install's own command. It installs the resident's shell, `term-sessions-mcp` 1.x, in the directory that holds the install, unless a 1.x is there already. It lists Bun's default trusted packages, and the shell's own, in `trustedDependencies` in that directory's `package.json`. Then it checks that node-pty opens a pty there. If it doesn't, and node-pty loads from inside that directory, the command installs node-pty once more.
- A recipe's `modules.setup` gives its agent four tools. They work in any mode, and are made for readline mode on a terminal.
  - `setup--run` runs one command in the install's directory. The stored secrets and the providers' keys aren't in the command's environment. Where the command prints one of their values exactly as stored, the value comes back as its name. Two kinds of value stay as they are: a value shorter than 8 characters, and a value that the cut of a long output runs through.
  - `setup--ask_secret` asks the person for a secret, and shows nothing as they type. It checks a Discord token or a provider key once, and stores the secret in `.env`.
  - `setup--discord` reads Discord with the stored bot token, so that the person copies no id by hand. It reads the application's id, and each server that the bot is in, with the server's owner and its text and announcement channels. For each channel, it says whether the bot can send there. It can also read one server, or those of a server's members whose username or nickname starts with the text it's given.
  - `setup--finished`, in readline mode, ends the conversation when its turn ends.

  In that conversation, a turn's wait has no time limit, and a refused turn says how to start a new conversation. `/help` lists the three commands that setup uses. The host's own diagnostics go to `readline-error.log`, from before its extensions load.

- **`modules.fetch`: a fetch tool, off by default.** `fetch--fetch` reads a web
  page as text, with HTML turned into markdown, either whole or through a small
  model that answers a `prompt`, and every result says which part was read.
  With `local: true` it reads workspace files too, with the workspace's own
  `read`, so it shows what `workspace--read` shows and reaches nothing the
  mounts don't allow. It reaches only public addresses unless
  `allowPrivateNetwork` is set, checked by the address connected to on every
  redirect, and untrusted HTML is converted in a separate process with time and
  memory limits. A recipe on a provider other
  than `anthropic` or `mock` sets `modules.fetch.model`.
  Recipes that don't set `modules.fetch` are unchanged. New dependency: `turndown`.

- **`agent.primaryWaitsForAuxiliary`** (default false) passes agent-framework's
  setting of the same name: true holds a turn's start until the agent's
  compression call already in flight ends. An agent-framework with the
  setting no longer waits unless it is on, so a recipe for a Claude 3 Opus
  resident, whose provider limits how fast input tokens per minute may grow,
  sets it to true to keep the wait. An agent-framework that predates the
  setting always waits.

- `modules.selfUpdate` gives an agent `lifecycle--update`, its own `/update`. It is off by default. Its actions:
  - `check`;
  - `notes`: the notes of the releases after the running one, up to the one installed;
  - `install`;
  - `restart`: armed for the host's first quiet moment, once nothing is in flight here or on any fleet child that it asks;
  - `cancel`.

  `restart` arms only on a headless host that started with `CONNECTOME_SUPERVISED=1` in its environment. `connectome service install` sets that only for a service that restarts the host when it exits with 75 and when it exits with 1. A service written by hand needs that line and both restarts. Anywhere else, `restart` refuses and says why.
  - **A busy host:** a host that is still busy at its quiet moment keeps the restart armed. It serves meanwhile, and tries again at least a minute later.
  - **A busy fleet child:** a fleet child counts as busy while it holds turn work that its framework doesn't count. An example is a text that the framework refused, which the child keeps for the framework that a session switch installs next. A fleet child on a release that doesn't report its work in flight is counted by its turns and scripts alone.
  - **Turns that the switch doesn't wait for:** a turn that a fleet child begins after the switch's last look asked its children, and a turn on a child that a resume reached after that look.
  - **A child's socket:** while a restart stays armed, each try connects again to a fleet child whose socket another client took. A child's socket keeps one client. So a person connected to a child's socket loses that connection about once a minute.
  - **An operator's Restart or Go back** takes an armed restart's place.

  An armed restart lasts only while its host runs.
  - **What shows it:** `/update` shows an armed restart, and what its last try waited on. It also shows a restart that didn't go ahead, and why. `/healthz` shows the same under the `ops` scope. Without that scope, `/healthz` empties the reasons.
  - **A `cancel`:** any agent with the tool can cancel a restart, whoever armed it. A `cancel` leaves that record too, and the record names the agent that cancelled. A `cancel` also ends the switch's quiesce, and the record names any host that this end didn't reach.
  - **Who asked:** a switch that an agent armed names that agent in its mark, and in each journal line that the launcher writes from it. `check`'s line for the last switch says which agent asked for it.

- **`agent.sendSilencing`** (default false) passes agent-framework's setting
  of the same name: true makes an explicit send (`send_message`,
  `channel_publish`, a `drafts` resend and the like) silence the plain speech
  its round and later rounds aim where the send may have posted, holding it
  as drafts. An agent-framework with the setting no longer silences unless it
  is on, so a recipe for a resident who writes a note beside each send sets
  it to true to keep those notes unposted. The resident can change it for
  itself with `agent_settings` (`send_silencing`). An agent-framework that
  predates the setting always silences, and has no `send_silencing`: that
  includes the 0.33 line this release asks for and installs, so the key does
  nothing until the host runs with an agent-framework that has the setting
  (a release after 0.34.0).

- `connectome service install <recipe>` writes and starts this install's resident service. On Linux the service is a systemd user unit, and on macOS a launch agent. The command waits up to 60 s for the service's host to answer.
  - **The service's name** comes from the name of the working directory that holds `.env`. The name is in lower case, and each run of characters other than `a` to `z` and `0` to `9` becomes one `-`, with none at either end. The unit is `~/.config/systemd/user/connectome-<name>.service` on Linux, and `~/Library/LaunchAgents/com.animalabs.connectome.<name>.plist` on macOS.
  - **A shell daemon:** some recipes also get a localhost shell daemon where `term-sessions-mcp` is installed. These are a recipe whose text names `SESSION_SERVER_TOKEN` or `SESSION_SERVER_PORT`, and a recipe with a server whose command or arguments name the shell client. The daemon's port and token are kept in `.env`.
  - **Restarts:** the host's unit restarts the host on any nonzero exit, by `Restart=on-failure` on Linux and by the agent's `KeepAlive` on macOS. So the unit sets `CONNECTOME_SUPERVISED=1`.
  - **Bun:** the units run the `bun` on the PATH of `connectome service install` if that `bun` is the same Bun that the command runs on. Homebrew's link is such a `bun`, and it stays when `brew upgrade` removes the old version's file. Otherwise, the units run the path of the Bun that the command runs on.
  - **Fleet children:** under the systemd unit, the host's fleet children end by SIGKILL when the host exits. This includes a child that the host detached.
  - **Logs on macOS:** the logs in the working directory's `logs/` grow until someone cuts them. To cut one, stop the service, move the log, then start the service.

### Changed

- `docs/AGENT-ONBOARDING.md` is now the guide of the host's setup agent. It is for any agent that sets up a resident on the machine it runs on, after `connectome setup discord`. It covers:
  - the person's decisions;
  - whether the resident gets a shell, decided with the person, and on a yes installed by `connectome shell install`;
  - secrets, by `setup--ask_secret`;
  - the Discord bot and its scope, with its server, channel and person found by name with `setup--discord`;
  - importing a claude.ai history;
  - a recipe of the person's choices, with its servers defined in it, and discord-mcpl's state in the data directory;
  - the update and code-execution grants;
  - one read-back of all of it, with one yes, before the resident goes live;
  - `connectome service install`, `connectome doctor` and the person's own hello;
  - `SETUP.md`;
  - restic backups, offered after the hello and run by the resident's user.

  Each section is under 8 KiB. `setup--run`'s description says that it returns that much whole.
- The old runbook's operator material is now in `docs/DEPLOYMENTS.md`, checked against this release:
  - "A resident's memory: sizing, folding and repair". It covers the context budget against the model's window, the folding solver, the compression and token-count models, and a compile that can't fit. It also covers auditing and repairing a store with crossed summaries, refusals and signed thinking, and `/healthz`'s memory fields.
  - Moving a resident off heartbeat-mcpl, under "Operating an agent".

  Some of the runbook isn't carried over:
  - its hand-written service units, its isolated-user phase, its budget numbers for a 200k-window model, and its backup cron and watchdog;
  - its pre-compress step. `scripts/warmup-session.ts` gives the store no tool definitions, so it compresses none of a history's chunks that have tool calls in them;
  - its warning about an image's `media_type`. membrane now checks that type against the image's own bytes;
  - its advice to keep context-manager recent. The host's own dependency range sets the version that it gets;
  - `flat-profile` as a fallback. The recipe's types call it a legacy planner, and a store can't switch to it without a change to its layout.

  Its advice to keep a copy of the data off the machine is now the setup guide's offer of restic backups after the hello. The README describes Anthropic's `agent.thinking.effort`. It also describes code execution, as "Code execution (`codeExecution`)". That section is the old guide's "Code execution — turn it on for every resident", without that lead-in. `docs/DEPLOYMENTS.md` no longer suggests running `scripts/warmup-session.ts` on a stopped resident's store to make a restart's calls fewer. The script opens the store with a strategy of its own, not the one that the host builds from the recipe.
- The store audit's line for a store refused for crossed summaries now names `docs/DEPLOYMENTS.md`'s "Crossed summaries: auditing and repairing a store", with the version of the release that wrote the line. Before, it named `AGENT-ONBOARDING.md` §11.8. So after a fallback to an older release, the line still says which release's docs have the section. A release's refusal before its commit carries such lines among its own. Its closing now says to do what each line says, and to correct each failure that it names. Before, it said to repair each refused store as §11.8 says.

- A host quiesced for a release switch refuses what would change its session. A fleet child is quiesced in this way while its parent's switch runs. The host refuses:
  - the pin and settings changes passed on to it, as the parent's Web UI passes one on for a child;
  - its own Web UI's pin, settings, rollback and suppress;
  - a command that changes the session, from its terminal, its Web UI, its socket or a fleet parent.

  Before, it refused them only during a session switch. So a change started on such a host after the release switch's last check could be cut off by the switch's stop. The refusal says that nothing changed, and to try again once that quiesce has ended. It also says that `/update restart resume` ends a quiesce that a switch which has ended left behind. Resume, and what only reads, aren't refused.

- `connectome update`: when a `restart` or a `back keep|restore` stops the host, it prints a line on stderr. The line names the install's own command, by its full path and with no words after it. Once the host is back, that command says which release runs and how the switch went.

- Before a switch, these say what going back afterwards does: `/update`, `connectome update`, bare `connectome`, the Web UI's Health and its Restart dialog, and the host's `[update]` log line. Going back keeps the newer data only if the release that runs before the switch can still read it. Otherwise, going back restores the copy and sets aside what was lived since the switch. The update banner leaves this out. A host that isn't an install says nothing of it.

- `/update back` and `connectome update back` say in plain words what each way brings back:
  - Keeping the newer data brings the host back as it is now. It answers new turns, or holds them if its operator quiesced it. A switch's quiesce that was left behind ends at that start.
  - Restoring the copy brings the host back answering new turns, whether or not it's quiesced now. The exception is a host that its operator quiesced before the Restart that took the copy, from the Web UI or through an MCPL server. That host comes back holding new turns until someone clicks "⏸ quiesced" in the Web UI's top bar.

  Their last line says that either way, new turns are held first, and turns in progress get up to 2 min to end, as with Restart. Before, both said that the host "quiesces".
- `/update restart` and `/update back`, and `connectome update restart` and `back`, open with "Asking the host to restart" or "to go back". Then they say that if it goes ahead, new turns are held and turns in progress get up to 2 min to end. Before, they said "unless refused". When a headless host that started with `CONNECTOME_SUPERVISED=1` then stops, they say that the service starts it again by itself, and that this start makes the switch.

### Fixed

- `scripts/connectome-doctor` reads a unit's output from its journal in one case: the unit file names no log file, and `logs/agent.log` is missing or was last written before the unit started. `connectome service install`'s units name no log file. From the journal, it reads the lines since the unit's latest start that hold a delivery or a failure, as journalctl's `-g` picks them out, with journal times to the fraction of a second. Where systemd gives no start time for the unit, it searches no journal, and says so. Before, it read the host's recent failures, last delivery and gate dump from a `logs/agent.log` that wasn't there, or was left from before.
- `scripts/connectome-doctor` sends its gate dump's `SIGUSR2` only to a host whose `/proc/PID/status` shows that it catches the signal. So it no longer ends a host that is still starting. It waits up to 5 s for the host's `[diagnostics]` line.
- `scripts/connectome-doctor` reads the chronicle ingest stage from the active session's `records.log`, as `sessions.json` names that session. Before, it read the `records.log` of whichever session the directory listed last.
- `scripts/connectome-doctor` says "can't be seen here", with the reason, of a stage that it can't see. Before, it said "never". Such a stage is one of these:
  - a Discord stage, when discord-mcpl's debug log isn't there. discord-mcpl writes that log only when `DISCORD_MCPL_DEBUG_LOG` names it;
  - a stage whose file or store it can't read.
- `scripts/connectome-doctor` counts every record in the last 400 KB of `logs/failures.log` as a failure, except the subscription GC's `subscription-gc-close`. It makes a finding of a reply that wasn't delivered, or whose delivery wasn't confirmed, after the last reply that was.
- `scripts/connectome-doctor`'s inference stage is the newest turn's call in the call log, which is a streamed call. Before, it was the newest call of any kind. So the host's start-up thinking-binding probe, or a compression, read as the resident's inference. A subagent's turn is a streamed call too, and so is a streamed inference that an MCPL server asks for. So on a host with either, the stage's time and stop can be that call's, not the resident's. With no turn's call since the host last started, the stage says so, and counts the other calls and the keepalive pokes. A call whose `rawResponse`, or the response in it, isn't an object is read as a call with no stop reason. Before, the ladder stopped at such a call.
- `scripts/connectome-doctor`'s inference-failure finding:
  - When the call log's newest turn call came after the failure and succeeded, the finding says when that call was. It also says that the call log doesn't say whose call it was, so it isn't known whether the agent that failed has recovered.
  - In some cases it isn't known whether a turn has succeeded since. Then the finding says so. This is the case when the call log can't be read, or when there is none while inference failures are on record. It is also the case when the part of the call log that it reads has no turn's call, and either starts after the failure or holds rows it can't read. It is also the case when the newest turn's call failed in a call log that started after the failure.
- `scripts/connectome-doctor` takes `--data-dir` for a data directory other than `INSTALL_DIR/data`.

- **Start (`start.js`):** sometimes start takes over a lock whose process has ended, and another process takes the lock in the same moment. Start now puts that process's lock back and tries once more. The second try refuses unless the lock is free by then. If start can't put the lock back, it refuses and names both lock files. Before, it went on and removed the other process's lock.

- `/session new` and `/session switch` are refused while a host is quiesced for a release switch, as `/session rename` and `/session delete` are. Before, they went through, and a new session's framework served at once, outside the switch's quiesce. While a session switch is under way, they now give the refusal that the other commands give then.

- When the install's host holds its lock for the whole wait, `bun start.js --go-back` names the install's own `connectome update back` as the host's way back. Before, it named `/update back`, which only the host's own terminal takes.
- When no release newer than the running one is installed, `/update restart` and `connectome update restart` each name their own way to install one first. Before, each named the Web UI's Update.
- The host logs an `[update]` notice when a newer release is offered. When the host couldn't read the installed releases, the notice now ends by saying so, and why. In that case, it also says that the release offered may be installed already. Before, it only said to install it and then restart.
- When the launcher refuses a switch or a Go back, its report names each way that an install offers to ask again:
  - Restart or Go back in the Web UI;
  - `/update restart` or `/update back` in the host's terminal;
  - the install's own `connectome update restart` or `connectome update back` in a shell;
  - for a Go back, the whole `bun <root>/start.js --go-back` command, with `--keep-data` where it kept the newer data.

  Before, it named only `/update restart`, `/update back` and a bare `--go-back`.
- The answers to the Web UI's own Update controls name the page's own controls, such as Update, Restart and Go back. Before, they named the host terminal's `/update` commands.

- When a host starts, it asks each fleet child that it adopted to end a switch's quiesce. A stop during a switch's try could leave that quiesce in place, holding the child's new turns. The host's log names each child that the request doesn't reach, or that refuses it. An operator's own quiesce of a child stays.

- Once the release offered is installed, `/update` and bare `connectome` say to take it with the restart alone. Before, they said to install it and then restart, beside the line that said it was installed. The `[update]` line that the host logs when it first sees that release offered says the same, if the release is installed by then. `lifecycle--update check` gives the same line. For a headless host, that logged line names the install's own command by its full path. That is because its log is read in a shell, where `/update` isn't a command. `connectome update`'s own lines, and the update lines that bare `connectome` prints, name the install's own command by its full path.

## 0.25.1 — 2026-11-16

### Changed

- **connectome-host takes agent-framework 0.33.3 or later in the 0.33 line**
  (it took 0.33.0). With it, every host gets what 0.33.1, 0.33.2 and 0.33.3
  changed:
  - **0.33.2 and 0.33.3, a provider's words:** the rewind marker,
    `/unstick`'s give-up report, a failed turn's `[inference-failed]` note,
    `gate_status` after a failed reply judge, `health--snapshot`'s recent
    errors and the reason given to a script that a failed turn stops no
    longer put a provider's words where an agent reads them: no refusal
    category and no failure message. `gate_status`, `health--snapshot` and
    the script's reason give the framework's words instead, such as "the
    model call failed (invalid_request, HTTP 400)". In `health--snapshot`,
    a failure logged before the update shows `null`. Rows already stored
    keep their text.
  - **0.33.2 and 0.33.3, the note's reason:** the `[inference-failed]` note
    names the error's type and HTTP status when it has them, as before, and
    a safety failure's note names neither. It gives a reason, after
    "Reason:", only where agent-framework, membrane's progress bounds or
    context-manager wrote the failure's message: a progress bound's cut,
    which names the bound that ran out and the host's setting for it; a
    compile that context-manager refuses; and a stream's abort. On 0.33.0
    the note gave every failure's message there.
  - **0.33.1:** the first start of a store that has a `gate.json` and no
    `wake-decisions.json` records the MCPL servers it is configured with as
    predating wake onboarding, and settles each as `unasked` at its first
    event, with no `[wake onboarding]` notice and no wake. On 0.33.0, a host
    updated from agent-framework 0.32.0 or earlier got that notice, and for
    an event that waits on the agent a wake, for every server whose events
    one of its catch-all rules lets by. A store that already has a
    `wake-decisions.json` is not affected. A Go back that keeps the newer
    data, to a release on agent-framework 0.33.0, drops the `unasked`
    records, and the servers recorded as predating onboarding are offered.
- **Not changed: connectome-host's own code still puts a provider's words
  where an agent reads them,** as on 0.25.0, in places that include these:
  - A subagent whose model call fails: its parent gets the error's message.
    agent-framework 0.33.3's rejection for a failed run still carries it.
  - Where `modules.notices` has a status channel: the `[host-notice]` row
    written for the agent quotes the notice posted there, such as a
    hard-down's last reason or an off-path refusal's category.
  - A fleet parent that calls `fleet--peek`: the child's `inference:failed`
    and `inference:exhausted` events come back as they arrived, with the
    failure's message.

## 0.25.0 — 2026-11-10

### Breaking

- **Recipe authors and operators:** a recipe whose `modules.fleet`
  `readyTimeoutMs`, `gracefulShutdownMs` or `sigtermEscalationMs` is a
  fraction, or 2147483648 or more, loaded before, and now stops the load,
  naming the field and the value: each must be a whole number of
  milliseconds from 0 to 2147483647, the longest delay a timer keeps.
  Before, Bun and Node set a longer delay to 1 ms, so such a wait ended at
  once, and a fraction ran about as written. Set each to a whole number in
  that range. A start without a recipe argument, in a data directory whose
  saved recipe holds such a value, stops, naming it: start once with the
  corrected recipe as its argument, which saves it in the saved one's
  place. A whole number in that range loads as it did, and
  `socketWaitTimeoutMs` has no upper bound.

### Added

- Claude Fable 5.2 and Claude Mythos 5.2 (`claude-fable-5-2`, `claude-mythos-5-2`):
  the operator ledger and `priceCall` price them at $8 input, $40 output, $10
  and $16 for 5-minute and 1-hour cache writes, and $0.20 for a cache read per
  million tokens, where each was priced as Fable 5 or Mythos 5 ($10/$50, reads
  at 0.1x), under pricing version `anthropic-public-2026-10-19-5-2`, and
  kv-unified's standard block prices their cache reads at 0.025x of input,
  where it took 0.1x; the start's fit check reads their 1,000,000-token window
  and 128,000 tokens of output; Fable 5.2's thinking is
  recorded as binding, taking the drop control, thinking with no config and
  showing its window, and Mythos 5.2's as Mythos 5.1's; and through
  Anthropic's API, on both an 'omitted' thinking display is sent as
  'updates', so the notes they write between tool calls are kept as text.
  That those notes come back as thinking blocks rests, on Fable 5.2, on
  Anthropic's prompting guide for it and the API taking 'updates'; on Mythos
  5.2, untried, on the same guide, which says its patterns are specific to
  both models, and on the release notes, which say it offers the same
  capabilities.
  - **Cache:** `agent_settings`' `reasoning_display` description no longer
    names models. It is part of the `agent_settings` tool, and tools come
    first in a request, so where a request carries that tool in its tool
    list, whatever its model, on any provider whose prompt cache covers the
    tools, the first such request after upgrading writes its whole cached
    prompt again, once. An agent already on Fable 5.2 or Mythos 5.2 with
    kv-unified's standard block can pick another layout once after the
    upgrade, which rewrites its prompt cache once.

- **A recipe can set what a change of layout costs kv-unified**
  (context-manager 0.25.3): `agent.strategy.kvUnified.policy.rewriteLambda`
  prices the tokens a change rewrites, linearly, in place of the quadratic
  `cacheLambda` term; `agent.strategy.kvUnified.thinkingLambda`, with
  `thinkingHalfLifeTokens` (50,000 unless set), prices the thinking a change
  would make a model that binds thinking drop, so a layout holds while
  recent thinking is live and moves once it is gone anyway. All three are
  optional and off unless set. Each must be a finite number of 0 or more
  (above 0 for the half-life), and a recipe with another value is refused at
  load. Until now the host reported `rewriteLambda` as a key it does not
  read and passed it on unchecked.

### Changed

- **`modules.instructions` at `position: "beforeUser"` is deprecated.** It's
  spliced in again before the newest user message at every compile, so it
  moves: a request misses the cache from there on, and it can split a tool
  call from its result (anima-research/agent-framework#171). Use
  `"afterUser"` or `"system"`; both stay supported. The recipe type and the
  README now say what each position costs: at `"system"`, the default, an edit
  to the file misses the cache from the system prompt on; at `"afterUser"`, the
  block is placed again at each start, so it moves, and on a model that binds a
  reply's thinking to everything before it, later replies lose their thinking.
  Neither calls `"afterUser"` cache-cheap any more.

- **connectome-host takes context-manager 0.25.3 or later in the 0.25
  line** (it took 0.25.0). With it, every host gets what 0.25.2 and 0.25.3
  changed: no live image is stripped by default (`maxLiveImages`,
  `imageStripDepthTokens` and `maxLiveImageBytes` default to 0, so an image
  stays until its message is folded or leaves the window; set them to keep
  the old limits); the head and recent windows keep their edges where the
  chunks were cut when token estimates are recalibrated; and kv-unified can
  price what a change of layout costs, which a recipe sets with the keys
  above.

### Fixed

- **While an agent has a turn under way, the Web UI's alert for three or more consecutive inference failures says a
  turn is under way, not that the agent is down,** and keeps the count. `/status` words each agent as its Health row
  does (`retrying · overloaded · try 7 of 13 · in 2m`), where it printed `idle` through the wait. Both need an
  agent-framework that reports `turnAlive` and `retrying` (agent-framework#992); with an earlier one, nothing changes.

- **The Health panel no longer reads `idle` for an agent whose turn is retrying.** Between a failed call and its
  retry, agent-framework's agent state reads `idle`, and the panel showed that word, in green, for as long as the
  retries took: a resident whose provider answered `overloaded_error` for eight minutes read `idle` throughout, while
  a newer message waited in the gate's buffer. With an agent-framework that reports `retrying` and `turnAlive` in
  `healthSnapshot()` (agent-framework#992), the panel reads `retrying`, with what the error policy retries the
  failure as, which try is next of how many, and when (`overloaded · try 7 of 13 · in 2m`); an idle state with a
  turn alive reads `idle+turn-alive`. The agent's state is the word's tooltip. Health clients get the retry's class
  name (`HEALTH_STRINGS`), never the failure's text. With an earlier agent-framework the row reads `status` as before.

- A recipe number that must be positive or non-negative must also be finite:
  `agent.maxStreamTokens`, `agent.thinking.budgetTokens`,
  `agent.responses.compactThreshold`, `agent.cacheKeepalive.maxIdleHours`
  and `modules.fleet`'s four timeouts. JSON `1e309` parses to `Infinity`,
  which passed the sign check; `saveRecipe()` then wrote it back as `null`,
  and the next start, resuming from the saved recipe, refused a field it had
  accepted the day before. The first load refuses it now, naming the field
  and the value.
- `/budget` refuses a token count that overflows to `Infinity`, such as
  `1e309k`, where it set every agent's stream budget to `Infinity`.

## 0.24.1 — 2026-11-09

### Added

- Claude Fable 5.2 and Claude Mythos 5.2 (`claude-fable-5-2`, `claude-mythos-5-2`):
  the operator ledger and `priceCall` price them at $8 input, $40 output, $10
  and $16 for 5-minute and 1-hour cache writes, and $0.20 for a cache read per
  million tokens, where each was priced as Fable 5 or Mythos 5 ($10/$50, reads
  at 0.1x), under pricing version `anthropic-public-2026-10-19-5-2`, and
  kv-unified's standard block prices their cache reads at 0.025x of input,
  where it took 0.1x; the start's fit check reads their 1,000,000-token window
  and 128,000 tokens of output; Fable 5.2's thinking is
  recorded as binding, taking the drop control, thinking with no config and
  showing its window, and Mythos 5.2's as Mythos 5.1's; and through
  Anthropic's API, on both an 'omitted' thinking display is sent as
  'updates', so the notes they write between tool calls are kept as text.
  That those notes come back as thinking blocks rests, on Fable 5.2, on
  Anthropic's prompting guide for it and the API taking 'updates'; on Mythos
  5.2, untried, on the same guide, which says its patterns are specific to
  both models, and on the release notes, which say it offers the same
  capabilities.
  - **Cache:** `agent_settings`' `reasoning_display` description no longer
    names models. An agent that may call `toolsets--open` and
    `toolsets--act` finds `agent_settings`, if it may call it, in the
    built-in `settings` toolset, outside its tool list, so the new
    description doesn't rewrite its prompt cache. An agent that may not call
    both has no such toolset. Where such an agent has `agent_settings` in its
    tool list, tools come first in a request, so its first request after
    upgrading writes its whole cached prompt again, once, whatever its model,
    on any provider whose prompt cache covers the tools. An agent already on
    Fable 5.2 or Mythos 5.2 with kv-unified's standard block can pick another
    layout once after the upgrade, which rewrites its prompt cache once.

### Changed

- **Dependencies:** `@animalabs/membrane` `^0.8.1` (was `^0.8.0`).
  `package-lock.json` and `bun.lock` move membrane and nothing else.
  `connectome update` keeps the running release's lockfile, so under
  `^0.8.0` an updated host would keep membrane 0.8.0. membrane 0.8.0 names
  neither Claude Fable 5.2 nor Claude Mythos 5.2, and 0.8.1 names both:
  - Its Anthropic adapter leaves `temperature`, `top_p` and `top_k` out for
    both, as it does for Fable 5.1 and Mythos 5.1, including values given in
    a request's provider parameters. 0.8.0 already left a request config's
    sampling out for both. Without a thinking config, sampling given in
    provider parameters reached the API. With one, only a `top_p` of 0.95 or
    more did. This host's provider parameters carry no sampling (it sets
    them only for `openai-responses` and `openai-codex`), so it sends
    neither model any sampling, on 0.8.0 or 0.8.1. membrane's source records
    that Fable 5.2 refuses a `temperature` of 0.2, a `top_k` of 40 and a
    `top_p` of 0.9 with a 400.
  - Its own cost estimate for a response prices both at $8 input, $40
    output, $10 for a cache write and $0.20 for a cache read per million
    tokens. 0.8.0 priced them as Fable 5 or Mythos 5. A prefix in its pricing
    table no longer names a model id that goes on from it with a digit.

## 0.24.0 — 2026-11-09

### Added

- The Web UI's context panel names queued compression that waits on the host,
  such as for the agent's tool definitions, under Queue, in context-manager's
  words (`getWaitingWork()`), and the panel's snapshot carries it as
  `queue.waiting`.

- `OPENROUTER_BASE_URL` routes an `openrouter` recipe's calls through a
  gateway, as `ANTHROPIC_BASE_URL`, `OPENAI_BASE_URL` and `BEDROCK_BASE_URL`
  do for their providers. Unset, calls go to `https://openrouter.ai/api/v1` as
  before. The hint after a network failure or timeout names it, and the recipe
  refusal of `agent.baseUrl` beside another provider lists it, along with
  `CODEX_BASE_URL`, which that refusal had left out.

- `src/call-pricing.ts` exports `priceCall`, a call's list price on `anthropic` or `openai-responses`. Anthropic's is `priceAnthropicCall`'s, except that a Claude Sonnet 5.5 call that reads from the cache gets none, since that table reads Sonnet 5.5's cache at 0.1x where the page gives 0.05x. OpenAI's comes from its pricing page as of November 9, 2026, at the tier the call reports (`default`, or none, as Standard; `flex` as Flex; `fast` or `priority` as Fast; `ultrafast` as Ultrafast), and at the long-context rates for a request over 272,000 input tokens. It gives no price on `openai-codex`, `openrouter`, `openai-compatible` or `bedrock`, nor for a tier, model or part of a call the page gives no rate for. The operator ledger and kv-unified's cache prices are unchanged.

- Recipes accept `toolResultInlineMaxChars` at the top level: the
  residence's inline cap for tool results, in characters, passed to
  agent-framework's `FrameworkConfig.toolResultInlineMaxChars`. Left out,
  agent-framework's default stands, and a resident's own `agent_settings`
  value `tool_result_inline_max_chars` wins over it for that agent. A value
  that isn't a finite number of at least 1000, agent-framework's own
  minimum, stops the load, naming it. The default, what becomes of a result
  over the cap and how the cap in effect is reached are in that option's doc
  in agent-framework's types.

### Changed

- A subagent's orientation now calls agent-framework's `presentedTools` directly to list the tools its first request carries, instead of feature-detecting it, since agent-framework ^0.33.0 is required and always has it.

- **`agent.strategy.identityReminderSilent` is retired.** context-manager
  #129 leaves the option out. A reminder the summarizer should follow
  without quoting it ends with its own sentence asking for that, such as
  #129's example: "Apply this guidance silently. Do not quote, restate, or
  recite it in the memory. Begin with the substantive record." Where a
  recipe set the key to true, its author ends each nonblank reminder it
  sets, `identityReminder` and `witnessedIdentityReminder`, with such a
  sentence instead. A blank reminder stays as it is, since a blank
  `witnessedIdentityReminder` counts as unset and wholly inherited targets
  then take `identityReminder`. The host no longer passes the key to the
  built-in strategies, and a recipe for one of them that still sets it
  loads with a warning naming what replaced it. An extension strategy still
  gets the whole strategy config, the key included. No released
  context-manager reads the key, so a recipe on a released version loses
  nothing.

### Fixed

- A headless host no longer writes its agent's thinking into
  `inference:speech`. With thinking on, the frame carried the thinking
  glued to the front of the reply, so `connectome send` printed it, and
  `fleet--relay` handed it to another child. The frame now carries the
  round's text alone, and what `connectome send` prints and what
  `fleet--relay` hands on change the same way.
- A headless host now sends `inference:speech` for every inference round
  that ends without tool calls outside a silent heartbeat (below), with `""`
  for one that had no text, where it
  sent nothing for such a round. So `fleet--relay` no longer hands on a
  child's earlier reply as its latest when its latest round said nothing:
  it relays nothing and says the latest round it saw had no text.
  `connectome send` prints nothing for such a round, where with thinking
  on it printed the thinking, and says on stderr that the agent's turn
  ended without saying anything. A turn that ends on a tool, such as
  `skip_reply`, still sends no frame.
- With refusal retries on, a headless host's `inference:speech` no longer
  carries a refused attempt's text. agent-framework discards a refused
  attempt with an empty text token, which the host skipped, so a refused
  "No" and its retried "Yes" went out as "NoYes". The frame now carries the
  retried attempt's text alone, and so do what `connectome send` prints and
  what `fleet--relay` hands on.
- A headless host no longer sends `inference:speech` for a silent
  heartbeat's turn, which agent-framework marks `silent` as a wake that
  must not surface prose. `fleet--relay` handed that text to another
  child as the child's latest reply; the child's latest reply now stays
  its last one that wasn't silent, until this host connects to it again.
- A child a fleet parent adopted from an earlier release keeps that
  release's frame until it restarts, so `fleet--relay` hands on from it as
  before.

- An async subagent's result or failure that reaches its parent by its
  message route no longer asks for a second wake. agent-framework's delivery
  already wakes the parent, and the host's own wake, which named no message,
  started a turn of its own after a turn that had already read the result,
  such as at a tool boundary, or when another event was queued ahead of it:
  one more model call, whose request brought nothing new. A failure whose
  recipient is the live primary now takes its message route too, where it
  was a line in the primary's context with that wake of the host's own. A
  run that failed before its agent was created has no route, and is still
  told to its launcher as a line in its context, with a wake.
  `recipes/clerk.json`'s system prompt now says a fork's result or failure
  arrives as a message from the fork that wakes the resident, and one that
  couldn't be created, or whose message can't be delivered, as an
  `inference-request` scope event. A resident started with that file as its
  recipe argument sends the new prompt at its next request, which writes its
  prompt cache in full once. One that resumes its saved recipe keeps the
  prompt saved with it.

- `scripts/warmup-session.ts` no longer prints "Converged." over work it
  didn't do. It declares no tool definitions, so the first chunk whose
  compression request carries a tool call or result waits for them, with
  each later chunk whose request carries that one too, and on a Fable-
  or Mythos-family compression model every chunk and merge waits: it printed
  "Converged." with such work uncompressed, and its progress line counted it
  done. It now says "Not converged:", names the waiting work as
  context-manager describes it, and says why and when the host compresses
  it. Its progress line counts that work as waiting, not done.

## 0.23.0 — 2026-11-07

### Breaking

- **Installers and packagers:** connectome-host now declares
  `@animalabs/agent-framework` `^0.33.0` (was `^0.32.0`; 0.31.0 and 0.32.0 were cut from main without the presentation),
  `@animalabs/context-manager` `^0.25.0` (was `^0.24.0`) and
  `@animalabs/chronicle` `^0.6.0` (was `^0.5.1`), above the floors 0.19.0's
  Dendrite entry, 0.20.0's chronicle entry and 0.21.0's agent-framework entry set; `@animalabs/membrane` stays `^0.8.0`. They
  are the releases that carry agent-framework #291's presentation index and
  the exports this release imports (`asOwnRow`, `storeOwnRow`,
  `residentContextOptions`, `subconsciousContextOptions`), context-manager's
  window release with its batched window write, and the chronicle with the
  identity-stamped batched append (`appendManyToStateJsonWithIdentity`) that
  context-manager writes a window with. Neither of the last two floors can
  be lower. context-manager 0.23.0 and 0.24.0 were both published without
  the window APIs (`windowStatusOf`, `presentRows`, `retractRows`,
  `getPresentedMessages`), and chronicle 0.5.0 without the batched append;
  agent-framework refuses to start on either, naming the range to install.
  The context-manager, chronicle and membrane ranges are the ones
  agent-framework declares, chronicle's is the one context-manager declares,
  and membrane's falls within context-manager's (`^0.8.0 || ^0.9.0`), so an
  install takes one copy of each: two
  membrane copies make TypeScript refuse the host's `Membrane` where
  agent-framework or context-manager takes one, and two chronicle copies
  hand context-manager a store handle from a chronicle it doesn't load.
  Under the old ranges an install from the registry took releases without
  those exports, and the host failed to load. agent-framework 0.33.0,
  context-manager 0.25.0 and chronicle 0.6.0 are published on npm, and
  `bun.lock` and `package-lock.json` resolve those three, with membrane at
  0.8.0; `scripts/lockfiles-agree.mjs` finds that the two lockfiles resolve
  the stack's packages alike.
  **Migration:** none for a host that installs connectome-host whole. A
  deployment that pins any of the four itself takes the ranges above. The
  first window written down with rows, or any window write of two or more
  items, such as a presentation or an undo of more than one row, moves the
  store's `MANIFEST` to version 2, which chronicle 0.5.1 and
  earlier refuse (see the "Going back to an earlier release" entry below).

- **Operators: `/undo` and `/redo` act on the agent's window, and `/checkout`,
  `/restore` and `/branchto` go through agent-framework** (agent-framework
  #291, whose release this one needs: see the "Installers and packagers"
  entry above).
  Every agent's context now follows a
  window of its own over the one store, the rows it was shown in the order its
  requests carried them, so a command that moved the store's branch through
  one agent's context manager would leave the other agents' windows behind.
  - `/undo` is agent-framework's `undoLastTurn`: the agent's last turn leaves
    its window, and its next request is built without it. The record keeps the
    turn and no branch moves, so the workspace and `_config` mounts, MCPL
    checkpoints and the inference log are no longer reverted, history search
    (`modules.history`, its semantic search too) still finds the turn,
    marked `window: "undone"`, where it left out a turn the undo had moved
    off the current branch, and another
    resident's newer row is left alone, where `/undo` used to branch the store
    before the record's newest reply, whoever's it was. `/redo` can put the turn
    back until the agent's next turn, a branch move or a restart, as `/undo`'s
    answer says (agent-framework keeps the redo in memory only). Both are
    refused while the agent's own turn is alive, and for an agent whose
    window couldn't be written down when it started. Another
    agent's turn no longer refuses them: the 0.16.0 entry for #264 had them
    refused, as a branch move is, while any agent sharing the store was
    mid-turn.
  - The `_config` mount's files are written back after a branch switch or a
    rollback, and not after an undo or a redo, which act on the window only
    and never touch them. 0.15.0's `configMount` note said a file there other
    than the gate's is no longer versioned "or written back after an undo, a
    redo or a branch switch", and that "an undo or a branch switch takes back
    `gate.js`": from this release each reads "a branch switch or a rollback".
  - `/checkout` is agent-framework's `switchBranch`, and `/restore` and
    `/branchto` its `rollbackToMessage`: a new branch cut at the write that
    showed the agent the checkpoint's or the given message (see below), and
    the store moved to it. A `/restore` whose checkpoint has no message (one
    taken on an empty branch), or whose message isn't on the current
    branch, is a `switchBranch` to the checkpoint's branch head instead, and
    one at its checkpoint already moves nothing. Each of the others is
    refused unless every agent sharing the store is idle, as before, and
    each takes every agent's context to the branch it moves to. While the
    command agent's own turn is alive the host refuses each at once, as
    before (`/checkout refused: a turn is in flight (…)`). While another
    agent's turn is, the host refused each at once too; now a `/restore` at
    its checkpoint already answers `Already at checkpoint …`, and one that
    would move the store answers with its progress line
    (`Switching → branch …`, `Restoring to checkpoint …`, `Branching at
    …`), then with agent-framework's refusal after `Checkout failed:`,
    `Restore failed:` or `branchto failed:` (`Cannot … while … — every
    agent sharing the store must be idle (quiesce the host first)`) and
    `This command moved nothing. Try again once what it names has
    finished.` The operator log
    records `/restore` and `/branchto` as `rollback`, `/checkout` and a
    `/restore` to a branch's head as `checkout`, and `/undo` and `/redo` as
    `undo-turn` and `redo-turn`, each with who gave the command: `webui`
    with the basic-auth user (`operator` without basic auth) for the Web
    UI's command box, as for its surgery; `headless` for a command on a headless host's socket; `fleet`
    for a parent's `fleet--command`; and `host-console` for the TUI and the
    readline and piped modes. A `/nudge`'s `nudge` entry carries the same
    in its requester's name.
    `/branchto` at the branch's last message is refused, as there is nothing
    after it to roll back.
  - A rollback cuts at the write that showed the agent its message, so rows
    after the message can stay, and `/branchto`, `/restore` and the Web UI's
    rollback say so, where `/branchto` used to say everything after it was
    dropped:
    rows one write showed together with the message stay in the window after
    it, for a suppression or a hide to take out, and rows stored before the
    message was shown and shown after it stay in the record, out of the
    window until the agent's next turn starts, or the host restarts before
    then. The Web UI's `surgery-result`
    frame carries them as `keptInWindowAfterTarget` and `returnedToArrivals`,
    and the Surgery panel's log summarizes a rollback's and a checkout's.
    `/branchto` says everything after the message was dropped only when the
    cut took every row stored after it, and otherwise how many it took: a
    co-resident's row stored before the message was shown stays too. The
    Web UI's rollback dialog and its roll-back buttons say the fork is at
    that write on a presented window, and that such a row stays on the
    fork, in neither count, where they said the fork was at the message.
  - The TUI's and the Web UI's transcripts still show the record, so an undo
    changes what the agent is sent next, not the transcript; both mark the
    rows an undo or a shed took out (dimmed, and `(undone)` in the TUI,
    which marks its lines in place, a reply it streamed (text on both
    sides of a tool call is one line, as it streams it), the `[tools]` line
    of each round it streamed, a reply backgrounded with Ctrl+B (which now
    comes back a line per round, and one for its text on each side of a
    thinking block, the first after the words streamed before the press,
    its thinking left out, where it came back as one line with its
    thinking's words run into its text) and a message sent from it
    included, each linked to its row as the turn ends (a backgrounded
    turn's replies as it returns, and marked then if a shed took them out
    meanwhile), never to another resident's row, a reply never to an
    earlier row in the same words, a message that was never stored (one
    the framework refused, or one sent during a session switch that
    failed) to no row, and the same message sent twice in the order sent,
    and draws below them an undone row stored since it loaded
    the history that it has no line for, past the scrollback cap too, until
    a redo puts it back, but not one whose lines `/clear` or the scrollback
    cap took down, unless the cap took down 2,000 later lines of the same
    kind, the operator's messages or replies, before its row was
    linked), and the Web
    UI's context panels (makeup and coverage, the compiled context, the
    pins) read the window again, once, at each undo, redo or shed on the
    window of the agent they show, which they ask for by scope alone: the
    conversation agent's, or a fleet child's agent that its pins or
    settings answer named (any of the child's agents before one has), and
    not another resident's or a subagent's. Another of the child's agents
    moving its window has the page ask for the child's pins and settings
    again, and an answer naming another agent than before (the child
    restarted with it) reads the panels again, where they stayed on the
    old agent until fetched again. A figure
    that comes back after a newer read of it started is dropped, and the
    coverage panel's five-second poll starts no read while one is pending,
    where a read slower than the poll had another started at each tick; a
    coverage read that has gone 30 seconds unanswered fails, and the next
    tick starts one. The local pin picker lists the host's candidates, the
    record's last 200 rows, as a fleet child's does, where it listed the
    rows the transcript had loaded; it leaves out undone rows and rows
    stamped for other residents only, and on a legacy window, which reads
    no stamp, the rows the resident's view leaves out (held traffic,
    suppressed rows, another agent's stored injections). A
    message stored in parts is one
    candidate, by its first part with the parts' text joined, as it is one
    row in the transcript, where a fleet child's picker listed each part,
    and the 200 rows reach back to its first part when they start inside
    it. A picker whose candidates couldn't be read says so and why, where it
    said no pinnable messages were loaded, as for an empty list. The Web UI's
    transcript shows one text ingested twice, each time stored in parts, as
    two rows, each marked by its own first part, where it joined both into
    one row.
- **Web UI observers:** the trace frames of agent-framework's presentation
  index, `presentation:presented`, `presentation:unreadable-audience`,
  `presentation:failed`, `presentation:hand-off-mismatch`,
  `presentation:retracted` and `tune-out:subconscious-window`, need the `ops`
  scope, and `presentation:repaired` needs `health` and `ops`. They carry
  agent names, counts, ids and slots, never content. `window:undone`, an undo
  or a redo on a window, needs `messages`, and so does the new
  `undone-marks` frame, sent at each undo, redo or shed on the conversation
  agent's window and right after each welcome, which names each row of the
  transcript's record that an
  undo or a shed took out of that window (status `undone`), from `fromIndex`
  0, as a welcome's and a history page's entries mark them (`undone: true`).
  Building it walks every row of the record, on the host's event loop (in
  the store the residents share, theirs too), and asks the status only of
  the rows out of that window that aren't stamped for other residents only:
  once at each welcome of a client it goes to, and at each undo, redo or
  shed while such a client is connected. `undo:completed` and
  `redo:completed` are gone, with agent-framework's branch-moving undo.
  A fleet child now sends `window:undone` and `presentation:retracted` to
  its parent whatever its recipe's `subscription` asks, as it sends
  `usage:updated`, so the parent's Web UI reads the child's panels again at
  an undo, a redo or a shed on one of its agents' windows.
- **Web UI protocol 4:** reload an open Web UI page after updating. An undo
  and a redo no longer move the branch, so a page from an earlier release,
  which learned of them from the move, would show an undone turn as still
  in context, and this release's page on an earlier host would show an
  empty pin picker. Either way the page shows the protocol mismatch banner
  until it is reloaded from a host of the same release. In a fleet, update
  the parent and its children together: between releases on either side of
  this one, observers miss each other's undo and redo frames (a parent of
  this release scopes no `undo:completed`, an earlier one no
  `window:undone`, and a frame no scope names goes to full clients only),
  and the child's panels don't read again.
- **Operators: a quiesced host keeps no queue of held writes on disk**
  (agent-framework 0.33.0, whose deferral queue is gone). A write to an
  agent's context is stored at once, quiesced or not. Writes that arrive
  while a rollback, a suppression or a branch switch runs (the Web UI's
  surgery, `/checkout`, `/restore` and `/branchto`) are kept in memory and
  stored when it ends, as are an agent's writes while its context manager
  refuses its work after a failed re-initialization, until a branch move.
  Those for an agent that ends meanwhile go to the primary where it takes
  them in that agent's place, and are otherwise dropped, logged. A crash
  before then loses them, where an earlier release kept a quiesced
  host's queue on disk. agent-framework 0.33.0's entry on the deferral
  queue says what a stop keeps.
- **Going back to an earlier release** after this one: the first window
  written down with rows, or any window write of two or more items, such
  as a presentation or an undo of more than one row, moves the
  store's MANIFEST to version 2, which chronicle 0.5.1 and earlier refuse,
  and so every earlier release of this host (context-manager's notes): going
  back after that needs the copy the update took, which holds none of this
  release's rows. `/update back restore` puts it back. `/update back keep`
  stops at the older release's store audit, and the next start puts this
  release back. A store still at version 1, whose windows were written
  down empty and then changed one row at a time, opens on an earlier release,
  which compiles the record in record order: rows taken out of an agent's
  window come back into its context, an undone turn's among them, and so do
  rows it was never shown, such as another resident's own rows it doesn't
  observe and mail meant for another agent, and a row this release stored
  for an agent while its turn was alive is where the record put it. So the
  agent's next request misses the prompt cache from the first row it
  compiles differently, and from the start where its tools or system text
  differ between the two releases (such as the tools whose descriptions
  this release changes, in the Changed entries on prompt caches), and, on
  a model that binds a reply's thinking to what came before it, leaves out
  the thinking of every reply from that point on. Nothing is lost. A queue
  of held writes that an earlier release left is stored once at this
  release's first start, and an earlier release then finds it empty.

  **Migration:** to revert the record, as `/undo` did, use
  `/branchto <msgId>` with the id of the last row to keep (`/history` and
  `/find` show ids), or the Web UI's rollback. A client that refreshed its view
  on `undo:completed` or `redo:completed` listens for `window:undone`.
  `/history`, `/find` and `/branches` read the context of the agent the
  commands act for, as `/branchto` does, where they read the first
  registered agent's. A checkpoint saves the record's position, its last
  row, an undone one included, as it did. `/undo` leaves that row the
  record's last, so after `/undo` a `/restore` to a checkpoint at the undone
  turn's last row, with no row stored since, says it is already there and
  moves nothing (and, where a redo exists, says `/redo` puts back what the
  agent's latest undo took out, that row if the undo took it: a shed marks
  rows undone and keeps none); once a row is stored after the
  checkpoint, a `/restore` to it rolls back with that turn in the window, a
  checkpoint taken after `/undo` included. **Unchanged:**
  `/checkout`, `/restore` and `/branchto` are still refused while any agent
  sharing the store is mid-turn, the subconscious included, as the 0.16.0
  entry for #264 has it, and `/newtopic` while the agent the command acts
  for is. A `/restore` at its checkpoint already is now refused only for
  the command agent's own turn: it moves nothing, and says so while
  another agent's turn is alive.
  A caller that
  reads or matches a branch command's answer gets, for another agent's
  turn, the progress line and then agent-framework's refusal (above), and
  the host's immediate `refused: a turn is in flight` only for the command
  agent's own turn.

- **Recipe authors:** a recipe with `"tuneOut": { "enabled": true }` is
  refused at load, naming agent-framework 0.33.0's removal of tune-out
  without a reader (agent-framework #959), and the store audit stops at it,
  a saved recipe's too (the data directory's hidden `.recipe.json`), until
  it is fixed. The audit's refusal of a recipe names its file, where it
  said only what was wrong with it, unless the refusal names that path
  whole already (`--recipe agent` is named, though the refusal says
  "agent-framework", and `--recipe Recipe`, a path with no directory or
  extension, though the refusal opens with the word "Recipe"). On 0.22.0 and 0.22.1, with agent-framework 0.32,
  such a recipe loaded and ran. **Migration:** remove `tuneOut.enabled`
  (from `.recipe.json` too, for a directory started with that recipe),
  and configure a `subconscious` to keep `tune_out`.
  `"enabled": false`, which agent-framework still accepts and ignores, and
  `tuneOut.announce` still load.

- **Operators of the TTS relay (`modules.ttsRelay`) whose agent speaks on a
  server other than the one `editServerId` names (`discord` when it's
  unset):** the relay now voices only messages published on that server.
  A host whose Discord server's key isn't `discord`, with `editServerId`
  unset, voices nothing until `modules.ttsRelay.editServerId` is set to
  that key, which its interruption trims already needed. A host whose
  agent speaks only on a server that isn't Discord voices nothing until
  `editServerId` names that server. A host whose agent speaks on more than
  one server voices only the one `editServerId` names, and no setting
  voices more than one. At the first message published on each server it
  doesn't voice, the host logs a line naming that server and the server
  the relay voices. Unchanged: a host whose agent speaks only on the
  server `editServerId` names, or only on a Discord server whose key is
  `discord` with `editServerId` unset, needs no change to its recipe.
- **Operators whose `modules.ttsRelay.editServerId` is empty or isn't a
  string:** the host now refuses the recipe at load, naming the field.
  Set it to the key of the server the relay voices, or leave it out for
  `discord`.

### Added

- Recipes accept `agent.proseRouting: "locked"` and `agent.proseLock`
  (agent-framework's locked prose routing: plain text goes to one
  destination, the recipe's `proseLock` until the agent chooses another,
  is held as drafts while there is none, and only the agent's
  `prose_locus` tool moves it). `proseLock` is
  refused unless `proseRouting` is `"locked"`. A locked recipe is refused
  beside `conversations`, and, without a `proseLock`, with an `allowedTools`
  list that doesn't name `prose_locus`. Subagents a locked resident launches
  run `"disabled"`, and a resume runs as its launch did: a subagent has no
  lock of its own, so it publishes no plain text, and its result still
  reaches its parent.

- The web UI server reports the phase of each of its process's agents to clients holding `health`, from when the Web UI binds to the host's agents, at start and at each session switch, where each starts as `idle` until its next phase begins, or, for an agent added after that, from the start of its first turn: the tree's own words (`sending`, `streaming`, `invoking`, `executing`, …) and when it began, with no content. It arrives as a new `agent-phase` frame, in the welcome's `agentPhases`, and in the local `/healthz`'s `agentPhases`, so a dashboard can show what an agent is doing without being granted its messages. A fleet child's phases aren't included, and `/healthz?scope=<child>` has none. `/healthz` also keeps `kind` in `agents[].upcomingWakes` for clients without `ops`.

### Changed

- Residents whose recipe enables a `subconscious`: agent-framework 0.33.0
  changes the description of `tune_out`, which their requests carry, and
  of the reader's four tools (`cancel_tuneout`, `deliver_summary`,
  `note_disposition` and `speak_in_channel`), which every agent's requests
  carry with reader forks (`reader: "forks"`), and only a persistent
  subconscious's own requests carry otherwise. So where prompt caching is
  on, the first request after the update of each agent whose requests
  carry one of them writes its prompt cache in full, once: with a
  persistent subconscious, each resident's and the subconscious's.
- Residents whose recipe turns on `modules.history`: agent-framework
  0.33.0 changes the descriptions of `history--extract`,
  `history--search`, `history--overview` and, where it's configured,
  `history--semantic_search` (each says what it now marks and leaves out
  for the calling agent, and `history--extract`'s also how it shows a
  send and a result flagged as an error), so where prompt caching is on,
  such a resident's first request after the update writes its prompt
  cache in full, once.
- An agent whose `agent.allowedTools` list names `wake_add_rule` but not
  both `toolsets--open` and `toolsets--act`, with the wake gate on: the
  tool is in its tool list rather than the settings toolset, and
  agent-framework 0.33.0 changes its definition, so where prompt caching
  is on, its first request after the update writes its prompt cache in
  full, once. With both of those tools, the gate's tools stay in the
  settings toolset, out of the tool list.
- In each of these, a tool doesn't count for an agent whose
  `agent.allowedTools` leaves it out or whose `agent.toolPresentation` file
  hides it. Nor does one whose description that file, or a component
  profile it selects, gives in place of agent-framework's, but for
  `tune_out` and `wake_add_rule`, whose input schemas agent-framework
  0.33.0 changes too (`tune_out`'s `backlogCap` description and
  `wake_add_rule`'s new `suppress` property).

- The TTS relay (`modules.ttsRelay`) sends voice clients only what the
  agent's prose published: each message, once its publish is confirmed, as
  one text block on the channel it was published to, when that channel is
  on the server `editServerId` names (`discord` when it's unset). It used
  to stream everything the model wrote as it wrote it, tagged with the
  turn's channel, so voice clients were sent, as text to speak, text the
  agent kept back, such as an explicit-mode agent's unprefixed text, and a
  `>>` reply's envelope. The relay no longer receives the model's
  thinking, tool calls or tool results either. A spoken reply now starts
  when its message is posted, not while it is being written. A message's
  block can now arrive after its turn's `activation_end`, or on a channel
  where no activation was opened.
- A failed model call that the framework tries again, or holds for a
  provider's wait, no longer ends the voice client's activation, so the
  speech still being fetched for what the turn had already published is no
  longer cancelled. A turn
  the framework gives up on still ends it as an error.
- When the TTS relay module stops with an activation still open, such as
  a turn held after a failed model call, it now sends that activation's
  `activation_end`, as an abort, before it disconnects, if it's connected
  to the relay. The relay keeps no activation state, so Melodeus went on
  showing the agent as thinking after the host had gone. On an abort,
  Melodeus cancels the speech it is still fetching for the host, so the
  end of a message the turn published may go unvoiced. The message is
  still in its channel as text.

### Fixed

- What the host writes into an agent's context about that agent is stamped
  for it and shown to it as agent-framework #291 shows any row: at once while
  the agent has no turn alive, and otherwise at a point of its turn that can
  carry it, never between rounds a request didn't carry. Each was stored
  straight into the agent's context, or written for no agent, which with
  each agent's window would reach every resident sharing the slot. The
  session's start time and the note after a self-restart are for every
  resident, and are still written for no agent.
  - A host notice's marker (`modules.notices`) is written for its agent
    through the module's context, and so is the Web UI's opt-in notice that an
    operator changed the agent's context settings, through the settings
    module.
  - `/newtopic`'s `[Topic Transition]` row is the agent's own row: in its
    window, where its head window starts, and in no other resident's. It is
    stored only while the agent has no turn alive. A turn that started
    while a bare `/newtopic` wrote its summary used to get the row in its
    window between rounds its requests were sent without, and so did a turn
    whose continuation or retry was on its way when `/newtopic` was given
    (the agent reads idle then, a budget restart's continuation queued or a
    provider hold's retry waiting). Now `/newtopic` is refused while a
    continuation or a retry of the agent's turn is on its way, and a bare
    `/newtopic` stores its summary only if, once it is written, the agent
    still has no turn alive, no row entered or left its window, and nothing
    moved meanwhile. A branch or strategy change while it is written leaves no
    summary: context-manager refuses one written across either, so nothing
    is stored and the answer says it couldn't be written. A turn's start,
    rows entering the agent's window (a turn that started and ended, or
    another `/newtopic`'s transition: the answer says `rows entered
    <agent>'s window`), rows leaving it (an undo or a shed: `rows left
    <agent>'s window`), both (`rows entered <agent>'s window and rows left
    it`), rows that come and go and leave the window holding what it held,
    as a turn and its undo or an undo and its redo do (`rows entered
    <agent>'s window and left it, or left it and entered it again`), a
    session switch or the host's stop meanwhile
    stores nothing either, and the answer gives the written summary back
    to run as `/newtopic <text>`: as written in the TUI, the Web UI and the
    headless mode, which send a multi-line command whole, and in the
    readline and piped modes as a one-line `/newtopic <text>`, its line
    breaks folded to spaces, since they read each line as its own input: a
    summary given back on several lines would store its first line alone
    there, and send the rest to the agent, but for a line starting with
    `/`, which runs as a command. One given back as the TUI stops
    is printed to the terminal the TUI leaves, if it comes before the host
    exits, as any command's answer that comes then now is: the TUI dropped
    it, its scrollback gone. That answer names the stop once and says to
    store the summary after the restart. `/newtopic <text>` stores its
    text as given, but for the white space at its two ends, its line breaks
    included (a multi-line one needs the TUI, the Web UI or the headless
    mode, which send it whole), where it joined its words with single
    spaces.
  - tts-relay's note that a voiced reply was interrupted is written for the
    agent that spoke: the author of the published message the heard words
    start, else the agent voicing in its channel. It was written for no
    agent, so every resident sharing the slot was shown it. An interruption
    whose speaker can't be named (no published message matched it, and not
    exactly one agent, still registered, was voiced in its channel; or the
    heard words start messages by more than one agent, by an agent no longer
    registered, or messages there by another agent are no longer kept)
    writes no note, and, while `notifyOnInterruption` isn't `false`, the log
    says why. Heard words that start no published message in the channel
    edit nothing: the relay used to edit the channel's latest published
    message still kept, if any, to them.
  - A subagent's result or failure told straight to the agent that started
    it, when the run has no route of its own through agent-framework, and
    its launcher, or the attempt that launched it, has ended (its line says
    `, which has ended` or `: launched by an attempt that has ended`), was
    written for no agent. It is now written for the nearest agent above the
    launcher that agent-framework lists, such as the resident whose subagent
    launched it, or the current attempt of a run above it, else for the
    primary. It wakes nobody, as before. One whose launcher is listed was
    already written for it, and a run with a route of its own (a subagent
    agent-framework registered) still goes where agent-framework routes it:
    held as mail for its launcher if that launcher ends after the attempt
    began (delivered on adoption). An attempt begun after its launcher
    ended (a launch that waited for a slot, or a later attempt of a retried
    run) goes to the launcher's nearest live ancestor, else to the
    subagent module's parent agent if it's live, and otherwise has no route
    of its own, as above.
  - A subagent's first rows (its orientation and task, a fork's copy of its
    parent's context, and the fork call and result a fork without one is
    given) are the subagent's own rows.
- A subagent run that ends on a tool call, with no speech and no
  `subagent--return` result, answers with the newest text its window holds that isn't the user's or a stored
  injection's (and `(no text output)` when there is none), not a text row
  an undo or a shed took out of it, or one stored and never shown to it
  (another agent's mail held out of it past the run's end), which
  agent-framework 0.33.0's record keeps.

- **Web UI observers** with the `ops` scope receive agent-framework's
  `tune-out:announced`, `tune-out:announce-failed` and
  `tune-out:wake-budget-paused` traces, which carry ids, counts and an
  error, never text, and its wake onboarding's `gate:onboarding-offered`
  and `gate:onboarding-decided` (agent-framework #957), which carry the
  server's id, the offer's digest, a count of rules or the names of the
  rules accepted, and the policy or the decision, never text. The host's
  trace table had no entry for them: on 0.22.1 the three `tune-out:`
  traces went to full clients only, and agent-framework 0.32.0 raised
  neither `gate:onboarding-` trace.
  A client with the `messages` scope also receives `message:lost` (the
  presentation release of agent-framework #844: a write a surgery's hold
  kept whose store threw at the release, named by its agent and the
  write's external id, never its text), as it receives `message:removed`.
  An ops observer also receives `gate:suppressed` (a suppress rule's name,
  the event type, server and channel; no content) and
  `gate:suppression-review` (counts and verdicts per rule), from
  agent-framework's event suppression (#975).
  An ops observer also receives `tune-out:deferred-cancel-dropped` (a
  deferred cancel dropped because its hold ended, because delivering its
  note failed once its hold ended, because the host stopped while it
  waited, or because it joined an earlier cancel of the same hold: the
  epoch it was for, the one in force, the reason, and whether a note was
  lost; no text).
  An ops observer also receives `tune-out:note-loss-untold` (a lost queued
  note's loss notice could not be written to its author: the author, the
  hold and the error; no text).
  An ops observer also receives `tune-out:stop-unrecorded` (a boot found a
  hold on record that the last stop's stamp didn't cover and told the
  persistent subconscious: the hold, its epoch and what the store showed of
  the cancel — a release stored after it was asked, its note delivered,
  the caller's own ask, or unknown; no text).

- tts-relay matches an interruption's heard words to the messages published
  in its channel, runs of white space made one space and white space at
  either end dropped: a message the heard words start is one whose text
  starts with the heard words' first 80 characters, or all of them when
  they are fewer. Of the messages that match, the one whose text shares the
  longest opening with all of the heard words is edited, the newest of those
  that share as much; the newest that matched was edited before. When the
  matched messages are by more than one agent, no note that the reply was
  interrupted is written, and the log names them. With no message matched,
  the agent voicing in the channel is the one whose activation there is
  live or was announced there, or that published there, since the
  channel's previous interruption; when that is more than one agent, no
  note is written, and the log names them. The agents voiced are kept for every channel the relay voices in,
  however many. These log lines are written while
  `modules.ttsRelay.notifyOnInterruption` isn't `false`.
- tts-relay matches an interruption's heard words only to messages published
  in its channel since the channel's previous interruption, which ended its
  voicing. A message published before that was matched again, so a later
  reply that opened with the same words had it edited again.
- tts-relay counts an agent whose activation was live at a channel's
  interruption as voiced there since, as the relay goes on voicing what it
  publishes there. Once that activation has ended and another agent's has
  started there, a later interruption that matches no message writes no note,
  and, while `notifyOnInterruption` isn't `false`, the log names both.
- tts-relay keeps each channel's latest 32 publishes to match an
  interruption there, for the 32 channels it last published in. It kept the
  latest 32 of every channel together, so another channel's traffic could
  push out the message the heard words started, and the newest message
  still kept there that they start, else the channel's latest message
  still kept, if any, was edited to them instead. A
  channel keeps the names of the agents voiced there since its previous
  interruption, and of those whose messages it let go, past those 32
  channels or past its latest 32 publishes. Until its next one, heard
  words that start no message there are told by those names, and heard
  words that start messages kept there edit one of them and tell its
  author, as above, unless an agent with no kept message there that they
  start had messages let go there; then nothing is edited, no note is
  written, and the log names the message and those agents, and, while
  `notifyOnInterruption` isn't `false`, the kept messages' authors too.
- tts-relay doesn't keep a message published while the host isn't
  connected to the relay to match an interruption, nor count its author as
  voiced in its channel: the relay never voiced it. It was matched like a
  voiced message, so heard words that started it and an earlier voiced
  message in the same words had it edited, as the newer, instead.

- The TUI draws the history of the branch the store is on once `/checkout`,
  `/restore` or `/branchto` has moved it, and when a rollback whose switch
  failed left the store on the new branch. It kept showing the earlier
  branch's transcript: agent-framework traces no branch move, and the TUI
  read a branch change only from a command's first answer, which never
  carries one. It doesn't write the `_config` mount again then:
  agent-framework writes it for the move, for `/checkout` and a `/restore`
  to a branch's head while it holds the store (the answer says if that
  failed), and for `/branchto` and a `/restore` to a checkpoint's message
  as it lets the store go (a failure is only in its log). A
  rollback that failed and couldn't put the store back writes it for
  neither, and its answer now says the gate's files may still be the
  previous branch's and that `/checkout <branch>` writes them. A turn
  of the root agent's that started on the new branch before the move's
  answer came streams on, and the branch is drawn once the turn ends, the
  answer again below it with every command's answer drawn since. A
  `/clear` while that redraw waits takes up the branch there and leaves
  the scrollback clear; the lines drawn after it are marked at an undo as
  any are. Another
  client's move (a Web UI `/checkout`, `/restore` or `/branchto`), of
  which the TUI hears nothing either, is drawn before the TUI next links
  or marks its lines, at a turn's end or an undo, redo or shed, or once a
  root turn running on the new branch ends, with a line naming the
  branch: the TUI kept showing the earlier branch. An async command started or answered
  while a root turn runs, backgrounded or held after a failed attempt
  too, leaves the turn's status as it is, where its start set it to
  thinking and its answer to idle.

- The Web UI's surgery dialog answers once the Web UI has written the
  `_config` mount after a rollback or a suppression, and says when that
  write failed (`surgery-result`'s `mountError`), as it does after one
  that failed and left the store on the branch it made. It answered
  before the write and dropped its failure, so the dialog said Done while
  the gate's files could still be the previous branch's. The failure is
  logged as `[webui] _config refresh failed: …`.
- In the Web UI, a command's answer that says the `_config` mount wasn't
  written (a `/checkout`, or a `/restore` to a branch's head, whose write
  of it failed, a failed rollback that left the store on its new branch) is followed by what the
  Web UI's own write of the mount, which follows every move there, then
  did: "The Web UI has since written the _config mount from <branch>." or
  "The Web UI's refresh of the _config mount failed too: …". The other
  modes write no mount after a move, so the answer holds there.

- A Web UI page that reconnects reads its open context panels (makeup and
  coverage, the compiled context, the pins) once at the new connection's
  welcome. It read none, so the makeup, the compiled context and the pins
  of a window another client moved while the page was away, by an undo
  say, stayed stale there until the panel was reopened or refreshed; the
  coverage figure caught up at the panel's next five-second poll.

## 0.22.1 — 2026-11-06

### Changed

- An Anthropic error record in llm-calls keeps the full request only for the
  first failure of each kind of error (its type, or for an untyped error its
  name, with its HTTP status when it has one) in a run of failures on its
  cache lineage (model, system and tools) that the budget below has room for
  and the 16 MiB line bound leaves whole. A run begins at its first failure,
  and a call's success on that lineage, or more than an hour with no failed
  call on it, ends it; keepalive pokes, cancelled calls, and failed calls whose
  request is missing or can't be serialized count for neither.
  The run's later failures of that kind, such as each retry or each turn of
  a rate-limit storm, record the request's size under `rawRequestOmitted`,
  with the hash of the run's copy of that kind as `copySha256` once that
  copy is written, and each complete or stream error record whose request
  can be serialized carries `requestSha256`, unless the line bound cuts the
  record to its head. A request at or over the line bound by itself records
  its size so at every failure; one just under it whose record still passes
  the bound is cut, carries `truncated` instead, and is tried whole again at
  the run's next failure of that kind. The adapter remembers the runs of the 256 lineages
  whose runs began latest, dropping runs that have ended first, and a log
  writes at most 64 MiB of such copies at once, refilled at 64 MiB a day:
  the first copy refused for it since the last one written prints one
  `[llm-calls]` stderr line. An anomalous response's copy isn't charged to
  it, and a cancelled call (membrane's `abort`) keeps none. One OAuth 429
  storm had grown a single log to 687MB. A request membrane rejects before sending (such as an unsupported
  prefill) is now kept too, from the error. `LLM_CALLS_FULL_PAYLOADS=1`
  still keeps the full request of every call, failures included, within the
  16 MiB line bound.

## 0.22.0 — 2026-11-05

### Changed

- `agent.retry` now reaches framework-wide turn retries as well as other
  provider calls (#470). Partial overrides preserve the framework's turn
  defaults: at least 13 overloaded sends per policy cycle, or `maxRetries`
  if that's more, unless `overloaded.maxRetries` is specified,
  stated-wait ceilings of at least 10 minutes, and one fresh call after a
  stream deadline cut. The ceilings apply to subagent runs; residents and
  conversation forks hold the provider's full stated wait before the policy
  runs. Omitted or empty retry settings and non-turn retry behavior are unchanged.

- **The onboarding guide recommends code execution for every resident.** Its
  recipe skeleton includes `"codeExecution": { "enabled": true }`, with a section
  on what agent-framework's `code_execution` does (JavaScript that calls the
  agent's own tools in a QuickJS isolate; calls and intermediate results stay out
  of the context), its defaults, the cost of turning it on for a running resident
  (one full cache write), and the security note's caveat (no operating-system
  sandbox; containment is the engine's). The built-in default recipe still leaves
  it off. `index.ts` now passes the setting to `AgentFramework.create` through
  `codeExecutionOption(recipe)` in `framework-agent-config.ts`, with tests that
  the tool is offered when it is on and not when it is off or absent.

### Fixed

- An agent whose model call failed and is being tried again, or is held
  until a provider's limit lifts, no longer shows as failed in the Web UI
  and the TUI. Its node in the agent trees, a subagent's row, and the TUI's
  status line for the host's own agent show `attempt-failed` until its next
  attempt starts or its turn ends, the tree's in a colour of its own, except
  the TUI tree's row for the host's own agent. The
  Web UI shows the failure's error when you hover over the phase, and the
  TUI on a fleet child's agent detail. A turn the TUI had moved to the
  background stays there through a failed attempt, and when it returns it
  shows what its earlier rounds wrote and the retry's answer, without the
  failed attempt's words. A turn that ends failed shows `failed` with its
  last error, or an error in the TUI's status line; one a stop ends shows
  `cancelled`, or idle. A fleet parent on an earlier release can show a
  child's `attempt-failed` agent in a plain colour and leave it out of its
  count of running agents. On a fleet child running agent-framework older
  than 0.26.2, a held turn whose retry is dropped ends with no event, so it
  shows `attempt-failed`, and counts as running, until that agent's next
  attempt starts. On one older than 0.22.3, an agent stopped through
  `Agent.cancelStream` shows `failed`.

- **Dependencies:** `@opentui/core` moves to `^0.2.16` (from `^0.1.82`). From
  0.2.1 it depends on `diff` 9.0.0 and no longer on `jimp`, so installing the
  host no longer brings the versions of `diff`, `file-type` and `zod` 3 that
  published advisories cover. The Web UI is built with `dompurify` 3.4.17 and
  `solid-js` 1.9.18, whose `seroval` is 1.6.12, and the repository's lockfiles
  take `undici` 6.29.1, each within its existing range.

- **Web UI:** `/files/<mount>/<path>` serves a workspace file with
  `X-Content-Type-Options: nosniff` and a sandboxing
  `Content-Security-Policy` (`sandbox allow-same-origin`, without
  `allow-scripts`). An HTML or SVG file an agent wrote no longer runs script
  when the operator opens it, where before its script ran on the Web UI's
  origin and could reach `/ws` with the operator's authority. Such a page
  still shows its text and inline styles, stylesheets from the Web UI's
  `/files/`, and images, fonts, audio and video from its `/files/` or
  `data:` URLs. Its scripts, forms, frames that load a page, a link in it
  that opens a new window, and a download it starts no longer work, and it
  loads nothing from another host, nor from a Web UI route other than
  `/files/` and the static app shell; a plain link in it still navigates the
  tab. A download from a file's own `/files/` URL isn't affected.

## 0.21.0 — 2026-10-31

### Breaking

- **Operators and residents, from agent-framework 0.31.0 (see its notes):**
  `@animalabs/agent-framework` is now `^0.31.0` (was `^0.30.0`);
  `package-lock.json` and `bun.lock` move that package and nothing else. An
  install that npm updates onto this release can take a newer
  context-manager with it: in a probe, an install of 0.20.0 holding 0.24.1
  took 0.24.2 (see its notes), while one that bun updated kept the 0.24.1 it
  had. What changes for residents:
  - A model call that stops making progress is cut. On the `anthropic` and
    `bedrock` providers, a resident's streamed call ends 60 seconds after its
    send if no content has come, or, once a thinking block has started, at its
    `max_tokens` at 87 tokens a second from that start if that's later. Once
    content has begun, it ends 150 seconds after its last provider event, or,
    when that event was a thinking block's start, after the block's allowance
    if that's longer. An SSE keepalive isn't progress. A cut call gets one
    fresh call a second later; if that is cut too, the turn ends with an
    `[inference-failed]` note that names the bound and says that a reply still
    owed from that turn can be given now. Before, such a call ended only at
    the Anthropic adapter's own 600-second watchdogs, the SDK's request
    timeout or a fetch timeout, and one kept open with keepalives didn't end.
    **Migration:** to give calls longer, raise the bounds with the recipe's
    new `inferenceBounds`, or set it to `false` for none of them.
    **Unchanged:** a call that keeps making progress runs as long as it needs.
  - A turn keeps the messages it opened to answer raw until it ends, where
    compression could fold them before. Their tokens count against the
    budget; a compile refused as over budget drops that hold and runs once
    more.
  - `save_recent_image`, which the workspace module brings, takes null for a
    selector the agent isn't using, and its `index` and `count` are integers.
    Its description and parameters change, so where prompt caching is on, the
    first request after the update of an agent whose requests carry it (one
    with the workspace module, which the default recipe has, unless
    `allowedTools` leaves the tool out) writes its cache in full.
  - Importing agent-framework no longer loads discord.js, which it now loads
    when a Discord client is made. This host's own code makes none, so it
    starts without loading it unless an extension makes one.

### Added

- **Recipe authors:** `inferenceBounds`, at the recipe's top level, passed to
  agent-framework as written: how long a model call may go without progress
  before it's cut. `{"progressBounds": {"beforeContentMs": 90000}}` raises the
  bound before content to 90 seconds; `progressBounds` also takes
  `betweenEventsMs` and `thinkTokensPerSecond`, the object takes
  `flatMinimumMs`, and `false` sets none of these bounds. A key it doesn't
  know, or a value that isn't a finite number above 0, stops the load, naming
  it. A host before this release warns that it doesn't read the key, and
  ignores it.

### Changed

- `@animalabs/agent-framework` is now `^0.32.0` (was `^0.31.0`);
  `package-lock.json` and `bun.lock` move that package and nothing else. What
  changes for residents (see its notes):
  - An agent is no longer told when a fork is derived from it. Since host
    0.19.0, every subagent `fork` registered as a task-fork, and
    agent-framework put an `[Agent lifecycle: … was derived from you …]` line
    (past a threshold, a count line) in the forking agent's context.
    agent-framework now adds it only for a host that passes
    `dendrite.derivationNotice`, which this host doesn't. So a recipe's
    `dendrite.collapseDerivationNoticesAfter`, which only spaced those lines
    out, no longer has any effect.
  - An agent is no longer told when reasoning leaves its context: the
    `[reasoning] <agent>:` notices agent-framework added on a binding compile's
    strip, or on a block the provider dropped, are gone.
  - Besides streamed turns, 0.31.0's bounds also cap each compression call,
    from its send: the setup term plus its `max_tokens` at 87 tokens a second,
    about 334 seconds at context-manager's 16,000. `inferenceBounds` raises
    or removes them, as for turns.

- A fleet parent connects again to a running child that closed its
  connection without saying it was exiting, as a child does when another
  client connects to it, and when the parent has stopped reading long
  enough for the child to close a client that stops reading. Before, the
  child stayed ready with no connection: `fleet--send`, `fleet--command`
  and `fleet--relay` to it refused, saying it might be exiting, with
  `fleet--restart`, which stops the child, as the way on, and
  `fleet--await` waited out its timeout. A connect that fails is logged,
  and each `fleet--send`, `fleet--command`, `fleet--relay` and
  `fleet--await`, and each of the release switch's requests, that finds
  no connection tries once more. A connection that closes again within
  30 s of a connect is left closed, since another client may hold it: for
  30 s those four tools make no connect of their own and answer at once
  (`fleet--relay` once any connect under way to its other child has
  ended), saying so and from when they try again, while the release
  switch's requests still try, and a call made during such a connect
  waits for it when its answer depends on it. `fleet--await` answers at
  once for a child it can't reach, and the tool descriptions of
  `fleet--relay` and `fleet--await` say what they now do. A client
  attached to a fleet child by hand loses its connection when the parent
  connects again.

- The host no longer appends a paragraph about folds to the system prompt of
  agents on models it records as binding ("When your context folds, the
  reasoning behind your earlier replies leaves it…", added in 0.16.0). An
  agent isn't told about the mechanics of its own memory or reasoning in
  standing text: it gives no information the agent can act on, and invites the
  agent to keep thinking about it. A prompt that still carries the paragraph,
  such as a fork's copy of its parent's prompt from a host that added it, has
  it taken off. A subagent's launch receipt no longer mentions it. The binding
  settings themselves (`thinkingBinding`, the drop control, the window) are
  unchanged. Where prompt caching is on, an affected agent's first request
  after the update writes its prompt cache in full, once. On a host that sets
  binding (`thinkingBinding.binds`), the shorter system prompt is a change of
  the request's head, so thinking blocks minted under the old head are left
  out once, as at any system-prompt change.

- An agent whose recipe sets no `summaryContextLabel` reads context-manager's
  default, "What do you remember from earlier?", before each summary of folded
  conversation again, as before 0.16.0. The host default label 0.16.0 through 0.20.x set ("A summary
  follows, standing in for earlier conversation…") is withdrawn: the words a
  resident reads before its own memories are decided with the residents, per
  recipe (`summaryContextLabel`), not changed fleet-wide by a host default.
  0.16.0's other change in that release, summaries voiced by the agent's own
  name for an unnamed agent and for subagents, stays. Where prompt caching is
  on, an agent that ran 0.16.0 through 0.20.x with no label of its own can't reuse
  its cache from the first label on, once.

- At start the host checks what the account does with a signed thinking block
  whose earlier conversation changed, for each model whose thinking binds
  (the agent's and its subagents' default): a few small requests mint a block
  and replay it under a changed system text. Where the account still shows
  the model such a block, the agent and its subagents now send their thinking
  as stored, without the drop control, instead of leaving out what a fold or a
  changed tool list invalidated: that reasoning was being lost. Where it
  refuses or drops the block, nothing changes. "Shows" is taken only on the
  Anthropic route for a model that takes the drop control, and a binding
  refusal later in the run (a gateway moving the agent to another account)
  turns the control on and sends the request again. A start at which the
  check can't tell uses what it last found on the same route, kept in
  `$DATA_DIR/thinking-binding.json`, or leaves such thinking out. Each
  model's outcome is logged as a `[thinking-binding]` line, and
  `THINKING_BINDING_PROBE=off` skips the check.

### Fixed

- A host that restarts and finds a child's socket answered by a process
  that reports a pid other than the recorded child's no longer passes on
  anything that process sends, to the Web UI's fleet views among others:
  it checks the pid in the first line on the connection before it takes
  anything from it, as it does when it connects again to a running child.
  A connection that closes before that first line now fails the adoption
  at once.

- `fleet--relay` no longer passes on a reply from a running child its
  host can't reach. Replies the child made while the host had no
  connection to it never reached the host, so the reply it held might not
  be the child's latest. It now refuses, saying why, until the host has
  seen the child's process end, and then passes that reply on. Each time
  the host connects to a child again, it forgets the child's last reply.

## 0.20.0 — 2026-10-30

### Breaking

- **Authors of a Web UI client other than the page this host serves:** the
  Web UI protocol is now v3, and eight client messages change. `rollback` and
  `suppress` require `sessionId`. `pin-add`, `pin-remove`, `settings-update`,
  `settings-reset` and `settings-cancel-transition` require it unless their
  `scope` names a fleet child, and with such a scope carry none.
  `cancel-subagent` requires it unless it has a `childName`, and with one
  carries none. A client that leaves it out where it's required, or includes
  one on a change whose `scope` or `childName` names a fleet child, is
  answered "unknown message shape". To migrate, send the session of the data
  the operator chose the change from: the welcome's `session.id` for its
  messages and for the subagents its tree shows, or the `sessionId` that a
  `history-page`, this process's `pins-list` and `settings-state`, and the
  `/debug/context` answer now carry. Unchanged: every other message, a fleet
  child's pin, settings and subagent-cancel messages, which carry no session,
  and the page this host serves, which speaks v3. A page from before this
  release shows its protocol mismatch banner.

### Added

- The package has a bin, `connectome-host`, and setup (`src/update/setup.ts`) writes an install's own `connectome` command beside `start.js`, which runs the release the install's data last committed on, and says, where its directory isn't on `PATH`, how to put it there. `connectome` alone says which install this is, its release, whether its host is running, and its update state as the host gives it. `connectome send <text>` waits until the running agent is between turns, sends it one line, and prints what it says until that turn's work ends, and never starts a host. `connectome update [check | install | restart … | back …]` asks the running host what `/update` does with the same words, and exits 1 when the host answers no, such as an install with nothing newer offered, a check that couldn't read the registry or a `back` that couldn't read the Go back offer. When nothing listens on the host's socket, `connectome update back keep` or `back restore` asks the next start to go back, as `start.js --go-back` does. Run in a directory with an install that has no `connectome` yet, the bin says how setup writes it.
- `/update check` reads the registry and shows the update state, as `/update` alone does.
- The headless socket's `command` takes an optional `corrId`. Each `command-output` line of its answer then carries it, and a `command-done` ends the answer, with `error` when the command threw, and `refused: true` when `/update` answered that it didn't do what was asked: for its refusals, for words it doesn't take, for a check whose read of the registry failed, and for `back` alone when it can't read the Go back offer or asks a host that isn't an install. No other command's answer is marked so. A `command` without one is answered as before (docs/fleet-protocol.md §2).
- The headless socket's `ready` says whether turn work is in flight (`turnWork`) and names the agent whose speech the socket carries (`agent`), and a new `lifecycle` phase, `turn-work-done`, says when turn work has ended, even while a subagent run keeps the host from idle (docs/fleet-protocol.md §2).
- A headless `text` with `from: "console"` comes in as a console line, as batch mode's do, without the note that tells the agent a plain-prose reply won't reach an IPC sender.

- When the host can't write a refreshed or pasted Anthropic credential back
  to its `ANTHROPIC_OAUTH_CREDENTIALS_FILE`, it now raises the
  `credential-unsaved` ops alert, naming the file and the error, and keeps
  using the new credential. The alert stands beside the credential's state,
  which it leaves as it was. While it stands, `/auth status` says so and
  `/auth recheck` writes the credential to the file again; the next write
  that succeeds clears it. The notices module tells it in status channels.

- Recipes accept a top-level `maintenanceIntervalMs`: how often
  agent-framework runs its context maintenance pass, in milliseconds, as a
  whole number from 0 to 2147483647; any other value stops the load, naming
  the key. Left out, the framework's 5000 ms stands, as before. 0 turns the
  pass off, for short runs such as test fixtures; the README's Recipes
  section says what waits without it.

### Changed

- Retrieval: a tune-out's release now opens a turn (#517). Before, it opened
  none, like every row marked `system`: agent-framework writes it into the
  residents' window as one (`kind: 'tune-out-cancel'`), so when no note from
  the subconscious followed it, the primary's turn it wakes could reuse the
  previous turn's block with no retrieval for what it released. Now
  retrieval runs for that turn, and a block it finds is headed with the
  start of the release row. That can cost a retrieval call the turn didn't
  make before (two when more than three lessons are candidates), a release
  that held nothing included. A note that follows a release is newer, and
  opens the turn as before.

- A headless host closes a socket client that stops reading. Before, it kept
  every event it couldn't write to that client in memory for as long as the
  client stayed connected, without bound: a fleet parent whose process was
  stopped, or any other client stopped with Ctrl-Z, grew the host's memory
  by every event the host emitted meanwhile, and a second client connecting
  didn't free it. Now, once a client's socket refuses a write, it has five
  minutes to empty the host's queue for it; a client whose queue the host
  still holds then is closed, and the host's log says how much was left
  unsent. A client that keeps up is never closed; one that reads but can't
  keep up with the host's events is. A fleet parent closed this way finds
  its child ready with no connection to it, as it does when another client
  takes the child's socket. When `connectome send`'s connection closes after
  the host said it was ready, it names this among the reasons a connection
  closes, as when the command was suspended.

- Setup refuses an install whose record is gone when its `releases` is there and the journal, or a file setup writes only after the record, shows it: as before, the journal and the entry point, and now also the install's own `connectome` command, a `start.js.tmp` or `connectome.tmp`, and a link at any of those names that points nowhere. That refusal, and those of an install record whose content setup can't use (one that isn't JSON, has no version, or names no data directory), now say that setup changed nothing and which data directory it was given, give the record to fill in on a line of its own, and ask for the absolute path of the data directory the host was started with (a wrong one is refused at the host's next start through `start.js`), where it named the `DATA_DIR` setup was given, which is only a guess once the record is lost; they say where the list of state kept outside the data directory can still be read, that an update copies, beside the data directory and what it finds itself, only the places the record lists, and not to restart or update the host until setup has run again. A root with one of those files but neither a record nor `releases` is told what setup sees there. Where its journal can't be read, holds no whole line, or ends in a line other than an ok commit, setup can't tell whether an update or a Go back stopped part-way, so it says not to start any release on that data, and to put `releases` back from a backup if there is one. Where nothing names a release, or `current` and the journal name different ones, it says not to start any release on that data until the operator knows which one last committed on it and that no update or Go back stopped part-way on it. Otherwise, run from an npm install, it says how to make the install afresh with the old root kept aside, naming the setup command to run, the one in the directory whose `node_modules` holds the setup that ran, from exactly the release its `current` names, or, where `current` names none, the release the journal's last commit names; where the install has no journal, it first says there's then no journal to show whether an update or a Go back ran on that data. An install record whose `dataDir` is empty is refused as naming no data directory. Each setup run's line of the state kept outside the data directory is now a block: what an update copies, each listed place on a line of its own, and the setup command that lists another, with the places already listed. A file written through a temporary name, such as the record, `start.js` and the install's own command, now replaces a link left at that temporary name rather than writing through it to what it points at. The setup command and the `bun add` that setup prints, and docs/DEPLOYMENTS.md's `bun add` for an update by hand, run Bun with `--no-env-file`, so the `.env` of the directory they run in, which can hold the resident's keys, reaches neither setup nor, on Bun 1.4.4 and later, a package's install scripts.

- A refreshed or pasted Anthropic credential that the host can't write
  back to its file no longer prints `[anthropic-credentials] credential
  rotated in memory but not written to …` on stderr: the
  `credential-unsaved` ops alert says it instead. An `/auth` action's
  outcome no longer ends with `; WARNING: …` about it, so the Web UI's
  Health section, whose last action showed that warning, no longer shows
  it; `/auth status` and each `/auth` action's answer print it while it
  stands.

- An operator's work still under way now holds a headless host's quiet: a
  command's follow-up, such as `/newtopic`'s transition summary or
  `/update check` reading the registry, whichever entry sent the command; a
  credential action, such as `/auth login` waiting for its code to be entered,
  which the Codex subscription's login gives up on after 10 min by default;
  and the actions that already held a session switch off. `lifecycle:idle`,
  `--exit-when-idle` and an armed self-restart wait for it. Before, a
  self-restart or `--exit-when-idle` could stop the host mid-`/newtopic`,
  losing the topic reset.
- A headless, readline or batch host that begins to stop while a session
  switch is under way, before the switch has installed its new framework,
  starts no framework for that switch: the switch stops a framework it has
  made rather than starting it. A headless host waits for the switch to
  settle before it stops and exits, saying so in its log if the switch
  outlasts the ~50 ms the host gives its `exiting` line, and exits 1 if
  stopping what the switch made failed; a switch already installing there
  finishes, and the stop then stops the framework it installed. `/session new` and
  `/session switch` asked for after the stop began are refused, saying the
  host is stopping, before any session is created. For a switch the stop
  left unfinished, the asker is told it didn't finish and which session the
  next start opens: in a headless or readline command's answer, in place of
  `Session switched.`, and as an error to the webui while its server is still
  up. Before, a headless or readline host could start that framework and exit
  without stopping it (#499).

- **Readline mode (`--no-tui` with stdin on a terminal):** from its banner
  until the host has stopped, what the process writes through
  `process.stderr.write`, `console.error` and `console.warn` goes to
  `data/readline-error.log` rather than into the conversation, where a
  library's diagnostic could land in the middle of the agent's reply. The
  log is created readable by its owner alone, and each line is written to it
  as it comes, so a crash loses none of what came before it.
  `[routeSpeech]`, `[routing]` and `[inference-failed]` lines go there too,
  as does the `[diagnostics]` dump a `SIGUSR2` asks for, so an operator who
  watched or redirected readline mode's stderr for them reads the log
  instead. What the person at the terminal needs still prints there, on
  stderr as before, each on a line of its own, with the prompt drawn again
  below it, keeping what was typed, if it was waiting: a turn's failure and
  how it ended, a slash command's failure, an update notice, a
  self-restart's failure to close the Web UI's server, the log's path at
  start when it opened, and the host's own ops alerts, worded as the TUI
  words them, which readline mode didn't show before (a fleet child's alerts
  aren't printed there, as before). A crash still prints on the terminal. In
  readline mode, `/bug` now reads the log's current session, as it reads
  `tui-error.log` in the TUI. If the log can't be opened or written, the
  host says so, and from then on the lines it would have taken print on the
  terminal as before. Batch mode (stdin not a terminal) is unchanged, and a
  library's `console.log` lines still print in the conversation.

- A release on trial now waits, before its commit, only for the MCPL servers
  it's configured with that the release before it had connected when it
  stopped for the switch or Go back, closed tabs aside. A server that was
  already down then, such as Discord with a token that no longer works, no
  longer holds every update back: the new release commits without it, and if
  it's still down its log names it and says why it didn't wait. A server the
  new release is configured with but can't connect, where the old one had it
  connected, still sends the next start back to the old release. The old
  release records its servers in the request it writes as it stops, so these
  still wait for every server, as before: the first update onto this release,
  asked by a release that doesn't record its servers; a Go back to a release
  from before this one, whose own check ignores the record; a Go back asked
  from a shell with `start.js --go-back`, which has no running host to ask;
  and a request whose record can't be read. The refusal then says that no
  readable record named the servers.

### Fixed

- `@animalabs/chronicle` is now ^0.5.1 (was ^0.5.0). chronicle 0.5.1 hands
  back a stored JSON object with its keys in the order they were written
  (in a JavaScript object, its own property order), where 0.5.0 sorted them.
  So the request after a turn sends that turn's tool calls with their keys
  as written, and a prompt cache that serves a request from the prefix it
  shares with an earlier one can serve it past a tool call whose input has
  keys written out of sorted order at any level, where on 0.5.0 the request
  first differed. Objects already stored keep the order they were stored in,
  except one stored as raw bytes, which 0.5.0 handed back sorted and 0.5.1
  hands back in the order of its stored bytes. So a request rebuilt from
  such an object can differ once from the last request before the update,
  and the prompt cache is written again from there. On an install made with
  bun, the update takes 0.5.1 for connectome-host's own copy only.
  agent-framework 0.30.0 and context-manager 0.24.1 ask for ^0.5.0, so bun
  keeps each one's own 0.5.0, and agent-framework's copy is the one that
  opens the store. There, stored objects keep coming back sorted until an
  update brings an agent-framework release that asks for ^0.5.1.

- While a session switch is under way, `/undo`, `/redo`, `/checkout`,
  `/branchto`, `/newtopic`, `/nudge`, `/puppet`, `/session rename`,
  `/session delete`, `/fleet stop` and `/fleet restart`, and `/checkpoint`,
  `/restore` and `/budget` given a name or a value, are refused, saying
  nothing changed and to try again once the switch has finished. So are the
  fleet view's stop and restart keys, the Web UI's rollback, suppress, fleet
  stop and restart, host quiesce and resume, and pin and settings changes
  (one for a fleet child is passed on, and the child refuses it only while
  its own session is switching), and a headless host's pin and settings
  changes and its answer to a release switch's quiesce. Once the switch has
  stopped the old session's framework, the Web UI answers "host not ready"
  until the next one is installed, as before.
  Before, they ran against whichever framework the host held at that moment:
  the one the switch was stopping, or the next one before its start had
  finished. A `/session delete` could remove the session being switched to,
  or the one being left once the switch had made the next one active.
  The forms of `/checkpoint`, `/restore` and `/budget` that only list or show
  answer as they do without a switch.
- `/session new` and `/session switch` start no switch while any of those
  commands, given earlier, or those actions on this host is still running,
  saying which, as they already started none while another switch was under
  way.

- `/auth status`, and the credential state the Web UI and `GET /credential`
  read, now show the credential's own expiry as it is when read, in every
  state. After a refresh the host made by itself they kept the expiry from
  when the state was entered, and a quota state showed none. Whether the
  host can refresh the credential is read the same way, so it follows a
  pasted token too, except during a pending login, which still says it
  can't.

- A headless host now ends a turn its framework ran while it started, before
  its socket listened, in a `lifecycle:idle`, even one whose start came after
  the boot's held traces had filled their 1,000: `ready` says `idle: true`
  once the quiet after it has lasted 500 ms, or the idle follows `ready`.
  Before, no idle came until a `text` arrived, so a fleet parent's
  `fleet--await` on a child it had sent no text waited out its timeout, and
  `--exit-when-idle` didn't exit.
- `/newtopic` that fails while the host is stopping says the host is
  stopping, before what the reset said, rather than giving only the reset's
  error, such as one naming a branch generation and asking for a
  reinitialize.

- A headless, terminal or readline host's Web UI welcomes a page once the host
  can stop for a restart. Before, a page that asked to restart just after the
  host started could be refused with "This host has no stop a restart can use:
  a batch run ends on its own…", which only a batch run should say.

- When the self-update refuses an installed host's start, before any agent
  starts, the host now gives the refusal as the plain sentence it is, in its
  log. That covers an install none or several of whose releases hold the
  host, or whose releases can't be read; a `current` that is missing or
  couldn't be read, moved or synced; a release started where `current` names
  another and no switch or Go back is under way; a trial that can't tell
  which places its fallback puts back, can't open its active session's
  store, or can't open every other store it would open after its commit;
  and a trial whose MCPL server didn't connect. When a release on trial
  refuses after its trial's log has started, `/update` also shows the
  refusal among the trial's last lines once it has gone back; a refusal
  about the install's releases, or about a `current` already missing or
  unreadable when the start begins, comes before that log starts. Before,
  each came as `Fatal error:` with a stack, which read as a crash.
- Installing a release where the copy's label is missing and the journal
  records no copy taken no longer says the label "was lost".

- The Web UI's rollback, suppress, pin and settings changes and its subagent
  cancel on this host are made only in the session they were chosen in. Each
  change carries the session whose messages, pins or settings the operator
  chose it from, as the host stamped it on that data, and a cancel carries
  the session shown when it was chosen. The host refuses one chosen in a
  session other than the one whose framework is open, naming both sessions
  and saying nothing changed. Before, a rollback or suppress confirmed in a
  dialog opened before a session switch, or chosen in a Context view still
  showing the old session, an armed quiesce-and-retry that fired after a
  switch, or a pin removal clicked as the switch's welcome arrived, acted on
  whichever of the open session's messages or pins had the same ids, since
  ids count from the start in each session's store. A subagent cancel sent
  after a switch had put the next session's framework in place, and before
  that session's welcome reached the page, or after a switch whose next
  framework failed to start, stopped the next session's subagent of the same
  name, if it had one. A fleet child's pins, settings and subagents aren't
  covered: the page knows no child's session, so those messages carry none
  and aren't checked.
- The welcome names the session whose framework is open. Before, a welcome
  sent while a switch was making the next session's framework named that next
  session beside the old session's messages.
- When a new session's welcome reaches the page, the page now drops an open
  rollback or suppress dialog, its pending retry and result, the selected
  messages, a pending history page and the branch list, closes the open
  panel, asks again for the MCP tab if it's the one open, and reloads the
  Context view. With this process's panels selected, it also drops their pin
  and settings state and forms, and asks again for the settings or pins tab
  if it's the one open. A selected fleet child's panels are kept while the
  welcome still lists that child, and otherwise the page goes back to this
  process's panels. Until that welcome arrives the page shows the session
  before it, and a branch checked out from its list after the switch has
  finished, like any command then, runs in the session now open. It keeps a
  history page, and this process's pins list, settings state and Context
  view, only when the session stamped on it is the one it shows.

## 0.19.0 — 2026-10-29

### Breaking

- **Operators whose residents rely on where their words land when nothing
  names a channel:** with the agent-framework release that carries
  agent-framework#546, `speech.locus` defaults to `'delivery'`, and a
  `channel_publish` with no `channelId` goes where the calling turn's plain
  prose would. This host passes `speech` to the framework only when a recipe
  sets it, so every recipe without it takes the new default.
  - **Plain prose** (under prose routing by locus, `"locus"` or `"hybrid"`;
    `"explicit"` and `"disabled"` don't publish prose to a locus): it lands
    in the channel of the delivery that woke the turn, a conversation fork's
    home channel, or a channel the agent opened during the turn. A turn with
    none of these falls back only to an open all-except tune-out's excepted
    channel, and otherwise keeps its prose private (a heartbeat's turn, a
    `noChannel` turn and an ephemeral agent's take no fallback); a
    `[routing]` notice tells the agent so when it was last told its speech
    lands in a channel.
    An addressed message from another channel moves nothing, and a
    `[routing]` notice names who wrote from where. Before, a turn no channel
    message woke fell back to the channel of the most recent inbound
    message, unless it was a conversation fork's, a heartbeat's, a
    `noChannel` turn or an ephemeral agent's, and an addressed message from
    another channel arriving during a turn, or between its streams, moved
    the rest of its prose there.
  - **`channel_publish` with no `channelId`:** from a turn, it goes to the
    turn's locus, else a conversation fork's home channel, else the channel
    of the message that woke the turn, else the fallback above. Made outside
    any turn, as by a script left running after its turn, it goes to a
    conversation fork's home channel, else that fallback. A heartbeat's
    turn, a `noChannel` turn and an ephemeral agent take no fallback, and the
    call is refused when none of these names a channel. Before, it went to
    the channel of the most recent inbound message, whichever turn called
    it, or none, except a conversation fork's own call, which went to its
    home channel, as now; it was refused when there was no such message or
    the caller was an ephemeral agent.
  - **Migration:** `"speech": { "locus": "latest-inbound" }` in a recipe
    brings back the moves on an addressed message, mid-turn or between
    streams, and makes the most recent delivered inbound message's channel
    the fallback again, after an open all-except tune-out's excepted
    channel, for prose and for a publish. No setting sends a publish there
    ahead of the turn's own channel, or from a turn that takes no fallback:
    a publish meant for a particular channel names its `channelId`.
  - **Unchanged:** a `channel_publish` that names its `channelId` goes to that
    channel.

### Added

- Recipe `dendrite` (agent-framework `FrameworkConfig.dendrite`):
  `announceOrphans` and `collapseDerivationNoticesAfter`, the threshold past
  which an agent hears a count line instead of a line per fork derived from
  it (agent-framework#270).

- Tune-out mk2 recipe surface (agent-framework#546): `subconscious.reader: 'forks'`
  runs the tune-out reader as a succession of forks of the resident (`model`
  and `voice` required; the host supplies the per-fork strategy factory the
  way it does for `conversations`); top-level `speech.locus` (`delivery` |
  `latest-inbound`) chooses where plain prose lands when nothing names a
  destination; top-level `tuneOut.enabled` offers `tune_out` / `focus` without
  a reader (a silent hold). The recipe fields are typed from the framework's
  own config and need the agent-framework release that carries #546; the
  dependency range rises with it.
- What a forked or spawned stream is told at its start is a recipe policy,
  `modules.subagents.orientation` (`full`, the default, or `none`). The host
  carries no consent gate on reader forks: the framework attaches no
  consent model to a derivation and offers `dendrite.beforeDerive` and
  `dendrite.derivationNotice` to a deployment that wants one, and a consent
  module is to come as a package of its own (tel0s, Antra and Ra,
  2026-10-19). What the host guarantees instead: a reader fork can post
  nowhere unless `subconscious.allowChannelSpeech` is on.

### Changed

- Subagents are Dendrite agents. A fork is registered as a task-fork of its
  parent (spawner, result route, copy inheritance, the launch on its record),
  with #213's materialisation unchanged: the parent's compiled context
  becomes the fork's own, the parent's tool round in flight is reproduced
  with this call's result in it, so the fork sees the call that made it and
  never meets a dangling `tool_use`; a call the parent had stored before the
  launch is answered after the copy, its siblings with the framework's "no
  result yet" note, and a launch with no call gets the pair the fallback
  always made. (Deriving the fork's context through `deriveAgent` is the
  next step, not this one.) A spawn is a registered worker. Both records
  name who spawned the subagent and where its result goes, and carry the
  launch (`metadata`). A result returns by that route: to the awaiting call
  for a sync run, otherwise as attributed mail under the subagent's own
  name, and once the caller has ended, a sync run's as well as an async
  one's is held as mail for that caller until it is adopted, never lost.
  Before, an async result was a line in the primary's context whatever
  became of the caller. A failure now follows the same path,
  except one whose route is the live primary, which is still told to it as a
  line in its context. A launch whose caller ended before it registered, as
  one waiting for a slot or a retry can, registers under the caller's
  nearest live ancestor, or the primary, and its result goes there, saying
  whose run it was; a fork registered so carries no copy inheritance on its
  record, since its copy came from the caller.
  The launch refusal and the concurrency, retry, cancel and time-limit rules
  are unchanged; what a stream is told at its start is the recipe's
  `modules.subagents.orientation` (`full`, the default, or `none`).
- Five tools over the registry: `subagent--list` (the launches within the
  caller's reach, running, ended or orphaned, with spawner, task and route,
  and how many of a run's results and messages are held for a recipient that
  can't take them), `subagent--stop` (a run cancelled children-first, task
  work it spawned orphaned and offered for adoption, its stopped result
  saying who stopped it and why), `subagent--message` (a message in a
  running subagent's context under the sender's name, waking it),
  `subagent--adopt` (an orphan's new parent, its result following; an orphan
  that has since ended isn't restarted, and adopting it delivers what it
  holds for a recipient that has gone), and `subagent--resume` (a subagent a
  restart cut off, a time limit stopped or that failed, continued from the
  context it left, under the same name, its result delivered as a message;
  one that was stopped, that completed or that ended any other way is
  refused, with what to do instead). The agent tree shows the edges from
  `dendrite:agent-created`.
- The tools keep the module's own rules. They reach the caller's subtree —
  the subagents it started, and theirs — as `peek` does (postmortem
  2026-05-28 P3 #8); `modules.subagents.lifecycleReach: 'all'` widens them
  to every subagent the host knows, though not who adopts. A resume is
  refused when the launch's tools exceed the caller's own rule, since a
  resume runs the launch's tools and a caller cannot hand out more than it
  has. An orphan is adopted only by an agent it was offered to — an ancestor
  of its former parent, or the primary — or one in whose tree it hung, so
  held results never move to a stranger; `adopt` takes the framework name
  the offer gives as well as the display name. A resume says where the
  result will go when the record's route is to someone else who is still
  running: a resume keeps a route whose recipient is still running, and
  without one the result goes to the agent that resumed it.

- **Operators:** `@animalabs/agent-framework` is now ^0.30.0 (was ^0.29.0),
  `@animalabs/context-manager` ^0.24.0 (was ^0.23.1) and `@animalabs/chronicle`
  ^0.5.0 (was ^0.4.0), the releases that carry Dendrite. What changes for
  agents and operators is in this release's Dendrite entries and in each
  library's own notes.

### Fixed

- Headless runs feed the agent tree and the socket from the boot on. The
  traces `create()` replays (registry restore, work a stop cut off, resumed
  tune-out epochs) are held across `framework.start()` for the headless sink
  instead of being dropped by it, and the first client to connect hears the
  events from before it connected, oldest first and each marked
  `replay: true`; when the boot outran the 1,000 kept, the replay ends with
  `lifecycle` `replay-truncated` saying how many were cut. Agents the
  framework derives (`dendrite:agent-created`) hang under the agent they were
  made from in the tree, as framework nodes with their own trace stream,
  without a tool call to infer the edge from; an orphaned agent is parentless
  until `dendrite:agent-reparented` moves it.

- **Agents:** a text that sends an agent to a tool in the built-in `settings`
  toolset says how to reach it from that agent's seat:
  `toolsets--open {"toolset": "settings"}`, then
  `toolsets--act {"tool": ..., "args": {...}}`, or, for an agent whose tool
  list lacks `toolsets--open` or `toolsets--act`, a call by the tool's own
  name, since agent-framework presents the toolset only to an agent that may
  call both. That covers an unknown tool's answer, identity's notes, the
  settings and subscription-gc answers, a channel's auto-close notice,
  `lifecycle--restart`'s pointer to `mcpl-admin--mcpl_restart`, the subagent
  `tools` description, the shipped clerk recipe's prompt and the agent-facing
  docs.
- **Agents:** `mcpl-admin--mcpl_deploy` describes `presentation` as
  agent-framework 0.29 applies it: a tab's tools start out of the tool list,
  `toolsets--open {"server": id}` lists them for `toolsets--act`, and
  `toolsets--open {"server": id, "full": true}` puts them back in the list; a
  closed tab also starts out disconnected; an agent that may not call both
  `toolsets--open` and `toolsets--act` isn't shown tabs. Its answer for a
  server saved as a tab or closed tab says so, and `mcpl-admin--mcpl_list`
  says its `presentation=` is the configured one, not necessarily how the
  server is shown to the agent now.
- **Agents:** a spawn's or fork's prompt-size check no longer counts the tools
  its first request leaves out, such as module utilities and, for a stream
  that may call both `toolsets--open` and `toolsets--act`, the built-in
  toolset's tools, so it no longer refuses a launch for their size (#511).
- **Agents whose requests carry a changed text:** the descriptions of
  `lifecycle--restart` and `subagent--spawn`'s `tools` parameter change, and so
  do `mcpl-admin--mcpl_deploy`'s, which is in the tool list of an agent that
  may not call both `toolsets--open` and `toolsets--act`, and the shipped clerk
  recipe's prompt. Where prompt caching is on, such an agent's first request
  after the update writes its cache in full.
- **Operators:** the Web UI's MCPL panel shows a closed tab as one, grey and
  labelled, rather than as a server that failed to connect.

## 0.18.0 — 2026-10-28

### Breaking

- **A Web UI without `basicAuth` reached under a name other than loopback's,** such as through a reverse proxy that forwards its public name as the `Host` to a loopback bind: those requests now get a 403. Set `basicAuth`, which `docs/webui-deployment.md` already requires behind a proxy; with it, the `Host` isn't checked.
- **A Web UI without `basicAuth` whose `allowedOrigins` is `[]`, isn't a list (a null one reads as absent), or has an entry that isn't an `http` or `https` URL on `127.0.0.1`, `localhost` or `[::1]`:** the host now refuses to start, naming what it refused. Set `basicAuth` and make `allowedOrigins` a non-empty list of `http` or `https` origins, or remove `allowedOrigins` so the `/ws` upgrade checks Origin against the default list again.
- **A Web UI with `basicAuth` whose `allowedOrigins` is `[]`, isn't a list (a null one reads as absent), or has an entry that isn't an `http` or `https` URL:** the host now refuses to start, naming what it refused. List the origins to accept, or remove `allowedOrigins` so the `/ws` upgrade checks Origin against the default list.
- **A `basicAuth` whose username or password is empty, missing or not a string,** as a `${VAR}` that `.env` sets to nothing gives an empty one: the host now refuses to start. Set both.
- An install updating to this release with one of these refused recipes falls back, at the trial, to the release it ran, until the recipe changes.

### Fixed

- An update on a host with an MCPL server set to `closed-tab` no longer rolls back for it. A release on trial counted a closed tab, which agent-framework keeps disconnected on purpose, as a server it couldn't connect, and refused to commit, so the next start went back to the release before. A closed tab beside a server that failed to connect still refuses, naming only the failed one. The refusal now says which servers weren't connected when the release went to commit, closed tabs aside, and the trial's start line says closed tabs are left out too.

- A Web UI on loopback without `basicAuth` now answers only a request whose `Host` names loopback: `127.0.0.1`, `localhost` or `[::1]`, with or without a port. A request under any other name, or with a `Host` carrying userinfo, a path or a fragment, gets a 403 before any route, the `/ws` upgrade included.

## 0.17.0 — 2026-10-28

### Breaking

- **Operators and residents, from agent-framework 0.29.0 (see its notes):**
  `@animalabs/agent-framework` is now ^0.29.0 (was ^0.28.0); `package-lock.json`
  and `bun.lock` move that package and nothing else. What changes for agents:
  - A turn the heartbeat opens (a tick or a reminder, with no channel) keeps
    its plain words as drafts instead of posting them to the channel that last
    had a message; a `[routing]` line says so up front. To reach someone from
    a heartbeat turn, send explicitly (a send tool or a `>>` destination).
  - Rarely used host tools move out of the tool list into the built-in
    `settings` toolset (`toolsets--open`, `toolsets--act`, `toolsets--look`,
    `toolsets--close`); the `utils` tool is gone. MCPL servers can be shown in
    full, as a tab, or as a closed tab (`presentation`, and
    `toolsets--close {server, disconnect}`).
  - MCPL RFC-014 tool hints are on by default for every server; `toolHints:
    false` opts one out.

- **Agents, and operators whose agents use them:** the MCPL administration tools (`mcpl-admin--mcpl_list`,
  `--mcpl_deploy`, `--mcpl_restart`, `--mcpl_unload`) and the observer grant
  tools (`observers--get`, `--grant`, `--revoke`) live in agent-framework's
  built-in `settings` toolset (0.29.0), out of the tool list: open it with
  `toolsets--open {"toolset": "settings"}` and call one with `toolsets--act`.
  The framework's `utils` tool is gone, and every message, description and doc
  of this host that named it now names the settings toolset: a call of a
  module's tool it lacks lists the module's tools in the settings toolset and
  how to reach them, identity's invitation note, and subagent `tools` lists
  (a subagent that should use a settings-toolset tool lists `toolsets--open`,
  `toolsets--act` and the tool's own name).

### Added

- **Operators:** a server's `presentation` in recipes and `mcpl-servers.json`
  (`"full"`, the default, `"tab"` or `"closed-tab"`), passed through to
  agent-framework's host toolsets (0.29.0): how agents are shown the server at
  first. `"tab"` keeps it connected with none of its tools in the tool list
  until an agent opens it (`toolsets--open {"server": "<id>"}`); `"closed-tab"`
  leaves it disconnected until an agent opens it. Each agent can switch later,
  and its choice is kept over this default. A recipe naming a
  `mcpl-servers.json` server may override it. Any other value stops the load,
  naming the key; in the agent's own overlay it's left out, named in a startup
  line. An earlier agent-framework ignores it.
- **Agents:** `mcpl-admin--mcpl_deploy` takes `presentation` (`"full"`,
  `"tab"` or `"closed-tab"`), saved to the agent overlay and applied to the
  server it connects; another value refuses the deploy, naming the values.

### Changed

- **Operators:** `modules.mcplAdmin.surface` and `modules.webui.observersSurface`
  are no longer read (they chose between the tool list and `utils`); they're
  still accepted, with a `[deprecated]` startup line, so older recipes load.
- A subagent's orientation lists the tools its stream is shown as
  agent-framework presents them (`AgentFramework.presentedTools`, from
  0.29.0): tools in the built-in toolset and servers shown as tabs aren't
  among them, as they aren't in its first request, so the orientation and the
  first request agree.
- Texts that point an agent at `agent_settings` outside the settings toolset
  (a channel's auto-close notice, and the answers to an unknown reasoning or
  idle-limit tool) give its route: `toolsets--open {"toolset": "settings"}`,
  then `toolsets--act`.
- `mcpl-admin--mcpl_list` shows a closed tab as `CLOSED TAB` (disconnected
  until it's opened, or `mcpl_restart` connects it), and each server's
  configured `presentation` (the agent's own overlay entry where it defines
  the server, else the operator's definition, else `full`).

## 0.16.0 — 2026-10-28

### Breaking

- **Recipe authors and operators:** a recipe whose `modules.workspace.mounts` gives two mounts the same name loaded before, and now stops the load, naming the name and where each of the two mounts is in the list (#478). Before, agent-framework's workspace ran its tools on the last mount of that name, while the instructions check read the first, so it could approve one mount while another ran. Give each mount its own name. A start without a recipe argument, in a data directory whose saved recipe has such mounts, stops, naming them: start once with the renamed recipe as its argument, which saves it in the saved one's place. Names are compared exactly, as before, so `notes` and `Notes` are two names, and a recipe whose mounts each have their own name loads as it did.

- **Operators who read a data directory as another user that isn't
  root,** such as a backup run as its own user: a data directory that a
  host, a fleet launch, an import script or the evacuator creates from
  this version on is readable by its owner alone (`0700`), and so is the
  `sessions` directory made in one, so that reader can't open them. That
  includes the data directory of a fleet child whose directory doesn't
  exist yet when it's launched, on an install that was already running.
  The evacuator's recipe and saved state are `0600` after every write,
  even in a directory that was already there. To keep such a reader
  working, run it as the agent's user or as root, or give its group
  access to the directories yourself once they're made (`chgrp` and
  `chmod g+rX`): a directory's mode, once it's there, stays as it is.
  A Go back that restores the copy (`/update back restore`, or
  `start.js --go-back` without `--keep-data`), or the next start after
  an updated release ends before its commit, puts what's inside each
  directory an update copies (`docs/DEPLOYMENTS.md` lists them) back as
  new copies, each with its mode but in the group a new file or
  directory there gets, so run the `chgrp` again after one. Group
  access doesn't reach the files kept for their owner alone, the
  evacuator's recipe and state and the host's saved recipe, which each
  write leaves `0600`: a reader that needs them runs as the agent's user
  or as root. Unchanged: every data directory made before this version,
  and what a reader running as the agent's user or as root can read.

- **Recipe authors and operators, on Anthropic's API:** a recipe load that resolves the system prompt, a saved recipe's at a start included, now refuses a recipe that can't work on its model, naming the numbers and the changes it found that would let it load. Three kinds are refused: an `agent.maxTokens` over the model's maximum output, which the API refuses on every reply; an `agent.contextBudgetTokens` that leaves the conversation too little room for the head and the verbatim tail once `agent.maxTokens` is kept for the reply (none at all where it's no larger than `agent.maxTokens`, 0 and below included), so every reply fails once the conversation fills them; and an `agent.contextBudgetTokens` whose prompt, the budget less `maxTokens` (or the head and tail, where they come to more) plus the system prompt, is over the model's window, which the API refuses on every reply once the conversation fills the budget. A recipe that sets no budget, and whose system prompt leaves the conversation too little room in the window, is refused too, naming the prompt's size. The head and tail are held to context-manager's own rule, its over-budget grace included, whether the tail is the default or the recipe's own `strategy.recentWindowTokens`. A load checks the model the host will run, so a `MODEL` in the environment is checked in place of `agent.model` (or of the default, where the recipe names no model), and where `MODEL` changes the model the recipe runs, the refusal says so. The host knows the windows and maximum outputs of Claude models from 4.5 on, by their exact ids or those ids with a snapshot date. Such a recipe loaded before, and its replies failed: at once for a `maxTokens` over the maximum, and otherwise once the conversation filled its budget, or its head and tail. Now a host that runs one stops at its start until the number is changed. An update's trial start that meets the refusal exits before the update commits, so the current release stays the one before, whose replies fail as they did, and the trial's log holds the refusal.

- **Operators of `--exit-when-idle` hosts whose agents leave a background script running:** the host now stays up until the script ends, and a long-lived server an agent starts on purpose keeps it up. `lifecycle:idle`, and so `fleet--await`, doesn't wait for a script left running.
- **Operators of `--exit-when-idle` hosts:** a received text now counts as activity, so a host whose only text a wake gate declines exits 500 ms after its processing ends, where it waited before.

### Changed

- **Agents on a model whose signed thinking binds** (Fable 5.1, Opus 5.5, Sonnet 5.5 and Haiku 5.5,
  and, as the host records them, the Mythos models and any later Claude model its record doesn't name): the
  host now records per model whether its thinking binds, whether it takes `block_binding`'s
  `drop_block` control, whether it thinks with no thinking config, and whether the provider's refusal of a longer prompt
  showed its context window, and passes agent-framework `thinkingBinding` from that record, and
  `physicalWindowTokens` from the model limits table where it did, for the resident and each
  subagent (anima-research/context-manager#155).
  - **The drop control:** on the four models that take it, streamed calls through the Anthropic API
    (agent turns) carry `block_binding: { prefix_mismatch_behavior: 'drop_block' }` in their
    thinking config, so the provider drops a signed thinking block that a change has invalidated
    instead of refusing the call. An adaptive or enabled thinking config a call already has keeps
    its fields and gains the control, unless it carries a binding control of its own: with
    reasoning on that's the setting's, and with it off, the one membrane builds from a recipe's
    `agent.thinking`, if any. A call with none is sent `{ type: 'adaptive',
    display: 'omitted' }` with the control, which goes as `'updates'` on Fable 5.1, Opus 5.5 and
    Sonnet 5.5. One-shot `complete()` calls get no control.
  - **The window:** those four get `physicalWindowTokens` on the Anthropic route, at the
    1,000,000 tokens the model limits table holds for each, under its id or a dated snapshot of it.
    With binding and a window both set, agent-framework doesn't break a turn's stream at
    `maxStreamTokens`, a recipe's or `/budget`'s: such an agent's stream breaks mid-turn for its
    size only where its next request would pass the window, and a fresh compile carries the turn
    on. `/budget` says so: its listing marks each such agent, and setting a budget names them.
  - **The system prompt:** on a binding model it ends with one more paragraph: "When your context
    folds, the reasoning behind your earlier replies leaves it, though their words stay, so a reply
    of yours that shows no reasoning may still have had some." An empty prompt gets it as its whole
    system text. No agent under an `anthropic-xml` recipe gets it: every agent there sends in XML
    mode, whose transcript carries none of a reply's reasoning into the next request, fold or none.
    On the binding models named above, such a recipe's agents can't run at all, since membrane
    refuses their assistant prefill.
  - **Bedrock and the other routes:** an agent there on a binding model binds without the control
    and has no window, since nobody has tried the control or read a window there.
    `LoggingBedrockAdapter` adds no control, as before.
- **Haiku 5.5 with reasoning on:** the host now sends it the reasoning setting's adaptive thinking
  config, as on the other 5.5 models. Before, `modelAcceptsAdaptiveThinking` didn't list it, so
  turning reasoning on for a Haiku 5.5 agent sent nothing and logged that the model "does not accept
  adaptive thinking", though it takes the config. As on every model the setting reaches, one-shot
  calls on Haiku 5.5 (its compression, and retrieval where a recipe sets that model) carry the
  setting's config too.

- The data directory (`DATA_DIR`, `./data` by default) is now created
  readable by its owner alone (`0700`), along with any directory above it
  that the same call creates, by whichever makes it first: a host, a
  fleet launch for a child's, an import script, or the evacuator. It holds
  the agent's history, its saved recipe and its call logs. The `sessions`
  directory in it is made the same way, and so is the Codex importer's
  instance directory, which also holds a copy of the rollout. The
  evacuator's recipe and saved state, which can hold the claude.ai
  memories, are readable and writable by their owner alone (`0600`) after
  every write, each written as a new file that takes the place of what
  was at its path, a link included, and the copy it opens in your editor
  is created `0600` too.
  Before, these took the umask's default, commonly readable by every user
  on the machine. A directory that's already there keeps its mode: to
  make one private, `chmod 700` it. The onboarding guide's setup now makes
  the data directory with `mkdir -p -m 700`.

- **Residents on Anthropic's 200k-window models (Claude Haiku 4.5, Opus 4.5 and Sonnet 4.5) whose recipe sets no `agent.contextBudgetTokens`, with an `agent.maxTokens` that is unset or a positive number:** the budget is now the smaller of 300k and the window less the system prompt and 32k for the tools, so a compile that keeps to the budget less `maxTokens` leaves `maxTokens` of the window for the reply, where it was 300k, which let a full conversation's prompt pass the window so that every reply was refused. `maxStreamTokens`, when the recipe sets neither, follows it at the budget plus 20k, and a verbatim tail the recipe doesn't set stays 40% of it, so it shrinks with it: 67,200 for an empty system prompt, where it was 120,000. Where the head and that tail can't fit beside `maxTokens`, the tail is smaller, as the last entry here says. On the first turns after the update, such a resident whose conversation is longer than its new budget compiles smaller, and its prompt cache is written again as the folds settle. On a 1M-window model that's 300k, as before, for any system prompt under 668k tokens.
- **A model the host knows no window for, a provider other than `anthropic`, an `agent.maxTokens` that isn't a positive number, or an `agent.contextBudgetTokens` that isn't a number:** the start prints one line saying the fit wasn't checked and why, the recipe loads and runs as before, and a budget it leaves unset is 300k. On an autobiographical or frontdesk strategy (autobiographical is the default), a `strategy.headWindowTokens`, `strategy.recentWindowTokens` or `strategy.overBudgetGraceRatio` set to anything but a number or null leaves the fit unchecked the same way, and where the recipe sets no budget, the line gives the budget the host runs. One exception: on Anthropic's API, for a model the host knows, an `agent.maxTokens` over its maximum output is refused whatever the other sizes hold, since the API refuses every reply. A null budget counts as unset for the budget, as before, and keeps the 150k `maxStreamTokens` it had.
- **A recipe without its own `strategy.recentWindowTokens`, whose budget less `maxTokens` can't hold the head and a tail of 40% of the budget by context-manager's own rule, its over-budget grace included:** every compile failed once the conversation filled them. The tail is now 40% of the budget less `maxTokens` there. Every other such recipe's tail is still 40% of its budget.

- An agent whose recipe uses the host's autobiographical or frontdesk
  strategy and sets no `summaryContextLabel` now reads "A summary follows,
  standing in for earlier conversation, tool calls and results included.
  The exact text it replaces isn't shown." in the `Context Manager` turn
  before each summary of folded conversation, where
  context-manager's default asked "What do you remember from earlier?".
  That's under adaptive resolution, the default. With adaptive resolution
  off, a recipe with `positionedRecallPairs: false` reads it once, before
  its combined summaries, and one that keeps positioned pairs shows
  `recallHeaderTemplate` there instead, as before. A recipe's own label is
  kept.
- The new label takes about 33 more tokens of the context budget each time
  it shows, by context-manager's estimate (45 against 12): once for each
  summary under adaptive resolution, and once for each combined block when
  adaptive resolution is off and `positionedRecallPairs` is false.
  context-manager also prices each positioned pair with the label where it
  shows `recallHeaderTemplate`, so those pairs take the same 33 more tokens
  of budget, though what the agent reads there doesn't change. Where prompt
  caching is on, an agent's first request after the update that shows the
  label can't reuse its cache from the first label on.

### Fixed

- `/undo`, `/redo`, `/restore`, `/checkout` and `/branchto` move the branch
  through the framework, so every agent sharing the store is re-initialized
  for the new branch, not only the first agent. Before, another agent on an
  `AutobiographicalStrategy` (a conversation fork, for one) failed every
  compile with "requires reinitialization for the current branch generation"
  until a restart (#264).
- They are refused while any agent sharing the store is mid-turn, naming it,
  the subconscious included. A move the framework refuses leaves the branch,
  the branches, the session's undo and redo history and its checkpoints as
  they were (a branch made for the move is removed), says this command moved
  nothing, and, when the store is busy, to try again once what it names has
  finished. A `/redo` whose branch no longer exists drops that step and says
  so.
- The README now says `/newtopic` is refused only while the main agent is
  mid-turn. It said the commands that move the head "are refused while a turn
  is in flight", which read as any agent's turn; `/newtopic` was refused only
  for the main agent's turn in 0.15.0 too, and still is. Its refusal now ends
  "Wait for the turn to end, or stop it, then retry." where it ended "Stop the
  generation first, then retry."

- A headless host says `lifecycle:idle` only once every agent reads idle and nothing is in flight for 500 ms: no turn the framework counts alive, no gated wake, no event on its queue, no text whose processing is still under way and no subagent run. `--exit-when-idle`, and an armed self-restart, also wait for a background script left running. An agent's status reads idle while its turn assembles and while it waits to retry, so a fleet's `fleet--await` could call a child done mid-turn, and `--exit-when-idle` could stop a host in the middle of one.
- `fleet--await` counts a child as idle only while its last `lifecycle:idle` came after its last `inference:started` and covers every text the fleet has sent it on the connection (`fleet--send`, `fleet--relay`): a headless host now counts the texts it receives on a connection and says on each `lifecycle:idle` how many it covers. An idle from an older child, which doesn't say, counts. It took a child whose latest lifecycle event was an idle as done, so once a child had been idle, an await after sending it a task answered at once, `waitedMs: 0`, until the child's next idle, and an idle the child emitted before a text, read after it, answered for the text. An await already waiting kept a child it had counted, though the child was sent work again; it now drops one sent work, and keeps one that went idle and then exited or was restarted. A child adopted by a new host now counts as idle when its `ready` says it has said idle since its last activity, where an await on it waited to its timeout. A received text now counts as activity, so a text a wake gate declines gets an idle 500 ms after its processing ends, and ends an await on it. A text sent in a session switch, refused by the stopped framework or not yet taken from its queue, goes to the new session's framework, and an idle covers it only once that has processed it. A session switch asked for while another is under way, from the TUI, the Web UI or a `/session` sent to a headless host, is refused, saying to try again once the first has finished, before any session is made or made active, where it started and could leave the first switch's framework running; while a switch is under way a headless host isn't quiet. A `fleet--command` doesn't count as work, since most commands start no turn, so an await before a command's turn starts answers from the earlier idle.
- A headless host follows a session switch: its socket's clients hear the new session's events, and `describe`'s agent tree starts again from the new session's agents, where the host's trace listeners and its tree stayed on the replaced framework (connectome-host#483's headless case; a fleet parent's copy of a child's tree is still the replaced session's after a switch).

- `mcpl-servers.json` and `mcpl-servers.agent.json`, when a save creates
  them (a `/mcp` command or the Web UI's MCPL editor, or an agent's deploy
  or unload), are now created readable and writable by their owner alone,
  as a saved recipe is, since an entry can hold a token or another
  credential. Before, they took the umask's default, commonly readable by
  every user. A file that's already there keeps its mode: to make one
  private, `chmod 600` it.

- A recipe that uses the host's autobiographical or frontdesk strategy and
  sets neither `agent.name` nor `summaryParticipant` now has its agent's
  summaries voiced by the name the agent runs under (an imported session's
  name, or `agent`), as the agent's own turns. Before,
  they took context-manager's default participant, `Claude`, so the agent
  read its own recollections in a user turn as "Claude: …". The compiled
  context of such an agent changes from its first summary on, so where
  prompt caching is on, its first request after the update that shows a
  summary can't reuse its cache from there. A conversation's agents keep
  the voice they had.
- Under the frontdesk strategy, such an agent's compression now tells the
  agent's own messages apart when it lists the questions a summary is asked
  to keep verbatim. A question or mention followed by one of the agent's
  messages within the next eight is no longer listed, and neither is a
  question the agent asked. Before, every question and mention was listed.
- A subagent's summaries, spawned or forked, are now voiced by the name it
  runs under, as its own turns. Before, they read as "Claude: …" in a user
  turn.

## 0.15.0 — 2026-10-27

### Breaking

- **Operators of a fleet with an agent overlay (`mcpl-servers.agent.json`) in its working directory:** each child now has an agent overlay of its own, `mcpl-servers.agent.child.json` in its data directory, and its parent's no longer reaches it. The boot reads an agent overlay whether or not `modules.mcplAdmin` is on, so this includes one written by hand.
  - A child's file can hold tokens, as the working directory's can, and it now sits in the child's data directory, so it's made its owner's alone, never wider than 0600, and a copy never wider than the original. A child that starts from a copy holds the parent's tokens there too, so a backup of the data directories carries them.
  - At a child's first launch on this version, a child launched into its data directory before, whose `startup.log` is there, starts from a copy of the overlay in the working directory as it stands at that launch, which it read as its own before: the parent's deployments and tombstones, and whatever the children deployed or unloaded into it. So each such child loads what it loaded before. A new child starts from an empty overlay, even in a directory made for it ahead of time, and so does a child from before this version whose `startup.log` is gone, which then loses what it deployed for itself.
  - A child still running from before the upgrade, which the upgraded host reattaches to, keeps reading the working directory's overlay until it next starts.
  - From then on, a deploy or unload by the parent or a child changes only that agent's own file, unless someone links a child's file to another agent's, which a launch keeps as made. To give a child a server on purpose, name it in the child's recipe `mcpServers`, with its own `command` or `url`, or by the id of a server `mcpl-servers.json` defines, which every agent of the fleet still shares and which loads only for a recipe that names it; and remove from the child's file any entry or tombstone of that id its copy brought, which would otherwise still decide it.
  - To separate them, remove from the working directory's `mcpl-servers.agent.json` the entries a child wrote there, which the parent still loads, and from each child's `mcpl-servers.agent.child.json` what isn't that child's own: the parent's entries and those its siblings wrote. A child's file emptied to `{"mcplServers": {}}` starts it with none; a deleted one is copied from the working directory again at the child's next launch, where its `startup.log` is there, and written empty where it isn't.
  - Going back to an earlier version, every child reads the working directory's overlay again, so what each deployed for itself since the upgrade goes unread, and what each unloaded for itself loads again. With the newer data kept, each child's file is still there, and the next upgrade's launch keeps it; what an agent deploys or unloads on the earlier version goes into the working directory's file, which after that upgrade the parent reads, and a child copies only if it has no file of its own yet. A Go back that restores the data from before the upgrade restores each child's data directory as it was then, with no file of its own, so the next upgrade copies again, as this one does.
  - Unchanged: a host outside a fleet, whose overlay stays in its working directory; `mcpl-servers.json`, which every agent of a fleet still shares; relative `./` args, which resolve against the working directory as before; a child whose data directory is the working directory, which launches and restarts there as before, with its own file beside the parent's; and a child launched into a data directory another child used, once that one has stopped, which takes its file with the rest of that directory's state.

- **Operators with `configMount`:** the `_config` mount now versions only files named `gate.json`, `gate.js` or `gate.recipe.json`, the names of the gate's files, anywhere in the session's config directory, subdirectories included (connectome-host#278). `gate.recipe.json` is the recipe a start last applied to `gate.json`, which agent-framework writes beside it from 0.27.0 (anima-research/agent-framework#677), and versioning it with `gate.json` lets a rewind take both back. Every other file there, such as an Emacs autosave (`#gate.json#`) or a copy kept beside the config, is no longer versioned, or written back after an undo, a redo or a branch switch. Such files stay on disk as they are, and history from before is left as it was. A copy that keeps one of those names in a subdirectory is still versioned and written back, as before, so give a copy you keep there another name. Vim's `.swp` and `.swx` files and `~` backups were already passed over, and a restored file kept its mode, since agent-framework 0.22.3, first in connectome-host 0.11.0. A file you keep there and want versioned belongs in a mount of its own.
- **Operators whose `gate.js` uses other files beside it:** `_config` versions `gate.js` itself but not files it imports or reads, so an undo or a branch switch takes back `gate.js` and leaves those as they are. Keep `gate.js` self-contained, or put such files in a mount of their own.
- **Recipe authors and operators:** a mount of the recipe's own named `_config` loaded before, and now stops the load, naming the mount: `_config` is the name of the host's own mount of the session's config directory, which `configMount: true` adds, and which the host already took any mount of that name for. Rename the mount. A start without a recipe argument, in a data directory whose saved recipe has such a mount, stops, naming it: start once with the renamed recipe as its argument, which saves it in the saved one's place.
- **Agents:** a write to any other path under `_config/` is refused as outside the mount's include, and `saveAs` refuses `_config`. Change `gate.json` with `wake_add_rule` and `wake_remove_rule`, and write `gate.js` on disk with your shell, as before.
- **Recipes with `configMount` whose other mounts are each read-only, have an `include`, or are `backend: 'direct'`:** agent-framework kept spilled tool results, saved payloads and fetched references in `_config` (such as `tool-results/` and `refs/`). It now keeps none in a file, since it keeps them only in the first writable mount with no `include` that isn't configured direct (a direct mount can be writable from agent-framework 0.27.0), and a note from before that points at one is refused. The files stay on disk under the session's `config/`. A writable mount of the recipe's own with no `include`, not configured direct, keeps them.
- **`/files` clients:** a file under `_config/` other than those is answered `403`, where it was served.

- **Operators, from agent-framework 0.28.0 (see its notes):** workspace mounts'
  `ignore` and `include` patterns now read the gitignore grammar only, and a
  pattern of any other form stops the workspace from being built, naming the
  mount and the pattern; on a disk that tells names apart, a name that differs
  from a nested mount's directory only in case is now read as that mount's; and
  a server with `toolHints: true` gets the reminder of its open toolsets at an
  agent's next start only when it's granted `pushEvents`.

- **Operators who run the host from a clone:** `bun install` no longer
  builds the Web UI, as the README used to say it did. After updating a
  clone, run `bun run build:web` in it, and again after each later update.
  Until then its Web UI serves the bundle it already had, or, with none,
  answers 503 and names that command. Installs from npm are unchanged:
  the package carries the Web UI built.

### Added

- `modules.heartbeat` in recipes turns on agent-framework's heartbeat (`FrameworkConfig.heartbeat`), which replaces the heartbeat-mcpl server: the agent's periodic check-in and reminders, with the same `heartbeat--…` tools. It's off by default.
  - `true` uses agent-framework's defaults. An object takes `statePath`, `defaults` (`intervalSeconds` of 60 or more, `paused`, `message`, `deliveryMode`) and `importFrom` (`configPath`, `remindersPath`: heartbeat-mcpl's files, brought along on the first start). Each is validated at load, and paths are read from the install directory.
  - Its state defaults to `{dataDir}/heartbeat.json`, the install's, so every session reads the same schedule and reminders, as heartbeat-mcpl's did, and a new session doesn't import the old files again.
  - A recipe that turns it on and names `mcpServers.heartbeat` is refused at load, naming both fixes. A heartbeat-mcpl from `mcpl-servers.json` or the agent's overlay is recognized by its id, a heartbeat tool prefix, or its command. It's left out with a startup line, rather than stopping the host.
  - Takes effect with an agent-framework that has the heartbeat. On today's it's passed through and ignored, and a startup line says the agent has no heartbeat.
  - docs/ATTENTION-AND-GATING.md, docs/AGENT-ONBOARDING.md and docs/DEPLOYMENTS.md say how to move a resident over. A resident's existing wake rules for `source: "heartbeat"` keep applying, since agent-framework's ticks reach the gate as heartbeat-mcpl's pushes did.

- `modules.wake.judge` in recipes configures agent-framework's reply judge,
  the small model that `judge` wake rules ask before they wake the agent
  (`GateOptions.judge`: `enabled`, `model`, `maxInputTokens`, `timeoutMs`,
  `onError`, `effort`, `cacheTtl`). Each key is validated at load, and a bad
  one stops the load, naming the key and what it must be. The starting rules
  (`policies`, `default`) are passed to the gate without it. Takes effect with
  an agent-framework that has the reply judge; with today's it's passed
  through and ignored. docs/ATTENTION-AND-GATING.md documents `judge` rules
  for agents and the recipe keys for hosts.

- `agent.strategy.recoverLiteralThinkingWrappedCompression` in recipes (off by
  default) is passed through to context-manager's autobiographical strategy,
  which then keeps a compression answer that a model without native reasoning
  wrote entirely inside one closed literal `<thinking>…</thinking>` wrapper, as
  the prose inside it, instead of stripping it to nothing. Takes effect with a
  context-manager that has the option; an earlier one ignores it.

### Changed

- **Dependencies:** `@animalabs/agent-framework` ^0.28.0 (was ^0.27.0),
  `@animalabs/context-manager` ^0.23.1 (was ^0.22.1) and `@animalabs/membrane`
  ^0.8.0 (was ^0.7.2). `package-lock.json` and `bun.lock` move those three
  packages and nothing else. What operators and agents meet comes from those
  releases; see their changelogs. Among it: `modules.heartbeat` and
  `modules.wake.judge`, which this host already validates and passes through,
  take effect (agent-framework's own heartbeat in place of heartbeat-mcpl, and
  `judge` wake rules that ask a small model before waking the agent); a
  `chat:system` notice no longer decides where an agent's plain speech goes; a
  529 is retried for about as long as before 0.27.0; a response cut off at the
  output limit runs none of its last round's calls; workspace `ignore` and
  `include` patterns read the gitignore grammar only; and
  `agent.strategy.recoverLiteralThinkingWrappedCompression`, which this host
  passes through, takes effect.

- A recipe whose `modules.instructions` path is on a mount configured direct (`backend: 'direct'`) that's read-write, which agent-framework allows from 0.27.0, loads with no `autoMaterialize`. It was refused whatever it set: the host asked for `autoMaterialize`, which agent-framework refuses on a direct mount.

- The package has no install script, so `bun add` no longer reports a
  blocked postinstall and npm no longer warns of one. The README's Quick
  start now leads with the npm install and says what differs for a clone.

- `/update` on a host not started through an install's entry point now says
  what to run: for an install from npm, the setup command, which says how to
  start the host afterwards; for a clone, where updating it by hand is
  described.

### Fixed

- A fleet child keeps its own MCPL agent overlay (`mcpl-servers.agent.child.json`) in its data directory, which the fleet names in `MCPL_AGENT_OVERLAY_FILE`. Each child runs in its parent's working directory, so it read and wrote the parent's overlay as its own: it loaded the servers its parent deployed for itself and lost the recipe servers its parent unloaded, and with `modules.mcplAdmin` its deploys and unloads went into the parent's file, which the parent loaded at its next start (#262). A host outside a fleet keeps its overlay in its working directory. Relative `./` args in any overlay resolve against the working directory, as `mcpl_deploy`'s description says, wherever the file is.

- The TUI fleet view keeps a requested subagent name's own suffixes, such as the `-1` of a fork named `web-1` or the `-d2` of a spawn named `build-d2`, when it shortens framework names, so a failure or exhaustion marks that subagent's own row, and a fork's row shows its own context figure. An agent that isn't a subagent, such as a resident named `helper-2`, no longer marks the row of a subagent named `helper` (#461).

- Docs that said something the host doesn't do now say what it does. What the
  host does is unchanged:
  - **Command line and environment:** the model defaults to `gpt-5.4` for an
    `openai-codex` recipe. Recipe provider `anthropic` needs one of
    `ANTHROPIC_API_KEY`, `ANTHROPIC_AUTH_TOKEN` and
    `ANTHROPIC_OAUTH_CREDENTIALS_FILE`, not the API key in particular.
    `sleep-privileged.json` is read from the working directory, not the
    install. Batch mode reads all of stdin first, and waits for a line's turn
    before it takes the next line. Headless mode's doc names the fleet
    protocol's `IncomingCommand` and `WireEvent` in place of a partial list.
    `setup.ts` checks each systemd service it finds running from its
    directory, and says what the service needs where it finds none or can't
    ask systemd. The agent overlay's path is `MCPL_AGENT_OVERLAY_FILE` where
    the environment sets it. The recipe argument is the first that doesn't
    start with `--`: every `--` flag is passed over, not only `--no-tui` and
    `--no-recipe`.
  - **Recipes:** a keepalive's read costs the model's cache-read price, 0.1x
    for most models. An MCPL server may give both `command` and `url`, with
    `transport` saying which to use. A fleet launch of a recipe outside
    `allowedRecipes` has no approval step: it fails, telling the agent to ask
    the user to extend the list, and with neither the list nor a recipe in
    `children` there is no allowlist. `ttsRelay` isn't a pure tap: an
    interruption puts a note in the agent's context. `subscriptionGc` and
    `channelMode` read nothing from `toolPrefix`, and `subscriptionGc` leaves
    a channel the agent opened itself open unless a limit is configured for
    it, and a tuned-out channel alone. A read-only `instructions` mount's
    edits reach `workspace--read` too.
  - **MCPL server files:** `mcpl-servers.json` and the agent overlay can hold
    credentials, in env values and a token. A recipe can set a file server's
    `token` and `access` too. A server file entry doesn't carry every
    serializable field of agent-framework's server config: `requestTimeoutMs`
    is one it leaves out.
  - **Fleet protocol:** `shutdown`'s `graceful: false` runs the same shutdown
    and changes only the reason `lifecycle:exiting` gives. A `panel-request`
    takes any of `PANEL_OPS`, six of which the old list left out. A snapshot's
    `asOfTs` is compared with events' `ts`. A wire event can be a command's
    response. A child's early output reaches `startup.log` only where the
    fleet could open it.
  - **Web UI protocol:** an observer's `welcome` comes once its
    `observer-hello` verifies, and an `error` for a failed hello is followed
    by the server closing the connection. A connection without full authority,
    basic auth or a full session cookie, gets `observer-auth-required`.
    `branch-changed` is followed by a fresh `welcome`. `session-changed` is
    never sent: a session switch re-welcomes every client. A credential's
    fields are top-level, and all but `type`, `scope` and `subscription` are
    absent on an API-key host. The settings' `overrides` include keys not
    persisted. Host mode's `since` is when the quiesce began. An operator
    action can fail with code `'failed'`. A pin's `level` is honoured under
    `kv-stable`, and under `kv-unified` with adaptive resolution. An observer
    grant is protected only when its file entry says so: the tools can't make
    one.
  - **HTTP routes:** every route answers GET and HEAD only, and isn't
    read-only: `/debug/context?injections=1` runs gathers and hooks, and a
    compile of `/debug/context` or its `makeup` releases a compression hold
    whose deadline has passed. `/healthz` also opens to a full session or an
    observer's `health` scope. `/debug/context` reads `agent`, `injections`
    and `pretty`, and no `hooks`. `withinGrace`, in a context preview's
    accounting and the curve's verdict, is true when the plan fits the request
    as well. A context preview's `elapsedMs` is its compile's time, which the
    agent is paused for at least. `lastBilledInputTokens` is null from a
    stream's start until a call reports one. The `/ws` check accepts an
    `Origin` whose host and port are the request's `Host`, whatever its
    scheme.
  - **Logs:** the Anthropic call log keeps no normalized request. Of a
    response that holds tool calls under a stop reason other than `tool_use`,
    membrane runs the complete calls only when that reason is a literal
    `end_turn`, not when there is none. Gate telemetry's doc no longer names a
    `streamed` flag: the call log records the lane in `kind`.
  - **Slash commands:** `/history [n]` shows the last n messages, 20 by
    default. `/bug` copies a frame's package-relative path in the host's own
    code, cuts the report to fit the link, saying what it leaves out, and says
    so when it can't save the file.
  - **Extensions:** an extension gets the host's `@animalabs/*` versions only
    where its imports resolve to the host's `node_modules`, and nothing checks
    that they do.
  - **Scripts:** `evacuator.ts` detects the model from `conversations.json`,
    has that model adjust the prompt at step 3, opens `memories.json`'s
    `conversations_memory` entries at step 5, and aborts on an empty buffer at
    step 4. `warmup-session.ts --max-spend` stops between ticks once the
    script's own estimate reaches it. `import-claudeai-export.ts` doesn't
    import thinking summaries, and picks at each branch the subtree holding
    the latest `created_at`. `audit-module-optins.ts` skips `web/` too, and
    counts only source recipes toward exit 2. `connectome-doctor`'s delivery
    stage is the agent log's last write.

- `/files/<mount>/<path>` answers `403` for a path its mount's `include` doesn't cover, where it answered `404`, and an upload (`fromFile`) of such a path says so, where it gave a disk read's remedy (connectome-host#337). `saveAs`'s remedy names, for a writable mount with an `include`, the files that mount holds, and no longer offers `_config`.

- The TUI's session history and the Web UI's conversation call a message
  "you" only when it came in as the host's own input: typed in the TUI or
  the Web UI, a piped line, or a fleet parent's message to its child. The
  host's own messages read as the host's, by kind: agent-framework's clock
  and notices, and the host's notes of a session's start time, a restart
  it asked for, a subagent's return or failure and a voice reply cut off,
  which now carry `hostNote` in their metadata. A channel message reads as
  its author's in its channel, and a push as the author it names or else
  as its server's. Anything else, such as an imported history, reads as
  `user`. Before, every one of them read "You:" in the TUI and "you" in
  the Web UI. The host's notes stored before this release carry no
  `hostNote`, so they read as `user`, and so do typed messages stored
  before agent-framework 0.22.3 marked where input came from. The Web
  UI's message entries carry who each `user` entry is as `speaker`. The
  model's requests are unchanged.
- A turn the framework retries shows a repeated failure once: the TUI
  updates the line's count in place (`Error (×3): …`), and batch mode
  prints nothing more until the failure's words change. When the turn
  gives up, a line says how many attempts it made and what to check: for a
  network failure or a timeout, the network, any proxy and the provider's
  base URL setting (its host when it's set, or that it isn't); for an
  authentication failure, the credential the host used.

- `/help` and the README say `/history [n]` shows the last n messages, 20 by default, which is what it shows, rather than "state transitions".
- The Web UI's protocol-mismatch banner tells every install what to do, the least disruptive step first: reload the page; if the banner stays and the host runs from a clone, rebuild the SPA and reload; if it still stays, restart the host and reload. Before, its whole sentence began "In a clone,", so it read as advice for a clone alone.

- The Web UI's **Detach & exit** leaves the host's fleet children running, as
  its dialog says and as the TUI's `d` does. It stopped them as the host
  exited, the same as **Stop children & exit**.

## 0.14.1 — 2026-10-26

### Changed

- **Operators:** 0.14.0's step to agent-framework 0.27.0, context-manager
  0.22.1 and membrane 0.7.2 changed more than its notes said.
  - **A recipe's `agent.retry` no longer applies to an agent's turns.**
    agent-framework now retries a turn itself, on membrane's default
    schedules: a 529 up to 7 tries over five to ten minutes, each wait between
    half and all of a step that doubles from 10 s to 5 minutes; a rate limit
    up to 5 tries; and any other retryable failure, such as a 5xx or a dropped
    connection, up to 3 tries, 1 s then 2 s apart. Under 0.13 releases,
    agent-framework retried a failed turn up to three times, 1, 2 and 4 s
    apart, and each try went through the host's own retries, up to three
    sends with a 529 retried as any other failure. Those counts and waits hold
    when the provider states no wait. A longer wait the provider states is
    waited instead: a resident is held for all of it before any retry counts,
    and a subagent's run waits up to ten minutes of it and ends on a longer
    one. Under 0.13 releases, agent-framework's own retries waited a stated
    wait in place of their 1, 2 and 4 s. `agent.retry` now applies only
    to the host's own provider calls: compression and merging, retrieval,
    session naming and the TUI's status line. The recipe documentation now
    says so.
  - **A live-image limit of 0 no longer turns the limit off.** For agents on
    the autobiographical strategy (the default) or frontdesk, a recipe's
    `agent.strategy.maxLiveImages` of 0 now keeps up to 500 live images, and a
    `maxLiveImageBytes` of 0 up to 24 MiB. These are context-manager's image
    ceilings, and a value above one is held to it. This host doesn't pass the
    ceilings, so a recipe can't raise them. The strategy warns at start about
    a value above a ceiling, and says once which ceiling it held a 0 to when
    that first leaves an image as a placeholder. A recipe that sets neither
    keeps the defaults, 6 images and 20 MiB, as before. The recipe
    documentation and the agents' memory guide now say so.
  - **A pin or document mark on a long message now covers the whole
    message.** Under adaptive resolution, which this host turns on for agents
    on the autobiographical strategy (the default) or frontdesk unless a
    recipe sets `adaptiveResolution: false`, a pin or mark the Pins panel made
    on a single message the store keeps in parts covered only its first part;
    it now covers every part. So the first compile after upgrading rewrites
    the request once, from that message on, or from earlier where older history
    folds further to make room for it. Where the whole message doesn't fit,
    the compile refuses as over budget, as for any pin the budget can't hold;
    where the plan's middle is what's over, the refusal names the mark and the
    tokens it keeps raw. Compression requests after the message carry it
    whole, so they cost more. A mark made as a long message arrived can leave
    parts no chunk holds, which compression requests carry without counting
    them against
    `compressionContextBudgetTokens`. Where those come to more than that
    budget, a summarizer with a smaller window would refuse those requests,
    and compression would stop making progress for that store unless
    `compressionSourceOnly` or `compressionSourceOnlyFallback` is set.
    Unpinning lets later requests leave them out, though a chunk already
    quarantined for them can stay quarantined.
  - **A pin at a level no summary supplies yet no longer stops every
    compile.** Under the kv-unified folding strategy, which adaptive
    resolution uses unless a recipe sets `foldingStrategy`, a pin or mark the
    Pins panel made at a level made every compile refuse as infeasible under
    0.13 releases while no summary over the pinned messages supplied that
    level. Such a pin now holds its messages at the deepest level a summary
    does supply, or raw, until the pinned level exists, and the log says
    `autobio: kv-unified holds pin …`. While it's held, the pin can take more
    of the budget than it asked for, and the compile can refuse as over
    budget.
  - **A channel an agent put in mentions mode before upgrading reads as one it
    closed itself.** agent-framework before 0.27.0 recorded the channel-mode
    module's close as the agent's own. So a resident's words there carry a
    note, unless it has turned `closed_channel_note` off, that it closed the
    channel and that `channel_open` opens it, which would undo only part of
    mentions mode. Calling `channel-mode--set_channel_mode` with
    `mode: "mentions"` for that channel again records the close as the
    module's, and the note stops.
  - **An MCPL server's `inference/request` is refused,** with a log line once
    per server naming `inferenceRouting`, which this host doesn't set and a
    recipe can't. 0.13 releases sent such a request to the provider under the
    model name `default`. So what 0.14.0's notes say of an MCPL server's
    inference, its `'updates'` thinking display, its cache write and its
    traces naming the model, doesn't happen on this host, and a refused
    request's trace names no model.
  - **Two membrane fixes reach this host.** Cache keepalive, on by default for
    the anthropic provider, now counts a cache's last use from when a request
    was sent rather than from its first answer, so a slow first answer no
    longer moves a refresh toward where it writes the cache instead of
    reading it. And membrane now strips `temperature`, `top_p` and `top_k`
    for Claude Opus 5 and Opus 5.5, which refuse them: lesson retrieval sends
    `temperature: 0`, so with `modules.retrieval.model` set to either model,
    its calls failed under 0.13 releases and now go through.
  - **One-time costs at upgrading.** agent-framework 0.27.0 changes the
    `channel_close` and `agent_settings` tool definitions, so each agent given
    either tool has its whole cached prompt written again at its first call.
    For an agent given `agent_settings`, that is the same write as the one
    0.14.0's notes give for `reasoning_display`'s description. With
    `modules.history.semantic`, each branch's summaries are embedded again
    under a new key, one embedding per summary; until a branch's summaries
    have been sent again, a search on it can miss one. Going back to a 0.13
    release with `/update back` leaves those summaries out of its searches
    until the index is rebuilt. The index lives in the embedding service, and
    neither `/update back`'s data restore nor any command of this host
    rebuilds it.

- For agent-framework storing a module's `afterUser` injection where the
  compile placed it (context-manager #155 part 5), so that it no longer
  moves at each start and costs the replies after it their thinking:
  - Retrieval reads each agent's own window, a fork's or a subagent's
    included, where it read the primary's for every agent. A
    subconscious's window is its own store, its summaries and tool rounds,
    which holds no message of anyone else's, so its lessons are found once
    per process from those and kept for the session, while its entry is
    among the 64 most recently used, where they followed the residents'
    conversation.
    It keeps each agent's lessons for the turn's opening message, the
    newest row someone other than the agent wrote to it. A later start of
    the same turn, such as a budget restart after a tool round, gets the same
    block with no model calls, an empty result of those calls included,
    within one process and while its entry is among the 64 most recently
    used; a Web UI preview with injections counts as a start too, so one
    that overlaps a start can leave its own result as the turn's, or none;
    a start that a later start of the agent's overtook
    keeps nothing; a retrieval that failed, or whose concept step or
    relevance check answered with something that isn't a list, is tried
    again at the next start, where before, a relevance answer that didn't
    parse was kept, as the top candidates unchecked, while the recent
    messages stayed the same. A message stored in shards is one message, by
    context-manager's rule of what makes up a message, and a tool call's or
    result's is no turn's opening message. Rows marked `system`
    (clock rows, autoContinue's `[continue]`, the framework's notices and
    the host's `[host-notice]`), rows under participant `system`, a
    self-wake's line and stored injections don't open a turn; a batched
    wake's `[Gate: …]` line, another agent's message, a subagent's result,
    a script's wake and the host's unmarked notes, such as a `[voice]`
    interruption, do. The block's heading names the message it was found
    for, and stored injections are left out of the conversation retrieval
    reads.
  - Retrieval's block fits under the smallest per-message cap of the
    windows it gathers for, which would cut a stored message mid-text: the
    strategy's (`maxMessageTokens`, 10,000 by default, none for
    passthrough or a cap that isn't a positive number) and, with the
    subagent module on, a subagent's or a fork's, 10,000. When every
    lesson fits, the block holds them all; otherwise it keeps whole
    lessons, most relevant first, leaves out any that doesn't fit, a
    single lesson over the cap included, and says how many it left out.
    With none that fits, nothing is injected.
  - The fleet status lists the subagents running or waiting for a slot,
    each started subagent with its start as a clock time in the recipe's
    `agent.timezone`, and its date when that falls on an earlier day than
    the status's "as of", which gives the date and time of the latest start
    or end, where it
    listed every subagent the session had started, with elapsed seconds
    and call counts. A finished one, which has reported in its launcher's
    conversation, or the primary's once its launcher's run had ended,
    leaves the list. The primary's status also lists a run under way whose
    launcher's run has ended, and `peek` shows it. Once none is running or
    waiting, an
    agent whose newest stored status lists a run is told so, until a status
    saying so is stored. The
    `hud` tool's text says when the status is added again, and that
    turning it off stops new statuses and leaves one already in the
    context there. The `hud` setting now stays on across a subagent's
    start or end, which turned it off before.
  - An async subagent's result, `[Subagent '…' returned]` or `[… failed]`,
    lands in the window of the agent that launched it, a fork's or a
    subagent's own, through agent-framework's `addMessage` with
    `forAgent`, where it landed in the residents' slot for every launcher.
    Its line names a launcher that isn't the primary, as `[Subagent
    'scout' returned, for 'fork-y']`. One whose launcher has ended by the
    time the result comes lands in the residents' slot, its line adding
    `, which has ended`. One whose launching attempt has ended while its
    run goes on, as after a retry, is the run's: its current attempt
    takes it, told `launched by an earlier attempt`, and while
    agent-framework lists no attempt of the run, from an attempt's end
    until the next is listed or the run ends, it lands in the residents'
    slot, `for '…': launched by an attempt that has ended`. One whose
    launcher's window is let go without reading it, a fork's or a
    subagent's run, or a conversation agent closed, agent-framework passes
    to the residents' slot, where its line names whom it was for. None of
    these wakes the primary.
  - A stored injection shows in the TUI's history replay and the Web UI as
    a labelled system row, such as `[retrieval, injected for alice]`, not
    as the user's or the agent's message. Session naming, a subagent's
    last-text fallback, a subagent's last message and message count in
    `peek`, a fork's seed from its parent and the frontdesk strategy's
    open questions leave it out, and `/undo` steps back past one right
    before the reply it undoes. The `--audit-stores` check opens a store,
    and its subconscious's, with agent-framework's views, which leave out
    another agent's stored injections.
  - The instructions module, set off `system`, marks its injection to be
    placed at each compile as before, since stored instructions would
    drift back into history as the conversation grew past them.
  - **Cache:** the `hud` tool's description changes, and tools come first
    in a request. So for each agent given the subagent module's tools, on
    any provider whose prompt cache covers the tools, the whole cached
    prompt is written again once, at its first call after upgrading from
    0.14.0. Upgrading from a 0.13 release, that falls in the same
    first-call write as 0.14.0's.

### Fixed

- Lesson retrieval now leaves out messages a tune-out diverted. 0.13.0's notes said it read the last ten messages the residents are shown, leaving out those a tune-out holds from them, but a message a tune-out had diverted into the residents' slot, stored with `metadata.tuneOut`, which agent-framework keeps out of a resident's view, still reached the concept step, so text a resident had tuned out could choose its lessons.

## 0.14.0 — 2026-10-26

### Breaking

- **Scripts driving piped mode:** in piped mode (`--no-tui`, or a batch run
  whose stdin isn't a TTY), `(turn ended: <error>)`, the line for a primary
  agent's turn that agent-framework ended as a failure, now prints on
  stderr, beside the `Error:` lines. It printed on stdout before, among the
  agent's answer. A script that looked for it on stdout reads stderr for it
  now, or it takes a failed turn's partial answer as the turn's. Another
  agent's turn that agent-framework ended this way now prints an `Error:`
  line on stderr, as that agent's failed attempts already did, where it
  printed nothing before; an `Error:` line doesn't name its agent.
  Unchanged: `(turn ended: …)` is the primary agent's alone, the agent's
  prose and a stop's `(turn aborted: <reason>)` stay on stdout, `Error:`
  lines stay on stderr, and a script reading stdout and stderr together
  (`2>&1`) sees the primary agent's lines where it did before.

### Added

- **Operators:** recipes take `agent.autoContinue` (`true`, or
  `{ "maxConsecutive": 1–20 }`, default 3; off when omitted), passed through
  to agent-framework's `AgentConfig.autoContinue`: a turn the model ends
  itself is followed by another until the agent calls `skip_reply`, ends on
  a `>>skip_reply` / `>>>skip_reply` envelope, or reaches the cap, and each
  next turn reads a short `[continue]` row. It takes effect with the
  agent-framework release that adds it; an earlier one ignores it. A value
  that isn't true, false or such an object is refused when the recipe loads.
- **Operators:** a fork's or spawn's orientation lists `auto-continue` among the
  agent settings a subagent stream doesn't take from its launch (`off` for
  the stream, beside the parent's), since subagents don't inherit it.

- Per-server `toolHints` (the MCPL RFC-014 opt-in that turns on tool hints
  and toolsets for a server) in recipes and `mcpl-servers.json`, each
  validated as `true` or `false` (the agent's own overlay leaves any other
  value out and names it at startup), overridable by a recipe that names a server
  from `mcpl-servers.json`, and passed through to agent-framework. Takes
  effect with an agent-framework that implements RFC-014.

### Changed

- **Dependencies:** `@animalabs/agent-framework` ^0.27.0 (was ^0.26.1),
  `@animalabs/context-manager` ^0.22.1 (was ^0.20.1) and `@animalabs/membrane`
  ^0.7.2 (was ^0.7.1). `package-lock.json` and `bun.lock` move those three
  packages and nothing else. What operators and agents meet comes from those
  releases; see their changelogs. Among it: agent-framework is now the one
  retry layer for a turn; an agent's own `channel_close` or `channel_decline`
  holds against its own speech in that channel; the workspace's `read`,
  `grep`, `edit` and `edit_many` answer as the text the model reads, with
  their fields in `structured`; a gate policy's `match.channel` in the
  registered form meets every event in that channel; and `agent.autoContinue`
  and a server's `toolHints`, which this host already passes through, take
  effect.

- **Agents on Fable 5/5.1, Mythos 5.1, Opus 5.5 and Sonnet 5.5:** the notes these models write between
  tool calls ("found X, checking Y next") come back as signed `thinking` blocks, empty under thinking
  display `'omitted'`, which is also what the API applies when no thinking config is sent. On these
  models (dated snapshot IDs included) the host now sends `thinking: { type: 'adaptive', display:
  'updates' }` on streamed calls through the Anthropic API (agent turns, and an MCPL server's streamed
  inference) wherever it would have left display at `'omitted'`: with reasoning off (these models think anyway), with
  `reasoning_display` set to `'omitted'`, and, with reasoning off, with a recipe's `agent.thinking.display`
  set to `'omitted'` (with reasoning on, `reasoning_display` decides). This step leaves
  one-shot `complete()` calls alone, since they make no tool calls; the reasoning setting still applies
  to them as before. Reasoning stays hidden as before, and the notes come back as text, in stores,
  logs and the web UI. A `'summarized'` config, which already returns them (mixed with reasoning
  summaries), goes as it is, and other models' thinking configs are unchanged. With reasoning off, a recipe's
  `agent.thinking.display` reaches the host only in the thinking config membrane builds from the
  recipe's `thinking`. Where membrane builds none, as for a display alone on Fable and Mythos, the call
  goes as `'updates'` like any other without a config, a recipe's `'summarized'` included.
  Needs membrane 0.7.0 or later, which adds the `thinking-display-updates-2026-08-18` beta that
  `'updates'` requires.
  - **Cache:** on these models the first call after upgrading also sends a thinking config where none
    or `'omitted'` went before. For an agent given `agent_settings`, that adds no write of its own:
    the `reasoning_display` description change below already has its whole cached prompt written
    again at that call. For other requests on these models, such as a subagent whose tools leave
    `agent_settings` out or an MCPL server's streamed inference, the cached message prefix may be
    written again, once.
  - **Bedrock:** an agent on `provider: 'bedrock'` goes through `LoggingBedrockAdapter`, which
    applies none of `agent_settings`' reasoning fields, this step included: its requests carry the
    thinking config membrane builds from the recipe, as before.
- `agent_settings`' `reasoning_display` description no longer tells the agent its reasoning is lost
  to it on replay under `'omitted'`: a thinking block sent back gives the model its full reasoning
  either way, and the setting changes only what is recorded as readable text.
  - **Cache:** the description is part of the `agent_settings` tool, which every host registers, and
    tools come first in a request. So for each agent given that tool, on any provider whose prompt
    cache covers the tools, the whole cached prompt is written again once, at its first call after
    upgrading.

- Piped mode (`--no-tui`, or a batch run whose stdin isn't a TTY) now ends
  the agent's line on stdout before an `Error:` line, where what came next,
  such as a batch's echo of its next line or `Done.`, used to follow on the
  same line. The `Error:` line no longer begins with a line break, nor does
  `(turn ended: …)` on stderr, so in a terminal showing both the line breaks
  fall as before. Where stdout's line had already ended, as after a tool's
  line, stdout now gets an empty line there, and a retried attempt's answer
  can start after a blank line.

### Fixed

- Reasoning settings now follow the current branch after undo, redo, checkout, or branch switches without a module restart. Partial settings updates and resets preserve destination settings and recipe effort fallback.

- A session switch or the host's exit now ends subagent spawns and forks still waiting for a concurrency slot, a retry back-off or a rate-limit cooldown, rather than leaving each to try again once its wait ends. Such a run's result says "Stopped: its session stopped".

- The TUI now reports a subagent's lone inference:exhausted as a failure in the main log and marks its phase failed, while failed followed by exhausted still shows one failure line there.

- A Web UI observer with the `ops` scope now gets the traces agent-framework
  already emits for gate.json's policy writes and shadowed rules, an MCPL
  server's channels, state, checkpoints and pushes, and channel tune-outs.
  A channel registered at its first push carries the label the push gives
  it, for a direct message the person's name, so that trace needs
  `messages` as well.
  The traces of inference an MCPL server asks for name the model it went
  to and, at the end, its token counts, so they need `health` as well.
  Without entries in the observers' trace table they reached full clients
  only.

## 0.13.2 — 2026-10-24

### Added

- An npm install of connectome-host can update itself once a one-time setup
  has wrapped it: "Updating an install" in docs/DEPLOYMENTS.md says how. The
  host reads the registry at start and once a day, and says when a newer
  release is out and what the releases since cost, in its log, `/update` and
  `/healthz`'s new `update` section (`CONNECTOME_UPDATE_CHECK=0` or
  `NO_UPDATE_NOTIFIER` turns that off). `/update install` installs it beside
  the running release. `/update restart` quiesces the host and its fleet
  children, then stops it for the service's next start to switch, on trial
  until the new release has opened its stores and connected its servers,
  going back by itself if it ends before that, and `/update` then shows the
  last lines the new release kept of what it wrote. `/update back` goes back
  afterwards, keeping the newer data or restoring the copy taken at the
  switch, and `bun <root>/start.js --go-back` asks for that from a shell when
  the new release keeps exiting. The Web UI has a button for each `/update`
  request: a banner under the header shows the update's most pressing state,
  Health gains an update block with what `/update` shows, and Restart and Go
  back each say what they'll do before you confirm them. Confirming one
  sends the release it showed (`/update restart 0.14.0`, `/update back keep
  0.13.1`), and the host refuses rather than switch to another.

### Changed

- The Web UI's panels and media for a fleet child the host has no connection
  to say why, in the words `fleet--send` gives, instead of "is ready, not
  running"; for a child that doesn't answer in time, that it "sent no answer
  in that time", instead of calling it unresponsive; and a request whose
  child's connection closes before it answers is answered then, instead of
  when its wait is up.

### Fixed

- A Web UI page signed in as an observer stopped reading `/healthz` when its
  first read, sent before its session cookie was set, was refused: its alert
  strip stopped updating, and Health showed the refusal until its Refresh.
  The page now reads again once the observer is signed in, and a refused
  read stops the page's reads only when no later read has passed.

- In readline and batch mode (`--no-tui`, or input that isn't a terminal), a
  slash command's later lines are printed when they come, and in batch mode
  the next line of input, and the batch's stop, wait for them. `/auth`'s
  actions, `/puppet`, `/undo`, `/redo`, `/restore`, `/fleet stop` and
  `/fleet restart` printed only their first lines there before.

## 0.13.1 — 2026-10-24

### Added

- When loading an agent's store makes context-manager's load repair drop
  summaries that held text, the host tells the agent's keeper
  (context-manager#175). It sends a `memory-load-repair` ops alert, to
  `failures.log`, the ops trace and `CONNECTOME_OPS_WEBHOOK`, that says
  which spans of time changed and at what level, how much summary text left
  what the agent is shown, that the repair removed summaries and not
  messages, which show raw or under the summaries that remain until
  compression covers them again, that a repair can't be told apart from
  damage, how to read the old summaries back from a copy of the store, and
  words the keeper could pass on to the agent. `/healthz` and the Web UI's
  Health tab show each agent's latest such repair for the session; an
  observer without the `ops` scope gets it without its branch name. The
  store audit an update runs says each load repair it causes in the same
  words, since the start that opens the store next finds nothing left to
  repair, and a host on trial also sends each through the ops path, whether
  or not its commit then holds. A conversation fork's load sends no alert,
  as it sends no compression-quarantine alarm, though the Health tab shows a
  fork's repair too.

### Changed

- **Operators:** connectome-host now requires `@animalabs/agent-framework`
  ^0.26.1 (was ^0.26.0) and `@animalabs/context-manager` ^0.20.1 (was
  ^0.20.0), and both lockfiles hold them. What operators and agents meet, in
  brief; each package's notes give it in full:
  - **A reference in a module's content reaches a script without its URI.**
    In a module's result that reaches a script, an RFC-005 reference in its
    content blocks arrives without its URI, a `disposition: "never"` one
    included, as an MCPL peer's already did, since what a script prints comes
    back to the model. A result's `structuredContent` still reaches a script
    whole, as before.
  - **No repeated admissions.** A coalesced MCPL message whose receipt the
    host couldn't write is no longer admitted again each time its server
    retries it. On `channels/incoming`, an admitted message whose receipt
    couldn't be written or made durable now fails the whole request with a
    -32000 error, where it answered that message `accepted: false`, and the
    messages after it in the request aren't admitted until they're sent
    again.
  - **A turn waiting for its continuation is alive.** While a budget
    restart's or a tool-result guard's continuation waits to start, which a
    provider's stated wait can make long, the Web UI's host-mode quiesce
    waits for it, and the host's stop ends the turn as `shutdown` with the
    continuation dropped.
  - **Load repairs are reported.** context-manager 0.20.1 is the first
    release that reports a load's repair of an agent's summaries, which the
    `memory-load-repair` alert needs before it can send anything (its own
    entry says when it does).
  - **Compression.** A compression request no longer recalls summaries that
    start after the history it summarizes; a summary that straddles that
    history still brings its later part. After `/newtopic`, a compression or
    merge request for history from before it gets the head that history
    followed, not the new topic's opening (a source-only request carries no
    head, as before).

### Fixed

- The Web UI's Health view and Context page say why an agent has no context composition (connectome-host#425). Since context-manager 0.19.0, an agent's render stats come only from a live compile since its context was loaded (the host's start, or a session or branch switch), and never under a strategy that keeps none, such as `passthrough`. Until then the Health view hid the composition block and the Context page showed "loading…". Now they say "No live compile since its context was loaded." or "This agent's strategy keeps no composition." `/healthz` adds `contextCompositionNotKept`, the names of the agents whose strategy keeps none, left out when there are none; `contextComposition` is unchanged. `/debug/context/makeup` adds `statsKept` for every agent.
- The Health view's `last inference:` line no longer says "failed" for good after one failure. It read a `completedAt` agent-framework never sets. It now says "failed", "started" (still running) or "ended", by the latest start, end and failure, and reads a failure in the latest start's own millisecond as that inference's. The `last error:` line above it shows only while the `last inference:` line says "failed", where it showed the last failure's error for good.
- The Context page's exact count is labelled as the next request as a preview builds it, without what modules add at each turn, and counted by `count_tokens` for the model it names. Where it wasn't counted, the page says why. Its breakdown is labelled "last live compile".

- A JSON file a person writes or edits by hand now loads when their editor
  saved it with a leading UTF-8 byte order mark. That covers the recipe, the
  MCPL servers file and the agent overlay, the Anthropic credentials file
  (`ANTHROPIC_OAUTH_CREDENTIALS_FILE`) and the observer grants
  (`observers.json`). The recipe and the credentials file failed to load
  with a parse error at a character the editor doesn't show, and the
  servers file and the overlay with "isn't valid JSON". A Web UI started on
  such a grants file admitted no observer. Now the observers it lists get
  the access it grants them, as with the same file without the mark. A
  grants file re-saved with a mark while the host ran kept its earlier
  grants, so a revocation or a shortened expiry saved that way didn't take
  effect; it now does at the next check. A save into such a servers file
  or overlay, which was refused, now keeps the file's other keys. A
  credentials file that an editor re-saved with a mark while the host ran
  kept only the token triple at the next rotation or pasted token, dropping
  its other keys, such as Claude Code's `scopes`. It now keeps them. A file
  the host writes back, a grant or revoke's included, is written without
  the mark. The module opt-in audit (`scripts/audit-module-optins.ts`) and
  the evacuator's check of the recipe it replaces read such a recipe too.
- A recipe or an Anthropic credentials file that isn't valid JSON is now
  refused without repeating the JSON parser's message, which can quote the
  file's text; the refusal names the file, or a fetched recipe's URL.
- Codex's `auth.json`, when it isn't valid JSON, is now refused without
  the parser's error as its cause; a read error keeps its code.

- A recipe whose `agent.refusalHandling` is `true`, a number other than 0, a
  non-empty string or an array, or whose `refusalHandling.autoRewind` is set
  to something other than a boolean or `null`, is now refused when it loads,
  naming the key. Since agent-framework 0.22.3 such a recipe loaded and then
  stopped the host at start-up with agent-framework's own error. Leaving it
  out, `false`, `null`, `0` and `""` still mean no refusal handling.

- A Web UI observer with the `ops` scope gets the `gate:wake-line-omitted`
  trace that agent-framework adds after 0.26.0, as it gets the gate's other
  traces. Without an entry in the observers' trace table, it would reach
  full clients only.

- A fleet child's peek in the TUI shows a turn that a tool ended, that was
  stopped or that failed as a subagent's peek does, where it showed a dim
  `· <event>` line. A turn agent-framework ended as a failure reads
  `✗ turn ended: <error>`, with its error, where it read
  `· inference:exhausted`; a stopped turn reads `✗ turn aborted: <reason>`,
  and one a tool ended reads `── turn ended by a tool ──`. A completed turn
  keeps its `─ inference completed ─` line.

## 0.13.0 — 2026-10-23

### Added

- `llm-calls` rows now flag anomalous provider responses. A response that
  carries a client `tool_use` block under any stop reason other than
  `tool_use` (seen in production as `end_turn` with a complete tool call,
  which membrane before membrane#168 dropped without running) gets an
  `anomaly` field (`kind`, `stopReason`, `providerStopReason`, `toolNames`),
  keeps its full raw request even without `LLM_CALLS_FULL_PAYLOADS`, as a
  refusal's row already did, and prints one timestamped `[llm-calls] …
  ANOMALY …` line to stderr. The line says what membrane does with such
  calls, and says "full request kept" only when the row holding the request
  was written whole; otherwise it says the write failed, or what the size
  guard dropped. A missing stop reason records `stopReason: "end_turn"`
  (membrane's default) and `providerStopReason: null` on `complete()` and
  `stream()` alike.
- Anthropic `complete()` and `stream()` rows also keep the provider's
  `messageId` and `requestId` at top level when the response exposes them;
  a failed call's row keeps the `requestId` its error carries. Stream rows
  get them only with a membrane that adds them to its raw response
  (membrane#168). Keepalive, Bedrock and generic-wrapper rows don't.
- The 16 MiB size guard keeps `anomaly`, `messageId` and `requestId` at every
  step, the last one bounded, and `serializeRecordOutcome` reports which step
  a line came from.

- A recipe's workspace mount takes agent-framework 0.24's `backend` and
  `include`. `backend: "direct"` reads disk's own copy as it is, with no
  store, scan or watcher, for a checkout an agent reads; a mount whose store
  still holds changes from when it ran as Chronicle runs as Chronicle until
  a start after they're settled, and agent-framework says at start how to
  settle them. A direct mount that
  names no `ignore` passes over `node_modules`, `.git`, `dist`, `build`,
  `coverage`, `target`, `__pycache__` and `.venv`, and one that names any
  passes over only what it names. `include` lists what a
  mount holds, as names, `*.ext` globs and `dir/**` globs. Before, a recipe
  that gave either stopped loading, as a key a mount doesn't have.
- A direct mount names `mode: "read-only"`, the only mode agent-framework
  takes on a direct mount, and one that names no mode stops the recipe
  loading, saying so. A mount the agent writes, or whose changes should wake
  it, leaves `backend` out. Other mounts are still read-write by default.
- What agent-framework refuses in a recipe's mounts, such as a `watch`
  other than `"never"`, `wakeOnChange` or `autoMaterialize` on a direct
  mount, or an `include`
  pattern it can't read, stops the recipe loading in the framework's own
  words, naming the mount, so a refused recipe is never saved to resume.
- The host's `_config` mount says its backend, `"chronicle"`, which its
  undo and redo need, whatever the framework's default (as antra-tess
  proposed in #241).

- Recipe `agent.clock` sets agent-framework's clock rows, every ten minutes
  when the recipe omits it (see Changed), `false` for none, or an interval of
  its own: `{ "intervalMinutes": 10 }` (or `intervalSeconds`, with optional
  `precision: "minutes" | "seconds"`) writes a `Clock: 10:50 Europe/Berlin
  (UTC+02:00)` row, in `agent.timezone`, whenever a boundary of that interval
  has passed: before an incoming message, at a turn's start, and mid-turn
  after a tool round's results, except on the `anthropic-xml` formatter. On
  some models a clock after a tool's results drops the loop's earlier
  thinking from the request, at most once an interval. Subagent streams take
  none: a subagent's start orientation lists its clock rows as off and,
  where it has a parent or calling stream, that stream's setting beside them.
  Validated at recipe load with the framework's own rules, naming the key; a
  key the framework doesn't take is refused.

- `--audit-stores [--recipe <recipe>] <data directory>…`, given to the host's
  entry in place of a recipe (`bun src/index.ts --audit-stores …` in a clone),
  says whether this version opens the agent's context in every store, before
  you start the agents on it. For a data directory, such as an agent's
  `DATA_DIR`, it opens it in every session's store the way a start of this
  version does, but one that reaches past what an update copies, such as a
  store outside the directory or one holding a link out of it, which it says
  it didn't open, and one a session names that isn't there yet, which a start
  makes empty, under the recipe a start would load: the one `--recipe`
  names, or else the one the last start saved. It audits each fleet child the
  recipe names too, in a process of its own, as the fleet launches it, given
  5 minutes to end, or the minutes `CONNECTOME_FLEET_CHILD_AUDIT_MINUTES` in the
  audit's environment gives: a number above 0, a larger one than a timer
  holds (about 35,791 minutes) giving the longest it does; 0 or below, or not
  a number, gives 5. It
  opens the stores in place, so run it after taking the copy you'd go back
  to: "Updating an install" in docs/DEPLOYMENTS.md says when. It prints a line
  on stderr for each store under each agent name it opens it under, the
  recipe's or the default and each session's own, or one for a store it
  doesn't open, and exits 0 when no store was refused and every
  one there was audited, 1 otherwise. Run it with the agents and their
  children stopped.

- Accept opt-in tool-presentation configuration (`agent.toolPresentation`) and expose matching description/visibility metadata in context previews.

### Changed

- **Operators:** connectome-host's `@animalabs/agent-framework` minimum went
  to ^0.24.1 (was ^0.24.0), and in this release on to ^0.26.0 (see its own
  entry). Besides clock rows (`agent.clock`), the changes
  operators meet, in brief; agent-framework 0.24.1's notes give each in full:
  - **The workspace's `edit` and `edit_many` refuse** a file the workspace
    holds when the check of disk before them decided nothing, because the
    selected branch kept changing while it ran, and say to make the same
    call again. For a path the workspace doesn't hold, where that check
    decided nothing, `delete`, `edit`, `edit_many` and the workspace's
    `readBinary` method now say disk couldn't be checked, where they
    answered "File not found".
  - **A turn's tool results share the readers' per-message bound** when they
    pass it together, each taking an equal share, where a later result was
    cut or left out without a word. A cut result's notice names the
    workspace file holding the rest. The readers' cut can still shorten a
    notice longer than its share, even when it is the turn's only one.
  - **A message that arrives during a tool call** is injected as the agent's
    strategy renders it as the newest of its window, where it was injected
    whole, so one over `maxMessageTokens` or with more images than
    `maxLiveImages` no longer makes the next request differ from what the
    live stream carried. On the `frontdesk` strategy, a server's message
    that the server didn't attribute is still injected without the
    provenance header the next compile adds (#423). A strategy without
    that render still gets the message as stored, and nothing is injected
    mid-turn on the `anthropic-xml` formatter. A message the next compile
    won't send among its newest isn't injected: a stored `[not shown]` line
    tells the agent who sent it, its size, and the `history--extract` call
    that reads it, or its id where the agent isn't shown that tool.
  - **`channel_close` refuses a tuned-out channel,** as `channel_open` and
    `channel_decline` do, and says to cancel the tune-out first, which
    delivers what it diverted. A tune-out on record where there's no
    tune-out coordinator now ends as the channels come up, and its channel
    is decided open again; what it diverted isn't delivered, and a log line
    counts it.
  - **A modern MCP server's `requestTimeoutMs` that can't be printed** is
    refused like any other wrong deadline. Checking it used to throw, which
    failed that server's connection and made `listMcplServers` throw rather
    than list any server.

- **Operators:** connectome-host now requires `@animalabs/agent-framework`
  ^0.26.0 (was ^0.24.1), `@animalabs/context-manager` ^0.20.0 (was ^0.18.0)
  and `@animalabs/membrane` ^0.7.1 (was ^0.6.0); the three move to membrane
  0.7 together, so an install holds one membrane copy. What operators and
  agents meet, in brief; each package's notes give it in full (membrane's
  retry changes and the host's default for them are under their own entry):
  - **Fewer silently lost turns and replies.** membrane runs complete tool
    calls a provider returns under `stop_reason: end_turn`, where it ended the
    turn without running them (with the `[llm-calls] … ANOMALY` line added
    here, such a response is now visible either way). In explicit and hybrid
    prose routing, the bounce-wake cap resets when a turn starts with a cause
    of its own, so a reply to a fresh message no longer bounces with no wake
    after a resident's third bounce.
  - **Lone UTF-16 surrogates** reach requests and the store as U+FFFD: a
    context injection or tool result carrying one no longer makes every
    request fail with a 400 or wedges the agent's next turn, and
    context-manager's edits and state writes no longer store state it can't
    read back.
  - **Workspace globs** take mount-prefixed patterns (`notes/diary/*.md`),
    and `**/` matches zero or more directories. In a mount holding a
    directory named like the mount, a pattern written relative to the mount
    finds less (agent-framework's Breaking notes).
  - **Tool results whose data is a string** reach the model as that text, no
    longer JSON-quoted; `code_execution` scripts get such a result's text in
    `content[0].text` and drop a `JSON.parse` that only unquoted it.
  - The workspace tools' descriptions changed, so the first request after
    the upgrade misses the prompt cache from the tool block on.

- **Operators:** every agent now gets clock rows every ten minutes unless its
  recipe says otherwise. A recipe without `agent.clock` gets
  `{ "intervalMinutes": 10 }` (`DEFAULT_RECIPE_CLOCK`), so after the upgrade a
  resident's window takes a `Clock: …` row at its next event or turn start and
  then once each ten-minute boundary has passed, mid-turn after a tool round's
  results included. On some models a clock after a tool's results drops the
  loop's earlier thinking from the request, at most once an interval.
  **Migration:** to keep an agent without clock rows, set `agent.clock: false`;
  to change the interval, give `agent.clock` one of its own. **Unchanged:**
  subagent streams take no clock rows, and a recipe that already sets
  `agent.clock` gets what it sets.

- **Operators:** connectome-host now builds its `Membrane` on
  `@animalabs/membrane` ^0.7.1, where membrane is the one retry layer under
  the framework: the Anthropic SDK client's own retries are off, membrane's
  schedules run on `streamYielding()` (agent-framework's turn path) too, and a
  connect timeout reaches the framework after one attempt, as a retryable
  `timeout`, where the SDK made three. The host's default retry config
  (`hostMembraneRetry`) turns membrane's overloaded schedule (seven attempts
  over about ten minutes at a 529) off, so a 529 gets the base schedule's three
  sends, 1 s then 2 s apart, as the SDK client sent inside each of
  agent-framework's attempts before; agent-framework's own policy retries
  above it as it did. Internal calls on the other paths (compression,
  retrieval) lose the ten-minute overloaded patience they had and keep their
  own layers' backoff. A recipe's `agent.retry` is laid over that default, so
  `agent.retry.overloaded` brings a patient 529 schedule back.
  **Unchanged:** a call whose first attempt succeeds, and what a failed call's
  error says.

### Fixed

- A fleet child's exit now sends SIGKILL to what is left of the process group
  it led, so a process it started there, such as a server that doesn't exit
  when its stdin closes, doesn't go on running after it. The parent does this
  when it sees the child exit, when it stops a child it took back at its start
  while its connection to that child is open, and as the parent itself exits,
  for each child it started and each it took back whose connection is open,
  unless it is detaching and leaves its children running. A signal the system
  refuses is logged, except as the parent exits, and a stop says what of the
  group is left.
- On a host started from an install, a fleet child begins only once the
  fleet's children file lists it, so the file names each child before it can
  write in its data directory. A child whose parent ends before telling it to
  begin exits having done nothing. A child that ended while no parent ran
  stays listed while a process of its group remains, and so does another
  writer's entry, such as a store audit's. `fleet--kill` of such a child
  signals nothing of its group, and its result says that a process of the
  group still runs, as it does wherever a process of a child's group is left,
  and whether the parent's signal to the group went out.

- A Web UI observer is no longer sent a message whose every part its grant
  leaves out, such as a tool's call and result without `tools` or a turn of
  thinking alone without `thinking`, which reached it as an empty row with
  its time. A page of older history that such messages would leave empty
  reads further back, up to ten pages' worth. Past that the page comes back
  empty: a bulk load stops there, and the "older messages" row reads on
  with a click. An observer that connects while such messages fill the
  welcome's tail opens on the last messages it may see within ten pages'
  worth before it, read back the same way.

- A Web UI observer whose grant holds `health` but not `ops` no longer gets
  the text of failures, which the grant tool puts under `ops`: a failed
  call's error in the call ledger, an agent's last error, a provider
  cooldown's or wait's reason, compression debt's error, a health read's
  failure, a quota read's error, and the credential's message and a failed
  credential action's reason each come empty, in the live ledger, the
  welcome, `/healthz`, `/quota`, `/credential` and the credential's state, a
  fleet child's included. Its health keeps its numbers, flags and times, the
  names, ids and codes it carries, and a pending device-code login, so the
  page still shows that a call failed, a section or the whole health read
  couldn't be read. The host's mode still carries the reason an operator
  gave for quiescing, an operator's own words.

- A Web UI observer whose grant doesn't hold `tools` no longer gets the
  images a tool returned, as it already didn't get the tool's result: its
  conversation leaves them out, and `/media` refuses them. An image in a
  message itself still reaches every observer that holds `messages`.

## 0.12.1 — 2026-10-22

### Fixed

- Makeup panel: on provider `anthropic`, the exact `count_tokens` figure
  counts earlier turns' server-tool blocks (web search and the like), which
  membrane 0.6.0 sends back with every later request. 0.12.0's figure left
  them out, so it ran low from a server-tool turn on.

- A host notice that can't be posted because its channel isn't registered,
  or its server is gone, connecting or down, or because the connection
  refused it before writing anything, is kept and posted if the server
  reconnects, as the notices module means to do while a chat server is
  simply not up. It reads agent-framework's refusal `reason` for this,
  since 0.24's refusals no longer say `not found`, which it matched before.
  A notice refused while its server was down and being reconnected is now
  kept, where it was dropped. A first post refused for any other reason is
  logged and not kept, as before.

- Lesson retrieval no longer picks lessons from messages in a tuned-out
  channel. It reads the last ten messages the residents are shown, leaving
  out those a tune-out holds from them, as it already left out writes the
  framework still holds.

- When a voice client reports an interruption, the TTS relay edits only a
  message the agent's prose published, as agent-framework's
  `inference:published` reports it. It took its edit targets from
  `mcpl:speech-routed`, which also reports publishes that aren't the
  agent's prose, such as the `sleep` tool's announcement and a
  subconscious's `speak_in_channel`, so an interruption could edit one of
  those, or trim nothing when the newest of them was a post with no message
  id.

## 0.12.0 — 2026-10-22

### Breaking

- **Recipe authors who set `engine`, `latentDemandMode` or
  `policy.ageBandSteps` under `agent.strategy.kvUnified`:** the host now
  types and validates context-manager 0.17's keys (#346). `engine` takes
  `"auto"`, `"subtree"` or `"dag"`, `latentDemandMode` takes `"individual"`
  or `"joint"`, and `policy.ageBandSteps` takes an integer from 0 to 64.
  Any other value stops the recipe loading with an error naming the key,
  where the host passed it on and context-manager read an unknown engine as
  `auto` and any mode but `"joint"` as individual ranking. Leaving a key out
  keeps context-manager's default. Keys under `kvUnified` and its `policy`
  that the host doesn't read are now named in the unknown-key warning, with
  the key each was probably meant to be.

- **Operators:** connectome-host now requires `@animalabs/agent-framework`
  ^0.24.0 (was ^0.23.1), `@animalabs/context-manager` ^0.18.0 (was ^0.14.0)
  and `@animalabs/membrane` ^0.6.0 (was ^0.5.87), and installs one copy of
  each. The changes operators meet, in brief; agent-framework 0.24.0's notes
  give each in full, and list what reaches a host from the context-manager
  and membrane releases in between:
  - **`code_execution` runs JavaScript, not Python,** in a QuickJS sandbox on
    the host's own runtime, reaching nothing but its agent's tools, and the
    host no longer needs a Python interpreter. A recipe whose
    `codeExecution` is on and sets one of the Python runner's settings
    (`pythonPath`, `env`, `inheritEnv`, `scriptTimeoutMs`, `idleReclaimMs`,
    `maxScriptTimeoutMs`, `backgroundMaxLifetimeMs`, `maxBackgroundScripts`)
    now stops loading, with an error naming what to set instead, such as
    `yieldMs` for `scriptTimeoutMs`. The recipe type is now the framework's
    `CodeExecutionConfig`, and the runner's numeric settings (`yieldMs`,
    `maxYieldMs`, `scriptLifetimeMs`, `maxRunningScripts`,
    `maxScriptChildren`, `toolCallTimeoutMs`, `wakeMinIntervalMs`,
    `maxWakesPerScript`, `memoryMaxBytes`) must be whole numbers of 0 or
    more. A prompt that teaches an agent Python scripts needs rewriting.
  - **Subagents' usage is one line:** every ephemeral agent counts in one
    shared `ephemeral agents` entry, so `/usage` and the Web UI's per-agent
    cost show one line for all subagents instead of one each.
  - **Live surgery places no Discord awareness marks.** A Web UI rollback or
    suppression used to react 💤 on every Discord message it removed. The
    framework now places marks only when the operator chooses them, and this
    host doesn't offer that choice yet.
  - **Workspace paths written with `//` or a trailing `/`** are read in one
    spelling, so an entry the store's history holds under another spelling
    is outside its mount.
  - **kv-unified:** a recipe's kv-unified strategy now prices ages in bands,
    ranks latent merge demand jointly and solves with the subtree engine,
    unless the recipe opts out (`policy.ageBandSteps: 0`,
    `latentDemandMode: "individual"`, `engine: "dag"`), and takes the
    hysteresis certificate unless `hysteresisCertificate` is `false`. The
    first compile after the upgrade can lay the context out differently,
    which rewrites the prompt cache once. A merge no longer groups the
    summaries on either side of a message no chunk owns, which made every
    later compile throw `CanonicalForestError`.
  - **Prompt cache:** membrane 0.6.0's notes for media it doesn't send, and
    stored content that context-manager 0.16.0 now reads mended, can each
    miss the cache once, at the first request after the upgrade.
  - Going back to connectome-host 0.11.x installs agent-framework 0.23.x and
    context-manager 0.14.x from its lockfile. Back the store up before
    upgrading.

### Added

- Agents can restart their own host (`modules.selfRestart`, off by default):
  the `lifecycle--restart` tool arms a restart that happens once the asking
  turn has ended and nothing is in flight (every agent idle, no turn,
  subagent run or background script alive). The host exits with code 75 and
  its supervisor (launchd `KeepAlive`, systemd `Restart=`, a fleet parent's
  `autoRestart`, which the child's entry must set) starts it again; a fleet
  parent's own self-restart stops its children, and the restarted parent
  starts again only its `autoStart` ones. After the restart one context line
  says which agent
  asked, when, why, and when the host came back. Only
  headless mode arms it, `cancel: true` disarms it, and `cooldownMinutes`
  (default 10) spaces restarts out. The request and the last completed
  restart live in `DATA_DIR` as `self-restart.json` and
  `self-restart.last.json`.

### Fixed

- Batch mode no longer prints a credential an `/auth` line may carry when it
  echoes each stdin line: the words after the subcommand, or from a word
  `/auth` doesn't know, show as `<hidden>`, as in `> /auth token <hidden>`.
  Batch output goes wherever the host's stdout goes, a supervisor's journal
  or a CI log included.

- The fleet records a child as soon as its process is spawned, not only once
  it's ready, and writes that record to disk at once. A parent stopped or
  killed while a child starts then finds that child in its record at its next
  start, where before it knew nothing of it. A launch whose record can't be
  written stops its child and fails, saying why.
- A parent stopped or killed while it takes back its fleet's children at start
  leaves the fleet's record as it was, where before the record could hold only
  the children taken back so far.

- The host no longer prints its own warning, beside agent-framework's, for a
  credential that would go over `ws://` to another machine. agent-framework
  warns when it connects such a server, for `http://` as well as `ws://`,
  and for more places a credential can sit in a url. It counts `localhost.`
  and names under `.localhost` as this machine, so a credential sent to one
  of those now gets no warning.
- An agent overlay entry with `"transport": null` reads as naming no
  transport, as it did under agent-framework 0.22, where 0.23 refused it
  whatever else it said. Such an entry with a url, or with a command, starts
  its server again, and a credential it carries over `ws://` is sent, with
  agent-framework's warning. One with both a command and a url is refused, as
  under 0.23 it is with no transport at all.
- The host's startup line for an agent overlay entry that agent-framework
  refuses no longer says the framework ignores a transport it doesn't know,
  and now also names entries the framework refuses for other settings, such
  as an `https://` url carrying a user and password. agent-framework's own
  startup line says why it refuses the entry.
- The overlay tools' receipts and the startup lines for an agent overlay
  entry no longer say that an entry agent-framework refuses lacks the
  operator's env, token or grants, since nothing connects in its place. An
  entry with a command beside an `https://` url under `transport: "http"`
  is read as dialling the url, as agent-framework does, so what they say of
  it concerns its url, token and access grant, not the command's env.

- A Web UI observer now gets only what its grant's scopes cover, live as
  well as when it connects. The Web UI's protocol version is now 2, so a
  page left open from before the update asks to be reloaded.
  - **The host's traces** are each sent by what they carry. Tool calls
    and their results need `messages` and `tools`, and a failed or dropped
    call, or one an operator made for the agent, `ops` as well; thinking
    deltas `messages` and `thinking`; a turn's end, which carries token
    counts, `messages` and `health`; a stopped turn, whose reason says
    where it was stopped from, `messages` and `ops`; usage and the serving
    state (`host:` traces) `health`; failures, refusals, the gate's
    decisions, module changes, held speech's delivery and what operators
    did `ops`; the `process:` traces, which carry whole events and modules'
    own payloads, every scope but `debug`; `mcpl:speech-routed`, which
    carries the routed text, `messages` and `ops`; and the prose an agent
    publishes to an MCPL server's channel (`inference:published` and
    `inference:published_complete`), `messages`. A trace type the host
    doesn't classify goes to operators alone.
  - **A new `stream-ended` frame,** `{ type: 'stream-ended', agentName }`,
    goes to a client that holds `messages` in place of a stream-end trace
    it may not have: `inference:failed`, `inference:exhausted` or
    `inference:aborted` without `ops`, and `inference:completed` without
    `health`. For a fleet child's stream it comes inside a `child-event`.
    It says only whose stream ended, and the Web UI ends the streamed turn
    on it as on the trace. A client of the protocol other than the Web UI
    should do the same.
  - **A child's events** go by the same rules. Its lifecycle needs
    `health`, its agent tree every scope but `debug`, and its speech
    `messages`, `thinking` and `tools`. An operator's command output in a
    child, and any kind the host doesn't classify, go to operators alone.
  - **Other live frames:** an incoming message's excerpt and a branch
    change need `messages`, and the serving state `health`. Pins and
    context settings go to operators alone.
  - **The welcome:** without `messages`, it leaves out the session's and
    the branch's names and keeps their ids, since an auto-named session's
    name summarizes the conversation. Without `health`, it leaves out the
    serving state and each agent's model. The agent trees, whose nodes
    say how each run ended, go only to an observer granted every scope
    but `debug`. The Web UI's scope picker lists children from the trees, so
    a grant without them no longer has it; `/healthz?scope=` still
    answers a grant that holds `health`.
  - **The page:** it shows the agent tree only to an operator or an
    observer granted every scope but `debug`, and tells another observer
    so in the tree tab. A tool call whose result has loaded shows failed or
    done by that result, so a page that doesn't get `tool:failed` still
    shows a failed call as failed. A page that signed in as an observer and
    later reconnects as a full client shows the operator's view again.

  An operator's connection is unchanged.

- A TUI host asked to stop by a signal now stops as `/quit` does: it puts the
  terminal back, stops the framework, and exits 0, or 1 if the stop fails. That
  holds for SIGTERM, which the Web UI's own quit sends, for SIGINT and SIGHUP,
  and for its terminal going away. When the lost terminal's error reaches the
  host before its stop ends, `tui-error.log` names that error. Before, the host
  exited 1 within a second, without stopping the framework. While the stop
  runs, a further SIGTERM, SIGINT or SIGHUP joins it rather than ending the
  process.
- `/quit` in a TUI host with the Web UI loaded now ends the process. Before, the
  framework stopped but the web server kept the process running.
- A session switch, from the TUI or the Web UI, that is under way when a TUI
  host stops no longer leaves a framework running: one it makes after the
  stop began is stopped rather than installed, and the Web UI's server,
  which making it opens again, is closed. A switch that hasn't begun making
  one by then makes none. Either way the host still ends; after a stop that
  succeeds, it ends once a making under way has settled.

## 0.11.0 — 2026-10-20

### Breaking

- **Operators:** connectome-host now requires `@animalabs/agent-framework`
  ^0.23.1 (was ^0.22.4), whose 0.23.0 opens a new line with breaking
  changes. The ones a host's operators meet, in brief; agent-framework's
  0.23.0 notes give each in full:
  - **MCPL servers' revision:** the MCPL engine now requires
    `protocolVersion` `2024-11-05` back from `initialize`. A server that
    answers another revision, or none, is refused for good, with no
    reconnect, and raises an `mcpl-down` ops alert. A hand-written server
    that omits the field must add it.
  - **Tool prefixes:** two MCPL servers whose `toolPrefix`es meet, as `foo`
    and `foo--bar` do, are refused at startup, at a runtime connect and at a
    restart. Change one of the two prefixes, such as `foo-bar` for
    `foo--bar`.
  - **A server entry with both `command` and `url`** and no `transport` is
    refused before anything is spawned or dialed, where it was launched as
    stdio and the url ignored. Drop the field you don't use, or set
    `transport`.
  - **`codeExecution`:** the python interpreter that runs model-authored
    scripts no longer inherits the host's environment, only an allowlist
    (`PATH`, `HOME`, the locale, temp directories, CA bundles and proxy
    variables) and `codeExecution.env`, and it starts in its own runtime
    directory, which teardown removes. List a variable a script needs in
    `codeExecution.env`, which a recipe can `${VAR}`-substitute from
    `.env`, and give a file a script keeps an absolute path.
    `codeExecution.inheritEnv: true` restores the whole environment,
    provider keys included.
  - **Workspace mounts with symlinks inside them:** on a mount that doesn't
    set `followSymlinks: true`, a file reached through a symlinked directory
    inside the mount is no longer read, written or synced through the link,
    and a file the host reads from disk behind one, such as an
    instructions file, is refused with a refusal that names the link.
  - **Two agents with one name** in a config are refused before the store
    opens.
  - **Tool definitions change**, `code_execution`'s among them, so a
    resident misses the prompt cache once, from its tool block on, at its
    first request after the upgrade.
  - `refusalHandling.announceHumanTurns` is removed in the framework, which
    never read it. A recipe that still sets it starts as before, with the
    setting ignored.
  - Going back to connectome-host 0.10.x installs agent-framework 0.22.x
    from its lockfile. agent-framework's notes don't say whether 0.22.x
    opens a store 0.23 wrote; back the store up before upgrading.

- **Recipe authors whose recipes set `agent.allowedTools` to a list:** the list now decides which tools the resident is offered, and the subagents it spawns or forks get the same list or a narrower one, plus `subagent--return`. Earlier versions ignored the field with a startup warning, so the resident and its subagents had every tool.
  - Before upgrading, check that the list names every tool the resident and its subagents use, framework tools such as `think` and `prose_help` included, with `utils` and each utility's own name (`module--name`) for the utilities they run. Or remove the field to keep every tool.
  - A value other than `"all"` or an array of tool names now stops the recipe from loading.
  - With Agent Framework 0.22.1, naming `utils` still lets the resident run every registered utility, and a call to a tool the list leaves out still runs. The Framework release from https://github.com/anima-research/agent-framework/pull/220 checks each utility's own name and refuses calls to tools the list leaves out.
  - Unchanged: a recipe without `agent.allowedTools`, or with `"all"`, keeps every tool.

- **Operators with links inside a workspace mount:** a mount doesn't follow links unless the recipe sets its `followSymlinks`, so on such a mount a file that is itself a link, even one to another file in the same mount, is no longer read. The web UI's `/files/` route answers 403 for it. The instructions module injects nothing for such an instructions file, so agents run without their instructions, and an `instructions-unavailable` alert says so. The activity module no longer takes a typing notice's origin hint from such a file. Replace the link with the file it points to, open the file by its own path, or set `followSymlinks: true` on the mount. Unchanged: a file named by its own path is read as before, and so, on agent-framework releases before anima-research/agent-framework#468, is one reached through a linked directory, as long as it lies inside the mount.

- **Operators with links inside a workspace mount:** `identity--request` no longer uploads a link in a mount, even one to another file in the same mount, unless the mount sets `followSymlinks`. 0.10.2 sent the file the link pointed to. Upload the file by its own path, or set `followSymlinks` on the mount. Unchanged: a mount with `followSymlinks` still follows a link that stays inside it, and a file uploaded by its own path is sent as before.

- **Recipe authors and operators:** the host defaults for omitted memory fields changed.
  - An omitted `agent.strategy.foldingStrategy` (autobiographical or frontdesk, adaptive
    resolution on) is now `kv-unified`, with the host's standard `kvUnified` block, not
    `kv-stable`. A resident whose store was built under kv-stable switches solver on its
    first boot after the upgrade (a layout change: one full prompt-cache rewrite). To keep it
    on kv-stable, set `"foldingStrategy": "kv-stable"` before upgrading.
  - An omitted `agent.contextBudgetTokens` is now 300k (was the context manager's 100k).
    The default assumes a 1M-window model: a recipe on a 200k-window model must set its own
    budget, or every reply is rejected for exceeding the window.
  - An omitted `agent.strategy.recentWindowTokens` is now 40% of the budget (120k at the
    300k default), was 30k.
  - An omitted `agent.maxStreamTokens` is now 320k when the budget is omitted too. With an
    explicit budget it stays 150k.
  - Selecting `kv-unified` without a `kvUnified` block now gets the standard block instead of
    failing at load. The block's cache prices are matched to what the provider bills, as
    multiples of base input. Claude: writes 2 on the 1-hour cache, 1.25 on the 5-minute cache
    and on Bedrock; reads 0.1, except 0.05 on Claude Opus 5.5 and 0.025 on Claude Fable 5.1 /
    Mythos 5.1. Claude Sonnet 5.5's reads are billed at 0.05 but take 0.1 here. OpenAI:
    writes 1.25 on the API for the GPT-5.6 and GPT-6 families, else 1, and 1 on Codex; reads
    by model (0.1 on most, 0.05 on GPT-6.1 Sol). With prompt caching
    off (`agent.promptCaching: false`, or a Bedrock model without caching) both are 1. A
    written block must still be complete.
  - The built-in default recipe (no recipe argument and no saved recipe, or `--no-recipe`)
    now has an empty system prompt and takes all of these defaults.
  - Unchanged: recipes that set these fields explicitly, and complete `kvUnified` blocks,
    which pass through as written. The context manager still always receives a complete
    block.
- `agent.strategy.kvUnified.hysteresisCertificate` is now part of the recipe type, and a
  non-boolean value fails at recipe load. It was already passed through.
- The context curve panel, when it can't read the live budget, falls back to the recipe's
  budget or the 300k default, not 200k.

- **Recipe authors:** a workspace mount, or `modules.workspace` itself, that names a key the host doesn't read, or gives a key a value of the wrong kind (`null` included), now stops the recipe loading with an error that names it (#275), as `agent.retry` and `modules.history` already do. Before, such a key was dropped without a word, so a mount written with `readOnly: true` stayed read-write. `modules.workspace` set to anything but `true`, `false` or an object now stops it too, where it used to build the default mounts or, for `null`, crash, and so does a `modules` that isn't an object (`null` and a list included), which built the default mounts. A mount takes `name` and `path` (non-empty strings), `mode` (`"read-write"` or `"read-only"`), `watch` (`"always"`, `"on-agent-action"` or `"never"`), `watchDebounceMs` (whole milliseconds from 0 to 2147483647, the longest delay a timer keeps) and `watchRootPollMs` (whole milliseconds from 1 to 2147483647: a poll of 0 runs as often as one of 1), `ignore` (a list of strings), `followSymlinks` and `autoMaterialize` (`true` or `false`), `maxFileSize` (whole bytes, 1 or more: a cap of 0 refuses every file that isn't empty), `walkCap` (whole entries from 1 to 9007199254740991, as agent-framework takes it) and `wakeOnChange` (`true`, `false`, or a list of `created`, `modified` and `deleted`). The workspace takes `mounts` and `configMount` (`true` or `false`). To migrate, fix what the error names, so `readOnly: true` becomes `mode: "read-only"`, as its error says, or remove it where it was never meant to do anything. A recipe whose mounts use only those keys, with values as listed, loads as before, except that `walkCap`, `followSymlinks`, `watchDebounceMs` and `watchRootPollMs`, which the host used to drop, now take effect where it sets them.
  - **Operators:** a session resumed without a recipe argument checks its saved recipe (`.recipe.json` in the data directory) the same way, and a saved recipe that doesn't pass stops startup with an error naming that file. Fix what the error names (the file, or a variable missing from the environment), start with a recipe file to replace it, or start with `--no-recipe` to clear it, which removes a file or a link there, a link to nothing included. A directory at that path, or a link to one, was never a saved recipe. For one, the error says it's a directory, or a link to one, and gives the fix that works, to move or remove it, adding that the source of a bind mount there has to be a file that exists before the container starts. A recipe file stops with the same line, since it can't be written over a directory, even through a link, and so does `--no-recipe` for a directory itself, which it leaves in place. A saved recipe that can't be read, a link to nothing included, isn't JSON or isn't a JSON object, such as one torn by a crash while it was written, or one from a host older than 0.8.0 that doesn't validate, now stops startup the same way, where it used to start the default recipe in its place without a word.

- **Operators and developers:** install and run connectome-host on Node
  22.12 or later and Bun 1.4.3 or later. `package.json` now declares both
  (`engines.node: ">=22.12.0"`, `engines.bun: ">=1.4.3"`). npm warns at an
  install on an older Node; npm 11 and Bun 1.4.3 don't check the Bun floor
  at install.
  - **Node** runs the install, whose postinstall builds the Web UI with npm
    and Vite, and the release-hold checks. Node 20 reached its end of life
    on April 30, 2026, and Node 22 is the oldest line Node still supports.
    22.12.0 is the floor the stack's packages share, and every locked
    package that states an `engines.node` admits it.
  - **Bun** runs the host. None of Bun's releases went to an older minor
    after a newer one shipped, so the floor is its newest release when it
    was set, 1.4.3, and nothing older is tested in CI or supported.
  - **CI** runs the install, the Web UI build and the tests on Linux at Node
    22.12.0 with Bun 1.4.3, at Node 24 with the newest Bun, and at the newest
    Node with the newest Bun, and the install and build on macOS at the two
    ends. Its build-and-test check names now carry the Node and Bun each
    job asks for.

### Added

- The host warns at start when the Bun running it is below the floor its
  `package.json` declares (`engines.bun`), naming both versions, since below
  that floor it can fail in ways that don't name Bun. It warns and carries
  on, and the TUI shows the same line in its own view.

- An `instructions-unavailable` ops alert whenever a turn of the running session gets no instructions: no workspace, an unknown mount, a missing or unreadable file, a file that is itself a link or that lies outside its mount, or a read that hasn't finished in 1.5 s. It says why, and what to do where the reason alone doesn't. It reaches the TUI, the web UI's alert strip, `failures.log`, the ops webhook and, at the `status` tier, the notices module's status channels. `instructions-unavailable-clear` stands it down once the file loads again, after a session switch too. Each reason is raised once in a session until then, under the name of the agent the host runs. Before, an agent running without its instructions showed only as a log line. One read is in flight at a time in each session: a read that never finishes, such as one waiting on a FIFO at the path, leaves agents without their instructions until it finishes, the session is switched or the host restarts, and no other read starts in that session, where before each turn opened the file again, and each open waited on the FIFO too.

- A forked or spawned stream is told what it runs on before its first inference, and its caller's receipt describes the same launch. `subagent--fork` and `subagent--spawn` resolve one launch description at the call, then create the stream from it.
  - **What the description covers:** lineage and depth, model, provider, system-prompt source, strategy, head and recent windows, message cap, compression model, stream budget, output limit, prose routing (with what the mode does to the stream's plain text) and tool rules.
  - **The caller's values:** each setting is set beside the caller's value at the call. A setting the caller doesn't report is marked as not compared, never assumed equal. A fork's summary sorts every setting into differs, same, and not compared.
  - **Where it appears:** a fork's intention-framed tool result (on the structural and the fallback path) states the description verbatim, after the framing and before the return instruction and the restated intention. A spawn and a parentless fork get it as their own first message (a parentless fork's ends with the return instruction), followed by their task alone in a message of its own. Each message in a stream's context is capped alone at 10,000 tokens, and the cap keeps a message's beginning. So a spawn's orientation and task each have the whole cap, and a structural fork's result leads its message, ahead of the other results its parent's turn returned. The native formatter merges the orientation and task messages into one user turn; the anthropic-xml and openai-responses formatters send them as two consecutive user turns.
  - **Three lists are partial:** the caller's restriction where the tool rules set the stream's beside it, the caller's rules the stream isn't given at the call, and the tools a fork has beyond its parent's are named up to ten and the rest counted. The stream's request defines every tool it can call. Everything else is named in full: what the stream's rules give it, a spawn's or parentless fork's whole surface, the names a spawn's caller listed, and the parent's tools a fork lacks.
  - **What the stream adds at its start:** what actually happened when it was created. That covers which inheritance path ran (cut at the fork call, or the parent's whole compiled context at that moment because the call wasn't in it), its context budget as created, its prose routing when there is no parent stream to inherit it from (no caller, and no configured parent agent registered), and the tools it's shown, as the board stands when the launch composes its context. A fork's tools are compared with what its parent is shown: every tool it lacks is named, and the tools it has beyond its parent's are named up to ten. A spawn's, and a parentless fork's, are listed in full. It also sets the agent settings the stream is created with, which are the framework's defaults, against its parent's or caller's: extended thinking, provider parameters, prompt caching and its TTL, the prefill user message, the same-round think-text policy, refusal handling, and the tool-result and tool-wrapper prose guards. It names each one that differs.
  - **Receipts:** the async receipt says the launch was accepted, and whether it's starting or queued for a slot. A sync result carries the description as `launch`, and a detached return appends it.
  - **The size check:** the prompt-size check before a fork's or spawn's first inference now counts the orientation, since the first request carries it. So a launch whose context sits within the orientation's length of `maxPromptTokens` is refused before it starts, as a prompt over the host's limit, where it used to start.
  - Fork defaults don't change.

- The Web UI's Health tab shows a compression debt that context-manager
  couldn't read in the words of anima-research/context-manager#272's report,
  in the rose it gives a section that couldn't be read, or the alarm's when
  the debt is critical:
  - **A head that says what it means:** compression has stalled, when the
    ledger compression needs can't be read, or the debt can't be checked,
    when the report itself failed, with only the counts the report gave.
  - **The report's message whole,** with its line breaks: what happened,
    what it means for the agent and what to do, a line each.
  - **The host's own next step:** run `/bug`, describing the message in
    your own words, for a fault in the report, or when the store's error
    says its data is damaged, which nothing in context-manager repairs.

  An age past two hours now reads in hours (`oldest 3h`, where it read
  `oldest 180m`). A report from a context-manager before #272 reads as
  before, but for that age.

- A workspace mount passes every key a recipe gives to agent-framework as given, resolving only its path and filling in `mode` (`"read-write"`) and `watch` (`"never"`) where it gives none, as before, so `walkCap`, `followSymlinks`, `watchDebounceMs` and `watchRootPollMs`, which the host had dropped, now reach it (#275). With `followSymlinks` on, the instructions file is still never read through a link that leads outside its mount.

- **`walkCap` on a recipe's workspace mount:** the most entries one walk of
  the mount takes, agent-framework's 5000 unless set, passed to the
  framework as given. A sync that reaches it reports the rest as incomplete,
  and the next sync of the same scope resumes after the last entry it took;
  agent-framework makes that place durable with the store's next sync, so if
  the machine goes down before then, a sync can start again from an earlier
  place. A value that
  isn't a whole number from 1 to 9007199254740991
  (`Number.MAX_SAFE_INTEGER`) stops the recipe loading, with an error naming
  the mount.

### Changed

- **Contributors:** the `typescript` devDependency is now `^7.0.2`, at the root and in `web/`, so typechecking (`tsc --noEmit`) needs TypeScript 7. Its compiler is a native binary, shipped for twenty platforms; on a platform it doesn't cover, such as 32-bit x86, `tsc` has none. Its package has no `tsserver`: its language server runs as `tsc --lsp --stdio` instead. The root `tsconfig.json` now names `"types": ["bun", "node"]`, and `web/`'s names `"types": ["node"]`, since TypeScript 7 no longer includes every `@types` package by default.
- **Installs of the published package:** the postinstall builds the Web UI with `npm --prefix web install`, which installs `web/`'s devDependencies, so `web/node_modules/typescript` is now 7.0.2, with its platform's native binary. An npm install still brings TypeScript 5.9.3 as well, for `bun-ffi-structs`' peer; a Bun install links 7.0.2 to that peer instead, which is harmless, since `bun-ffi-structs` never imports TypeScript.
- **Unchanged:** the host and the Web UI. TypeScript here only typechecks: the host runs its sources under Bun, `web/` bundles with Vite, and the bundle is byte-identical.

- **Anyone who ran the tests, or rebuilt the web UI, from the installed
  package:** the npm package now carries `src`, `recipes`, `scripts`,
  `docs`, `tsconfig.json`, the built web UI and the root docs, and no
  longer the test suite, the web UI's sources, `bun.lock`,
  `CONTRIBUTING.md` or the repository's CI and changelog files. Run the
  tests, or rebuild the web UI, from a checkout. Running the host from
  the npm package, its web UI included, is unchanged.

- An `anthropic-xml` recipe's agent with a system prompt and prompt caching
  now gets its tool definitions in its system block. Membrane's default
  spliced them into the transcript ten messages before its end, a point
  that moves with every message, so the tool block was written to the prompt
  cache again on every turn instead of being read from it (#287). The agent
  now meets its tools at the start of its context, where before it met them
  near the end. Each change of its tool list, as when an MCPL server
  connects or reconnects, writes its whole prompt to the cache once, and so
  does its first request after the upgrade. A recipe whose agent has no
  system prompt, or prompt caching off, keeps its tools where they were. The
  host's subagents take the placement their recipe's agent gets, whatever
  their own prompt or model, and the context panel's exact count builds the
  request the same way.

- **Discord reactions:** connectome-host no longer sets its own
  refusal-only `DISCORD_SUPPRESSED_REACTIONS_BASELINE` on each MCPL child,
  as agent-framework 0.22.1 asks hosts to stop doing, so each stdio child
  gets the framework's derived default. That default also covers the
  awareness emoji (💤) and retained recovery emoji. Suppression is by
  emoji, so members' own reactions with those emoji stop reaching the agent
  too, as reactions with the refusal markers (🛑, 🧠, 💻 and the others)
  already did. discord-mcpl seeds its filters file (`DISCORD_FILTERS_FILE`)
  from the baseline at its first start, so a deployment whose file was
  seeded under the host's old refusal-only baseline keeps that list, since
  the file's `suppressedReactionEmojis` key is discord-mcpl's only authority
  once set. There, members' 💤 reactions keep reaching the agent, and
  discord-mcpl logs at startup that the file lacks entries of the injected
  baseline. Adding those entries to the file gives the default's
  protection. The framework no longer logs, for each child the host starts,
  that its env replaces the protective default. A server's
  own `DISCORD_SUPPRESSED_REACTIONS_BASELINE` with tokens still replaces the
  default, and one without (blank, or commas alone) counts as unset. A
  non-string value counts as its string form, so `false` or `0` replaces the
  default too. For an `inheritEnv` server, a baseline with tokens in the
  host's own environment now replaces the default as well, where the host's
  value used to override it. The host still sets `AGENT_TIMEZONE` on every
  child. A stdio child that takes the default now reads the awareness ledger
  at each spawn, so while the ledger can't be read, its automatic reconnects
  fail and retry, whether or not it's a Discord child.

- **More from agent-framework 0.22.2 that operators may notice:**
  - On a workspace mount of more than 5000 files (links and other entries
    that aren't directories count too), the first syncs and catch-up scans
    after the upgrade catch up on what 0.22.1's walks, which stopped at
    5000, never reached, up to the mount's walk cap in each pass. Each pass pushes one event for each kind of change it
    finds, and where the mount's `wakeOnChange` admits that kind, each
    event is a message to the agent.
  - A coalesced MCPL message with inline images is admitted like any other
    message, where 0.22.1 refused one whose content passed 1 MiB with its
    images.
  - Going back to an earlier connectome-host release, on agent-framework
    0.22.1 (this one requires 0.22.2): if agent-framework logged an
    `[agent-settings]` line saying a setting stays set but unapplied, reset
    it first with the `agent_settings` tool's reset, since 0.22.1 refuses
    to start with it.

- Requires `@animalabs/agent-framework` ^0.22.2 (with `@animalabs/context-manager` 0.14.1).
  On 0.22.1, a kv-unified agent that had saved a budget below its configured one failed to
  start: the boot restore applied it as a paced decrease, which kv-unified refuses, and the
  error escaped `AgentFramework.create()`. 0.22.2 keeps a setting it can't apply at boot set
  but unapplied, and says so on stderr.

- **More from agent-framework 0.22.3 and 0.22.4 that operators and residents
  may notice:**
  - A resident whose context holds a `redacted_thinking` block that
    agent-framework stamped with its token estimate is no longer refused at
    every request until that turn leaves its context (0.22.4). The framework
    stamps a thinking block it stores when the reply's output tokens exceed
    what its visible blocks account for, and the stamp went out with a
    `redacted_thinking` block, which the Messages API refuses.
  - Tool definitions change. The workspace `read` tool's `offset` and
    `limit`, and `grep`'s `contextBefore` and `contextAfter`, take integers,
    the channel and history tools' descriptions are reworded, and a resident
    with MCPL channels configured gains a `drafts` tool (`list`, `read`,
    `resend`, `dismiss`) where its tool rules allow it. So a resident shown
    any of these tools misses the prompt cache once, on its first request
    after the upgrade.
  - Plain speech that routing holds back is kept as a draft its resident
    can read and resend, where only its count was kept.
  - A tool's refusal reaches the model as an error result, such as
    `tune_out`'s, `channel_open`'s on a tuned-out channel and the
    subconscious's refusals, where the model read it as the tool's answer.
  - `skip_reply`'s `wake_in_seconds` takes a number of seconds from 1, as a
    number or as text such as `"90"`, and waits at most 3600. A value it
    can't read that way is refused without ending the turn, and so is any
    value while the recipe sets `modules.wake` to `false`, since nothing can
    then set the timer. Left out or `null`, the call ends the turn without a
    wake.
  - A switch that agent-framework takes as `true`, `false` or `null` (unset)
    stops the boot with the framework's words, naming the switch, when it's
    written as anything else, such as `"false"`. The host's recipe check
    already refuses most such switches. The ones it passes on unchecked are
    an agent's `refusalHandling.autoRewind` and an MCPL server's `reconnect`,
    in `mcpl-servers.json` or a recipe's servers, which 0.22.2 read by their
    truth, so that `"false"` turned them on; and `allowHostCommands` on a
    server only a recipe defines, which 0.22.2 took as granting only when it
    was `true` (`mcpl-servers.json` doesn't carry it). Write `true` or
    `false` without quotes.
  - A stored state that the framework can't read stops the boot, naming it
    and what to do, where it was taken as empty and the next write replaced
    it: the host mode, the queue of deferred context writes, usage totals,
    an agent's persisted runtime settings, tool-result guards, MCPL
    coalescing state and checkpoint trees, and an MCPL feature set's state.
    As before, a record of provider waits that can't be read doesn't stop
    the boot: no provider call is made until it can be read or an operator
    releases the waits.
  - Quiesce writes the queue of deferred context writes first, and is refused
    when the queue can't reach disk. The Web UI shows the refusal in the
    framework's words, which name quiescing with `abandon: true` as a way
    out; the Web UI doesn't offer that.
  - Escape and the Web UI's interrupt also stop a turn at the boundary after
    a round's tools, where the turn went on, and a stop is no longer recorded
    as an inference failure.
  - A file the workspace writes keeps its permission bits.

- Requires `@animalabs/agent-framework` ^0.22.4, which carries 0.22.3's
  changes and one fix of its own. What changes in the host with it:
  - After an interruption, the TTS relay's note to the agent says the posted
    message "could not be trimmed" when the server refuses the edit, where it
    said the message was trimmed to match: 0.22.3 gives a module's `callTool`
    an MCPL server's error result as a failure.
  - The Web UI's agent tree, and a fleet child's agents in the TUI's tree,
    show a turn the framework gave up on (`inference:exhausted`) as failed,
    where they showed it as cancelled: from 0.22.3 a stop or a shutdown ends a
    turn with `inference:aborted` alone, and `inference:exhausted` means the
    turn failed. A turn already stopped stays stopped until its next start,
    so a fleet child the host adopts while the child still runs 0.22.2 shows
    an interrupt's stop as before: 0.22.2's interrupt sends
    `inference:aborted` and then `inference:exhausted`. Until such a child
    restarts on 0.22.3 or later, a subagent it stops shows as failed, since
    0.22.2 ends that stop with `inference:exhausted` alone.
  - An agent overlay entry's `reconnect` written as the text `"false"`, in
    any case and with any spaces around it, is read as false, where its truth
    turned retrying on. Any other value that isn't `true` or `false` is still
    read by its truth, and the startup warnings name each. 0.22.3 refuses any
    value but `true`, `false` or `null`, so the overlay hands it `true` or
    `false`.

- A fork or spawn is now refused when its stream wouldn't read its whole orientation and its whole task in its first context. Each message in a stream's context is capped alone at 10,000 tokens: the cap counts a message's text blocks and string tool results, keeps the message's beginning, and cuts or drops what doesn't fit, while every other block, a tool call among them, passes whole. Before, the launch ran, and the stream read only the part of a long task that fit.
  - **What's checked is the launch's own compile of the stream's context,** which caps and selects the stored messages as its first inference does, not a prediction of the cap:
    - for a spawn or a parentless fork, its orientation and its task, each its own message and whole;
    - for a structural or fallback fork, its result's head (everything through the return instruction), and the whole task in its own fork call. Both the parent's call and the fallback's synthetic one carry it, so a long task alone doesn't refuse a fork that has a call.
    - Before the first request, only the stream's own compression can change that context, and it can reach a fork's call and result only when their result message, with anything added after it before that request, is longer than the stream's 80,000-token recent window.
  - **The refusal names each part that was cut, and what to do:**
    - a long task: shorten or split it, or put the detail in a file and pass the path, giving a spawn a tool that can read it (a fork's own tools must be able to);
    - a spawn's orientation, which names its tools in full: give the spawn a shorter tools list;
    - a fork's orientation: launch it as `subagent--spawn` instead, with a name, a systemPrompt, a short tools list and a task that fits one message and says what it needs to know, since a spawn's task is a message of its own; for a fork that would inherit its parent's context, the refusal adds that a spawn inherits none of it. A fork over the prompt-size limit gets the same way out. A caller whose tool rules don't allow `subagent--spawn` is told to do the work in its own stream instead;
    - a fork whose call, or that call's result, isn't in its first context: the same.
  - **The refusal is never retried, and never read as a rate limit:** it's the launch's outcome, not a provider failure, and it says the launch didn't start, so nothing ran.
  - **Async launches:** an async launch still answers at once with its receipt, which now says it was accepted, and that it's starting or waiting for a slot, rather than that it forked or spawned and is running. Its refusal comes afterwards as the subagent's failure notice, by the path every async failure takes: the notice is added to the primary agent's context, and an inference is requested for the agent that launched it.

- The example recipes in the onboarding and Claude Code ingest guides no longer set `agent.refusalHandling.announceHumanTurns`, and the recipe type marks it deprecated. No agent-framework release has read it, so on any release it changes nothing, and a recipe that still sets it loads and runs as before. The type now lists `retries`, which both guides already set.

- **Contributors, and consumers who typecheck the source with the shipped `tsconfig.json`:** it now sets `isolatedModules`, so `tsc --noEmit` also rejects what can't be transpiled one module at a time, as bun runs the source: a type-only name re-exported without `export type` (TS1205), for one, which bun fails to load. The host's own source meets it.
- **Contributors:** the web app's typecheck no longer checks `src/commands.ts` and the host modules it imports, with Node's types. The `Line` type it took from there moved to `src/output-line.ts`, and `src/commands.ts` still exports it.
- **Unchanged:** what runs.

### Fixed

- The Web UI's alert strip clears a `compression-quarantine` or
  `inference-exhausted` row once its agent leaves the `/healthz` snapshot, as
  a spawned or forked subagent does when it is torn down. Before, the row
  stayed until the page was reloaded, and a quarantine row looks like an
  outage.

- Installed from npm with npm 12 or bun, the host has its web UI: the
  package now carries it built, in `dist/web`, where it used to rely on a
  `postinstall` to build it, which npm 12 and bun don't run for a
  dependency (#276). The `postinstall` stays for checkouts, where `web/` is
  and it builds the web UI. In an install from npm it does nothing, and npm
  12 and bun may report it as blocked; nothing is lost. The host's warning
  and 503 page for a missing web UI now say to rebuild it in a checkout and
  to reinstall an installed package.

- The `notices` module now tells a person who writes to the agent from a
  channel it hasn't opened, such as a mention in a closed channel or a first
  DM, that it can't respond during an outage. Those messages reach the host
  as push events, and the module answered only `channels/incoming`, so such
  a writer was told only when a turn their message started failed (#286).
  A push counts when it's addressed to the agent and tagged
  `chat:from-human`: a bot's mention, or a server's summary of missed
  messages, gets no line. `reply.in`, which matches every channel unless the
  operator narrows it, decides which channels are answered, as for incoming
  traffic. On a Zulip stream the agent hasn't opened, the host can't name
  the topic the person wrote in, so the line lands in whichever topic
  zulip_mcp gives a publish with no routing hints: on its `main` now, the
  topic named `mcpl`.
  The `activity` module takes typing's routing hints, such as a Zulip topic,
  from those messages too, as it takes them from `channels/incoming`.

- The `activity` module now counts a turn as over at `inference:turn_ended`
  (a turn a tool ended) and `inference:aborted` too, as well as at its
  other ends. Before, after such a turn it still counted one as under way,
  so a channel added with `show_in` started showing "typing…" with nothing
  composing. A silent wake, whose prose is suppressed, no longer turns the
  indicator on, as agent-framework's own Discord module doesn't. The module
  also stops listening to the framework's traces when it stops.

- Recipes now validate and forward `agent.allowedTools` (`"all"` or an array of exact tool names), preserving omitted-field defaults and explicit empty lists. Spawned and forked subagents inherit the caller's tool restriction; explicit spawn lists can only narrow it, with `subagent--return` always included. This configures Agent Framework tool visibility; dispatch enforcement remains the framework's responsibility.

- At maximum spawn depth, retain permitted utility names alongside the collapsed `utils` tool, from the utility catalogue (`getAllUtilities()`) of the Framework release from https://github.com/anima-research/agent-framework/pull/220. Explicit lists must name both `utils` and each permitted utility. That release enforces each utility's own name; Framework 0.22.1 has no such catalogue, so there no utility names are retained, and permitting `utils` still permits every utility. This Host correction remains compatible with either Framework release.

- `/bug`'s provider summary and the Web UI's call ledger now read whole `llm-calls.*.jsonl` lines back from a log's end, within 64 MiB: four lines of the writers' 16 MiB bound, and the byte before them. Before, `/bug` read the last 4 MiB of this process's log, and the ledger the last 16 MiB of each of its four newest logs. So one record longer than that left `/bug` with no calls to count, as in a run of failures that keep their requests, and a few long records left the restored ledger without the calls before them. The ledger reads its newest log first, with one budget for all four, so a newest log that fills it leaves the older ones unread. It keeps the newest 200 calls as rows, and still takes every call it reads that read or wrote the cache as its lineage's latest activity.

- The smaller modules' errors now say what was wrong and what the agent
  can do: `activity`, `channel-mode`, `lessons`, `settings`, `notices`,
  `instructions`, `retrieval`, `time`, `tts-relay`, `tui` and `webui`. A
  call to a tool a module doesn't have names the tools it has, from the
  module's own list, or says it has none and where the agent should look
  instead: `agent_settings` for reasoning, the workspace file for
  instructions. Refusals name every wrong argument at once, with the value
  given. A partly applied `channel-mode--set_channel_mode` says what each
  step that worked did, what failed, and how to retry, `debounceMs`
  included; one where no step worked says nothing changed, and one with a
  step that got no answer says it may not have changed. The
  `[host-notice]` marker says the agent couldn't respond only for an
  outage or a failure of the agent's own turns. Another status notice,
  such as a credential expiring, says it was for whoever runs the host and
  needs nothing from the agent, where it used to claim the agent couldn't
  respond; an episode with both gets a marker of each.
- `channel-mode--set_channel_mode` checks `debounceMs` before it changes
  anything, in either mode. Before, a value outside the gate's 100–300000
  ms opened the channel and pinned it open, and only then failed on the
  gate rule; one that wasn't a number, such as `"60000"` or `null`, became
  the default (180000 ms unless the recipe sets another) without a word.
  Both are now refused, naming the value, and in mentions mode, which
  ignored it, a `debounceMs` that's given is checked too. A recipe's
  `defaultDebounceMs` above zero but outside those bounds, which made
  every call that left `debounceMs` out fail, is now clamped to the nearer
  bound; one at or below zero, or not a number, gives 180000 as before.
  Either way, a `[gate]` line in the host's log says so.
- `lessons--create` and `lessons--update` check every field they're given
  before changing anything: content must be text that isn't blank, tags
  and evidence lists of text, and confidence a number from 0 to 1. `null`
  counts as given and is refused; on update, leaving a field out keeps it.
  `lessons--create` needs content and tags, and `lessons--deprecate` needs
  a `reason` that isn't blank. Each refusal names every problem. Before, a
  lesson was stored as given: one stored without tags (or content) made
  every later `lessons--query` by tags (or text) fail, a confidence of 85
  was kept as 8500%, and on update a `null` confidence became 0 and a
  `null` evidence threw after the content had changed.
- `agent_settings`' `reasoning_budget_tokens` must be a number. Before,
  `null`, `true` or `"60000"` was turned into one, and `null` or `true`
  then set the budget to the 1024 minimum without a word.

- A headless host now exits once `headless.log` holds what was written to
  it, waiting at most 2 seconds, after which it says on its stderr that the
  log's last lines may be missing. A graceful shutdown used to exit 50 ms
  after ending the log, and a fatal error after the log opened exited at
  once, so on a busy host a failed stop's line, or the server's error when
  the socket's path was taken, could miss the file. A line written once the
  shutdown has ended the log, such as a client disconnecting, goes to the
  host's stderr; it used to make the log's stream fail, which could end the
  host before the log's last lines landed.

- The health snapshot (`/healthz` and the `health` panel op) reads each agent
  on its own in its per-agent sections: `compressionQuarantine`,
  `compressionDebt`, `contextComposition` and `runtimeSettings`. Before, one
  agent whose read threw dropped the whole section for every agent. That
  happened to `contextComposition` and `runtimeSettings` while an agent's
  context manager wasn't initialized for the current branch: while it
  re-initializes on a branch switch, and, with an autobiographical strategy,
  after a store surgery moves the branch under it, until it re-initializes.
  Now that agent is left out of the section, and the snapshot's new
  `readFailures` names it, by section, with what the error said, cut to 300
  characters. The Web UI's health panel shows those failures, so a failed
  compression-debt read no longer reads as "not reported by this stack".

- The `identity` utilities' errors say whether anything was sent and what to do next, naming the utilities the way the agent runs them (`identity--accept_invite`, through `utils`).
  - `request` with `fromFile` says why a file disk has couldn't be read and what to do: a directory, a link the mount doesn't follow, a link to a file outside the workspace, a file that changed while it was read, or a refusal that is the host's to fix. The upload receipt's new `from` says which copy went: disk's, or the workspace's where disk has no file at the path. Every successful upload carries the receipt, including one whose response was saved with `saveAs` or was binary, and a failure after the workspace's copy went out names that copy. A file over the upload limit is told the limit is fixed, so to send a smaller one. A `contentType` that can't be sent as a header is refused before the file is read. An extension such as `.constructor` gets `application/octet-stream`, as any extension the host doesn't know does, where before the upload went out with an object's text as its type.
  - `request` with `saveAs` is refused before anything is sent when the workspace's write would refuse its path: there's no workspace, no mount has the path, it names a mount but no file, it has an empty part right after the mount's name or a `.` or `..` part, it leads out of its mount, or the mount is read-only. Every path the workspace's write accepts still goes out. Before, the request went out and only then failed to save, so a write's answer was lost.
  - A response that `saveAs` stored in the workspace, with only its copy on disk failed, counts as saved, as agent-framework's `save_recent_image` counts such a file, and the receipt's new `saved.diskCopyError` gives the reason. Before, the agent read that the response couldn't be saved, and could send a write again for it.
  - A write's binary response that isn't saved no longer advises repeating the request with `saveAs`, which would send the write again. It says to pass `saveAs` with the write itself. With a workspace, a GET's note is unchanged; on a host with no workspace, neither note advises `saveAs`.
  - A `request` that got no reply says its outcome is unknown, and to check a write before sending it again. One the service answered, whose response couldn't be read or saved, gives the status it was answered with and says that what the request changed stays changed. Before, a request that got no reply and one whose response couldn't be read both read "<service> request failed".
  - When the identity service doesn't give access, the message goes by its status: a 429, a 5xx or a 200 whose reply can't be read says to try again shortly, and any other refusal points to `identity--status` and the operator. The agent reads these through `request`. The operator reads a sentence of their own in the MCPL dial's log, which a failed access repeats on every reconnect. When the identity key can't be loaded or can't sign, the log names its file and the error, and the agent's message names neither. A key file holding a key of another type than ed25519 is refused where it loads, by `status` too, and left as it is.
  - Calls to the identity service's `/token` and `/enroll` give up after 15 seconds, as its `/services` lookup already did after 5. Before, the host set no limit of its own on them, so a call to one that never answered had no end: the MCPL dial that asked for access waited on it, as a registration did. One that times out before the service answers reads as unreachable for access, and as no reply for a registration.
  - `accept_invite` says what became of a registration. A 429 registered nothing, so it says to try again shortly. With no reply, a 5xx or a 400, whether the service registered the host is unknown, since each can come after the service registered it: the message says how to find out without trying another name, or, for a 400 about the name, to try another. A refusal gives the service's reason and allows for an earlier call that may have registered the host, in the operator's log too. A registration the service answered 200 for, but this host couldn't record (its record couldn't be saved, or no id could be read from the reply), is held until the host restarts, a session switch included, so `status` and access work until then, and the operator is asked to record it before then. A record they write while the host runs is read from then on, and the hold is dropped. Wherever the operator is asked to record a registration by hand, the log says where the record goes and what to write in it. Where this host has no id, that leaves `sub` out and says to add it, so a copy made as written reads as holding no registration. Each registration the host records is logged too, so a later call that registers settles the log. A reply whose body isn't a JSON object reads as naming no id and no reason. A second registration while one is under way is refused, from any session, and told that the first call's answer goes to that call, which may be in an earlier session, and what `status` shows once it ends.
  - A registration record that can't be read now says that whether the host is registered is unknown, and to ask the operator, whose log has the reason. Before, one that couldn't be read or wasn't JSON read as never registered, and its remedy, registering, would be refused. With no record, `status` and access say no registration is recorded on this host, which is what the host knows.
  - A key file missing beside a registration this host records or holds is no longer replaced with a new key, which the service would refuse on every access. The log says to restore the key file, or, to rotate the key on purpose, to remove the record as well (for a registration held in memory, to restart the host) and register again with an invitation code, under a name the old registration doesn't hold.

- A lesson stored without usable content, tags or evidence, as earlier
  versions could store one and a hand edit of the shared lessons file can,
  no longer makes `lessons--query`, `lessons--list` or `/export` fail.
  Every reader, retrieval included, reads a missing field as empty, reads
  a list whose entries aren't all text by the entries that are, and reads
  evidence stored as one value as a list of that one. The stored record is
  left as it is until the lesson is updated, and an update that adds
  evidence keeps every value already stored. `lessons--list` and
  `lessons--query` mark each lesson stored without usable content or tags
  with what's wrong and how to fix it, the host's log names each one in
  one line when lessons load, and retrieval no longer injects a lesson
  with no content. An entry in the shared lessons file that isn't an
  object, or a shared file that holds just `null`, no longer stops lessons
  from loading.
- A lesson stored with a confidence outside 0 to 1, such as 85 meant as
  85%, or with one that isn't a number, is ranked and filtered as the
  nearer end of that range: 85 ranks as 1, the top of the range, beside
  any lesson stored at 1, and one that isn't a number as 0. Text that
  holds a number, such as "0.9", reads as that number. A number in the
  shared file too large for JSON to hold, such as `1e999`, reads as one
  that isn't a number, where it stopped lessons from loading.
  `lessons--list` and `lessons--query` show the confidence as stored and
  say how to fix it, the host's log names it when lessons load, and
  `lessons--boost` and `lessons--demote` leave such a lesson as it is,
  saying to give it a confidence from 0 to 1 first. The TUI's `/lessons`,
  the web viewer's lessons list, headless mode, retrieval and `/export`'s
  markdown show the confidence a lesson is ranked by, the markdown with
  each lesson's mark, and `/export`'s JSON holds the lessons as stored.
- `lessons--update`, `lessons--deprecate`, `lessons--boost` and
  `lessons--demote` refuse an id that's missing, empty or not text, saying
  so, before looking a lesson up. A call with no id used to edit the first
  lesson stored without one, and one with a number reached a lesson stored
  with that number though each tool's id is text. A lesson stored without
  an id, with an empty one or with one that isn't text is marked and
  logged as one no call can name.

- A host no longer writes over a shared lessons file it can't read as a
  lessons file: one that doesn't parse, isn't UTF-8 text, can't be read,
  or isn't an object holding a `lessons` list. It keeps its lessons in its
  own state, names the problem once in its log, says so when the file
  reads as a lessons file again, and writes it again from then on, merging
  in what it holds. Before, such a file was taken for absent, and the next
  save replaced it with the host's own lessons, except one that isn't
  UTF-8 text but still parsed, which was read with its bad bytes replaced
  by U+FFFD and written back that way. A file that starts with a
  byte-order mark now reads, and is written back without it.
- Each call that changes a lesson reads the shared lessons file and merges
  it in first, so the change is made to the newest copy, and stamps the
  change past that copy, so it outranks it whatever the hosts' clocks say:
  a lesson another host added since this one started, or a change another
  host made to the same lesson, is kept rather than written over. Of two
  copies of a lesson, the file's replaces the host's unless the host's is
  newer, so a hand edit that left `updated` as it was is kept. An
  `updated` past `Number.MAX_SAFE_INTEGER`, which no clock gives, counts
  as none.
- A write replaces the shared file whole, through a temporary file beside
  it, synced to disk, given the file's permissions and renamed over it, so
  a write that fails leaves the file as it was, a machine that goes down
  leaves it whole, with the old text or the new, and a link to the file
  stays a link. A file that isn't there yet is made the same way, so a
  first write that fails leaves no file. The file is a new one, owned as
  any new file the writing host makes there, and an access control list or
  other extended attribute set on it isn't kept. It's written in place, as
  before, through a link to a file not made yet, for a file the host can't
  write, which is refused as before, for a file with a second name (a hard
  link), and where, for a file that's there, its directory can't be
  written in or the file is mounted on its own, also in a directory on a
  read-only mount; for the last two, the log says so once, before the
  write. A write keeps the file's other keys and each entry where it
  stood. A failed write is named once in the log and tried again at the
  next change, unless it left the file broken, which the log then says,
  and a write that makes the file because it wasn't there says so. A host
  that stops between making its temporary file and the rename leaves that
  file, `lessons-<random>.tmp`, beside the shared one.
- Hosts stop loading entries without a named id, and keep them in the
  file. A named id is text, not empty, that the file holds once at most
  and the host once at most. An entry without one, or one that isn't an
  object, is written back as `JSON.parse` reads it, and a log line counts
  them at start, and again at a change's read when they've changed. A
  lesson of the host's own whose id another lesson also holds isn't
  written, and the log names it once. Before, the start's merge could
  overwrite or drop a lesson without a usable or unique id. While the file
  holds an id of the host's lessons twice, a change to that lesson is
  refused, since the host can't tell which entry its copy came from. The
  refusal, and the log line for that lesson, say which entry to give a new
  id: the one with the earlier `updated`, or either on a tie, and of three
  or more, all but one with the latest. Done that way, every host keeps
  every lesson unless it holds a change to the lesson that the file lacks.
  A host that read the file while it held the id twice also takes the
  file's copy once the two are resolved, however that was done. A new
  lesson's id is one the host doesn't hold, nor the file when the call
  could read it.
- Every host that shares the file needs this change to keep what the
  others write: a host on an earlier version still writes its own lessons
  over the whole file. Two hosts that write at nearly the same moment can
  still lose one's change, between one host's read and the other's write,
  until the host that lost it next changes a lesson, unless the other
  changed the same lesson with the same or a later stamp. A lesson removed
  from the file by hand comes back while a host holds it: deprecate a
  lesson to retire it. Where the file is written in place, a crash or a
  failed write in the middle of it, or two hosts writing it at nearly the
  same moment, can leave the file broken: every host then names it and
  leaves it alone. Repair it by hand, or move it aside, keeping any lesson
  only it holds, for the hosts to write it again from their own lessons.

- The `mcpl-admin` tools' errors say whether anything changed and what to do
  next, and every result, receipts and `mcpl_list` lines included, names the
  tools the way the agent calls them (`mcpl-admin--mcpl_deploy`), so a
  remedy can be followed as written. The tool descriptions are unchanged but
  for one sentence in `mcpl_deploy`'s: a deploy replaces the server's entry
  whole, so each of its fields goes in every time.
  - A call that fails says whether it changed anything: nothing, or that it
    stopped partway, from the call's own record of its changes.
  - An agent overlay that can't be read stops only the calls that need it.
    Before, it stopped `mcpl_list`, a session-only `mcpl_unload` and every
    other call but a restart. A deploy and an unload that would record
    itself are refused, and the unload's refusal points a loaded server to
    `persist: false`. `mcpl_list` lists the servers, with the sources the
    overlay decides as unknown, and an unload for this session of a server
    that's loaded, or the operator's, goes on. A restart goes on too, and
    its note says that a deploy, and an unload that persists, are refused
    meanwhile. Each tool says it in one wording, an unload that can't read
    the file when it reads it again after the disconnect included: why the
    file can't be read, that the next host start will stop on it, and the
    repair. For a file that isn't valid JSON or holds `null`, the start
    stops until it's fixed, and the repair is to fix it (or have the
    operator fix it), with why not to move it aside. For one that can't be
    opened or read, such as a directory in its place, the start stops while
    it can't be read, and the repair goes by whose failure it is: too many
    files open (`EMFILE`, `ENFILE`) is the host's own and can pass, so the
    call is made again shortly, then the operator asked; any other code is
    the file's, for the operator to fix. The listing's line for an
    operator's `mcpl-servers.json` it can't read gives the same repair, and
    says once that what the list says a start loads holds once a start gets
    past that file, if the file still defines what it did at this host's
    start. Before, a deploy passed the file-system error on with no step.
    The boot, which stops on such a file, keeps its operator message.
  - `mcpl_deploy` names every problem with its arguments in one refusal,
    where it named only the first, so an agent fixes them in one call: an
    argument the tool doesn't take, the id, the command or url, an `access`
    grant the host can't serve, each malformed field, a url that isn't
    `ws://` or `wss://`, and a tool prefix a module or another server holds.
    A credential it would send over `ws://` to another machine is refused
    after that, once the url is known to be valid.
  - `mcpl_deploy`, `mcpl_restart` and `mcpl_unload` now refuse an argument
    they don't take, naming it beside the arguments they take. An agent
    that copies a url entry from its overlay sends `transport`, which
    `mcpl_deploy` writes into each url entry it saves but sets itself.
    `mcpl_unload` also refuses a `persist` given as anything but true or
    false (`null` leaves the default in a tool call, as an unspecified
    field does in a deploy; through `utils`, agent-framework refuses a
    `null` for a true-or-false field before the module sees it). Before,
    such an argument was dropped and the call went on
    without it, and any `persist` but `false` counted as true. So a
    misspelled `disabledTools` left the server with no deny-list, a
    `command` given to a restart left the server running its old one while
    the reply said it had restarted, and a misspelled `persist: false`, or
    `persist: "false"`, made an unload meant for this session persist, with
    nothing said. A restart given one of `mcpl_deploy`'s arguments is
    pointed to a deploy.
  - A url that isn't `ws://` or `wss://`, and a tool prefix that a module,
    a server loaded now, or a server the next host start configures holds,
    are refused before anything is saved. Before, such a url was saved,
    and with reconnect, a url's default, retried in the background while
    the reply said it kept retrying; such a prefix was saved, the connect
    failed, and the next host start stopped on it. An env value JSON can't
    write (`Infinity`, `NaN`), which would have been saved as `null`, is
    refused too.
  - A deploy whose overlay can't be saved names the file, which an error
    from the write itself doesn't, and says no server was connected or
    restarted, and, when the save failed before writing anything, that
    nothing was deployed, with the repair by whose failure it is, as for a
    read. For a save that may have stopped partway (a full disk, say, or any
    other system error that doesn't come before the write), it says what the
    file holds isn't known (its old content, the new content whole, or the
    new content cut short), that `mcpl_list` shows the entries it holds or
    why it can't be read, and that the next host start stops on a file that
    isn't valid JSON. Before, the raw file-system error came through. An
    unload whose record fails that way says the same.
  - A failed connect or restart says the state agent-framework left the
    server in, read rather than guessed: still running its previous
    configuration, no longer loaded (so `mcpl_restart` can't reach it), or
    loaded but down. A restart that leaves the id unloaded gives the step
    that a restart of an unloaded id gives, by what defines it; a deploy
    that does says its entry is saved and loads at the next host start. A
    server of the agent's own that a restart leaves down is pointed to a
    deploy for a wrong command, args or url, with each of its fields, since
    a deploy replaces the entry whole, and to a restart only once the server
    itself is fixed, since a restart reconnects with the configuration of
    its last connect, whether that connect succeeded or not. One the
    operator defines is pointed to the operator for a wrong command, args or
    url, since its args and env aren't shown to the agent and a deploy would
    replace their definition whole; and, with the overlay unreadable, the
    deploy waits until the file can be read. For a server the operator also
    defines, which definition it runs isn't known while the overlay can't be
    read, so the step for each is given, and `mcpl_list` shows which once
    the file can be read; that's so too for one such a restart left
    unloaded. One that a deploy's failed connect or restart leaves down is
    pointed to a deploy again, which applies the saved entry whichever
    configuration the framework holds.
  - `mcpl_restart` of an id that isn't loaded is refused before
    agent-framework is asked, naming the loaded servers and the next step by
    what defines the id: the agent's overlay, the operator, or nothing. It
    replaces agent-framework's "MCPL server … is not configured".
    `mcpl_unload` of an unknown id names the loaded servers too.
  - The advice for a tombstoned server the operator defines routes the
    tombstone's removal to the operator for an agent that can't edit the
    file, and says it takes effect at the next host start.
  - After the module stops, each tool says the tools have stopped, without
    advice to retry.
  - A tool name the module doesn't have is answered with the tools it does
    have, or with its utilities on the `utilities` surface.
  - `mcpl_list` with nothing loaded and nothing in the overlay says no
    server is loaded, where it said none was configured.
- A `mcpl-servers.json` that isn't valid JSON is named by its path in a
  `SyntaxError` that never quotes it, at the boot as well as in `/mcp`, the
  web UI's MCPL edits and `mcpl_list`; one whose root is `null` is named in
  a `TypeError`. Before, JSON.parse's own message came through, which names
  no file and can quote the file's text, a token in an env block included,
  and a `null` root threw a `TypeError` naming nothing. The boot's message
  for such a file changes accordingly. `mcpl_list`, which failed on such a
  file, now lists the servers, with the sources the file decides as
  unknown, and says that the next host start will stop on the file before
  it loads any server, that the file is the operator's to fix, and that
  only the listing reads it.
- An overlay entry that names no command and no url is logged at the boot
  as "it names no command to run and no url to dial", in place of "it names
  nothing to run or dial".

- The web UI's `/files/<mount>/<path>` route, the instructions module and the activity module's origin hint read workspace files through agent-framework's `readFileFromDisk`. It refuses a file that is itself a link unless its mount follows links, and reads a file only if its canonical path lies inside the mount, which it checks after opening the file. Before, the route and the origin hint resolved the path by its text and read it with Node's file calls, which follow any link: a link inside a mount let the files route serve a file from outside the mount to whoever could open it, and let the activity module read the first 2 KiB of such a file for a routing hint. The instructions module checked containment itself, by realpath, before it opened the file. The files route now answers 403 for a path no mount holds or one leading out of it, a file that is itself a link, or one whose canonical path lies outside the mount, 503 for a mount the read refuses as unavailable, and 404 for anything else the read can't give, such as a file that changed while it was read, which before was served as it was read. An answer for a read that was refused gives the read's reason as its body. The activity module skips such a file, and the instructions module injects nothing for it.

- `observers--grant` refuses an `expires` that isn't text, such as a
  number, where it dropped it and saved a grant with no end. It also
  refuses one that has already passed, where it saved a grant the web
  viewer never admits and answered that it would be live within about 3 s;
  given for a key that held a grant, that call ended the grant. And it
  takes an `expires` only as a date in the ISO form, `YYYY-MM-DD` or
  `YYYY-MM-DDTHH:MM:SSZ`, where an offset such as `+02:00` can stand for
  `Z`, and stores it as ECMAScript's own form writes it, with `T` before
  the time and an offset's colon, or a time without a zone as the instant
  this host reads it as, in UTC, so the web viewer reads it as the grant
  checked it. Text in another form was read by a lenient parser, so
  `"3600"` and `"3600."` saved a grant until the year 3600, and
  `"05/06/2026"` one until May 6. What it took before and refuses now: a
  date written another way, such as `"Oct 18 2026"`, `"10/18/2026"` or
  `"2027.01.01"`; a year alone, such as `"2027"`; and a day the month
  doesn't have, such as `"2026-02-30"`, which was read as March 2. A date
  alone means its start, 00:00 UTC. A time without a zone is still taken,
  and read in the host's time zone, as before, then stored as that
  instant, so `Z` or an offset makes it exact. The answer to a grant with
  a date alone or a time without a zone names the instant this host reads
  it as. The grants file is read as before, so an operator's `"2027"`
  written there still reads as the start of 2027. The refusal for a passed
  expiry says that `observers--revoke` ends the key's grants, if it has
  any and none is protected. Absent, `null` or empty still means no end.
- Grants saved before this fix with a dropped `expires` hold `"expires":
  null` in the grants file, the same as a grant meant to have no end, so
  the file can't tell them apart. Whoever runs a host can check each grant
  in the file whose `expires` is `null` or absent, and revoke any that was
  meant to end. In the agent's history, an `observers--grant` call whose
  `expires` wasn't text marks such a grant.
- `observers--grant` and `observers--revoke` name every wrong input at
  once, each with what to give. A revoke given a key or label that isn't
  text, and nothing usable beside it, names the value. A revoke that
  matches nothing names the key or label it was given, and one by a label
  two grants share is refused with each of their keys. A protected grant's
  refusal says it's part of the host's baseline, which only whoever runs
  the host can change or remove, where it told the agent to edit a file it
  can't reach. A write of the grants file that fails says nothing changed
  and the file is as it was, and, when the host has too many files open,
  that it can pass and to grant or revoke again shortly. A read of the
  grants file that fails that way gets the same answer from grant, revoke
  and get, where they asked whoever runs the host to repair a file nothing
  is wrong with. A tool the observers module doesn't have is answered with
  the ones it has, and so is a name the idle-limit module doesn't have,
  with its pointer to `agent_settings`.
- In `agent_settings`, `channel_idle_limits` names every bad entry at
  once, an empty channel id among them, and says the field wasn't changed
  and none of its entries were applied. It says that other settings given
  in the same call may not all have been applied, and that
  `agent_settings` with action `"get"` shows each as it stands.

- Removing `observers.json` now takes every grant in it away within about 6
  s, once two of the web viewer's checks in a row find it gone, and the
  viewer's log says so, with why the file can't be read when it's there but
  unreadable. A file back by the second check, as after an editor's save
  that removes it before writing it, changes nothing. Before, a running
  viewer went on admitting a hello from every grant it had held until it
  restarted, while the `observers` tools already read a missing file as no
  grants. With no grants left, the static app shell needs the password
  again, as on a host that never had the file, and the sessions and open
  connections the file's grants gave end with them. A file put back is read
  again at the next check, and so is one replaced by a file with the same
  mtime, or made unreadable in place, which the viewer used to take for
  unchanged.

- Revoking an observer's grant, its expiry, or removing the grants file
  now ends the sessions and open connections the grant gave: within about
  3 s of a revoke or an expiry, and within about 6 s of the file's
  removal. `observers--revoke` says so. Before, it ended only new ones: a
  session cookie minted at the observer's hello kept the grant's HTTP
  routes for up to 12 hours, and an open WebSocket kept its scopes until
  it closed. A session ends at the check that finds its grant gone,
  whether or not it's used meanwhile. A connection whose grant is gone or
  expired is closed as final, so the web viewer shows the observer as
  denied rather than reconnecting. A grant narrowed in place narrows its
  sessions for good, ending one it leaves with none of its scopes, and
  closes its connections, which connect again with the new scopes. A grant
  given again, or widened, after a check has seen it gone or narrowed
  takes a new hello. An entry the viewer can't use counts as no grant. A
  read of the grants file that fails, as a passing EIO or EMFILE can, now
  counts as a check that didn't find the file, so it takes the grants away
  only if the next check fails too. When it does, the viewer can't tell
  who is granted, so it ends every observer's sessions and connections,
  and viewers stay off until someone reloads them, even once the file
  reads again. A grants file that parses but holds no grant the viewer can
  use, such as one whose `observers` isn't a list, ends every observer's
  sessions and connections at the check that reads it.

- The web viewer reads `observers.json` grant by grant. It admits exactly
  the grants it can use, and its log names each one it can't, by position
  and label: a grant with an unknown scope or no scopes, a key that isn't an
  `ed25519:` key of 32 bytes, an expiry that isn't a date, or a key an
  earlier grant already has. Before, one bad grant made a running viewer
  keep every grant it last read, including grants the same edit had removed,
  and a viewer that started on such a file admitted none. Only a file that
  isn't valid JSON, which may be a save read halfway, still keeps the
  previous grants until it parses; a viewer that starts on one admits none
  until then. A file that's there but can't be read or checked, or isn't a
  grants file, admits none. The viewer reads a file that wasn't valid JSON,
  or couldn't be read, again at each check, and names the problem once.
- A key is the same key in either base64 alphabet, padded or not. Before,
  two spellings of one key counted as two grants, so revoking one left a
  client that presents the other admitted.
- The `observers` tools no longer write over a grants file they can't read.
  Before, when `observers.json` wasn't valid JSON or held a grant the host
  couldn't validate, `observers--grant` replaced the whole file with the one
  new grant, dropping every grant in it, protected operator-baseline grants
  included; `observers--get` listed no observers, and `observers--revoke`
  answered "no matching grant". Now a file the tools can't read as grants is
  left alone, and all three say what's wrong with it. In a file they can
  read, `grant` and `revoke` change only the entries they match and keep
  every other entry and field as found, and `get` lists the usable grants
  and names each one that isn't used. A grant or a revoke acts on every
  entry for its key, a revoke by label included, so no other entry for the
  key is left to be used in place of the one revoked. `observers--grant`
  refuses a key that doesn't decode to 32 bytes, and writes keys in one
  spelling. A number too large for JSON, such as an expiry of 1e309, is
  written back as text rather than as `null`, so a grant the viewer can't
  use doesn't come back with no expiry. A missing file still means no grants
  yet. A link at that path stays a link: one whose file is gone is refused,
  and a write through a live link writes the file it points to, where the
  tools used to replace the link with a new file.
- A grant whose `expires` the web viewer can't read as a date is now a bad
  grant. Before, the viewer never expired it. **Operators:** a hand-edited
  grant with such an expiry now stops being used, and the file's other
  grants still are; the viewer's log names it. To repair it, give `expires`
  an ISO date, such as `2026-12-31T00:00:00Z`, or remove it. An expiry
  that's absent, `null`, `""`, `false` or `0` still means no end, as the
  viewer reads it.
- A file the viewer can't check no longer throws from its reload timer.

- Cancelling a subagent, or all of them with Esc, now reaches one still
  waiting for a concurrency slot, which leaves the queue and never starts,
  one still setting up an attempt, which ends there, even if its setup
  would never finish, and one between attempts, in the back-off before a
  retry or in a rate limit's cooldown, which ends there instead of
  retrying. Cancelling a subagent also reaches its children, those still
  waiting for a slot and those an earlier attempt of it spawned, and the
  interrupt's "N subagent(s) stopped" counts each subagent it stopped
  once, a child stopped through its parent included. Before, a cancel
  reached a subagent only mid-attempt: a queued one started anyway once a
  slot freed, and one between attempts went on to retry. A stuck
  subagent's slot reclaimed between attempts now ends it too, where its
  next attempt used to run without a slot.
- A subagent's retry reports its own result, where it used to report one
  that an earlier attempt returned with `return` before it failed.

- The subagent tools check each input against the type their schemas
  declare before anything starts, and a refusal names every wrong or
  missing input with what to give. Absent or `null` means not given, which
  a required input can't be, apart from `return`'s `result`, whose absence
  still means the subagent's last words; and a whole input that isn't an
  object is refused as such. Before, a spawn without `systemPrompt`
  answered that it was running and then failed on a TypeError, one without
  `task` failed on one too, one without `name` ran as `undefined`, a
  `systemPrompt` of `42` ran with no system prompt, `sync` or `hud`'s
  `enabled` given as `"false"` read as true, an async run's `timeoutMs` of
  `null` ended it at once and one of `"300"` set no limit, `tools` given
  as text failed on a TypeError, `maxConcurrent` `null` set the limit to 1
  and `{}` held every spawn, `return` with a `result` that's an object
  reached the parent as `[object Object]`, a spawn given `"go"` as its
  whole input was spawned as `undefined`, and `return` given `"done"`
  dropped it. With no input at all, `peek`, `concurrency` and `return` now
  answer as with no inputs given, where they failed on a TypeError. Some
  calls that did what was meant by coercion are refused too:
  `maxConcurrent` given as text, such as `"3"`; `sync` given as `0`; and a
  `tools` list holding something other than names, which ran. Ranges,
  empty text and inputs a schema doesn't declare are taken as before.
- A spawn's or fork's failure, in the call's answer and in the async
  notice, says whether anything ran, what ended it and what to do: a run
  that didn't start ran nothing; one that stopped returned no result, what
  it did stays done, and calling again starts its task over. One stopped
  by a cancel or a reclaim before its run began says nothing ran. A prompt
  over the module's limit says what to shorten, or for a fork, which
  carries the whole conversation, to spawn instead. No concurrency slot in
  time says how many run against what limit, and to wait or raise the
  limit; while a rate limit holds the limit, it says only to wait, and how
  the limit recovers when it's below the ceiling. The async time limit
  says how to give a run longer.
- A reclaimed subagent's result opens `[Stopped: it showed no activity for
  over 120 s, so the host reclaimed its slot]`, where it read
  `[Terminated: zombie]`. A peek that finds no subagent by that name says
  it may have finished or not have started yet. A tool the module doesn't
  have is answered with the ones it has.

- A spawn or fork whose name a subagent already has, from its spawn until
  its result has come back, is now refused, naming that subagent and
  whether it's running, waiting for a concurrency slot or finishing. Before,
  it was accepted, and the name then pointed at the second run alone, so
  the first could no longer be cancelled by its name. Names are shared
  across the whole tree of subagents: a fork that forks again can't take a
  name another subagent has at any level, and gets the refusal instead.

- A spawned subagent's retry, or a new spawn or fork run under a name an
  earlier run used, no longer fails with "Ephemeral agent name … is already
  registered or has been used in this framework" when it starts in the same
  millisecond as an earlier attempt. The number that ends every agent name
  the subagent module makes is the time in milliseconds, or one past the
  last name's number once that has caught up with the time, so no name the
  module makes repeats while the host runs.

- The `subagent` module no longer retries a subagent because a word in its
  name or a number in its error looks transient. Before, the module's own
  failures went through the same word checks as a provider's, name and
  numbers included: a prompt over the limit for a subagent named `migrate`
  (which holds "rate") counted as a rate limit, so the module halved its
  concurrency, waited 30 s and ran the subagent again; one named
  `idle-watch` was run again; and a time limit whose milliseconds hold
  "500", such as 1500, was retried from the start. The module's own failures
  now end at once. A framework failure is read without the ephemeral agent's
  name, status codes count only as whole numbers, so a watchdog's "15000ms"
  is no HTTP 500, and a rate limit is read from its phrases ("rate limit",
  "rate exceeded", "too many requests") or its status, so "generate",
  "rated" or "too many tokens" in a provider's error no longer counts as
  one, which halved the concurrency and ran the subagent again.
- A sync subagent still running at its `timeoutMs` (by default the module's
  `maxExecutionMs`, 600 s) now moves to the background, as the tools' schema
  says: the call answers that it moved, and the run goes on and delivers its
  result as a message when it ends. Before, without `timeoutMs` the call
  answered "timed out" at 600 s and the result was dropped; with it, the
  call answered that the run had moved to the background, and a moment later
  it was reported timed out while it went on untracked. **Agents:** a sync
  subagent at its mark now answers "moved to background", and its result
  arrives later as a message.
- An async subagent's `timeoutMs` is now a hard limit on its whole run,
  counted from when it holds a concurrency slot, retries and the cooldown
  after a rate limit included, and the run is stopped there. A run whose
  inference hasn't started by then is dropped by the framework, and one
  whose setup outlasts the limit isn't started; both are reported as the
  time limit. Before, each attempt got the full limit, with its back-off
  outside it, so an attempt that failed with a retryable error 50 s into a
  60 s limit was retried with a fresh 60 s, and the run could last 115 s;
  and at the limit the module stopped waiting while the run went on, tools
  included, with nothing tracking it and its result dropped. A tool call
  already running at the limit finishes, and its result is dropped.
- `subagent--concurrency` with a higher `maxConcurrent` now raises the
  effective limit too, so spawns waiting for a slot start at once. While a
  rate limit holds the effective limit down, it recovers toward the new
  ceiling after successes, and the answer says so. Spawns waiting for a slot
  now also start when successes raise the limit or a stuck subagent's slot
  is reclaimed, and a reclaimed slot is no longer released twice, which let
  more subagents run at once than the limit allowed. A stuck spawn is now
  reclaimed even when a finished fork had its name, and the other way round;
  a run whose agent couldn't be created no longer shows as running, and a
  run that fails while it's being registered releases its slot, which before
  stayed held until the host restarted.
- A `timeoutMs` longer than about 24.8 days no longer takes effect at once:
  it's taken as about 24.8 days, the longest a timer waits.

- `identity--request` with `fromFile` sends only what the workspace mount allows. Before, a symbolic link inside a mount let an upload send a file from outside the mount to a configured service, since the disk read checked only the path's text and followed any link. Uploads now read through agent-framework's `readFileFromDisk`, which keeps the mount's `followSymlinks` policy (off unless the mount sets it) and reads a file only if its canonical path lies inside the mount. A link it refuses, a link leading out of the mount, a directory, or a file over the 64 MiB upload limit is refused, with nothing sent. The workspace's stored copy goes only where disk has no file at the path, and the store holds only what the workspace wrote or took in from inside the mount. Operators running 0.10.2 or earlier should upgrade.

- An upload of a FIFO in a mount waits for something to write to it, where 0.10.2 refused it, until a fix agent-framework is preparing for its next release.

- A fleet's autoStart children launch once the parent's framework has started
  its agents, as the fleet module's description says, instead of while the
  framework is still being built. A child is a host with residents of its own,
  so none of them acts before the parent's agents run, and when building the
  parent's framework fails, no child is launched at all. Children still
  running from an earlier parent are adopted at the same point as before. A
  parent's first turn can now find an autoStart child still starting, or not
  yet listed while its recipe loads. The Web UI's welcome as the host starts
  or switches session waits up to a second for the autoStart children's
  launches to load their recipes, so it gives those recipes as before. A
  child whose recipe takes longer, as one fetched from a URL that stalls can,
  is listed by name, and its recipe comes with the first welcome begun after
  it has loaded, as a reconnect or a session switch brings.

- The fleet tools' errors now say what didn't happen and what the agent can
  call next. A refusal says what didn't happen, such as "Nothing was
  launched" or "Nothing was sent", says what a missing or mistyped argument
  was given, and names tools as the agent calls them (`fleet--status`, not
  "fleet status"). A `dataDir` or `subscription` of the wrong type is refused
  the same way, where one threw and a string `subscription` was split into
  its characters. A name no child has is answered with the names of the
  host's children, and a call naming no fleet tool with the fleet tools'
  names. A child that isn't running is described by how it stopped, and one
  the host has no connection to by its state. A failed launch says whether
  the child has exited or may still be running, and what to do next. A
  `dataDir` the host can't create is refused with its path and error code,
  where the file system's own message reached the agent. `fleet--relay` from
  a child with no finished reply says whether its subscription leaves out
  `inference:speech`, which `fleet--restart` keeps, and otherwise what would
  bring a reply. An adoption after a restart that met a process with another
  pid says that another process serves the child's data directory, where it
  blamed a stale socket. The texts a child's record keeps are reworded the
  same way: `exitReason`, which `fleet--status` shows, as do the TUI for a
  child that has stopped and the `/fleet` console once a child's exit has
  been seen, and `autoRestartStopped`, which `fleet--status` shows. A throw
  that no handler words still reaches the agent as its message.

- A fleet child that fails to start now says why. When a launch fails after
  the child was spawned, unless the host is shutting down and leaves the
  child running, the error from `fleet--launch` and `fleet--restart`, and
  the host's log line for a failed autoStart or autoRestart, quote the end
  of what the child wrote to its `startup.log` during that launch: its last
  20 lines, at most 2,000 characters, under a line naming the file, without
  escape sequences or control characters other than tabs and newlines.
  Before, the agent read only the stage that failed, such as that the child
  exited before its socket appeared, while the cause, such as a recipe
  naming an unset environment variable, a missing API key or an extension
  that failed to import, went only to that file. If the child wrote nothing,
  the error says so, and if the spawn reports that no process started, as
  when the child's runtime can't be found, it says that instead, and the
  name's record no longer blocks another launch. A `startup.log` shorter
  than where the launch began is quoted from its end and said to be
  truncated, another file there is said to have replaced it and isn't read,
  and one the host couldn't open or read is named, with why. The record's
  `exitReason`, which `fleet--status`, `/fleet status` and the TUI show,
  stays one line, and the TUI's fleet view shows a notice of several lines
  by its first line, cut as the alerts beside it are.
- A fleet launch refused because `FleetModule` has no `childIndexPath` no
  longer drops the record of the child it would have replaced, such as a
  crashed child or one restored from the persisted state at the host's
  start.
- A FIFO at a fleet child's `startup.log`, such as one a child left in its
  own data directory, no longer stops the host's event loop at that child's
  next launch. The host opens the file without waiting for a FIFO's reader,
  and gives it to the child only if it's a regular file that took the
  launch's header; otherwise the child's console output isn't kept, and the
  host's log says why at the launch, as does the error of a failed launch
  that would otherwise quote it.

- Reconcile matching stale Fleet child PID and socket artifacts after confirmed owned shutdown, including already exited or crashed tracked children. Existing ownership and live/replaced-artifact checks remain unchanged.

- A launch is refused in a data directory that another of the host's children
  is starting or running in, whether it comes from `fleet--launch`,
  `fleet--restart`, an automatic restart or a host's autoStart. It used to
  start a second child there beside the first, though a child takes its socket
  and pid file in its data directory and unlinks any socket it finds there as
  it starts. An automatic restart refused this way says so in
  `autoRestartStopped`. A launch of a name whose record the host isn't
  attached to is refused the same way while that record says starting or ready
  and its pid is in use, as for a child a host restored at its start before
  the child answered on its socket: it used to start a second copy beside that
  child, or, in another `dataDir`, leave it running untracked. A host
  restoring a record with no usable pid, or one from an earlier boot of the
  machine, marks it `crashed`, as it does one whose pid is gone, so a pid that
  a reboot gave to another process doesn't hold the child's name or directory;
  files the child left in its directory still do, as before. Records keep the
  boot id they launched under, where Linux gives one (`bootId`), and an
  adoption gives a record this boot's; a record without one is placed by its
  start time against the machine's uptime, which a clock stepped by more than
  a minute can misplace. Paths are compared as resolved text, so `data/x/` and
  `data/x` count as one directory, but a path through a symlink doesn't. Files
  another child left in a data directory are said to be that child's, where
  the refusal said the host had no record of a child there.

- Fleet preserves Unicode in child events and parent commands when socket reads
  split a UTF-8 character across chunks.

- A fleet launch whose spawn starts no process now fails at once with the
  spawn's own error and its code, and leaves the child's record `crashed`, as
  a launch that fails later does. A runtime that isn't there, or that the host
  may not run, made the launch wait out its socket timeout, 15 s by default,
  and say only that no process started, while the spawn's error went unhandled
  to the host's stderr; a NUL byte in an argument or an env value, or a
  runtime the system can't execute, made the spawn throw, and left the record
  `starting`. The error now says whose the cause is to fix, as the record's
  `autoRestartStopped` does: a runtime that can't be started is for whoever
  runs the host, and calling `fleet--launch` again fails the same way until
  then. `fleet--launch` refuses a `name`, `recipe` or `dataDir` holding a NUL
  byte before anything starts, naming the field, so a value the spawn refuses
  comes from the host's own configuration, such as an env value in its recipe,
  and the error says only whoever runs the host can change it and restart the
  host. The spawn's message is cut before a value it refused, which for an env
  value could be a secret, since the record's `exitReason` is saved and the
  host logs a failed autoStart's error. An error reported for a child that did
  start, such as a kill that failed, is logged.

- A fork with no parent stream (no caller, and no configured parent agent registered) started with an empty context: no task and no framing. It now starts with its intention and its orientation.

- The call ledger prices Claude Haiku 5.5 by prompt length: $0.10/$0.50 per million tokens for a
  request whose prompt, counting its cache reads and cache writes, is up to 100,000 tokens, and
  $0.50/$2.50 over that, with cache reads at 0.1x and writes at 1.25x (5m) and 2x (1h) in both.
  It matched no entry, so its calls showed no cost. After a restart, the Haiku 5.5 calls the
  ledger reads back from the recent call logs are priced too. The pricing version is now
  `anthropic-public-2026-10-19`.

- Headless shutdown now exits with status 1 when framework shutdown rejects, while retaining its diagnostic log and socket/PID cleanup.
- Fleet retains parent-exit child cleanup and its context during pending or failed shutdown, reports child cleanup failures, and still preserves children on intentional detach.
- Accept immediate shutdown after IPC ready, including before the listen callback resumes.
- TUI quit propagates framework shutdown failures after terminal cleanup so the host exits unsuccessfully instead of leaving its exit promise pending.

- Anthropic cache-keepalive sends now appear in `llm-calls` logs and the live/reloaded spend ledger as `keepalive` calls, including ineffective cache writes and errors. Rows preserve terminal vendor usage, split cache-write buckets, and pricing metadata. Existing keepalive callbacks remain composed and isolated; replay payloads are unchanged. Requires a membrane release containing antra-tess/membrane#87. One row represents one logical keepalive send, including any SDK-internal retries, rather than one row per HTTP attempt. A failed send's error is bounded and classified as a complete or stream call's is, as far as the error carries a classification. `/bug` counts these sends among its provider calls and lists a failed one's kind as `keepalive`. The Health call table shows these rows as `keepalive`, in a muted tone of their own.
- A keepalive send's row keeps the request it replayed only with `LLM_CALLS_FULL_PAYLOADS=1`, a failed or refused send's too, where a failed or refused turn's row keeps its own. membrane replays a lineage's latest real request every refresh interval, so keeping it in each such row would write the same request again and again.
- The call ledger measures each call's cache gap within its cache lineage, membrane's key for its model, system and tools, where it used one clock for the whole process. So another lineage's calls or keepalive sends no longer make an expired cache read as a changed prefix, for any of the 256 lineages last active that the ledger remembers. A restart's reload remembers the lineage of every call it reads that read or wrote the cache, not only the rows it keeps. A lineage it doesn't hold, as after a change to the system prompt or the tools, is measured from the last cache activity of any, so a changed prefix still reads as one while that gap is inside the call's TTL, and the cause says the gap is any lineage's: a changed prefix, a new agent's first call, or a lineage last active before what the ledger holds. The request summary of each complete, stream and keepalive row names its lineage, unless the call failed before membrane built its request.
- The credential monitor now hears keepalive sends as it hears turns: a send the provider rejects for its credential raises the auth alert while the resident is idle, rather than at its next turn (membrane keeps poking an idle lineage for a day after its last real request by default), and a send that succeeds settles an auth alert as a successful turn does.
- A refused keepalive send is logged and raises no alert. A turn the provider then refuses is handled as any refused turn is: agent-framework records each one, and alerts from the second in a row. The off-path refusal alert for a refused `complete()` call, such as compression's, now puts the call's kind under `call` in its data, so `failures.log` keeps `refusal-offpath` as the record's kind, and its size is the whole prompt, cache reads and writes included.
- `connectome-doctor`'s inference stage skips keepalive rows, so it reports the last real model call and its time rather than the last poke. It prints an error row's message, where it printed the error object. It splits the log at newlines only, so a row holding U+2028 or U+2029 is no longer lost (the diagnostics dump's read too). It counts the rows it couldn't read since the last turn it could, and says when the last row is incomplete (a last row that parses without its newline counts as a row). Its warning after a triggered ingest now says no turn was recorded after it, rather than that no inference followed, since logging is best-effort. It looks for a turn, a stream call, rather than any call (rows don't say which agent's, so a subagent's stream call counts), and holds back when an unreadable or incomplete row that may be newer than the ingest could be that turn, or the ingest is older than its window.

- Per-call `llm-calls.*.jsonl` records from all three writers (Anthropic, Bedrock and the generic provider wrapper) now stay within 16 MiB of UTF-8 per line, newline included. An oversized or unserializable record drops its raw request first, then its raw response only if the line still doesn't fit, so a call's usage and stop reason usually stay, then its summaries, keeping its type, kind, timing, error and classification, and `truncated` says what was dropped; ordinary records are written unchanged. Previously only the generic wrapper had a guard, which counted UTF-16 units and did not recheck its fallbacks, and an Anthropic or Bedrock record with an unserializable body was lost.

- **A path in another mount's directory nested in the one named,** which agent-framework refuses as `other_mount`, naming the path to use, from its release with anima-research/agent-framework#460. With that release installed, the web UI's `/files/` route answers it `403` with that reason, where it would answer `404`, and an identity upload's refusal gives that reason alone, where it would say a workspace copy wasn't sent in the file's place and send the agent to its operator.

- The call ledger prices Claude Opus 5.5 at $4/$20 per million tokens with cache reads at
  0.05x ($0.20). It had matched the Claude Opus 5 entry and was priced at $5/$25 with 0.1x
  reads.

- **Agent overlays:** an `mcpl-servers.agent.json` entry's
  `allowHostCommands` is left out at boot, as its `inheritEnv`,
  `enabledCapabilities` and `toolLifecycle` already were, so host commands
  are granted only by the operator's own config: an operator who granted
  them through the overlay sets `allowHostCommands` in a server the recipe
  defines itself, with its own command or url and an id
  `mcpl-servers.json` doesn't define, instead. The startup warnings now
  name each of the four that an overlay entry sets, with where the
  operator sets it, and for `enabledCapabilities` how the entry can narrow
  what its server advertises instead: by listing what to deny in its
  `disabledCapabilities`. They also name an overlay entry's `reconnect`
  that isn't true or false, which is read as its truth, apart from the text
  `"false"` in any case and with any spaces around it, which reads as false,
  and handed to agent-framework as `true` or `false`, so its setup-failure
  trace reports `willRetry` as the connection retries. An overlay entry
  that replaces an operator's server is also named for the operator's host
  commands, capabilities and tool lifecycle it lacks, as it was for env and
  the inherited environment.

- The compression-quarantine alert, as an ops alert (and so in the status-channel posts that relay it) and in the Web UI's alert row and Health tab, no longer calls quarantine records chunks. One quarantined span can hold several records. The alert counts records, and once context-manager's quarantine status lists its spans, it counts those, with the records beside them. A list whose length can't fit the records, empty while records are held or longer than them, is set aside, and the records are named. context-manager's own stderr line for the same alarm is context-manager's, and this doesn't change it.

- A session switch goes on when the current session's framework stops but
  reports a failed teardown. From agent-framework 0.23.0, `stop()` rejects
  after its whole teardown when an MCP server's child couldn't be confirmed
  exited, and a switch from the TUI, the Web UI or a piped command ended
  there: the old session's framework was stopped and no new one started, so
  the agent was gone until the host restarted. The rejection, which names
  each such child, is now logged, and the new session starts.

- A peek at a subagent, and a fork's read of its parent's context, now
  compile that context dry. Each compiled it for real, which commits fold
  resolutions and chunk records and queues compression, though nothing sends
  that compile. By context-manager's contract, a dry compile gives the same
  messages and commits nothing, apart from releasing a compression hold past
  its deadline, as any compile does. Its one other difference is that it
  returns a plan over budget where a real compile refuses it. These reads
  compile at context-manager's default budget, so for a context whose plan
  is over it, a peek now shows the plan's message count and last message,
  where it showed none, and a fork now goes ahead from its parent's plan,
  where it failed, if its own launch check, still a real compile, passes.

- The TUI's status line, the Web UI's streaming message, piped mode's wait for a line's answer and the TTS relay's activation now end at every end agent-framework sends for a turn. A turn a tool ended (`skip_reply`, `sleep`, a subagent's `return`) used to leave the TUI's status line showing the turn, the Web UI's message streaming so that the next turn's text joined it, piped mode waiting out its 120-second cap, and the relay's activation open. A turn that was aborted, or whose stream something other than the framework cancelled, now returns the TUI's status line to idle with a line saying how it ended, where the line went on showing the turn, unless its last attempt failed with no retry started since, when that failure's error line stands for it.
- The Web UI's main view follows the agent whose conversation it shows. A sync subagent's text and tool calls no longer appear in that agent's streaming message, and a subagent's completion or failure no longer ends the message in the middle of the agent's turn. Another of the host's own framework agents, such as a subconscious or a conversation fork, whose stream used to join the main view, now has a stream panel of its own on its node in the tree, showing its stream from when the panel opens. The page still re-reads the host's serving state at any agent's end, since a quiesce drains when the last turn ends.
- Stream panels show a line when a turn a tool ended, an abort or a turn the framework gave up on ends a stream, a subagent's included, and skip the content-block and usage bookkeeping that an agent's own traces carry. Each shows at most 2,000 lines, counting lines rather than their length: its newest, and once it lets older lines go, a first line saying how many it no longer shows. The TUI's subagent peek view shows those ends too. A panel for one of the host's own agents shows the tool calls it makes but not their results, since the framework's tool traces don't name an agent. An open panel (stream, usage or branches) closes when the session switches, since it shows the old session's node or branches. A new session's agent or subagent of the same name no longer adds to the old stream's lines.
- Piped mode waits through a failure the framework retries or holds, so a line's turn answers before the next line is sent, where the next line used to go in as the failure printed. A turn held longer than the 120-second cap still lets the next line in, with a line on stderr saying so. A primary turn that is aborted, or that the framework gives up on, prints a line saying so, unless its last attempt failed with no retry started since, when that failure's error line stands for it. After `/session new` or `/session switch`, piped mode follows the new session's turns, where its next line waited out the cap.
- Outage notices take a turn a tool ended as the agent answering again, as they take a completed turn: an outage with no clear of its own (`hard-down`, refusals) closes, and the channels that were told hear that the agent is back. An aborted turn no longer counts as a failed one, so during an outage the channel that woke it isn't told the turn died.
- The TUI's Escape and the Web UI's interrupt abort the turn through the framework: at once while its model call is in flight, and a turn still compiling its context, waiting to try a failed attempt again, or running tools between model calls, as soon as it can be aborted: at its next model call, once its stream has started, as Escape's line and the interrupt's reply say. Escape used to say `(interrupted)` while such a turn went on, and did nothing while the status line read error, including while a failed attempt waited to be tried again. It now acts on an error while the TUI follows the turn as running; an error shown with no turn running stands as before. While a session switch is under way, Escape now does nothing, where it said `(interrupted)` and set the status line to idle. When the status line shows a turn the TUI follows none of, as after a message is sent and before its turn starts, Escape interrupts nothing, and now says so. The status bar offers Escape where it acts. Every surface sees the interrupt as an abort, so the outage notices no longer tell the channel that woke the turn that it died. Escape no longer resets the agent with `cancelStream`, which it did whenever it acted. Both also take the subagents' turns to the framework the same way before they stop the subagents' runs, since stopping a run ends a subagent's turn only while its stream is open: one whose model call was in flight before its first token, or that was compiling, waiting to try again or running tools between model calls, went on.
- Messages that change or are new, for anyone who matches on them:
  - the TUI's Escape: a turn it aborts at once ends with `(turn aborted: interrupted from the TUI)`, followed by `(2 subagents stopped)`, say, when it stopped any; one it can't abort yet gets `(interrupting: the turn stops as soon as it can be aborted)`, with `; 2 subagents stopped` before its closing parenthesis when it stopped any, and `(turn aborted: interrupted from the TUI)` once the abort comes; `(interrupted)`, or `(interrupted — 2 subagents stopped)`, which Escape always said, is gone: when the status line shows a turn running and the TUI follows none, Escape says `(no turn interrupted)`, or `(no turn interrupted — 2 subagents stopped)`;
  - the TUI's status bar shows `Esc:stop` while a failed attempt waits to be tried again, and, since the TUI can't tell them apart, after the framework drops that retry with no trace, until the agent's next turn ends; it no longer shows `Ctrl+B:bg Esc:stop` while a session switch is under way;
  - the Web UI's interrupt reply names the agents whose turns stop only once they can be aborted, as in `interrupted — main stopping as soon as its turn can be aborted` (`their turns` for more than one), after `<N> subagent(s) stopped; ` when it stopped any, and says `no turn interrupted` when it aborted, kept and stopped nothing, where it said `interrupted`;
  - piped mode prints `(no answer after 120 s: going on without it)` on stderr when a turn passes its cap, `(turn aborted: <reason>)` after a primary turn that's aborted, and `(turn ended: <error>)` after one the framework ends with `inference:exhausted`, as the TUI's status line does, unless its last attempt failed with no retry started since, when its `Error:` line stands for the turn;
  - a failed or ended turn's error reads `Unknown error` on every surface when the framework's is missing, empty or not text, where piped mode and the TUI printed `undefined` for a missing one and the stream panels printed nothing.

## 0.10.2 — 2026-10-14

### Fixed

- Depend on released `@animalabs/agent-framework` 0.22.1.
  - **Provider waits:** a provider's stated `retry-after` now holds the
    agent's turns, recorded in the store and kept across restarts. Under
    agent-framework 0.22.0, which 0.10.0 and 0.10.1 lock, a long
    `retry-after` was slept inside the turn, and stopping the host couldn't
    end the sleep. A wait longer than an hour raises a `provider-wait` ops
    alert. If the recorded waits can't be read, no resident's or
    conversation agent's provider call goes out until they read again
    (tried every 30 s), and a `provider-wait` alert for agent `framework`
    says so. agent-framework's `release-provider-wait` host command lifts a
    wait, and lifts that hold one agent at a time, for the life of the
    process. connectome-host has no TUI or Web UI command for it, so it is
    sent by an MCPL server allowed to send host commands. These alerts reach
    `failures.log`, the TUI's alert lines and the ops webhook when one is
    configured. connectome-host's channel notices give `provider-wait` no
    tier by default, so they don't post them.
  - **Subagents:** a subagent is an ephemeral run, which sleeps a provider's
    stated wait of up to ten minutes and now ends at once on a longer one,
    or on one it can't read as a number, its error naming the wait. Under
    agent-framework 0.22.0 it slept a long wait whole. The subagent module
    now fails such a subagent without restarting it, since a restart would
    only call the provider again too soon. Other rate-limit errors are still
    retried.
  - **A misspelled model:** its 404 no longer sheds the agent's newest
    exchanges.
  - **Failure text:** a provider error that echoes the whole request no
    longer lands in the agent's context whole: the `[inference-failed]`
    marker carries an excerpt of at most 600 characters.
  - **Rollback and suppress:** a live rollback, a suppress or a
    message-granular undo answers once the change has landed, and the
    awareness reactions it schedules are delivered in the background.
  - **Discord reactions, unchanged:** agent-framework 0.22.1 also derives a
    reaction suppression default for each stdio MCPL child, covering the
    awareness emoji (💤 unless configured otherwise) and retained recovery
    emoji, and asks hosts that set the old refusal-only default to stop.
    connectome-host still sets its own refusal-only
    `DISCORD_SUPPRESSED_REACTIONS_BASELINE` on each child in this release,
    which replaces that default, so the reactions residents see don't
    change. The framework logs this whenever it adds a stdio server, at
    startup or at runtime: "DISCORD_SUPPRESSED_REACTIONS_BASELINE from its
    env replaces the framework's protective default".
  - **Going back:** agent-framework 0.22.1's notes say going back to 0.22.0
    is safe. 0.22.0 opens a store 0.22.1 wrote and ignores the recorded
    waits, so a long `retry-after` is slept inside the turn again, and a
    wait recorded before going back binds again if you return to 0.22.1
    before it passes. The notes list three cases as not tested: going back
    while the recorded waits can't be read, going back after an operator
    released a wait under 0.22.1, and going back under connectome-host
    rather than a bare framework.

## 0.10.1 — 2026-10-13

### Fixed

- A recipe with `agent.formatter: "anthropic-xml"` runs as a prefill transcript
  again. Since membrane 0.5.87 a formatter built without a tool mode leaves the
  mode to membrane, which picks native whenever the formatter supports it, and
  `AnthropicXmlFormatter` does. On 0.10.0 such an agent's requests became a
  native chat (alternating turns, native tool definitions, no assistant
  prefill, no speaker stop sequences), and so did its compression calls. The
  host now builds the formatter with `toolMode: 'xml'`, as the recipe's
  `anthropic-xml` promises, and the makeup panel's count does the same.

## 0.10.0 — 2026-10-13

### Added

- Recipes can tune `agent.strategy.maxLiveImages`, `imageStripDepthTokens`, and `maxLiveImageBytes` for autobiographical and frontdesk strategies. Values must be non-negative safe integers; zero disables the corresponding limit. Omitted values keep context-manager's defaults.

- `/bug <what happened>` assembles a bug report for connectome-host's public
  issues. It shows the report, saves it under `DATA_DIR`, and gives a link
  that opens GitHub's new-issue form with it filled in. Nothing is sent: the
  reporter reads it in the form and submits it under their own GitHub
  account, so it needs no credentials of the host's.
  - Besides the reporter's own words, the report holds only fields with a
    known shape: versions and commit, runtime and mode, the setup as
    structure (provider, a model id only when every word of it is a public
    model name, built-in modules, budgets, each MCP server by ordinal with
    its kind, transport and state), this process's provider failures as
    classifications, and this run's host errors as known class names and
    code locations in our own packages.
  - No log line, error message, request, response, prompt or recipe text is
    copied, into the report or the saved file, and no name a user chose
    (recipe, servers, custom modules, custom models, other packages), nor
    commands, arguments, URLs, env values or paths outside our own code.
    The error logs and provider errors can quote conversation text, so they
    are read only for these shapes.
  - Only a person runs it: the fleet's command tool refuses `/bug`.
  - A new issue form, `.github/ISSUE_TEMPLATE/bug_report.yml`, labels these
    reports `bug`.
  - `headless.log` now marks where each run begins, as `tui-error.log`
    already did, so a report reads only the current run's errors.

- Recipes can set **`agent.strategy.carrierPolicy: "live-strip"`** (context-manager
  #81, shipped since context-manager 0.8.0, but never reachable from a recipe
  until now). `'live-strip'` omits a summary's signed reasoning carriers
  (`responseContent` thinking blocks) from the agent's own live-compiled
  window only — compression/merge requests still carry them unconditionally,
  where they're measured load-bearing for some providers. Useful when a
  provider's classifier treats a compressor-signed reasoning block replayed
  inside the live window (rather than the request that minted it) as
  reasoning extraction. Default `'full'` is unchanged/behavior-preserving.

- `openai-codex` can run through an inference gate that holds the ChatGPT
  logins (the gate's `/codex` leg): set `CODEX_GATE_TOKEN` and point
  `CODEX_BASE_URL` at the gate. No Codex CLI or login runs on the host, the
  gate chooses the account, and a gate token is never sent without an
  explicit `CODEX_BASE_URL`. The subscription quota meter is off in this
  mode (the gate tracks utilization per login).

- Recipe `agent.strategy.compressionToolProseFallback: { intoTool, fromTools,
  field?, result?, minChars? }` — validated loudly (a malformed value is an
  error, never a silently disabled rung) and passed through to Context
  Manager's tool-prose hoist fallback, which retries a refused L1 compression
  with long `fromTools` arguments (e.g. a diary kept in `skip_reply.reason`)
  moved into calls to a note-taking tool the agent really has
  (agent-framework's `journal`). Requires the context-manager and
  agent-framework versions that carry the rung and the tool.

- **Subscription credential alerts with operator actions.** A host on a
  subscription credential (`ANTHROPIC_AUTH_TOKEN`, the new
  `ANTHROPIC_OAUTH_CREDENTIALS_FILE`, or provider `openai-codex`) now names
  what is wrong with it — `quota-spent`, `quota-unreadable`, `auth-expiring`,
  `auth-expired`, `auth-rejected`, `auth-login-required` — through the
  existing ops-alert pipeline (failures.log, `ops:alert` trace, webhook), so
  the TUI status bar, the WebUI alert strip and fleet parents all see it. Each
  alert carries the actions the host can run for it; the WebUI renders them
  as buttons on the alert row and in a new Health-tab credential section, the
  TUI names the matching `/auth refresh | login | recheck | token <tok>`
  command. Nothing rotates on its own: membrane's 401 retry gets the same
  token unless `ANTHROPIC_OAUTH_AUTO_REFRESH=1`. A credentials file with a
  refresh token (Claude Code's shape, or flat `accessToken`/`refreshToken`/
  `expiresAt`) makes the Anthropic credential host-rotatable and warns 30 min
  before expiry; a bare token offers "paste new token" only. New panel ops
  `credential` / `credential-action` (WS `request-credential` /
  `credential-action`, HTTP `GET /credential`) work fleet-wide over the
  panel IPC. The header quota readout now says `quota: unreadable` instead
  of rendering nothing when a subscription meter has never read. Behind an
  inference gateway the surface narrows to what the host can actually do: a
  Codex host on `CODEX_GATE_TOKEN` gets an observe-only credential source
  (a gate 401 raises `auth-rejected` naming the gate, Re-check only), and an
  Anthropic host on a gate API key gets no credential monitor at all.
- **Activity module: honest typing.** The typing indicator now also stops on
  `inference:failed` / `inference:exhausted`, not only on a completed turn.

- `modules.history` accepts an object form, `{ semantic: { url, token?, namespace?,
  syncIntervalMs?, maxSyncPerTick?, maxSyncBeforeSearch?, includePrivateTools?,
  allowInsecureHttp? } }`, which adds `history--semantic_search`: meaning-based
  search over the agent's raw messages and compression summaries via a shared
  remote embed-service (agent-framework#173). **Requires
  `@animalabs/agent-framework` >= 0.20.0**; startup throws if the installed
  HistoryModule offers no `semantic_search`. `token` goes through the recipe's
  `${ENV}` substitution. The index namespace is always `<prefix>/<session id>`;
  `namespace` sets the prefix (default: the agent name). Validation is loud at
  load: unknown keys at either level, a URL without a host or with
  credentials/query/fragment, plaintext http outside loopback/tailnet without
  `allowInsecureHttp: true`, budgets below 1, and `syncIntervalMs` other than 0
  or >= 5000 all fail the recipe.

- Recipes can set `agent.thinking.effort` before the first Anthropic streaming request, for example `"thinking": { "enabled": false, "effort": "medium" }`. The recipe remains the effort baseline across unrelated settings updates and restarts. Explicit agent effort overrides it until reset, including an explicit `"default"`; legacy saved `"default"` is treated as unset. A model that doesn't accept the effort level, such as Sonnet 4.5, Haiku 4.5 or a Claude 3 model, gets no effort and its default applies, with a line on stderr. Subagents stream through the same provider adapter, so on a model that accepts the effort they run at the recipe's effort too, as they already did at an effort the agent set. Other providers ignore this field; OpenAI recipes use `agent.responses.reasoningEffort`. Compression calls are unaffected.

- Recipes can set membrane `MockAdapter`'s timing and scripted replies under
  `agent.mock`: `completeDelayMs`, `streamChunkDelayMs` (non-negative
  numbers), `streamChunkSize` (positive integer) and `responseQueue` (non-empty
  strings, returned one per provider call before the echo or
  `defaultResponse`). Offline runs can now reproduce delay-sensitive behavior
  such as event coalescing during a slow turn. Unknown keys under
  `agent.mock` join the recipe's unknown-key warning.

- **Outage notices: the host speaks in the agent's channels when the agent
  cannot.** New opt-in `modules.notices`, a sink of the framework's
  `ops:alert` stream. Each alert kind resolves to a tier — `reply` (hard-down,
  spent quota, expired/rejected credential, pending login, provider hold),
  `status` (context refusal, MCPL server down, unreadable quota, expiring
  credential, …) or `silent` (refusals, unknown kinds) — overridable per kind
  with `*` globs (`"auth-*": "reply"`). For `reply` kinds, a person who writes
  to the agent during the outage gets one canned host-attributed "cannot
  respond right now" line per episode in channels matching `reply.in` minus
  `reply.not` (channel-id patterns: `zulip:*`, exact ids — "notify on Zulip,
  never on Discord" is one line), the channel whose message triggered the
  failing turn is told the same, and every channel told gets one "can respond
  again" line on recovery. `statusChannels` get the operator-grade message
  (kind + error text) for `status` and `reply` kinds after `quietMs` (default
  60 s) without a clear. Episodes close on the kind's `-clear`, on the agent's
  next completed inference for framework kinds that have none, or on
  reconnect for `mcpl-down`. A notice whose chat server is itself absent is
  parked and delivered if the server comes back while the outage is on. One
  chronicle marker per episode tells the agent the host spoke for it. The
  recipe validates channel lists, tiers and timings at load.

- Operators can see each tool's effective MCPL class (RFC-008) and where it
  came from: the recipe's `toolClassOverrides`, the host's own table, the
  server's `_meta["mcpl/class"]`, or nowhere (unclassed). The new
  `/tools [agent]` command lists them in the TUI, readline, web UI and
  headless; `GET /debug/tool-classes[?agent=]` (also a `tool-classes` panel
  op, so `?scope=<child>` works) serves them as JSON; the web UI's MCP tab
  shows per-source counts and the per-tool list; and the agent's `mcpl_list`
  groups each server's tools by class and source.

- Recipes and `mcpl-servers.json` can grant an MCPL server MCPL tool-lifecycle
  observation (RFC-007) with a `toolLifecycle` block on its entry
  (`observe`, `inputs`, optional `tools` / `classes` / `conversations`
  narrowing, `maxInputBytes`). The block is validated at load: an
  "off-looking" value such as `observe: false` is an error, not a grant.
  `toolLifecycle` is also a recipe-overridable field for servers taken from
  `mcpl-servers.json`, which previously dropped it.
- Recipes can set `toolClassOverrides` (tool-name pattern → RFC-008 classes)
  to class third-party MCP tools. The host now passes the classes of its
  own module tools (`HOST_TOOL_CLASSES`) to the framework. Both need an
  agent-framework release that includes tool lifecycle (#199); older
  frameworks ignore them.
- Servers an agent deploys for itself (`mcpl-servers.agent.json`) are denied
  `toolLifecycle`, and any `toolLifecycle` block in the overlay is stripped:
  observing other tools' calls stays an operator grant.
- A recipe `mcpServers` entry may now name a server from `mcpl-servers.json`
  by id with only policy fields, and no `command` / `url`. Validation used to
  reject this. An id-only entry the file doesn't define is a startup error
  rather than being silently skipped.

- WebUI: "⤢ all <tool>" on any tool block (and "all thinking" on thinking
  blocks) expands or collapses every block of that kind across the loaded
  history; individual blocks can still be toggled against the kind. The
  older-history control gains bulk loads (200 / 1k / 5k / all, chained in
  server-sized pages with progress and a stop button) beside scroll-to-load.

### Changed

- Depend on `@animalabs/agent-framework` ^0.21.0 and `@animalabs/context-manager` ^0.13.0. AF 0.21.0 lets stdio MCPL children inherit CA-bundle and proxy variables again (lost in 0.20.0's env allowlist); CM 0.13.0 adds optional compression-hold timeouts and render/diagnostic fixes.

- **The recipe `conversations` block is deprecated** (per-channel conversation
  routing, agent-framework#235). Its `'mention'` bind/trigger rule, the default
  for channels, reads `metadata.mentioned`, which discord-mcpl does not set, so
  on Discord channels an @-mention neither binds a fork nor triggers a bound
  one. Behavior is unchanged: routing still works, and the host logs one
  `[deprecated]` line at startup when a recipe sets `conversations`
  (`deprecatedConversationsNotices()` in `recipe.ts`). `Recipe.conversations`
  and `RecipeConversations` carry `@deprecated`, and the `idleTtlMs` docs now
  note that expiry is checked at most about once a minute, so the sweep usually
  notices an expired binding up to ~60s after the TTL; that is not a deadline
  for closing the fork, whose closure turn can be delayed further (e.g. while
  the host is quiesced).

- Depend on released `@animalabs/agent-framework` 0.18.0 and
  `@animalabs/context-manager` 0.11.0. kv-unified compiles no longer grow with
  the summary forest once a provider cache is relevant (CM #105/#110): on a
  production store, turn 2 went from out-of-memory at 6 GB to about 200 ms.

- Depend on released `@animalabs/agent-framework` 0.19.0. MCPL servers that
  announce a new channel from inside a tool call no longer deadlock against
  the host (agent-framework #160): in zulip-mcp, a stream the bot joined after
  startup stayed `Unknown channel` until a restart. Also brings the private
  `journal` tool beside `think` and `skip_reply`.

- Depend on released `@animalabs/agent-framework` 0.22.0,
  `@animalabs/context-manager` 0.14.0 and `@animalabs/membrane` 0.5.87.
  - **Prompt cache, once:** agent-framework 0.22's workspace tools (`ls`,
    `glob`, `grep`, `sync`, `materialize`, `delete`) have new descriptions and
    parameters, so the first request after the upgrade misses the cache from
    its tool block on.
  - **Workspace:** listings report what is on disk, `sync` without a path no
    longer replaces a workspace draft, and `materialize` no longer overwrites a
    file another writer changed (agent-framework 0.22's changelog has the
    details).
  - **Stores:** under `kv-unified`, context-manager 0.14 stores its
    presentation receipt run-length encoded, so `records.log` no longer grows
    quadratically with session length. Stores written by 0.13 still load.
  - **Makeup panel:** a native agent's exact count now carries its
    `prefillUserMessage` as the synthetic leading user turn, because membrane
    0.5.87's native formatter sends it there (it used to send `[continuing]`).

- docs: documentation brought in line with what the host does today. The
  README opens with what it is used for (long-lived residents, continued
  conversations, fleets, knowledge mining) and its reference sections were
  corrected against the code — MCP servers are recipe opt-in, `"webui": true`
  alone refuses to start off loopback, no Rust toolchain is needed, and the
  full provider, environment-variable, slash-command, key-binding and recipe
  tables. `ARCHITECTURE.md` is rewritten as-built. The original architecture
  document and the headless-fleet, unified-tree and locus-routing plans move
  verbatim to [`docs/history/`](docs/history/README.md), with notes on what
  became of each; the living headless/fleet protocol they contained is now
  [`docs/fleet-protocol.md`](docs/fleet-protocol.md). New
  [`docs/README.md`](docs/README.md) indexes every guide. Drift fixed across
  the memory and gating guides (adaptive resolution, L1…L8, what the
  compression pass actually sees, `gate_status`, `wake_add_rule`), the
  deployment, dev-environment, WebUI and debug-API guides, and the recipe
  setup guides (the TUI's chat ↔ fleet views, the `[y/N/d]` quit prompt).
  Source comments and the no-subfleets error now point at the new locations.

- docs: new [`docs/claude-code-ingest.md`](docs/claude-code-ingest.md) — continuing a
  Claude Code session transcript as a resident (active-branch walk, verbatim signed
  thinking, `tool_result` storage shape, verify-on-a-copy, and a `reasoning_extraction`
  refusal triage + mitigation section). `AGENT-ONBOARDING.md`: recipe skeleton updated to
  the tuned production values (300k/100k/32k, chunk 3000, merge 6, recall 40k, tool-prose
  fallback, `refusalHandling`), new §5b on `kv-stable` vs `kv-unified` with the reference
  kv-unified configuration and its preconditions, and new gotchas §11.8 (topology audit /
  open-mutates-store), §11.9 (`reasoning_extraction`), §11.10 (model-bound signed thinking).

- README documents `enabledFeatureSets` (omitted = every declared set; `[]` in
  a recipe or `mcpl-servers.json` = none, while the agent's overlay file reads
  `[]` as unset; a set without valid `uses` stays disabled) and model-facing
  MCPL tool names (`mcpl--<serverId>--<tool>`). The `toolClassOverrides`
  examples now use that form; `cua--*` and `blender--*` matched nothing.
- The shipped `knowledge-miner.json` and `clerk.json` prompts, and the setup
  guides, name the MCPL tools as the model sees them (`mcpl--zulip--listen`,
  `mcpl--gitlab--get_issue`, `mcpl--ddg--search`, `mcpl--syncntn--*`,
  `mcpl--scribe--*`) rather than without the `mcpl--` prefix.
- `mcpl_deploy`'s description and the overlay comments no longer call
  `disabledFeatureSets: ["*"]` deny-all: in feature-set patterns `*` matches
  exactly one dot-separated segment, so denying every set takes a pattern per
  depth (`["*", "*.*", "*.*.*"]`). `disabledTools: ["*"]` is deny-all for
  tools, as before.

### Fixed

- Fleet state snapshots no longer persist resolved child environment overrides. Adopted children recover restart overrides from the current matching recipe configuration, including `autoStart: false` entries; legacy persisted env is ignored. A child with no matching configured name, recipe, and data directory gets no overrides. A same-name recipe or data-directory mismatch logs the mismatched fields and withheld restart overrides without logging their values. Existing Chronicle history and backups may still contain previously saved secrets; operators should rotate affected credentials and handle historical copies according to their retention policy. Running child processes keep their existing environment until restarted.
- Evacuator-generated recipes pin the imported participant before host construction, keeping the live framework and Membrane role anchor aligned through `/session switch`. Name resolution uses `--agent`, then the chosen warmup session's sidecar, then `Claude`; the same name is passed explicitly to warmup. For custom imports without a selected warmup session or sidecar, supply `--agent`. Existing generated recipes need their hardcoded `agent` name corrected. Warmup selection rejects duplicate titles and ambiguous ID prefixes with candidate IDs; the guide and CLI explicitly require selecting the intended imported store before chatting under the revival identity. Replacing an output recipe with a different participant emits a warning, including when a resumed run falls back from a custom name to `Claude`.
- Headless command replies bypass event subscriptions like other protocol responses. Fleet commands and direct socket clients receive `command-output` even with narrow or empty subscriptions; unrelated telemetry remains filtered. Protocol replies stay with the requesting connection and are discarded if that connection closes or is replaced while work is pending. The headless log reports the dropped response type and reason, without its payload.
- The WebUI and fleet WebUI smoke-test recipes bind to `127.0.0.1`, so their unauthenticated local servers pass the existing bind-safety check. The fleet parent uses port 8788 and its child uses 8787 to avoid competing for one listener.
- The clerk recipe's channel-management procedures use `wake_add_rule` and `wake_remove_rule` for live, persisted gate changes, while retaining Zulip subscriptions and protected default policies. They no longer direct the clerk to edit a Chronicle workspace copy or promise a timed reload. The prompt distinguishes recipe-shipped rules restored at startup from runtime-only rules whose removal survives restart.
- The generic provider logging wrapper forwards an adapter's optional `toolResultImageMediaTypes` capability, preserving its native tool-image policy. Older adapters keep their existing behavior; Gemini HEIC/HEIF history preservation requires a membrane version containing antra-tess/membrane#92.

- **`GATE_TELEMETRY` now parses fail-closed** (#119). The env-flag parser
  treated every non-empty string except `0`/`false` as ON, so `off`, `no` and
  ordinary typos ENABLED the telemetry headers — with a configured base URL,
  the exact data-boundary leak the double gate exists to close. Only an
  allowlisted affirmative (`1` or `true`, trimmed, case-insensitive) enables
  it now; recognized negatives stay silent and any other value warns once,
  naming the accepted forms. The same fail-open parser copy guarding
  `LLM_CALLS_FULL_PAYLOADS` in the llm-calls logger is hardened identically.

- Recipes warn about keys the host never reads, at the top level, under
  `agent` and under `modules`, naming what each was probably meant to be
  (`mcplServers` → `mcpServers`; `modules.files` was replaced by
  `modules.workspace`) (#167). A warning, not an error, so recipes carrying
  leftovers keep loading. The known-key lists are type-checked against the
  `Recipe`, `RecipeAgent` and `RecipeModules` interfaces, so a key added to
  one can't be forgotten in the other.
- Shipped recipes lose their dead keys: `claude-export-revive.json`'s
  `mcplServers` (now `mcpServers`), `mcpl-editor-test.json`'s `modules.files`
  (now `workspace: false`) and its hybrid Sonnet model id (now
  `claude-sonnet-4-6`); `knowledge-miner.json`'s description no longer
  advertises the Notion and audio/video sources 0.8.0 removed (#167).

- With reasoning enabled, requests to models that do not support adaptive
  thinking (Haiku 4.5, Sonnet 4.5, Opus 4.5 and older) no longer carry
  `thinking: { type: 'adaptive' }` and 400. The setting is host-wide, so
  RetrievalModule's default Haiku calls were failing on every compile.
  Those models are logged once and sent without `thinking`.

- Per-agent token counts now count each provider call once. agent-framework's
  `inference:usage` sample is the stream's running total (membrane sums every
  call so far), and `inference:completed` carries the total again, but the
  agent tree added every sample and the completion. So a multi-call stream's
  earlier calls were counted again with each later sample and once more at
  completion. This affected the Web UI sidebar's `out` badges, the parent's
  included, since it sums its agents, and the Usage panel's per-agent and
  breakdown rows. The session totals (the TUI's `Σ` and the Usage panel's
  parent row) and the call ledger don't come from these samples, so they don't
  change.
- Context-size readouts show the latest call's prompt: its fresh input plus
  its cache reads and writes. That sum holds for a provider adapter that
  declares its cache convention; membrane passes an `unknown` adapter's
  counts through as they come, and where that input already includes the
  cached span (Gemini's very likely does), a cache hit reads high. They had
  shown the stream's summed fresh input, which is neither one call's prompt
  nor the context size. This covers the TUI's `ctx:N/budget` gauge and
  per-agent `…ctx`, the Web UI sidebar's `…cx`, a finished subagent's context
  size, and an agent's `input` in the Usage panel. That `input` is the
  agent's own context, plus its subagents' for an agent that has them, since
  the panel sums a subtree. While a call streams, a local agent's `…ctx` in
  the TUI still adds an estimate of the output streamed so far.

- Batch mode (stdin not a TTY, no `--headless`) now says what it is doing: a
  `[batch]` line at the start says the run ends when stdin closes and names
  `--headless` as the way to keep serving, and a line before the teardown
  names the MCPL servers it closes. Each server's `mcpl-stderr` log gets a
  `[host] closing: batch run complete` line ahead of its `connection closed`.
  When the web UI is on, a last line says it stays up with the agent stopped.
- Batch runs exit as soon as they finish. The 120 s cap on waiting for each
  reply was never cleared, so the process lingered for two minutes after
  `Done.`.

- llm-calls records from the Anthropic and Bedrock paths bound a failed call's error text as the generic logging wrapper's records do, so a provider error that echoes the whole rejected request no longer writes it into the record a second time beside the raw request. The `error` object keeps its shape: `name`, cut at 128 characters; `message`, cut at 4,000 to its head and tail around a marker stating the omission; and on the Anthropic path `stack`, whose header names the message above instead of repeating it when that header is the error's own "Name: message" line, and which is cut at 4,000 as well. `errorChars` gives the whole message's length when it was cut. For an `Error` carrying them, the provider's classification (`errorType`, `httpStatus`, `providerErrorCode`, `retryable`) sits beside it. On the Anthropic path the call ledger's ERROR cause, live and restored after a restart, reads this same bounded message, and a failure whose message is empty is an ERROR too, where the ledger used to price it as a success. The ledger's live row also takes its model, message count and cache summary from the record's request summary, which a row restored after a restart reads too.
- Logging on these two paths no longer changes what a call returns or throws. It runs after the provider call, outside its try, and neither reading a hostile error nor summarizing the request can throw into it. As before, the Anthropic writer's capture hook keeps an error thrown by a caller's own `onRequest` hook from failing the call. On the Anthropic path the request summary leaves out only a part it can't read. A record that can't be built even so gets a minimal record (`summaryUnavailable: true`) with its kind and timing, and for a failure its bounded error, so the call still has a record: on the Anthropic path that's a call whose response can't be read, and on the Bedrock path one whose request or response can't be summarized. A rejection with `undefined` is recorded as the failure it is, and on the Anthropic path it reaches the credential monitor and the call ledger as one.

- The web console's context curve panel now compiles the resident's context as a dry run. The compile is only displayed, never sent, so its select no longer commits fold resolutions or queues compression from the plan each time the panel renders, mid-stream included. Once context-manager's thinking binding is released, a committed compile that's never sent would also fence the replies the resident is streaming, and a dry run won't. With context-manager 0.13, a dry compile still records the adaptive estimate, arms calibration and overwrites the render stats until the next real compile; context-manager #161 removes these. Like any hold query, it releases a compression hold whose deadline has passed, never one that hasn't.
- When the context's plan is over budget at the plan check, the curve now plots it and says it's over budget, with the verdict the settings panel's feasibility preview reports: whether the plan fits, and whether the next real compile would refuse it. During a paced budget descent the curve and its verdict are at the descent's target, and the page says so rather than predicting the next compile. It used to fail to load. A budget too small for the head and tail reservations, or a plan the emission check finds over, still fails the panel, as before.
- `FrontdeskStrategy` passes its select options through to the autobiographical select, so a dry run (a preview, the context curve) is no longer run as a committing one for frontdesk agents.

- The context curve page gives a summary's first and last dates by time. It used to order them by their text, weekday first, so a summary of a Wednesday's and a Friday's messages showed the Friday as its first date.

- `llm-calls` error records from the generic logging wrapper bound their error text to 4,000 characters. That wrapper serves the `openai-responses`, `openai-compatible`, `openai-codex`, `openrouter` and `mock` providers; `anthropic` and `bedrock` log through their own classes, whose records are bounded by a separate entry. The text is cut to its head and tail around a marker stating how many of how many characters were omitted, and no surrogate pair of well-formed text is split. A provider can echo the whole rejected request in its error body (one OpenAI-compatible 400 echoed ~1.7 MB), and the record already keeps that request as `rawRequest`, except when the record is over the 16 MiB size guard, which drops the raw bodies and keeps the bounded text. When the error is an `Error` carrying them, a record now also carries `errorType`, `httpStatus`, `providerErrorCode` and `retryable`, plus `errorChars` when the text was cut; `errorType` and `providerErrorCode` are cut the same way at 128 characters. A small error's text is recorded byte for byte as before.
- An error whose fields cannot be read (a throwing getter) no longer makes the wrapper throw the getter's error in place of the provider's. Each field is read on its own: an unreadable `message` is recorded as `[message could not be read]` after the error's name, keeping the classification; an unreadable or wrongly typed classification field is left out, keeping the text; and a value that cannot be read at all, such as a revoked Proxy, is recorded as `[error could not be read]`. The original error is always rethrown.
- Logging no longer changes what a successful call returns. A record that couldn't be built used to replace the provider's response with the logging error, and to be written as an error. Now a call whose request or response can't be summarized gets a minimal record (`summaryUnavailable: true`) with its provider, kind and timing, and for a failure its bounded error, so no call goes unrecorded. A null block or tool is summarized rather than thrown on. A rejection with `undefined` is recorded as an error, not as a successful call, and a record whose raw bodies can't be serialized (a cycle, a BigInt) is written without them, as for the size guard.

- `postinstall` now reports a failed optional Web UI build. It used to end with `|| true`, so when `npm --prefix web install` or `run build` failed, the install succeeded and the host added nothing to npm's own output: no summary of the failure and no retry command. The install still succeeds (exit 0), but the script now reports the failure on stderr, naming the retry command (`npm run build:web`). It does not claim what the Web UI will do: a bundle from an earlier build may still be in place, so whether one is missing is reported at start. Without a `web/` directory it stays silent, and a working build prints nothing extra.
- The host also says once at start, on stderr, when an enabled Web UI finds no bundle at its resolved path. That covers a build that was skipped rather than failed (for example `--ignore-scripts`). The page keeps its 503 and its remedy.

- Fleet preserves unresolved launch artifacts and recovers matching tracked children only after confirmed PID death, bounded regular PID metadata, and an absent or refusing Unix socket with artifact identity rechecks. Fresh parents without a record still refuse cleanup. Adopted restart records confirmed death without inventing an exit code, honors SIGKILL wait failure, and failed adoption can be retried on boot, launch, or restart. Refusals name artifact paths and existing recovery operations. Confirmed terminal records are never adopted solely because their old PID is live again. These checks do not provide cross-process locking.
- Stale Unix socket probes use the existing Node.js prerequisite to retain native errors; Bun versions that normalize resource errors cannot authorize cleanup. Missing Node, timeout, and spawn errors preserve artifacts.

- Fleet manual restarts preserve environment overrides, autoRestart, and subscriptions. Failed socket setup, subscription, or readiness now terminates the owned child before returning failure; unconfirmed termination stays blocked and is reported explicitly. The record's `exitReason` keeps the launch failure beside the exit, whichever came first.
- Fleet automatic replacements retain crash history, advance the existing backoff, and stop after three retries within 60 seconds, where a crash-looping child used to be replaced forever. `fleet--status` shows the stop as `autoRestartStopped`. A manual restart, or a launch of the same name, resets that retry budget, and kill, restart, launch or shutdown cancels a pending automatic replacement; a manual restart or launch also cancels one under way that hasn't spawned, and one refused later leaves the child down, which `autoRestartStopped` says. A signal exit, including a start the parent has to stop, isn't retried, as before, and `autoRestartStopped` now says so, as it does for a kill; a replacement that exits non-zero on its own is retried up to the cap.
- Fleet launches, manual and automatic, are refused without spawning when the parent is shutting down, or when, during their awaits, it begins to, a kill is acknowledged on the generation they replace (a restart counts from its own start), or another launch replaces it. The refusal names which. A launch adopting a living child that is interrupted stops that child instead of leaving it unowned, unless the parent is detaching, and a second launch of the name is refused meanwhile. A detaching shutdown no longer kills a child that is still starting.
- Fleet restarts also work for adopted children after confirmed shutdown. Startup tolerates transient stale-socket refusals while the replacement binds, and reports a child that exits after a refused connect with that refusal. A natural nonzero exit racing failed-launch cleanup retains its automatic retry.

- A headless child stops treating a client as current once its socket ends or
  closes, including a reset with no `end`, such as a parent that died with
  events still unread, and writes no telemetry to a socket that has ended or
  errored. Commands the child reads from a client after a newer client has
  replaced it are dropped: the first is logged, and the client's disconnect
  line counts them. A command admitted while its client was current still
  finishes, with its answers dropped. Both mattered on runtimes with Node's
  socket semantics, such as Bun 1.4.2. There a reset socket stayed current,
  so telemetry kept going to it until the next client connected, and only a
  socket error was logged, never the disconnect. A superseded client's
  `subscribe` replaced the new client's filter, its `text` reached the agent,
  whose output then went to the new client, and its other commands ran, with
  the answers `reply()` sends dropped. Bun 1.3.14 gives a reset socket an
  `end` and closes a superseded socket whole, so neither happened there.
- A fleet parent lets go of a child's socket at its `close` as well as its
  `end`. After a reset with no `end` (on Bun 1.4.2, a child that died with
  the parent's commands unread), the fleet's requests to that child, such as
  `requestDescribe`, report it unreachable instead of writing into the dead
  socket. A spawned child's exit already let go of it; an adopted child has
  no exit event to.

- `identity--request` sends `PATCH`. Its method list, in both the advertised schema and the handler's check, stopped at GET/POST/PUT/DELETE, so a resident's PATCH was refused before it reached the service, and PATCH-only routes such as orrery's node update (starring, archiving, a curator's note) were out of reach. A PATCH carries a JSON `body` or a `fromFile` upload exactly as POST and PUT do. The service allowlist with host-attached access stays the boundary, and each service still authorizes the request.
- `identity--request` refuses a `body` or a `fromFile` with GET, naming the methods that send one. `method` defaults to GET, so a write that left out its method used to be sent as a read, its body dropped, while the call reported success.
- `identity--request` reports an empty response, such as a 204, as `{ status, body: "" }`. It used to describe it as an omitted binary response and advise repeating the request with `saveAs`, which for a write would send it again.

- Makeup panel: an anthropic-xml agent's exact `count_tokens` figure includes the agent's `prefillUserMessage` where inference sends it: first, in place of the formatter's default opener, whenever the request would otherwise open with the assistant's turn, as a prefill transcript usually does. The count used to carry that default instead (`[Start]`, or for an agent with no system prompt, the CLI-simulation system block and its `<cmd>` pair).

- Makeup panel: the exact `count_tokens` figure now counts the request the agent's own formatter would send — built through `buildMessages` (participant prefixes where the formatter places them, tool-pair normalization, same-role merging, native tools) so every block the formatter sends counts, which for the native formatter includes signed `thinking` / `redacted_thinking`, `tool_use`, `tool_result` and images — instead of a text-only flattening that omitted most of a keep-all model's prompt (read up to ~10× below billed). The response also carries `lastBilledInputTokens`: the provider's fresh + cache-read + cache-creation total of the agent's last call, a free exact reading that needs no request.

- A server deployed with `mcpl_deploy` now gets the environment every boot-loaded server gets. That includes the refusal-reaction baseline, `DISCORD_SUPPRESSED_REACTIONS_BASELINE`, as a default its own env can override, which a deployed Discord adapter used to start without.
- `mcpl_deploy` judges each field as given, and refuses a wrong kind with nothing saved, where it used to drop or coerce it: an `env` given as text, a number or true/false, `args` that weren't a list, a `toolPrefix`, `token` or `access` that wasn't text, a `reconnect` that wasn't true or false, or a tool or feature-set list given as text all vanished, and a `null` arg was saved as `"null"`. A field left out, `null`, `""` (or only spaces) for text, or `[]` for a list is unspecified, as strict function calling sends it, so an empty or blank `toolPrefix` is no longer saved for the framework to keep in place of its default prefix. A tool or feature-set list holding an empty name, an allow-list that matches nothing, is refused. Numbers and true/false in a list are saved as their text. The id `__proto__` is refused: JavaScript reads it as an object's prototype, so its entry was never saved, though the deploy said it was.
- Saving `mcpl-servers.json` or `mcpl-servers.agent.json` keeps the root's keys besides `mcplServers`, such as an entry under a misspelled key, which every save used to drop, and never overwrites a file that doesn't parse.
- `mcpl_unload` reads the overlay before it disconnects, so a file the boot would stop on refuses the unload with the server still loaded. It disconnects only a server that's listed. An id the overlay alone names has its entry removed, or its tombstone kept, and an operator's server that isn't loaded is tombstoned, each with a receipt saying it wasn't loaded in this session. A disconnect that fails leaves the overlay as it was, and says so. If the overlay can't be read or saved after a disconnect that succeeded, the receipt says the server is gone and nothing was recorded, and unloading it again records it. Deploys, restarts and unloads of one server run one at a time, in the order they're called, so a deploy made while an unload disconnects runs after it and keeps its entry. A session-only unload says what the next host start loads, read from the overlay: a tombstone, the agent's entry, the operator's definition, or nothing. A tombstone for an id the operator defines says how that definition comes back.
- `mcpl_list` no longer labels a recipe server named like an inherited key, such as `constructor`, as a file server.

- `mcpl_deploy` refuses a server that would send a credential over unencrypted `ws://` to a host other than this machine, where anyone on the network between could read it. It recognizes four carriers: the `token` field, the credential an `access` grant attaches, a user or password in the url, and a `token` parameter in the url, the one agent-framework's transport sends. No other query parameter is recognized. A blank token is no credential, but a grant counts whatever its name. The refusal says to use `wss://`, or, if that network is private, to ask the operator to add the server to the recipe, and it says when a server already configured under that id is left as it was. A recipe server like that, or an overlay entry deployed before this change, still loads, with a warning at startup; there a grant counts only when the recipe's identity attaches its credential. This machine is `localhost`, 127.0.0.0/8, `::1`, IPv4-mapped 127.0.0.0/8 addresses, and `0.0.0.0`, `::` and `::ffff:0.0.0.0`. Any other name, `localhost.` and names under `.localhost` included, counts as another machine, since a resolver may not answer it with this one. The tool's `url`, `token` and `access` descriptions say what it takes over `ws://`.

- `mcpl_restart` keeps its overlay note when the restart throws, and an `mcpl-servers.agent.json` that can't be read no longer turns a successful restart into "mcpl_restart failed": the receipt reports the restart, says the file couldn't be read as an overlay and that the next host start will stop on it until it's fixed, and doesn't quote it. When the live server's overlay entry is one the boot skips, the restart's note says so and what the next start loads. For a tombstoned id, it says the overlay keeps the server unloaded and how to bring it back: for an id the operator defines, that's removing the tombstone from the file, since `mcpl_deploy` would load the agent's own entry instead. The overlay-replacement receipts no longer report `AGENT_TIMEZONE`, which the host sets over every server's mapping, as lacking, and they do report a replacement that names a different `access` grant as lacking the operator's, comparing each grant as it's dialled, as written. A token counts as present on either side whenever agent-framework would send it.
- `mcpl-servers.agent.json` entries are read the same way by the boot, the startup warnings, `mcpl_list`, `mcpl_restart` and `mcpl_unload`. The boot passes each entry to agent-framework as it did before, except where the old handling broke, and the startup log names each such place: `args` holding numbers or true/false read as their text, where the start used to stop; a tool or feature-set list given as one name reads as a list of one, where it used to be read character by character, so a one-name deny list denied nothing; a capability list given as one name, which used to be ignored, does too; a `toolPrefix` that's a number or true/false reads as its text, and one that's an object or a list as absent, so calls to the server's tools reach it; and a capability that can't be read as text denies nothing, where the start used to stop. The log also names a `transport` other than `stdio` or `websocket`, which agent-framework ignores, and an entry its transport can't open, a websocket one with no `url` or a stdio one with no `command`, which still replaces any operator definition, as before.
- `disabled: true` tombstones a server whatever else its entry holds; the agent's unload wins. The boot skips an entry that isn't an object, has `args` that aren't a list of text, numbers or true/false, names neither a `command` nor a `url`, or has a `disabled` that's truthy but not `true`. It logs why, and loads the operator's definition, if any. Two of these used to stop the host from starting: a `null` entry, and `args` that aren't a list of text. The others were skipped without a word. `mcpl_list` names a skipped entry as malformed, and no receipt counts it as replacing anything. For an id the operator defines, the advice says that `mcpl_unload` tombstones the operator's server, which the boot loaded in the entry's place. `mcpl_list` no longer calls a server unloaded while it's still connected under a tombstone written since it started.
- `mcpl_deploy` refuses an `env` that isn't a map of text, numbers or true/false, saving nothing, where a `null` env value used to be saved before the deploy threw. An empty list as `env`, which strict function calling sends for "unspecified", deploys with no env.
- A file that isn't valid JSON, or whose root is `null`, still stops the start, now with an error naming the file and advising a fix: moving it aside would load every server the agent unloaded. Every other root and `mcplServers` starts the host as before. A root that isn't an object, or an `mcplServers` that's text, a number or true/false, loads nothing, and an `mcplServers` that's a list holds its items as entries named by position; the startup log names each. It also names keys besides `mcplServers`, since a misspelled key would drop the agent's tombstones. `mcpl_unload` reads the file again after its disconnect, so an entry another call wrote meanwhile for another id isn't lost, and an inherited name such as `constructor` is no longer taken for an entry.
- A replacement whose `access` names a host variable is named, as one whose `token` does. `mcpl_restart`'s note on a replacing entry says that it describes the file as it is now, since the restart reconnects with the configuration of the server's last connect: a hand edit made since then takes effect at the next host start, unless a later `mcpl_deploy` replaces it. The receipts read an entry by the connection agent-framework opens for it, which an explicit `transport` decides. `mcpl_list`'s source label reads the overlay file as it is now, and its target label is a server's command, else its url, as before, since agent-framework's status doesn't say which of the two it opened.

- **`mcpl_restart` and `mcpl_deploy` no longer report a server as working when it isn't, and the MCPL admin receipts say what an agent-overlay entry doesn't carry.**
  - Both now fail when the server isn't connected afterwards. Before, a restart reported success while its own text read "NOT connected", and a deploy said "connected" without checking. A WebSocket server whose first dial fails comes back as a stub that keeps retrying, without the call throwing, so either could happen.
  - An agent-overlay entry under the id of a recipe or `mcpl-servers.json` server replaces that definition whole: its text is literal, and it never inherits the host environment. So the operator's value for anything the entry doesn't declare never reaches the server. A stdio child gets the entry's own env, plus the host's values for a short allowlist such as `PATH` and `HOME`. A server that needs the operator's value can look healthy until its first call. `mcpl_deploy`, `mcpl_restart` and `mcpl_list` now say when a server runs such a replacement, and name what it lacks: env names (never values), a token, an `access` grant, or `inheritEnv`. `mcpl_unload` of a replacement says the operator's definition loads again at the next start.
  - A `${VAR}` reference in an overlay entry reaches the server as literal text, since only a recipe substitutes it. `mcpl_deploy` and `mcpl_restart` now say which parts of an entry name a host variable, and a replacement's env value that names one counts as lacking.
  - The host logs both at startup.

- Operator ledger: price `claude-opus-5`, which matched no prefix in the rate
  table and so showed no cost at all — every call on it, including subagents
  spawned at the Opus-tier default, priced as nothing.
- Operator ledger: charge Claude Fable 5.1 and Claude Mythos 5.1 cache reads
  at 0.025x base input ($0.25/MTok) instead of the 0.1x every other model uses. A long-lived agent
  that re-reads a large cached prefix on every call spends most of its bill on
  cache reads, so the flat multiplier overstated its total several-fold. Cache
  reads on all other models, and input, output, and cache writes on the 5.1
  pair, are unchanged.
- Operator ledger: price Claude Sonnet 5 at $2/$10 for every call. The table
  still switched it to $3/$15 on 2026-09-01, but that scheduled increase was
  withdrawn and the introductory rate became the standard one, so every
  Sonnet 5 call since September 1 was overstated by half.
- `ANTHROPIC_PRICING_VERSION` moves to `anthropic-public-2026-09-21`, so
  replayed JSONL is re-priced under a version string that says which table
  produced it.

- A saved reasoning setting the API would reject (for example `effort: "minimal"` or an unknown `display`) no longer fails every turn: invalid values fall back to their defaults when settings are restored, with a log line, and the adapter never sends an effort level outside the known set.

- WebUI: the rollback / suppress row actions now sit inside the message row
  (top-right, labelled) instead of hanging off its left edge, where the
  scroll pane's overflow clipping made them nearly invisible; the Context
  document's "roll back to here" is faintly visible before hover. The static
  server now sends `Cache-Control: no-cache` for `index.html` and
  `immutable` for hashed `assets/`, so a stale tab can no longer pin an old
  index/bundle pair across a bundle swap.
- **Recipe authors using `kv-unified`:** `agent.strategy.kvUnified.preserveGapBearingSummaries` must now be an explicit boolean, and cannot be `true` together with `treeifyNonContiguousSummaries`. Add the flag to older recipes. Both requirements already apply in context-manager; invalid configurations now fail at recipe load instead of the first solve. Valid explicit policies and other folding strategies are unchanged.
- MCPL server definitions in `mcpl-servers.json` now preserve `inheritEnv`, and recipes can override it (including explicit `false`) for file-defined servers. Recipes and server files reject non-boolean values. Agent-owned overlays strip `inheritEnv` entirely, including when replacing an operator-defined server; full host-environment access is an operator grant. Full environment inheritance requires an agent-framework version containing its PR #175; the host's locked 0.19.0 predates that control and remains unchanged.

## 0.9.0 — 2026-09-21

### Added

- Recipes can set **`modules.history: true`** to attach agent-framework's
  `HistoryModule` (agent-framework 0.16.0): `history--stats` / `history--extract`
  / `history--search` / `history--overview` tools for querying an agent's own
  uncompressed chronicle via native secondary indexes, and for browsing
  already-compressed spans via existing compression summaries (no new LLM
  calls). `bind()` is wired post-creation with the agent's live
  `ContextManager` and the framework's `ChannelRegistry` (when MCPL is
  configured), so channel-filter arguments on all four tools accept a live or
  historical channel label/address, not just the raw internal channel id.
  Bumps `@animalabs/agent-framework` to `^0.16.0` and
  `@animalabs/context-manager` to `^0.10.0` (both required for `HistoryModule`
  and its summary-overview support) and `@animalabs/chronicle` to `^0.4.0`
  (native secondary-index support the history tools depend on).

- Recipes can set **`agent.retry`** (Membrane's retry policy, passed through
  verbatim) and **`mcpServers.<id>.requestTimeoutMs`** (the framework's
  per-server JSON-RPC timeout). Both knobs existed underneath — Membrane's
  `MembraneConfig.retry` and `McplServerConfig.requestTimeoutMs` — but the host
  never surfaced them, so a gateway 502 killed a turn on first failure
  (Membrane retries generic retryable errors zero times by default; only
  `529`/`overloaded_error` has a dedicated schedule) and a tool slower than the
  60s default (image generation) could only ever time out. Both validate at
  recipe-load time.

- Subscription hosts (Claude OAuth token via `ANTHROPIC_AUTH_TOKEN`, Codex
  login via `openai-codex`) show quota windows instead of a dollar estimate:
  the TUI status line and the WebUI header read `10% weekly | 99% 5h`, one
  entry per window the provider reports (5-hour, weekly, per-model weekly),
  and the WebUI usage panel lists each window with its reset time.
  List-price dollars were fiction on a subscription. Pay-per-token hosts are
  unchanged.
  - The windows are polled out-of-band (no inference spend) by a new
    `QuotaMeter`: the TUI polls while it runs, the WebUI only while its tab
    is visible and focused (`GET /quota`, panel op `quota`, observer scope
    `health`), floored at one provider read per 30s however many viewers.
  - A 429 while a window is spent is now recognised as a quota, not a
    throttle: the agent parks until the window resets instead of retrying
    into it and recording a failed turn per attempt. Needs an
    agent-framework with `providerHold`; on older frameworks the option is
    inert and behaviour is as before.
  - Both provider surfaces are private to the vendors' own CLIs and may
    change; an unreadable answer shows no readout rather than a guess.

- WebUI live surgery, quiesce toggle, inline images, operator log
  (requires agent-framework with `rollbackToMessage`/`suppressMessages`;
  quiesce needs agent-framework #122 — every affordance is feature-detected
  from `welcome.features`, so the bundle is safe against older hosts):
  - **Roll back to a message** (hover ⏪ in Chat, "roll back to here" on raw
    boxes in the Context document): forks at that message and makes the fork
    the live branch; confirm dialog names what leaves the context.
  - **Suppress messages** (hover ⊘ enters multi-select, floating bar to
    confirm): fork at head, redact on the fork, switch. Parent keeps them.
  - **Quiesce/resume** header switch showing the host's serving state; a
    busy-agent refusal offers "quiesce, then retry".
  - **Images render** in Chat and Context views with a lightbox. Chat frames
    carry a `ref` and the browser fetches bytes lazily from
    `GET /media/<messageId>/<blockPath>` (observer scope `messages`,
    `?scope=` proxies to fleet children) — base64 never rides the WebSocket.
    Tool-result images (read_image, cameras) render too.
  - **Operator log** in the branch panel: the host's durable
    `operator-actions.jsonl`, live-refreshed on `operator:action` traces.
  - New WS frames: `rollback`, `suppress`, `host-quiesce`, `host-resume`,
    `request-host-mode`, `request-operator-log` → `surgery-result`,
    `host-mode`, `operator-log`; `welcome.features` + `welcome.hostMode`.
    Panel op `media`.

### Changed

- Depends on `@animalabs/agent-framework` ^0.17.0, `@animalabs/context-manager`
  ^0.10.1 and `@animalabs/membrane` ^0.5.86. With AF 0.17 the quota meter's
  `providerHold` is live: a subscription 429 on a spent quota window parks the
  agent until the window resets instead of retrying into it (older AF ignored
  the option). CM 0.10.1 carries the kv-unified stale-receipt fix (CM #97);
  membrane 0.5.86 makes the ChatGPT-subscription prompt cache hit (stable
  `session_id` header). `package-lock.json` had drifted to AF 0.13 / CM 0.8 /
  chronicle 0.3 and is regenerated alongside `bun.lock`.

- The `frontdesk` strategy no longer adds its provenance header to a message
  whose server already rendered who, where, when and the id into the body
  (metadata `attributed: true`, as zulip-mcp now stamps); its question and
  mention salience scans the body with the server's `attributionHeader`
  prefix removed. Unstamped MCPL messages keep the header. Without this, a
  frontdesk agent on a current zulip-mcp reads two headers per message.

- Route ChatGPT subscription inference through Membrane's shared Responses adapter, preserving Codex app-server login, token refresh, endpoint configuration, and Fast mode controls in the host. Provider usage now declares the cache-inclusive convention and is normalized by Membrane.
- Preserve cache-usage and formatter capabilities through the logging decorator, fixing duplicate cached-input accounting for both subscription and API-key Responses calls. Keep participant names in auxiliary calls and mark logged usage with its convention while retaining the `openai-codex` provider label.
- Serialize a forced Codex token refresh behind any in-flight non-refresh acquisition, coalescing concurrent refresh callers without reusing a stale token.

- README documents `agent.proseRouting` (`locus` / `hybrid` / `explicit` /
  `disabled`) and `agent.sameRoundThinkTextPolicy`, and recommends
  `proseRouting: "disabled"` for tool-heavy agents woken from shared channels,
  where stray same-round narration otherwise auto-publishes to the sticky
  channel (#128).

### Fixed

- Subscription quota meter, review follow-up:
  - the meter no longer stops polling after consecutive failed reads (a
    timer tick suppressed by the error backoff left no timer armed — two
    failures froze the TUI readout for the life of the process);
  - the WebUI keeps asking after a transient `/quota` failure (401 before
    the observer session exists, 503 while the host binds, 5xx); only a
    definite answer ends the polling;
  - "inference parked" is shown only when the framework reports a host
    hold; a spent window otherwise reads "quota window spent — resets …";
  - the usage panel of a fleet child reads that child's own quota
    (`/quota?scope=`), so a pay-per-token child keeps its dollars;
  - the hold uses the failing agent's own model when the framework supplies
    it; a spent window with no reset time holds one slice on a fresh
    reading; numeric `resets_at` and Codex `rateLimitsByLimitId.codex` are
    parsed; per-agent dollars are hidden and call-ledger dollars labelled
    as list-price equivalents on a subscription; a TUI session switch no
    longer brings the dollar readout back.

## 0.8.1 — 2026-09-10

### Added

- Recipe `subconscious` block (tune-out, agent-framework#77): `enabled`,
  `systemPrompt` (required — the subconscious's mode block), optional `name`,
  `model`, `allowChannelSpeech`, `reAnchorFraction`. Validated at recipe load
  (unknown fields refused by name) and passed through verbatim to
  `FrameworkConfig.subconscious`; the framework owns the defaults. Requires
  agent-framework with tune-out (#115).

- Add validated recipe plumbing for Agent Framework's default-off `agent.toolWrapperProseGuard` containment boundary.

### Changed

- Gate telemetry reads `x-gate-channel` from the turn's routing locus or,
  for gate-batched wakes that set none, from the framework's telemetry-only
  `wakeChannelId` (agent-framework ≥0.14). On residents with a subconscious
  the stamp now follows the primary (the exactly-one-agent guard had
  silenced it), and — because one provider adapter serves every agent — the
  origin trio is stamped only while the primary is the only agent with a
  turn in flight; overlap withholds rather than misattributes. Compression
  debt is read from the primary as well.

### Fixed

- Recipes' `agent.strategy.mergeMaxSourceSpanMessages` now reaches the Context
  Manager (it was accepted but never passed through, so the CM default applied
  regardless of the recipe). Also plumbs and validates the Context Manager's
  `compressionSplitFallback`, `compressionSplitPlaceholder`,
  `compressionSplitMaxCallsPerChunk` and `compressionSplitMaxCallsPer10Min`
  keys (all default off / CM defaults).

- Gate telemetry classifies EventGate-batched wakes (`gate:debounce`, source
  `gate`) as origin `event` instead of passing the raw reason through.

- Name-taking commands (`/checkpoint`, `/restore`, `/checkout`,
  `/session switch`, `/session delete`) parse the rest of the line instead of
  only the first token, so multi-word names round-trip with
  `/session rename` instead of silently truncating (`/checkpoint my test
  point` used to save a checkpoint named `my`).
- `/session delete` requires `--confirm`: the bare command echoes exactly
  which session matched (name, id, message count) before anything
  irreversible happens. `/help` documents that switch/delete accept ids.
- Head-moving commands (`/undo`, `/redo`, `/checkout`, `/restore`,
  `/branchto`, `/newtopic`) are refused while a turn is in flight — moving
  the head mid-stream committed the streaming reply onto the wrong branch,
  detached from its request (orphaned Chronicle nodes), including when the
  move came from a second client on the same session.
- `/mcp add` on an existing server preserves its env vars and `toolPrefix`
  (and reports the kept env keys); previously a command update silently
  wiped the server's env, which only surfaced when the server next started
  without its tokens.
- Checkpoints are visible: `/branches` lists them alongside branches, and
  bare `/checkpoint` lists existing checkpoints (matching bare `/restore`).
- `/budget` displays small values exactly instead of flooring to `0k`
  (`/budget 50` used to report "set to 0k" while rejecting `/budget 0`).
- `/clear` clears the WebUI transcript view (client-side, like the TUI's
  scrollback wipe) instead of appending a "(cleared)" line while clearing
  nothing; `/help` and the headless reply now say what `/clear` actually
  does — display only, history and context kept.

- The WebUI HTTP surface answers honestly: unknown `/debug/*` paths (typos,
  casing, trailing slashes) return a JSON 404 instead of the SPA shell with
  a 200; missing `/assets/*` files return 404 instead of HTML (which
  produced a blank page with a MIME error on stale bundle hashes); non-GET
  methods get 405 with an `Allow` header. SPA client-side routes still fall
  back to the shell.
- The context-makeup panel's exact token count calls `count_tokens` with the
  model the agent actually runs (provider/Bedrock prefixes normalized away)
  instead of a hardcoded id that 404'd on every install and silently nulled
  `exactTotalTokens`. `COUNT_TOKENS_MODEL` remains as an explicit override;
  non-Anthropic models report `count_tokens_unsupported_model` instead of
  counting against the wrong tokenizer.

## 0.8.0 — 2026-09-05

### Added

- Recipes accept `agent.proseRouting: "disabled"` for tool-only external publication when paired with a supporting Agent Framework release.
- **`modules.instructions`** — a shared living-instructions file (a CLAUDE.md
  analogue kept in a workspace mount) injected into every agent's context on
  every turn, ephemeral subagents included. `true` for defaults
  (`instructions/AGENTS.md`, 32 KB cap, `system` position) or
  `{ path, header, maxBytes, position }`. Reads resolve through the workspace
  mount (scoping + traversal guard apply), are bounded to `maxBytes`, reject
  symlinks leading outside the mount (realpath containment), are cached by
  `(realpath, mtime, size)`, and fail open — a missing file never blocks
  inference. Recipe validation cross-checks the path's mount prefix against
  the effective workspace mounts (explicit and implicit alike) at load time,
  requires `autoMaterialize: true` on a read-write instructions mount so
  agent curation edits actually reach the disk-side injection, and rejects
  the host-managed `_config` mount (it materializes only on branch-changing
  commands). Validation and the runtime share one mount builder
  (`src/workspace-mounts.ts`), so the two cannot drift.

- Recipes accept the default-off `agent.strategy.compressionSourceOnly` flag and pass it through to Context Manager's residence-scoped L1 compression request builder (#103).

- Gate telemetry stamps why the turn fired: `x-gate-origin` (heartbeat |
  event | mail | operator | raw reason), `x-gate-channel` and
  `x-gate-counterparty` (adapter-namespaced ids, never content or display
  names) ride the stream lane under the same `GATE_TELEMETRY=1` + base-URL
  gate as the debt stamp; background calls on the complete lane carry debt
  only (#113).

- Gate-bound Anthropic calls carry an `x-gate-debt-chunks` header with the
  live compression-debt pending-chunk count (membrane `dynamicHeaders`,
  antra-tess/membrane#65) — the gateway records it per ledger row and strips
  it before the vendor. Double-gated on `GATE_TELEMETRY=1` AND a configured
  `ANTHROPIC_BASE_URL`, so the stamp can never reach a vendor endpoint;
  unreadable state sends no header rather than a guess (#109).

- Health tab renders the per-agent compression-debt reduction (state, pending
  chunks, oldest age, merge queue) and says "not reported by this stack" when
  absent — the queue is now distinct from context composition, and the top
  line reads "inference queued" (#110).

- Add complete fail-closed recipe validation and strategy passthrough for `foldingStrategy: "kv-unified"`; partial policies, invalid occupancy bands, unsafe approximation grids, and implicit treeification are rejected at load time.

- **`agent.provider: 'openai-compatible'`** — run an agent against any
  OpenAI chat-completions endpoint (Ollama, vLLM, Together, Groq, NanoGPT,
  ...) via membrane's existing `OpenAICompatibleAdapter`, which no host ever
  wired. The recipe names the endpoint (`agent.baseUrl`, validated as an
  absolute http(s) URL at load) and the model (required — no default for an
  arbitrary endpoint); the key comes from `OPENAI_COMPATIBLE_API_KEY`
  only (no `OPENAI_API_KEY` fallback — `baseUrl` is recipe-controlled, so a
  fallback would silently send a real OpenAI credential to an arbitrary
  endpoint) and may be absent for local servers.
  `agent.baseUrl` with any other provider is rejected at load time.

- Recipes can pass the Context Manager source-only compression controls through Host/FKM, including the new default-off L1 and merge final-fallback modes, with boolean validation and cross-agent isolation.

### Added

- **`agent.cacheKeepalive` — hold an idle agent's 1h prompt cache warm.** With
  `cacheTtl: "1h"`, an idle agent's cached prefix expires after an hour and its
  next wake pays a **2x cache write** over the entire context. Reading an entry
  restarts its clock, so membrane now replays the last request with
  `max_tokens: 0` (prefill only) to refresh it at cache-**read** price (0.1x).
  On by default for the anthropic provider; `{ "enabled": false }` opts out.
  - **Cost is proportional to actual idleness, not to `maxIdleHours`.** A poke
    fires only when the entry is genuinely near expiry, so a busy agent never
    fires one — its own traffic already refreshed the TTL. Measured on mythos
    llm-calls over 36h: 563 of 637 gaps were under 5 minutes, only 5 exceeded
    1h.
  - Knobs: `maxIdleHours` (default 24, measured from the last **real** request
    so pokes cannot extend their own mandate) and `refreshAfterMinutes`
    (default 45). Recipe validation **rejects `refreshAfterMinutes >= the cache
    TTL`** — such a keepalive always fires after the entry has already expired,
    paying a full cache write on every poke while still looking like a healthy
    successful call.
  - Events land in `service-stderr.log`, warn-level for `ineffective` and
    `disabled`, so a background spender is legible without opening a billing
    dashboard.
  - Sizing, from fable-cm's 11-day log (~500k-token prefix): 49.7M tokens of
    `cache_creation` landed on turns following a >1h idle gap — ~$944 of write
    premium at fable-5 rates that this converts to ~$308 of reads.

- **`provider: "mock"` — run the whole host with zero provider spend and no
  credentials.** Wires membrane's existing `MockAdapter` (previously
  unreachable from any recipe) as a first-class provider: echoes the last
  user message by default, or returns `agent.mock.defaultResponse` with
  `agent.mock.echoMode: false` for deterministic scripted output. No API
  key is required or read. Mock calls still ride the generic logging
  decorator, so `llm-calls.*.jsonl` receipts work exactly as they do for
  real providers. `recipes/mock-test.json` is a ready-made offline smoke
  recipe (loopback webui, everything else off).

### Added

- **Hybrid prose routing.** Recipes may set `agent.proseRouting: "hybrid"`: unprefixed text keeps ordinary frozen-locus delivery, while a leading `>>>destination` publication envelope routes through Agent Framework’s existing authorized cross-surface resolver. Source text retains the envelope; recipients see only the body; success/failure returns to resident context.

- **`conversations` recipe block — per-channel conversation forks.** Maps to
  agent-framework's `ConversationRouter`: the recipe's agent becomes a dormant
  trunk template, and qualifying incoming channel messages spawn per-channel
  fork agents seeded from the trunk's current context. Recipe surface: `bind` /
  `trigger` rules per channel kind (`dm`/`groupDm`/`channel`), `idleTtlMs`
  (default 12h), `closurePrompt`, and `agentPrefix`. The host fills
  `templateAgent` from the recipe and creates a fresh stateful strategy instance
  for each fork. Absent block means no routing and no behavior change.

- **Protective reaction-suppression baseline for Discord adapters.** Stdio
  MCPL children now receive `DISCORD_SUPPRESSED_REACTIONS_BASELINE` — the
  agent-framework's exported refusal-annotation set (`REFUSAL_REACTION_BASELINE`,
  comma-joined) — so a never-configured Discord adapter defaults to
  suppressing exactly the markers this host's framework stamps, instead of
  defaulting to nothing. An operator-set value on the server entry
  supersedes the house baseline, and the adapter's own precedence (filters-file
  key including explicit `[]` → legacy operator env → baseline) governs
  enforcement; lost configuration stays stale rather than re-defaulting.
  Requires an agent-framework release carrying the `REFUSAL_REACTION_BASELINE`
  export.

- **Standing autobiographical production target.** Recipes may set `agent.strategy.productionBudgetTokens` to keep the summary forest deep enough for a later live context-budget descent without a fold storm. This is a context-token target passed through to Context Manager, not a provider-spend ceiling; omission preserves Context Manager defaults.

- **`mcpl_list` reports manifest freshness.** Each loaded server now shows the
  last validated manifest revision plus fetch and grant-negotiation timestamps.
  Older Agent Framework versions remain legible as `manifest=unknown`, and the
  server-authored revision is quoted and bounded before reaching model-facing
  text.

- **`BEDROCK_BASE_URL` env hook** for the bedrock provider — mirrors
  `ANTHROPIC_BASE_URL`, routing bedrock-runtime calls through an inference
  gateway (gate.animalabs.ai/bedrock/<credSet>). The gate reads the agent
  token from the SigV4 Credential (`AWS_ACCESS_KEY_ID` slot), discards the
  client signature, and re-signs with real AWS creds. First user: Princess,
  moved off the first-party Anthropic API (classifier "bio" false-positive
  streak) onto Bedrock Sonnet 4.5 via gate apse1 — needs membrane ≥1dcd4e3
  for `global.` inference-profile id pass-through.

### Changed

- **Dependency floor: agent-framework `^0.10.0`, chronicle `^0.3.0`,
  membrane `^0.5.78`.** af 0.10.0 brings `ConversationRouter` (the
  per-channel conversation-fork machinery this release’s `conversations`
  recipe surface targets, and includes the current `hybrid` prose router) and exports `nudgeAgent`, which `/nudge` has
  called since it landed — on every published af before 0.9.0 that call
  was a guaranteed `TypeError`, so the floor also makes `/nudge` actually
  work. Chronicle `^0.3.0` aligns the whole tree on one chronicle copy
  (previously context-manager `0.6.3` nested its own `0.3.0` next to the
  host's `0.2.x`). Operators: run a clean `npm ci` — a stale
  `node_modules` predating the lock is the known failure mode here.

- **The public triumvirate recipes boot from a fresh clone.**
  `knowledge-miner.json` no longer ships a `syncntn` (Notion) block pointing at
  an org-internal adapter that isn't publicly available — with `NOTION_*` env
  vars unset the block failed recipe load, and with them set it died at spawn
  on the dangling `../syncntn` path. The `scribe` block is dropped for the
  same reason: it hard-required `GEMINI_API_KEY` and a `../scribe-mcp`
  sibling checkout, neither mentioned anywhere in the setup guides — a
  guide-following fresh install always got a crashed miner. Notion and
  Scribe are now add-a-block opt-ins, documented in SETUP.md and
  TRIUMVIRATE-SETUP.md (the miner prompt's tool-name contracts are
  unchanged). `triumvirate.json` declares
  webui Basic-Auth defaulting to `admin`/`admin` (override via
  `WEBUI_USERNAME` / `WEBUI_PASSWORD` in `.env`) instead of bare
  `"webui": true`, which the non-loopback bind guard refuses to start.

- **agent-framework `^0.11.0`** (was `^0.10.0`). Activates `proseRouting:
  "disabled"` for recipes that set it (#100 accepted the key; the runtime now
  implements it — generated prose is never published externally, only explicit
  tools speak), plus AF 0.11's Windows workspace-mount fix and the
  org-acceleration 429 cooldown. Clears the last two standing cross-package
  `tsc` errors — the typecheck is fully clean at this lock.

- Changelog entries now land as per-change fragment files in `changelog.d/`
  (`<slug>.<breaking|added|changed|fixed>.md`), folded into the version
  section at release time — concurrent PRs no longer conflict in
  `CHANGELOG.md`. Editing `## Unreleased` directly still works and is merged
  at the same point.

- **membrane `^0.5.80`** (was `^0.5.78`, lockfile-resolved 0.5.79). Two
  latent cache behaviors the host already configures become ACTIVE with this
  relock: the prompt-cache keepalive (`agent.cacheKeepalive`, on by default —
  previously passed to an adapter version with no such field and silently
  ignored, so idle gaps over the 1h TTL repaid a full cache write on wake)
  and the floating cache marker (incremental prompt caching inside the native
  tool loop, membrane's default-on). Both reduce cost; neither changes
  visible agent behavior. Also clears two of the four standing cross-package
  `tsc` errors (the membrane-typing pair).

- Depend on `@animalabs/agent-framework` ^0.12.0 and `@animalabs/membrane` ^0.5.82 —
  the published versions that implement the active-turn trigger and the
  lane-aware `dynamicHeaders` the wake-cause stamp (#113) relies on; the
  compatibility cast and optional lookup are gone, and an adapter-level test
  proves a stream call carries the origin trio while a complete call carries
  debt only.

### Fixed

- **Prompt-cache keepalive events all go to stderr**, so every one of them lands
  in `service-stderr.log` beside `[inference-refusal]` instead of being split by
  severity across two sinks. Routine `refreshed` events previously went to
  stdout — which the host unit leaves on the journal — so the log an operator
  actually greps showed nothing. Observed on fable-cm 2026-08-23: the keepalive
  refreshed a 523,102-token prefix three times, correctly and with zero cache
  writes, while a monitor tailing `service-stderr.log` reported no activity for
  three hours. A background spender that can't be found in the operator's log is
  indistinguishable from one that never ran.

- Plumb `agent.strategy.compressionRecallBudgetTokens` through recipe validation and Framework strategy construction, with positive-integer validation instead of silently accepting an inert key.

- **Saved recipe snapshots no longer contain resolved secrets.** `loadRecipe`
  substitutes every `${VAR}` — API tokens included — and the host then wrote
  that fully resolved recipe to `$DATA_DIR/.recipe.json` at default file mode:
  plaintext credentials in the exact directory deployments bind-mount and back
  up (found by an external recipe review that verified live tokens in a backed
  up `data/` directory on a production VM). The snapshot now keeps the
  pre-substitution form — `${VAR}` references literal, a URL `systemPrompt`
  kept as the URL — and a resumed session re-runs substitution, validation,
  and the prompt fetch against the *current* environment, so secret rotation
  and remote prompt updates take effect on restart without re-cooking. The
  file is written 0600 and re-chmod'd 0600 on every save. Legacy resolved
  snapshots (no `$unresolved` marker) still load verbatim, with no
  substitution, so a literal `${...}` surviving in prose cannot fail them;
  resuming an unresolved snapshot whose required env var has since disappeared
  fails loudly naming the variable instead of silently starting the default
  recipe.

- **Ephemeral subagents inherit the caller's `proseRouting` mode.** They
  previously always ran AF's `'locus'` default regardless of the recipe, so a
  resident running `proseRouting: "disabled"` still spawned subagents whose
  between-tool-calls prose published live into its open channel as parent
  speech (field-confirmed on a deployed resident, 2026-08-26 — including
  after the recipe adopted `"disabled"`, which reached only the resident).

### Fixed

- **`mcpServers.<id>.source` accepts cook's npm registry form.**
  `validateRecipe` demanded `source.url`, but connectome-cook's source grammar
  also has `{ "npm": "pkg@version" }` — which the shipped knowledge-miner
  recipe uses for its gitlab server, so that recipe failed to load
  (`mcpServers.gitlab.source.url must be a non-empty string`). Exactly one of
  `url` / `npm` is now required; the field remains build-tooling metadata,
  ignored at runtime.

## 0.7.4 — 2026-08-03

### Changed

- **Frontdesk agents ride the adaptive path.** `frontdesk` strategies now
  default to adaptive resolution + kv-stable folding, same as
  `autobiographical` (a recipe can pin `adaptiveResolution: false` to keep the
  old hierarchical renderer). The hierarchical renderer reserves nothing for
  the raw tail and cannot shed summary mass, so a long-lived frontdesk agent
  eventually saturates its fixed context budget into a terminal
  `UncoveredDropError` refusal loop — the 2026-08-03 boter clerk outage.
  Details and deltas:
  - Topic-aware chunking now rides context-manager's `chunkBoundaryHint` seam
    (requires CM ≥0.6.3) instead of a fork of `rebuildChunks` that silently
    bypassed chunk-record persistence and the fail-closed orphan guard.
  - Existing frontdesk stores carry no chunk records (the fork never wrote
    them); context-manager's `migrateChunkRecords` backfills them from L1
    `sourceIds` on first load, so upgraded stores do not re-compress lived
    history. First boot re-plans folds (one-time KV churn, possibly a burst of
    L1 production for the un-summarized frontier).
  - The salience-biased L1 emission order is retired (it was a hierarchical-
    renderer concept); unanswered questions/@mentions are still preserved
    verbatim through the compression prompt.
  - Witnessed chunks now get the base witnessed compression prompt; the fork
    predated witnessed prompts and overrode them.

### Added

- **Every WebUI inspection panel now works per fleet child.** One persistent
  scope dropdown in the sidebar header ("inspecting: …") replaces the
  per-tab pill rows Lessons/Files carried — MCPL, Context, Settings, Pins,
  Health, and the main-pane Context document all follow it, instead of the
  previous split where only Lessons/Files could switch (statefully, via
  duplicated pickers), Context 404'd by mis-sending the child name as an
  `?agent=` param, and MCPL/Settings/Pins/Health were silently locked to the
  fleetmaster. Backed by one generic fleet IPC verb pair
  (`panel-request`/`panel-response`) dispatching into a shared panel layer
  (`src/web/panel-data.ts`) that both the WebUI host and headless children
  run — a new panel op needs no protocol change to work fleet-wide.
  Details:
  - `/debug/context/{,makeup,coverage,curve,preview,maintenance}` and
    `/healthz` accept `?scope=<child>` — the host proxies to the child over
    the fleet IPC and answers with its JSON verbatim (still curl-able;
    connectome-doctor / fleet hub can now watch children through the host).
    `/curve?scope=<child>` passes through to the scoped JSON.
  - The MCPL tab shows the scoped process's **live** loaded servers
    (connection status, tool counts — the long-missing fleet mcpl snapshot)
    above the shared registry file; registry edits stay host-scope (the
    file is one cwd-shared registry, so a "child-local edit" would be a
    lie) and the panel says so instead of hiding the fact.
  - Settings mutations, dry-run previews (single-flight guard now lives in
    the target process), and pin add/remove run inside the scoped child;
    child pins snapshots ship picker candidates (real store ids) since the
    SPA has no window into a child's message store.
  - Scoped WS responses (`lessons-list`, `workspace-*`, `mcpl-list`,
    `settings-state`, `pins-list`) now echo their `scope`, and the SPA
    drops replies that arrive after the operator switched — fixing a
    pre-existing race where a slow child's lessons/files could render under
    another child's header.
  - Child health snapshots include the child's recent provider-call ledger.
- **TUI: context budget gauge.** The status bar's `ctx:` readout and the fleet
  tree's per-agent readouts show `142k/180k` against the *live* runtime budget
  (runtime overrides win over the recipe), and the status segment goes yellow at
  75% / red at 90% — "how close to compression/trouble" at a glance instead of a
  bare number.
- **TUI: fleet view viewport.** The tree now scrolls with the cursor
  (`┈ N lines above/below ┈` markers) instead of clipping past the bottom of the
  terminal — previously a large fleet let the cursor walk below the fold and
  Del:stop targeted rows the operator couldn't see.
- **TUI: fleet view opens with a summary header** — agent counts
  (running/done/failed/cancelled across local subagents *and* fleet children),
  children up/crashed, session cost — plus the active ops alerts in full (the
  status bar only has room for a count).
- **TUI: event timestamps.** Alerts, tool batches, subagent results, wake
  triggers, branch switches, errors and user messages get an `HH:MM` prefix, so
  scrollback read an hour later still answers "when".
- **TUI: root-agent tool completions are visible.** Verbose shows every
  `✓ tool (1.2s)`; terse shows the slow ones (≥2s). Slow *running* tools show a
  live elapsed in the status bar after 5s — "still executing" and "stuck" no
  longer look identical.
- **TUI: the status bar names the worst active alert** (`⚠ 2 ·
  compression-quarantine`), with quarantine and inference-exhausted outranking
  the merely-recent.

### Changed

- **TUI: thinking honors the Ctrl+V verbose toggle.** Terse mode collapses live
  thinking to a counting one-liner (`💭 thinking… ~1.2k tok`) and replayed
  history thinking to one truncated line per block — the toggle's label always
  claimed this.
- **TUI: session-history replay caps at the last 50 messages** (marker points at
  the web UI for the rest) instead of flooding scrollback with the whole session.
- **TUI: elapsed times are humane everywhere** — `5m48s`, not `348s`; the fleet
  tree and both peek views now agree.
- **TUI: peek-proc renders child `ops:alert` events properly** (red `⚠ kind:
  message`, cyan for `-clear`) instead of a dim `· ops:alert` dot line, and no
  longer prints dot lines for per-block/per-round bookkeeping events.
- **TUI: the status-left segment truncates to fit** the terminal width instead of
  shoving the tokens/mem segment off the row.

### Fixed

- `cancel-subagent-result` was missing from the headless runtime's
  subscription-filter exemptions: a parent that narrowed the event stream
  could never see its own cancel confirmations.
- The Vite dev server proxies `/debug`, `/healthz`, `/curve`, and `/files`
  to the running host — previously every HTTP panel fetch 404'd under
  `bun run dev`.
- **TUI: "Branch switched" announcements survive.** The line was printed *before*
  `refreshFromStore()` cleared the scrollbox, so it was destroyed unread.

### Upgrade notes

- **subagents/lessons/retrieval are now opt-in** (they were opt-out, and
  DEFAULT_RECIPE enabled all three). A recipe that omits them ran them under
  v0.7.2 and stops running them on this upgrade — that is the fix for
  "lessons injected despite following the onboarding guide" (Discord issue
  #32) working as intended. A recipe that *explicitly* enables them keeps
  them, deliberately: a defaults change cannot tell old boilerplate from a
  real choice. Before upgrading an existing deployment, run

      bun scripts/audit-module-optins.ts <recipes-and-data-dirs...>

  It reports every explicit enable, every omission that changes behavior,
  and every retrieval-without-lessons combination that would go silently
  inert — and modifies nothing; the decisions stay with the operator.
  Persisted `data/.recipe.json` files are launch-time snapshots, not
  authoritative sources — the audit lists them separately as pointers back
  to the source recipe. Retrieved-lesson injection also moved from the
  system prompt to after the last user message, which keeps the stable
  prefix KV-cacheable.

### Added

- **Operator retrieval traces.** The Web UI now exposes operator-only,
  process-memory retrieval traces at `/debug/retrieval` and a readable
  lesson-selection viewer at `/debug/retrieval/view`, including invoking-agent
  attribution, mechanical candidates, relevance decisions, cache provenance,
  and the exact injected lesson block. Exact conversation/model inputs remain
  opt-in via literal `includeInputs=1`.

### Fixed

- **OpenAI retrieval reasoning effort.** Recipes using `openai-responses` or
  `openai-codex` can set `modules.retrieval.reasoningEffort` independently of
  the primary agent. Unsupported providers fail recipe validation instead of
  receiving an invalid OpenAI-shaped request, and reasoning-enabled retrieval
  requires an explicit model instead of falling through to the Claude default.
  
- **`mcpl_list` reports the live MCPL policy boundary.** Each server now shows
  connected/retrying state, whether its initial policy was established, its
  effective grant, host-masked and deny-by-default capability paths, and the
  separate host-owned `host/command` authority. During a rolling upgrade,
  fields unavailable from an older agent-framework render as `unknown` rather
  than as a misleading empty grant.

## 0.7.3 — 2026-08-01

### Changed

- **Prompt caching enabled on Bedrock for models that support it**
  (Discord issue #35). The previous transport-wide `promptCaching: false`
  was a workaround for "your request did not allow prompt caching" —
  which turned out to be the account-level denial for 3.5 Sonnet v2
  (caching there was preview-only and dropped at Bedrock's GA), not a
  transport property. Caching is now gated per model
  (`bedrockModelSupportsPromptCaching`): on for the Bedrock caching-GA
  lineup (3.5 Haiku, 3.7 Sonnet, Claude 4+), off for the pre-GA families
  (Claude v2/instant, Claude 3, 3.5 Sonnet — matched at the family
  boundary, so bare aliases and `-latest` forms gate the same as dated
  ids; non-Claude Bedrock ids are conservatively off). New recipe field
  `agent.promptCaching: boolean` overrides the gate in either direction
  on any provider, and lands at both layers — per-agent config and
  Membrane's default for internal callers (compression/merge) — for
  accounts/regions whose entitlements differ from the GA table.
  `cacheTtl` is withheld at the host layer on bedrock (Agent Framework
  still supplies its own default downstream; membrane ≥ 0.5.77 strips
  the ttl field at the provider boundary, so the wire request never
  carries it either way). Verified live 2026-07-31: every currently
  invokable Claude on Bedrock (all 4-era; 3.5-era and opus-4-0514 are
  EOL there) writes and reads the cache cleanly. Requires
  `@animalabs/membrane` ≥ 0.5.77 (cache_control ttl strip, stream cache
  usage capture, 4-era inference-profile model mapping); the dependency
  and lockfile are bumped accordingly in this change.

- **Subscription-GC closes carry honest provenance and respect explicit
  opens** (Discord issue #5, the Mythos "channel settings keep resetting"
  mechanism). GC closes are now recorded as `subscription-gc`, never
  `agent-tool`; a channel the resident/operator explicitly opened is no
  longer auto-closed under the *default* budget — a configured per-channel
  numeric budget in `agent_settings.channel_idle_limits` counts as an
  explicit idle lease and still closes at that budget. (The override state
  records no actor — agent, operator, or imported are all possible — so
  receipts say `configured-budget`, claiming no more than the state
  proves.) Pins and policy-opened channels behave as before. Requires
  agent-framework with machine-close provenance; against an older
  framework GC behaves as it did.
- **GC closes emit an operator-side ops receipt** (`subscription-gc-close`
  via the framework ops channel: failures.log + `ops:alert` trace +
  webhook) naming channel, threshold, decision source, and the restore
  action — ids and thresholds only, no content. A durable listening-state
  change no longer looks spontaneous from outside the transcript.

## 0.7.2 — 2026-07-27

### Added

- **`LLM_CALLS_FULL_PAYLOADS` env flag** — retain the raw request on every
  llm-call log entry, not only on refusal/error. Debugging aid; off by
  default (the logs grow gigabytes fast with it on).

## 0.7.1 — 2026-07-26

### Changed

- **Health call stats are now per-call, not cumulative.** The previous version
  rolled everything into two totals (main / compression), which hid exactly what
  you want to see — how an individual turn behaved. Now one row per call, newest
  first: time, origin, messages, fresh input, cached tokens, cached share, cache
  write, output, breakpoints, duration and verdict, with refusals and errors
  highlighted. Cumulative totals for the session remain in the Usage panel.

## 0.7.0 — 2026-07-26

### Added

- **Health panel: recent LLM call stats, split main vs compression.** Aggregates
  the call ledger the client already receives — fresh input, cache read/write,
  **cached share** (cacheRead ÷ input+cacheRead: what fraction of the prompt was
  reused rather than re-read), prefix-reuse rate, output, average cache
  breakpoints, cost, and errors/refusals — separately for `turn~` (main) and
  `aux~` (compression/summarizer). Includes the last 8 fresh-input values per
  group, so a budget descent can be seen trending down.
  - The `~` is honest: origin is inferred from stream-vs-complete (turns stream,
    compression uses `complete()`), not a definitive tag. Stated in the panel.
- **Health panel: context composition of the last compile** — head / raw middle /
  summaries by level / tail, with shares and bars. Sourced from `/healthz`, which
  now carries the strategy's in-process render stats: unlike
  `/debug/context/makeup` this costs nothing and makes no `count_tokens` network
  call, so it is safe on the 15s health poll.

## 0.6.1 — 2026-07-26

### Fixed

- **Pin id picker sourced the wrong ids.** It read `/debug/context/curve`, which
  looked right but isn't: on a live store 0 of 208 raw entries carried a
  `sourceMessageId`, and the 26 entries that *did* have an `id` were summaries,
  whose ids (`L3-544`) are not message ids. Pinning with one would have created a
  pin matching no message and silently done nothing. The picker now uses the
  client's own message list, where `WelcomeMessageEntry.id` is the store id and
  server-sourced rows are exactly those carrying a store `index`; it also gains a
  text/id filter. Caught by checking the endpoint against a real store before
  anyone used the panel.

## 0.6.0 — 2026-07-26

### Added

- **Pins panel** — operator control over protected ranges, using the pin surface
  that already existed in context-manager (`pinRange` / `markDocument` / `unpin`
  / `listPins`). No cm or af change was needed.
  - Three semantics kept visibly distinct rather than collapsed into one "pin",
    because they do different things to the fold plan: **raw** (never folded),
    **max L<sub>k</sub>** (fold no deeper than k; k=0 ≡ raw), and **at
    L<sub>k</sub>** (pinned at exactly k — the frontier cut passes through that
    node).
  - `at L_k` is honored **only** by `foldingStrategy: 'kv-stable'`; elsewhere it
    degrades to raw. The panel detects this and warns, rather than letting a
    request silently mean something else.
  - Ids are pickable from `/debug/context/curve` (~14ms, the cheapest debug
    endpoint and the only one exposing per-entry store ids with a text preview),
    so ranges are selected from the live context instead of pasted by hand.
    Entries without a store id — merged summaries — are omitted, since a pin
    needs a message id.
  - New `request-pins` / `pin-add` / `pin-remove`, server frame `pins-list`,
    broadcast on change like `settings-state`: pins alter what the next compile
    folds, so operators must not hold divergent views. Full-auth only via
    `observerMaySend`'s default-deny. `level` and `maxLevel` together is rejected
    at the wire as ambiguous.
  - Pins take effect on the next compile — no restart — and pair with dry run,
    which is now ~1.6s rather than minutes.

### Fixed

- Dry-run cost text said "~8s"; measured ~1.6s after the context-manager solver
  fixes. Corrected rather than left pessimistic.

## 0.5.4 — 2026-07-26

### Corrected after release

- The `0.5.4` note below claimed the entry projection fixed the 110s stall. **It
  did not.** Re-measuring after the change showed 121,855ms — unchanged. The
  projection cut payload (megabytes → 265KB) and removed the blob-inlining heap
  exposure, both worth keeping, but the time was never serialization. The actual
  cause was an O(members × groupSize) cliff in three kv-control solver loops,
  triggered whenever a head/tail boundary falls inside a deep summary group —
  fixed in context-manager (`1c4c436`, `7f2d5e1`; see
  `docs/incremental-compile-problem.md` §9.3). Measured after that fix: dry run
  **1.56s**, dry run + render **1.69s**, live compile 22.5s → 2.4s.

### Fixed

- **`dry run + show context` was a 110-second agent stall.** Measured 110,348ms
  against ~8s for the numbers-only dry run. `select()` builds the rendered
  entries either way, so the extra ~102s was pure serialization of 353 full
  entries — content the pane never showed, since it truncated every body past
  600 chars. The server now projects to `{i, who, chars, media, truncated,
  text}` with text capped at 1,200 chars; content blocks never leave the
  process and media is counted rather than inlined, which also removes the
  blob-resolution heap exposure `/curve` warns about.
- The cost disclosure was understated by ~20× and in the dangerous direction
  ("seconds… briefly pauses the agent"). It now states that the compile runs on
  the agent's thread and the agent does nothing else meanwhile, quotes the
  measured cost, and notes runs are serialized so a second click is refused
  rather than queueing another pause.

## 0.5.3 — 2026-07-26

### Added

- **Dry-run buttons, and the resulting context in the main pane.** Settings now
  has explicit `dry run` and `dry run + show context` buttons; the latter
  renders the context those settings WOULD produce in a new main-pane view,
  behind an unmissable "dry run — not applied" banner. Entries come from
  context-manager's dry-run select, so it is the actual layout, not an estimate.
- Dry runs report how long they took, and the panel states the cost up front: a
  full compile, seconds on a large store, briefly pausing the agent.

### Fixed

- **Preview no longer fires on every keystroke.** It was debounced-on-input, but
  a dry run is a real compile and `select()` is synchronous — so each one blocks
  the agent's event loop (no heartbeat, no Discord, no MCPL). Typing a budget
  stacked those stalls and made the UI look hung. It is now operator-initiated
  only, with server-side single-flight and a 3s cooldown that returns 429 rather
  than queueing more agent pauses.
- `middleChunkCount` was labelled "middle chunks" but the adaptive picker's unit
  is the MESSAGE (14,057 for a store with 800 chunks). Relabelled "middle
  messages (picker units)".
- The sidebar was `w-72` (288px) and clipped the dense numeric tables; now
  `w-96`, wider still on xl displays.

## 0.5.2 — 2026-07-26

### Fixed

- **Settings preview reported unreachable budgets as fitting.** context-manager's
  `PreviewResult.budgetTokens` is the *rejection* budget —
  `(requested - reserve) * (1 + overBudgetGraceRatio)` — and its `fits` means
  "would not throw `OverBudgetError`", not "fits the budget you asked for". On
  Mythos (`overBudgetGraceRatio: 0.35`) those differ by a third: previewing
  250k reported `fits: true` at 273,828 tokens, a budget the picker had in fact
  exhausted trying to reach. The endpoint now returns an `accounting` block
  separating `fitsRequested` / `withinGrace` / `unreachable`, and the panel
  renders three distinct verdicts (fits / over-requested-but-graced /
  would-hard-fail) plus the full budget derivation.

## 0.5.1

### Added

- **llm-calls logging for every provider**: `LoggingProviderAdapter`, a
  provider-agnostic decorator over any `ProviderAdapter`, wraps the
  openai-codex, openrouter, and openai-responses transports — which
  previously had NO wire visibility (found post-deploy on Mica: zero
  llm-calls files, requests undiagnosable). Full raw request + response
  summary + usage + timing + error per call, size-guarded against
  pathological payloads. Anthropic/Bedrock keep their purpose-built
  logging classes.

## 0.5.0 — 2026-07-26

### Added

- **Context settings panel** (webui `Settings` tab) — live control of the
  agent's compile window, replacing the stop → edit the `framework/state`
  Chronicle slot → start dance. Edits `contextBudgetTokens`, `tailTokens` and
  `transitionPaceTokens`; Apply / reset-to-recipe / revert-edits, plus cancel
  for an in-flight descent.
  - New client messages `request-settings`, `settings-update`,
    `settings-reset`, `settings-cancel-transition`; new server frame
    `settings-state`. No protocol version bump (additive).
  - `settings-state` is **broadcast** to every welcomed client, unlike
    `mcpl-list` — these are live process values, so two operators must not see
    divergent budgets.
  - Mutations are full-auth only for free: `observerMaySend` denies by default,
    so new message types are never reachable by scoped observers.
  - `persist: false` applies ephemerally (live now, reverts on restart) for
    operator experiments. `notify: true` optionally pushes a notice to the
    agent; **off by default**, because the notice is new text in the very
    context being tuned — it invalidates the KV prefix and is itself
    classifier-visible. The agent can always pull current settings via its own
    `agent_settings` tool instead.
  - The panel is explicit about three things that would otherwise mislead:
    raising the budget applies at once but **lowering starts a paced
    convergence** (shown as `converging` / `blocked`, with the blocked reason
    spelled out); only a few keys are hot, so `targetChunkTokens`,
    `headWindowTokens`, `mergeThreshold`, `foldingStrategy` and friends are
    listed under "restart only" rather than offered as controls; and preview
    requires a context-manager with dry-run support, so an older build reports
    "preview unavailable" instead of rendering an empty result.
- **`GET /debug/context/preview?budget=&tail=[&agent=]`** — non-committing
  preview of the fold plan at a hypothetical window. Persists no fold
  resolutions, enqueues no compression, advances no transition bookkeeping
  (the guarantee lives in context-manager's dry-run select). An infeasible
  budget is reported as `fits: false` with per-component diagnostics rather
  than an error — learning a budget cannot work is the reason to preview
  instead of applying and taking the outage. Returns 501 when the resolved
  context-manager predates dry-run support. Requires the `debug` scope.

### Fixed

- `/debug/context/curve` compiled against `app.recipe.agent.contextBudgetTokens`
  — the **stale recipe** value. Runtime overrides live in the `framework/state`
  Chronicle slot and win over the recipe, so the curve was plotted at the wrong
  budget for any agent whose budget had ever been changed at runtime. Now reads
  the live `getAgentRuntimeSettings`, falling back to the recipe.

## 0.4.0

### Changed

- **context-manager ^0.6.0** — the fatal coverage invariant: a compile
  refuses (`OverBudgetError` / `UncoveredDropError`) rather than shipping a
  context with silently-dropped messages, and recall-pair pricing includes
  reasoning carriers (fixes the permanent compile wedge / silent middle loss
  on carrier-bearing stores). Default `overBudgetGraceRatio` is now 0.02.
- **agent-framework ^0.7.0** — host-side recovery for context refusals: the
  OverBudget drain breaker also kicks for `UncoveredDropError`, and a
  `context-refusal` ops alert fires immediately (fleet-watch) with the
  recovery knobs named. Plus the context-settings preview surface and the
  workspace read cap.

### Added

- `compressionMaxTokens` recipe passthrough — cap compression output for
  models with low output ceilings (2c78936).

### Fixed

- **TUI bug sweep** (#64): operator-safety and observability fixes.
  - `/quit` confirm no longer treats arbitrary input as consent — only an
    explicit `y`/`yes` (or re-typed `/quit`) kills fleet children, `d`
    detaches, anything else cancels; a typed-through message is restored to
    the input (paste referents intact) instead of discarded. Ctrl+C now goes
    through the same confirmation; a second Ctrl+C force-quits.
  - `/checkpoint` records the message position and `/restore` branches back
    to it (previously restored to the branch head — rolling back nothing);
    repeat restores at the same position are a no-op, and an unreachable
    position degrades to the branch head with an explicit note.
  - Session switch fully resets TUI observability state (tree aggregator,
    stream subscriptions, per-agent caches) — fleet subtrees no longer
    freeze after `/session switch`.
  - Memory: peek logs / transcripts / scrollback capped, and detached
    renderables are `destroy()`ed so their native text buffers are actually
    freed (the fleet view leaked one buffer per line per 500ms repaint).
  - Agent-name resolution is exact (`shortAgentName`, fork `-d{depth}`
    scheme included) instead of substring matching that cross-wired agents
    with prefix-overlapping names; peek tails no longer clip the newest
    lines; fleet-view kill/restart failures are surfaced; per-round context
    size (`ctx:`) and session totals (`Σ`) are separate status segments;
    synesthete summaries moved off the render path and back off 30s after
    a failed call instead of retrying at 2 Hz.
  - Smaller UX: peek works on finished subagents (final runtime shown),
    fork `done` summaries always print a chat line, Esc/Ctrl+B work from
    the fleet view, paste placeholders survive `]` in the pasted text,
    `/help` documents `/find` and `/branchto`, `/clear` with arguments
    clears.

### Docs

- Synced stale documentation with the current build: repos marked public
  (AGENT-ONBOARDING), `forking-knowledge-miner` → `connectome-host`
  naming, webui default port corrected to 7340, DEV-ENVIRONMENT
  branch/version table refreshed (all feature branches merged),
  LOCUS-ROUTING and both root plan docs marked implemented.

### Changed

- **Tool-bloat reduction**: subscription-gc's `set_channel_idle_limit` /
  `list_channel_idle_limits` tools folded into `agent_settings` as the
  `channel_idle_limits` field (per-entry merge; number / `"off"` /
  `"default"`-or-null to clear), following the reasoning-controls
  precedent. The old tool names remain routable (undeclared), so agent
  muscle memory keeps working; agents just no longer carry the two extra
  tool schemas. `get` also reports read-only `channel_idle_default`,
  `channel_idle_counters`, and `channel_idle_pinned`, preserving what
  `list_channel_idle_limits` exposed. Updates are all-or-nothing: a patch
  with any invalid entry applies none of its entries.
- **GC pins split from agent overrides**: ChannelModeModule now holds
  debounced channels open via an internal `pin_channel_idle_limit` verb
  and a separate pins layer, instead of writing an `"off"` override.
  Consequences: a blanket `agent_settings reset` clears only agent-set
  limits — it can no longer silently re-enable auto-close on a channel in
  debounced mode — and a pre-existing agent override now survives a
  debounced→mentions round-trip rather than being reset to default.
  (Pins persisted by earlier builds as `"off"` overrides stay agent-level
  until the next mode change re-asserts them as pins.)

## 0.3.10 — 2026-07-21

### Added

- **Provider transports**: `provider: "bedrock"` for legacy Claude models
  (3.5 Sonnet 0620/1022, Opus 3) surviving on AWS APAC after Anthropic API
  retirement — AWS_* env credentials, model-ID mapping via membrane, prompt
  caching forced off (legacy models reject `cache_control`; verified live).
  `provider: "openai-codex"` (ChatGPT subscription, device-code login,
  `/fast` toggle) and `provider: "openrouter"` formalized with validation.
- **Bedrock wire logging**: `LoggingBedrockAdapter` writes
  `llm-calls.<iso>.jsonl` on the bedrock path — tool names per request,
  stop_reason + block shapes per response, raw request retained on errors.
- **Prefill-era bot migration**: recipe `agent.formatter: "anthropic-xml"`
  (membrane classic prefill) + `agent.prefillUserMessage` scaffold — together
  reproduce a chapterx borg's exact prompting structure inside a resident
  (first used for the Supreme Sonnet isekai, 2026-07-21).

- Contribution policy: `CONTRIBUTING.md` (how changes land, review process,
  AI-attribution convention, changelog rules — binding for PRs and direct
  pushes, humans and AIs alike) and a PR template.
- CI `changelog` check: PRs touching `src/` must also touch `CHANGELOG.md`,
  opt out with the `no-changelog` label. The publish workflow now refuses to
  release a `vX.Y.Z` tag with no matching `## X.Y.Z` changelog section.
- Release mechanics automated: `npm version <level>` cuts `Unreleased` into
  `## X.Y.Z — date` via the `version` hook (`scripts/release-changelog.ts`),
  and on release tags CI creates the GitHub release with that section as
  its notes — independent of the npm publish job, so notes exist for
  github-clone consumers even when a publish fails.
- **Web UI observability catch-up**: `ops:alert` traces render as persistent
  banner rows in the SPA (compression quarantine, refusal streaks,
  inference-exhausted; `<kind>-clear` stands them down); a Health sidebar tab
  polls `/healthz` for per-agent status, failure streaks, refusal stats,
  runtime settings, and quarantine, and reconciles durable-state alerts on
  connect. New protocol frames `request-branches`/`branches-list` back a
  Chronicle branch-lineage panel opened from the header branch chip, with
  checkout via the existing `/checkout` command path (read-only for
  observers; listing rides the `messages` scope). The `/curve` link now
  lives in the Context panel header.
- **TUI modernization**: `p` on an agent inside a fleet child opens an
  honest per-agent peek — the child's event stream filtered by `agentName`,
  covering the child's root agent and its subagents (sub-subagents of the
  parent), with phase/tokens/task header from the tree reducer. `ops:alert`
  traces from the local framework AND from every fleet child surface as red
  chat lines plus a persistent `⚠ N alerts` status-bar segment; all-clears
  stand alerts down. The token line now shows the session cost estimate
  when priced.

### Fixed

- Dead `PlaceholderPanel` removed from the SPA; stale doc pointers
  (`WEBUI-PLAN.md`, knowledge-miner references) corrected; README now
  documents the web UI, headless mode, and current TUI peek semantics.

## 0.3.2 — 2026-07-14

Retro-filed: 0.3.1–0.3.9 predate the changelog policy and were released
without cutting this file; only the entry below was recorded at the time.

### Breaking (recipe authors only)

- `modules.fleet.children[].recipe` paths now resolve at recipe-load time
  against the **directory of the parent recipe file** (or URL base) rather
  than `process.cwd()`. Absolute paths and `http(s)://` URLs pass through
  unchanged. This makes recipe bundles portable: a parent file and its
  sibling children can live anywhere on disk and be launched from any CWD.

  **Who needs to act**: anyone maintaining a forked or custom
  triumvirate-style recipe that hard-codes child paths with a `recipes/`
  prefix (or any prefix anchored at `connectome-host/`'s CWD). After
  upgrade, `"recipes/knowledge-miner.json"` inside
  `<somewhere>/my-recipe.json` resolves to
  `<somewhere>/recipes/knowledge-miner.json`, which is almost certainly
  not what's intended.

  **Migration**: drop the `recipes/` prefix so the child is referenced as a
  sibling of the parent file (e.g. `"knowledge-miner.json"` or
  `"./knowledge-miner.json"`). No files need to move on disk. The
  in-tree `recipes/triumvirate.json` has already been updated.

  **Unchanged**: `dataDir`, workspace mount paths, and child process CWD
  stay CWD-relative (these are runtime paths, not authoring references).
  `fleet--launch` invocations from the conductor are still matched
  CWD-relative at dispatch time, so existing system prompts that document
  CWD-relative paths continue to work.
