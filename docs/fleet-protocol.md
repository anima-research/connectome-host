# Headless mode & the fleet protocol

Reference for the headless daemon runtime (`src/headless.ts`), the JSONL IPC it
speaks over a Unix socket, and the `FleetModule` (`src/modules/fleet-module.ts`)
that supervises headless children from a parent host.

Headless mode has two jobs in practice:

- **Running a resident.** A single long-lived agent runs `--headless` under
  systemd or launchd with nobody attached to the socket; the WebUI is its
  operator surface (see [`DEPLOYMENTS.md`](./DEPLOYMENTS.md)).
- **Being a fleet child.** A parent host with `modules.fleet` spawns children
  headless, connects to each socket, and folds their event streams into one
  agent tree (see [`recipes/TRIUMVIRATE-SETUP.md`](../recipes/TRIUMVIRATE-SETUP.md)).

This replaces the protocol sections of the original plans, now kept verbatim in
[`history/HEADLESS-FLEET-PLAN.md`](./history/HEADLESS-FLEET-PLAN.md) and
[`history/UNIFIED-TREE-PLAN.md`](./history/UNIFIED-TREE-PLAN.md). Where the code
and the plans disagree, the code wins; the differences are listed in
[`history/README.md`](./history/README.md).

---

## 1. Headless mode

```
bun src/index.ts <recipe> --headless [--exit-when-idle] [--socket-path <path>]
```

| Flag | Effect |
|---|---|
| `--headless` | Start the framework as usual, then run the headless runtime instead of the TUI or the piped loop. Takes precedence over `--no-tui`. |
| `--exit-when-idle` | One-shot: once the host has said `lifecycle:idle` (below) and nothing at all has been in flight for ≥500 ms, a running background script and work that a recipe extension reports (§1.3) included, shut down gracefully with exit code 0. An armed self-restart (`modules.selfRestart`) takes its place and exits 75 instead; if it is cancelled, the host exits 0 once nothing at all has been in flight for 500 ms after the poll, every 100 ms, that sees the cancel. An armed self-update (`modules.selfUpdate`) takes its place too. The host tries the update there, and exits 75 once it switches. While a try can't go ahead, the host stays running, until the update goes ahead or is disarmed. FleetModule never passes this flag. |
| `--socket-path <p>` | Override the socket location. FleetModule never passes this either; it always expects `{dataDir}/ipc.sock`. |

**Put the recipe first.** The recipe argument is the *first argument that does
not start with `--`*, so `--socket-path /x.sock recipe.json` loads `/x.sock` as
the recipe.

**Files in `DATA_DIR`** (default `./data`, resolved against the CWD):

| File | Purpose |
|---|---|
| `ipc.sock` | The Unix socket. A leftover socket is unlinked unconditionally at startup (no liveness check), so run one instance per data dir. A fleet parent won't launch into a dataDir that still has one, or that another of its children is starting or ready in (§4.3). |
| `quarantine.sock` | `connectome quarantine`'s own Unix socket (§1.1), in `DATA_DIR` whatever `--socket-path` says. Only its owner can connect (mode 0600): the host binds it in a private `.q-*` directory beside it and links it into place, without waiting for it, just before `ipc.sock` listens. A leftover socket that nothing listens on is unlinked. A live socket, or anything that isn't a socket, is left as it is, and so is the path when `--socket-path` names it; the host then runs without this socket, and `headless.log` says why. (With that `--socket-path`, `connectome quarantine` would reach `ipc.sock` and take the client's place, so don't give it.) Graceful shutdown removes it only while it is still the socket this host made. |
| `idle-stop.sock` | `connectome stop-if-idle`'s own Unix socket (§1.2), only when the host's environment sets `CONNECTOME_IDLE_STOP=1` and the data directory is a directory of the host's user that its group and others can't write. It is placed as `quarantine.sock` is, from a private `.i-*` directory, and a host given its path as `--socket-path` doesn't start: it says why and exits 1, removing nothing at the path. A fleet never passes `CONNECTOME_IDLE_STOP` to its children. |
| `headless.log` | Appended to; rolled over to `headless.log.1` past 64 MiB, one generation kept. Once the child has loaded its recipe and built its framework, the headless runtime redirects `process.stdout.write` and `process.stderr.write` here, before it logs anything itself, so **nothing structured goes to stdout** — the socket is the only protocol channel. It holds the runtime's own lines (its start, recipe warnings, socket events, shutdown), written through a stream that a fast exit can cut short, and the `console.error` and `console.warn` lines from the moment the data directory is set up (the first 1,000 boot calls kept, any more counted), once the host reaches its headless runtime (a host that fails before that leaves its lines on the descriptors), which `/bug` reads a headless host's errors from (after a live rollover, `headless.log.1` too, back to its marker); `console.*`, which in headless mode is the host's own, writes to the descriptors itself, not through those methods, so those two levels are routed here as well and still print to the descriptors, while `console.log`, `info` and `debug` go to the descriptors alone: for a fleet child, `startup.log`. Each line opens with the time it was written, as `[<ISO time>] `, except the `--- session …` marker and the blank line before it. |
| `headless.pid` | The child's PID; removed on graceful shutdown. Adoption uses the PID persisted in the parent's own state; the parent reads this file only to confirm a leftover belongs to the dead child it tracks before removing it (§4.3). |
| `self-restart.json`, `self-restart.last.json` | With `modules.selfRestart`: a pending `lifecycle--restart` request (stamped with how the process exited), and the last completed one, which the cooldown is measured from. The next process's lifecycle module moves the first to the second at start. |
| `startup.log` | Opened by the *parent's* FleetModule as a fleet child's stdout and stderr, after a `--- launch …` line per launch. The child's `console.*`, which in headless mode is the host's own, writes to those descriptors directly, not through the redirected methods, so every console line the child prints goes to the file the parent opened here, for the child's whole life: a bad recipe, a missing key, an import error, and a fatal error after the redirect. Each line the child writes there opens with the time it was written, as `[<ISO time>] `, except Bun's own report of an uncaught error as the process dies. The parent opens it without waiting for a FIFO's reader, and hands it on only as a regular file that took the launch's header; otherwise the child's console output goes nowhere, and the host's log says why. A link there is followed, when the parent opens the file and when it reads it. A launch that fails after the spawn quotes the end of what the child wrote here during it, or says why it can't, unless the parent is detaching and leaves the child running (§4.3). |
| `mcpl-servers.agent.child.json` | A fleet child's own agent overlay: the servers it deployed and unloaded for itself with `modules.mcplAdmin`. The parent writes it at a launch that finds none there, before the child's start reads it, and names it in `MCPL_AGENT_OVERLAY_FILE`. Its name is never the working directory's overlay's, `mcpl-servers.agent.json`, so it's the child's own whatever its data dir is, the working directory included. A child launched into its data dir before, whose `startup.log` is there, starts from a copy of the overlay in the working directory as it stands at that launch, which every child read as its own before children had their own, tombstones included; a new child starts from an empty one, even in a data dir made for it ahead of time, `.` included, and so does a child from before this version whose `startup.log` is gone. It's made its owner's alone, never wider than 0600, and a copy never wider than the original, since it can hold the tokens its deploys carry. From then on the file is the child's, and the parent's own deployments no longer reach it: empty it (`{"mcplServers": {}}`) to start the child with none of them, since a launch that finds the file gone copies the working directory's again, where the child's `startup.log` is there. Relative `./` args in it resolve against the working directory, which the child shares with the parent. A link someone makes at a child's own overlay file is kept as made. |

**Connection model.** One client at a time; a new connection closes the
previous one. A fleet child's parent takes its connection back (§4.2). On every connection the subscription resets to `['*']` and the
child emits `lifecycle:ready`. A client disconnecting does not stop the child.
A client must keep reading. The child sees only its own queue for a client:
once a write to the client is refused, the child gives it five minutes to
empty that queue, and a client whose queue it still holds then is closed,
with the child's log saying how much was left unsent. What has gone into the
socket's buffers is beyond the child's sight, so a client that stops reading
with no more than that unread isn't closed for it. A client that keeps up is
never closed; one that reads but can't keep up with the events is. A client
the child writes nothing more to, because it was superseded or because it
ended its own side, is watched only while a deadline it already had runs: one
that stops reading with no deadline running stays open until it closes
itself, holding no more than its socket's buffers and the child's queue below
the point where writes are refused.
Framework events from before the first client ever connected — the boot,
including what `create()` replays about a restart (a resumed tune-out epoch,
a fork a stop cut off) — are kept, the first 1,000 of them, and sent to that
first client after its `ready`, each with `replay: true`; if more were
emitted, the replay ends with `lifecycle` `replay-truncated` saying how many
were cut. After that, events emitted while no client is connected are
dropped, not buffered: a later client sends `describe` for a `snapshot`.

**Shutdown.** A shutdown starts on `{"type":"shutdown"}`, on `/quit` sent as a `command`, on SIGTERM or SIGINT, or on `--exit-when-idle`. An agent's armed self-restart (`modules.selfRestart`) starts one too. It waits until the host has said `lifecycle:idle` (below) and nothing at all has been in flight for ≥500 ms, including a running background script and work that a recipe extension reports (§1.3). An update's switch starts one too, whether a person asked for it or an agent armed it (`modules.selfUpdate`). `connectome stop-if-idle` starts one of its own (§1.2).

The child emits
`lifecycle:exiting`; from then on it starts no session switch, and one under
way that hasn't installed its new framework stops at its next step, stopping a
framework it has made rather than starting it (one already installing
finishes). It waits ~50 ms for the line to flush, and for a switch under way
to settle, logging that it waits if the switch is still running then, for as
long as the switch takes: connecting each server is bounded, but an
extension's `register()`, or an MCPL server's tool listing under
`requestTimeoutMs: 0`, isn't. Then it calls `framework.stop()`
(which cancels in-flight streams rather than letting them finish), closes the
server, unlinks the socket and pid file, and exits once `headless.log` has
taken its last lines: 0 (75 for a self-restart or an update's switch), or 1 if `framework.stop()`, or stopping what the switch made, failed. It waits at
most 2 s, then exits anyway with a line on its stderr. What it writes
through `process.stdout.write` and `process.stderr.write` once the log has
ended goes to its stderr too; `console.*` writes to its stdout and
stderr directly, before and after. `graceful: false` only changes the
reason string.


### 1.1 Quarantine socket

`connectome quarantine` (src/cli/quarantine.ts) talks to `quarantine.sock`,
not to `ipc.sock`, so it never takes the interactive client's place, changes
no subscription and hears neither the boot replay nor live events. Any number
of connections may be open. Each hears `lifecycle:ready` (`pid`, `recipe`), and
then only the answers to its own requests. The wire format is JSON Lines, as in
§2. A line over 64 KiB closes the connection, and a connection that stops
reading is closed as §1 describes.

A request is `{type: 'quarantine-request', request, corrId}`, and its answer
is a `quarantine-response` with the same `corrId` (src/quarantine-operator.ts).
A line with another `type` and a `corrId` is answered `status: "refused"`; one
without a `corrId` is logged and dropped.

- `request.agent` names the agent, and only that agent's loaded strategy is
  asked. The answer is `status: "refused"` with `reason`, and the strategy
  isn't asked, when the agent isn't loaded, when its strategy has no keyed
  compression quarantine (context-manager's
  `isKeyedCompressionQuarantineStrategy`), when another agent's context
  manager holds the same manager or strategy, or when the agent's record has
  no namespace. context-manager's binding names a load, not an agent, so this
  is how the host knows the strategy is that agent's.
- `{op: 'inspect', agent, key?, limit?}` answers context-manager's
  `inspectCompressionRefusalQuarantine` as it returns it: the records'
  metadata and the `binding` of the load it read, with no write or provider
  call. A binding whose namespace isn't the agent's is answered `refused`,
  without the records.
- `{op: 'release', agent, key, expectedGeneration, expectedBinding}` answers
  its `releaseCompressionRefusalQuarantine`. An `expectedBinding` naming
  another namespace than the agent's is refused first. The strategy clears
  that one generation of that key only while `expectedBinding` is still its
  current load, and otherwise answers `stale`, `not-held` or another status of
  its own, changing nothing. A release is refused while the host is stopping,
  a session switch is under way or the host is quiesced for a release switch.
  While it runs it counts as an operator's work that changes the session:
  `/session switch` isn't started, and the host's stop waits up to 10 s for
  its answer before it stops the framework. A release still unanswered then
  is logged as having failed to answer, and the stop goes on, exiting 1.
- A read that throws is answered `status: "failed"`, and `headless.log` keeps
  its text. A release that throws may have written, and is answered
  `status: "uncertain"`. The host never retries a release. A release sent
  again is a new request: while that generation is still held at that load, it
  can answer `released`.
- `released` says only that the record is gone: it starts no summary, and says
  nothing of whether the span is compressed or its debt paid.

### 1.2 Idle-stop socket

`connectome stop-if-idle` (src/cli/stop-if-idle.ts) talks to `idle-stop.sock`
(src/idle-stop.ts), not to `ipc.sock`, so it takes no client's place. A
connection carries one request line and gets one answer line, then closes:

```json
{"v":1,"id":"j7","op":"stop-if-idle"}
{"v":1,"id":"j7","result":"busy","reason":"turn"}
{"v":1,"id":"j7","result":"closed","pid":123,"boot":"<boot id>","session":"<session id>"}
```

- The request has exactly the keys `v` (1), `id` (1 to 64 of `A-Z a-z 0-9 _ -`)
  and `op` (`stop-if-idle`). Anything else is answered `refused` with
  `reason` `malformed`, `version` or `op`, and `id` only when the request's
  was valid. A line over 4 KiB is refused `malformed`; a connection that
  sends no line within 5 s is closed unanswered. Lines after the first are
  not read. The client must keep its write side open until the answer has
  come: the host closes a connection whose client has shut its write side
  (`shutdown(SHUT_WR)`, a half-close), so such a client hears nothing, and
  a stop it claimed goes on unanswered.
- The host decides when it reads the request, and never later. `busy`
  (exit 3 from the command) names the first thing in flight: `turn`, `retry`,
  `text`, `command`, `queue`, `gated`, `parked`, `script`, `subagent`,
  `switch`, `operator`, `credential`, `quarantine-release`, `update`,
  `restart-armed`, `quiesced`, `deferred-writes`, `pending-requests`,
  `stream`, `provider`, `budget-hold`, `gate`, `processing`,
  `processing-unseen`, `notices`, `tts-relay`, `web-ui`, `extension`,
  `context-maintenance`, or
  `not-yet-quiet` when the host hasn't sampled 500 ms of quiet (every agent
  idle and nothing in flight, a background script included) since it last saw
  work: an inference start, a text, a command that isn't a read, work an
  extension reports, a session switch's new framework, or a gap of over
  300 ms between its samples. A request looks for the same work as a sample
  does, so work that only a request saw restarts the quiet too. Quiet
  doesn't need a turn to have happened first. The host keeps serving and
  arms nothing.
- `command` covers a line the current `ipc.sock` client has begun and not
  yet ended with its newline, as well as a command being handled, a workspace
  read included. A read doesn't restart the 500 ms of quiet, but one that never
  ends, as on a hung mount, keeps the host busy for as long.
  `processing` is an event queued through `pushEvent` and not yet finished:
  from its `process:received` trace, which agent-framework emits as the event
  is queued, to its `process:completed`, except a `tool-result`, which can end
  without the second. An event whose handling threw never has the second
  either, so it also ends when a later event that is still counted here
  completes, unless that event is an `external-message`: the queue handles
  one event at a time and only an `external-message` goes ahead of older ones,
  so such a completion means everything queued before it has finished. A
  completion of a `tool-result`, or of an event whose `process:received` was
  never seen, such as a coalesced delivery, doesn't end it. The host follows
  these traces from before the framework starts, apart from the boot replay
  it keeps for its first client, so a replay cut at its cap loses none. This
  covers only what `pushEvent` queues: a coalesced delivery, below, is never
  traced as received.
  `processing-unseen` is the one case where that history can't say:
  agent-framework replays only the first 1,000 traces `create()` emitted,
  and when it says it dropped some while events were already queued, one of
  those events may have lost its `process:received`. The host then answers
  `processing-unseen` until the framework has completed an event queued
  after `create()` returned that isn't an `external-message`: the queue
  takes everything queued before such an event first, while an
  `external-message` can go ahead of older events. A `tool-result` whose
  `process:received` the host saw counts here, unlike for a thrown event
  above. Until such an event comes, the host stays busy; stop it the
  ordinary way. `notices` is a post the notices module is making, or anything
  its home has accepted and not yet finished with. The home finishes with a
  notice once its journal says what became of it: `sent`, `not-dispatched`, or
  `uncertain`, as after 5 s without an answer. A home that can no longer write
  its journal is refused instead (`notices-home-failed`, below). `tts-relay` is
  an interruption the voice relay is still handling.
- `web-ui` is a Web UI client's command or workspace read under way, or any
  HTTP request to its server: `/files/`, `/debug/context` and its other routes,
  `/quota`, which can wait for the provider, and the page's own files. A
  request counts until the host has finished with it, also once its tab has
  closed, and until its response has been sent. The page's other work shows under
  the reason it has on `ipc.sock`: a message is `processing`, then a turn; a
  rollback, a suppress, a quiesce or a resume is `operator`; a credential
  action is `credential`. As there, anything but a read also restarts the
  500 ms of quiet. An open tab alone isn't busy, but a page polls `/quota` by
  itself, and such a poll is busy while it lasts. From the claim on, the Web UI
  refuses every message with an error and every page, file and data request with a
  503, until the host has exited. It tells its pages so with `host-detached`, and
  a message written there then stays in the composer. A new connection to `/ws`
  gets that 503 too. An observer that signs in then on a connection made before
  hears the error, and the connection is closed with 1012, so that its page tries
  again until the host is back. A
  message still arriving at that moment isn't seen, since the server gets it
  only once it is whole: it is refused, or its connection closes unanswered.
  A WebSocket answer the client is slow to take isn't counted once the host has
  handed it to the connection, so its end can be cut off.
- `extension` is work that a recipe extension reports (§1.3).
  `headless.log` names the extension.
- `gate` is the event gate holding work. Beside what it is deciding now,
  that is a wake it holds on a timer, as the gate itself lists it
  (`eventGate.upcomingWakes()`): a `debounce` batch, a `judge-batch` in its
  quiet period, a `self-wake` (`skip_reply`'s), and any other kind but
  `heartbeat`, `reminder` and `sleep-end`. agent-framework's own heartbeat
  keeps its ticks and reminders in its file, and they come after a restart. A
  `sleep-end` isn't counted: a pending sleep, and the wake at its end, are lost by this stop
  just as by a restart, and counting it would keep the host up for as long
  as the agent sleeps. An agent's `healthSnapshot()` `upcomingWakes` is read
  too, where it is there, for the same kinds. It is absent when an MCPL
  heartbeat server is configured, whose next tick isn't known here, or when
  agent-framework couldn't read it. Neither is busy: what else the field
  would list is in the gate's list, `pending-requests` or `provider`. When
  the gate's list can't be read, the host answers `refused`, `unreadable`.
- With heartbeat-mcpl 0.4.1, a tick that falls due while the host is down is
  skipped, not made up: the server saves its interval but not its next tick,
  and counts a full interval from each start. So a host stopped more often
  than its interval, such as by a nightly job beside a 24-hour heartbeat,
  never gets a tick. Moving the resident to agent-framework's own heartbeat,
  `modules.heartbeat`, avoids that
  ([DEPLOYMENTS.md](./DEPLOYMENTS.md), "Moving a resident off heartbeat-mcpl"):
  it saves when its next tick is due, and one that falls due while the host is
  down fires once after the next start. With heartbeat-mcpl, a reminder that
  falls due while the host is down isn't
  lost: it is saved with its time, and fires once the server is running again
  and may send wakes, a recurring one once for all the times it missed.
  One whose push the host hadn't answered when it stopped is sent again, so
  the agent can hear it twice. The exception is a reminder that the server
  couldn't save, as its reply to the agent then said: that one is lost, as at
  any restart.
- A limit until agent-framework counts it: as of agent-framework 0.38.0, no
  count the host reads includes a `judge` rule's batch whose model call is
  open. Only `gate_status` shows one, as the `judgeState.judging` of a rule
  still in force, and the host doesn't read that. So a host whose gate has
  any `judge` rule in force answers `busy`, `gate`, whatever its judge is
  doing; remove the rule, or stop that host the ordinary way. A call still
  open from a rule removed just before the request isn't seen: removing a
  rule doesn't end its judge's call.
- A limit until agent-framework traces it: a coalesced delivery, a channel
  message or push that carries `coalesce` (the host offers coalescing to every
  MCPL server, and discord-mcpl uses it for new messages), doesn't go through
  the queue. As of agent-framework 0.38.0 it is handed to the modules
  directly, with a `process:completed` but no `process:received`, and no
  status field counts it. So a request that comes while the modules are still
  handling one can answer `closed`, and what they were doing is cut off: a
  module's `onProcess` that would ask for inference, so no turn runs, or
  `subscriptionGc` (on by default) between resetting a channel's counter and
  closing its subscription, which stays open. The channel message itself is
  not lost: its wake is queued before the modules run. A recipe that sets
  `conversations` (deprecated) is refused, since there a coalesced message is
  lost whole, neither stored nor acknowledged, while its fork is spawned.
- A limit until agent-framework reports it: with a subconscious, a mention
  of the agent in a tuned-out channel starts a 2 s timer that gathers further
  mentions before the reader's turn starts. No status field shows that
  timer, and the stop clears it, so a request within those 2 s can answer
  `closed`: the reader's turn doesn't run, and the message stays stored but
  unread. After a restart, as of agent-framework 0.38.0, no cadence timer is
  armed for a channel registered after boot (agent-framework#900), so the
  reader may not reach it on its cadence either.
- `refused` names why this path doesn't apply: `stopping` (another stop
  started first), `exit-when-idle`, `fleet`, `extensions`,
  `conversations`, `notices-home-failed`, `no-resident`, or `unreadable` when a
  count the host reads can't be read.
- While a session switch is under way, `extensions` isn't answered: the switch
  loads the extensions again, so the host is `busy` until it has finished.
  `exit-when-idle` and `conversations` are answered then too, since they come from
  the command line and the recipe, which no switch changes, and so is `fleet`
  when the session being left had a fleet, whether the recipe or an extension
  registered it.
- `extensions` is a recipe extension that registered no report of its work
  (§1.3), so the host can't tell whether it is busy. `headless.log` names it.
  An extension whose report throws, or isn't a count, is `unreadable`, and the
  log names it and says why.
- `notices-home-failed` is a notices home that failed since the host started,
  in any session, one whose switch failed included: its journal couldn't be
  started or written, or it met another error while handling a notice. A notice
  it accepted may then be missing from the journal or still `intent` there, and
  any queued behind it were skipped, so `closed` would hide that. The host
  answers this whatever else it has in flight, a session switch included, and
  until it restarts: a switch starts a new home, which can work, but sends none
  of those notices. The switch moves the failed home's journal aside, to
  `journal.archived-…` in the same directory. The host's output has a
  `[notices:home] delivery disabled` line with the cause; keep the journal, then stop the host the ordinary way. A
  send that failed or timed out isn't this, since the journal says so, and nor
  is a notice dropped because the queue was full, which was never accepted.
- Otherwise, in the same synchronous step, the host marks itself stopping,
  tells extensions so (`api.stopClaimed`, §1.3), closes the notices home to
  new observations and calls `framework.stop()`,
  without the 50 ms `exiting` wait of §1's shutdown. It has no notices to
  drain, since a home with any is busy; as in §1's shutdown, an alert raised
  by the stop itself isn't posted. It then emits `lifecycle:exiting` with
  `reason: "stop-if-idle"`, refuses every later `ipc.sock` line but
  `subscribe` and `describe` (a `command` with a `corrId` hears
  `command-done` with `refused: true`; a `text` is only logged, since the
  protocol gives a text no answer, and its sender has `lifecycle:exiting`
  first), and answers later requests
  `refused`, `stopping`. A SIGTERM, a `shutdown` or an update's stop in the
  meantime joins this stop rather than starting another.
- Once `framework.stop()` has resolved, its store reads closed and no
  `ops:alert` of kind `store-held-lost` came while it stopped, the host
  removes `ipc.sock`, `quarantine.sock` and `headless.pid`, waits for
  `headless.log` as §1 says, answers `closed` with its `pid`, boot id and the
  session that was active, and exits 0. Otherwise it answers `failed` with
  `reason` `framework-stop`, `store-open` or `store-held-lost`, and exits 1.
  It finishes the same way when the client has gone.
- `closed` says the framework stopped cleanly, not that every accepted
  delivery was persisted. Only the supervisor can tell how the process exited.

### 1.3 What a recipe extension reports

An extension runs its own code, so the host can't see whether it is busy. It
says so itself, in its `register(api, config)`. These heed it:

| What stops the host | Work reported | A count that throws or isn't one |
|---|---|---|
| `connectome stop-if-idle` | `busy`, `extension` | `refused`, `unreadable` |
| an agent's armed self-restart (`lifecycle--restart`) | waits | logged, and doesn't hold it |
| an agent's armed update (`lifecycle--update restart`) | waits, for a fleet child's extensions too | logged, and doesn't hold it |
| `--exit-when-idle` | waits | logged, and doesn't hold it |

Nothing else waits for that work: not SIGTERM, SIGINT, `shutdown` or `/quit`,
not a person's own Restart or Go back (`/update restart`, `/update back`), and
not a session switch. An extension that registers no report holds none of the
last three. `lifecycle:idle` doesn't wait for this work either.

**How the waiting stops wait.** As for a background script: the work must have
been over for 500 ms, and there is no time limit. An armed update's last check,
once its quiesce has ended, asks for the same 500 ms, of a background script
too: work seen during the quiesce makes it try again later. The 500 ms is this
host's own: a fleet child reports only what is at work when it is asked, so work
that ended there just before doesn't hold the update. An extension that hangs, or
always reports work, holds an armed restart or update until the host is stopped
the ordinary way, the agent cancels it, or, for an update, a person's own Restart
takes its place. A fleet child tells an armed update of its own extensions' work, as of
its other work in flight, each time it is asked; work that starts there after the
last ask isn't waited for. A parent's armed self-restart doesn't ask its
children, and stops them as before.

**Where the wait shows.** While an extension holds an armed update, the update's
status names the extension and says since when, and how to get past it: in
`/update`, `connectome status`, the Web UI's Health and the agent's
`lifecycle--update` with `check`. For an armed self-restart, the agent's tools say the
same when it asks for a restart again, or checks. "Since when" is when the
host first saw the work hold that restart or update, or, where only a fleet
child's extension holds it, when the child was first asked and found the work.
A hold ends once the host has found the extension idle at two looks at least
500 ms apart, with no work seen between them. So a break of under 500 ms doesn't
end it, and neither does a longer one that the host didn't see, as during a turn,
or saw at one look only: a fleet child looks only when it is asked. A look at
which the count can't be read says nothing about idleness, so it doesn't end a
hold either. However long the count stays unreadable, the start is kept for as
long as the same restart or update is armed: work seen after that is dated from
the old start, and can look older than it is.

`headless.log` names the extension that a stop waits for, such as `the armed
restart waits for work reported by extension "memory"`, when the wait begins,
with since when and the ways past it. It says so again once an hour while the
wait lasts. When another extension is at work by then, or a wait has ended and
the next one begins, it says so at once, but at most once a minute.
A count that can't be read is logged once for each extension and each restart or
update armed. A fleet child's own `headless.log` names its extension. The
request says when the update was armed, so an update that is cancelled and armed
again is a new one to the child too. A request from a host too old to say so is
known only by its release: "since when" can then date from the cancelled update,
and the child may not log these lines again.

```ts
export function register(api: ExtensionApi) {
  let atWork = 0;
  let saveFailed = false;
  api.reportWork?.(() => {
    if (saveFailed) throw new Error('a review was not saved');
    return atWork;
  });
  const review = async (): Promise<void> => {
    if (api.stopClaimed) return;
    atWork++;
    try {
      const result = await runReview();
      try {
        await save(result);
      } catch (err) {
        saveFailed = true;
        throw err;
      }
    } catch (err) {
      console.error('a review failed:', err);
    } finally {
      atWork--;
    }
  };
  // The strategies and modules it registers all start their work through review().
}
```

`await save(result)` inside a `try` catches a save that rejects and one that
throws before it returns a promise; `save(result).catch(…)` would miss the
second, and the count would read 0 with the result lost. The example takes these
for granted:

- `save()` rejects or throws unless the result is stored. One that only logs its
  error, or resolves to `false`, looks saved.
- `runReview()` failing means there is no result to lose, so the count comes down
  and 0 is right: what it was to review is still stored, for a later try. If it
  can fail with something made and not saved, treat that as a failed save. It
  must not settle while anything it started still runs, such as a child process
  after a timeout.
- `review()` never rejects, so a timer can call it without waiting. The host
  handles no stray rejection: one ends the process.
- Two reviews at once are two in the count, and one's failed save stays on
  record when the other's succeeds. An extension that retries must keep track of
  each unsaved result, and not clear one shared flag when any save succeeds.

The host asks the functions that every extension registered in the
synchronous step that decides, and when it shows an armed restart's or update's
state. It may ask them while other work is in flight,
and it may answer with that work's reason without asking them. Above 0 from any
of them is `busy`, `extension`. For stop-if-idle, an extension that
registered none is `refused`, `extensions`, even if it registers no module or
strategy, since it still runs code. A function that throws, or returns anything
but a whole number of 0 or more (a promise included), is `refused`,
`unreadable`, never taken as idle. An armed restart or update and
`--exit-when-idle` leave such a function out and go by the others, so that a
broken extension can't block an update.

What the author must keep to:

- **Count active work, from its start until its result is saved.** That
  includes work in the background while the chat is free, and a child process
  until it has exited and what it made is saved. Where one piece of work leads
  to another, or to an event for the framework, start that before lowering the
  count. Don't count what is already saved and only waits, such as for the
  agent's next turn: that would keep the host up without end.
- **Cover every instance.** The host makes a strategy for the agent and one
  for each fork, and several can be alive in one agent, so keep the count in
  `register()`, not in one instance, and call `api.reportWork` there,
  before it returns or, if it returns a Promise, as an async one does, before
  that settles. `api.reportWork` throws once `register()` has returned anything
  else, another thenable included, or once the host has seen the Promise
  settle. That can be a few microtasks after it settled, and a call in between
  is still accepted. A session switch calls
  `register()` again, on a module the runtime has already loaded. The host goes on asking
  the functions of the loads before it until the process ends, so work that
  outlived the old session's stop still counts, and a count that is never
  lowered keeps stop-if-idle, an armed restart or update and `--exit-when-idle`
  from stopping the host until it is stopped the ordinary way. A failed save never
  made good does that to stop-if-idle alone.
- **Answer synchronously and cheaply,** without starting anything: return a
  counter. A host that could stop this way also asks about ten times a second,
  and so does one with an armed restart or update, or with `--exit-when-idle`,
  so work it saw end restarts the 500 ms of quiet. It pauses that while an agent
  isn't idle or a turn, a queued event, a script or a subagent, for example, is
  under way, but not for a Web UI request, a notice or context maintenance. Work
  shorter than that can go unseen by those samples, so the quiet is
  no substitute for the count.
- **Never say 0 after a failed save.** Go on counting while the extension
  retries, and throw once it has given up, until the result is saved after all.
  A function that throws holds back stop-if-idle only: an armed restart or update
  goes ahead, and what is only in memory is lost.
- **Start nothing once `api.stopClaimed` is true.** Check it where work starts,
  a timer's or a child process's callback included. Read it from `api` each
  time: a copy keeps its old value. It turns true in the step that claims the
  stop, before `framework.stop()` is called. A `busy` or `refused` answer never
  sets it, nor does a restart or update that still waits, and nothing sets it
  back. The four stops in the table above set it, in the step that goes ahead.
  No other stop does, and a fleet child stopped by its parent's update sees it
  false.

A module's `stop()` comes too late for that last rule. agent-framework 0.38.0
first waits for streams, scripts, a maintenance pass, its event loop and
operators' operations, with no limit here, and even an idle framework took
about 6 ms to get there, so timers run in between. From `stop()` on, an
extension starts nothing either, whatever stop it is; the framework waits for
the promise it returns. A strategy has no `stop()`: its `detach()` comes as the
store closes, and isn't waited for. An extension with neither module nor
strategy hears nothing else.

An older host has neither member, and with extensions stop-if-idle never stops it.
Call `api.reportWork?.(…)`, with the `?.`, so that the extension
still loads there; `api.stopClaimed` is then `undefined`, which reads as false.

---

## 2. Wire protocol

JSON Lines in both directions, one object per `\n`-terminated line.

- The child logs and drops malformed lines. Unknown `type`s and invalid fields
  are logged and **get no reply**, except that a `panel-request` for an op the
  child doesn't know or with params it can't read, and an `update-request` it
  can't read, are answered `ok: false` with why, and a `command` with a
  `corrId` whose `command` isn't a string is answered with its `command-done`,
  with `error`.
- Lines are dispatched as they arrive, without waiting for the previous one to
  finish: correlate replies by `corrId`, not by order.
- Every outgoing object is stamped with `ts: Date.now()` (overwriting any `ts`
  the event already carried).

### 2.1 Parent → child

Types live in `IncomingCommand` (`src/modules/fleet-types.ts`).

| `type` | Fields | Behavior / reply |
|---|---|---|
| `subscribe` | `events: string[]` | **Replaces** the filter (not additive; `[]` blocks every non-exempt event). No reply. |
| `text` | `content`, `from?`, `corrId?` | Pushes an `external-message`, which requests inference; a recipe's wake gate may decline it, and then no turn starts. Without `from`, its `source` is `'headless'`, and the agent is told the message has no channel locus, so a plain-prose reply won't reach a chat surface. With `from: "console"`, as `connectome send` sends it, its `source` is `'cli'`, as batch mode's lines are, with no such note. The row it's stored as keeps its `corrId` (`record:appended`). A received text counts as activity, and stays in flight until a framework has processed it: the next `lifecycle:turn-work-done` and `lifecycle:idle` cover it (their `texts`). In a session switch, a text the replaced framework hadn't taken from its queue, and one the stopped framework refuses, goes to the new session's framework when the host follows the switch. If the switch fails, no framework runs, so those texts stay in flight, neither comes, and an `--exit-when-idle` host doesn't exit on its own. While a switch is under way the host isn't quiet, and a second switch is refused until it has finished, before any session is made or made active. |
| `command` | `command` (e.g. `"/status"`), `corrId?`, `from?` | Runs through the slash-command handler (`src/commands.ts`). With `from: "fleet"`, as `fleet--command` sends it, the operator log records the move, rollback, undo, redo or nudge the command makes as the fleet's; without it, as the headless socket's. `from` is the frame's own word, so it grants nothing: a command refused to the socket's clients is refused whatever `from` says. `/release-provider-wait` is such a command: refused with `from: "fleet"` and without it (see the README's slash commands for who may give it). Each output line comes back as a `command-output` event. With a `corrId`, each line carries it and a `command-done` ends the answer, after any follow-up the command awaits; without one, nothing marks the last line. `/quit` triggers shutdown, after the `command-done`. |
| `shutdown` | `graceful?` | See Shutdown above. |
| `describe` | `corrId?` | → `snapshot` |
| `request-lessons` | `corrId?` | → `lessons-snapshot` |
| `request-workspace-mounts` | `corrId?` | → `workspace-mounts-snapshot` |
| `request-workspace-tree` | `mount`, `corrId?` | → `workspace-tree-snapshot` |
| `request-workspace-file` | `path`, `corrId?` | → `workspace-file-snapshot` (≤5000 lines, with `truncated`, or `error`) |
| `cancel-subagent` | `name`, `corrId?` | → `cancel-subagent-result`. The only way to stop a subagent that lives inside a child. |
| `panel-request` | `op`, `params?`, `corrId?` | → `panel-response`, via the same `runPanelOp` the WebUI runs in-process (§3). |
| `update-request` | `request`, `corrId` | → `update-response`. A switch's request from the install's host (`src/update/quiesce.ts`). `{op: 'quiesce', to, waitMs, since?}` quiesces the child under the switch's reason for `to`. `since` is when the agent armed the update that asks; a person's Restart sends none, and neither does an older host. Then it waits up to `waitMs` for the child's turns to end. A `waitMs` under a second still waits up to a second, agent-framework's least. The answer says whether the child drained, which agents hold a turn, and how many scripts run outside a turn. It carries `operatorHold`, with its `reason` if it has one, when the child was already quiesced under another reason. It carries `inFlight` when the child has work in flight beside the framework's drained, and names that work: where the answer reads drained, turn work that the child's own idle check still counts, such as a text the framework refused that it holds for the next; a session switch; an operator's work; a credential action; subagent runs; work that a recipe extension reports (§1.3), with the extension's name and since when. For a child whose quiesce was ended meanwhile, the answer says that it can't be counted. `{op: 'resume'}` ends the switch's quiesce, and leaves any other. A host also sends `{op: 'resume'}` at its own start to each child that it adopted, since a stop during a switch's try can leave a child holding the switch's quiesce. A request that the child can't read is answered `ok: false`, with why. |

### 2.2 Child → parent

**Framework traces.** Every `framework.onTrace()` event is forwarded verbatim,
subject to the subscription filter: `inference:*`, `tool:*`, `usage:updated`,
`ops:alert`, and so on.

**Events added by the headless runtime:**

| Event | Payload | When |
|---|---|---|
| `lifecycle` (`phase: "ready"`) | `pid, dataDir, recipe, idle, turnWork, agent` | On every socket accept, sent before the parent's `subscribe` can arrive. `recipe` is the recipe's display name, not a path. `idle` is whether the host has said `lifecycle:idle` since its last `inference:started` or `text` received and is still quiet as that idle reads it: every agent idle, with nothing in flight but a background script. When it has said idle and isn't quiet, the quiet that follows brings a new `lifecycle:idle`. `turnWork` is whether turn work is in flight as the client connects (the next row). `agent` is the name the framework runs the recipe's agent under (the recipe's, else the session import's, else `agent`), the one whose `inference:speech` the socket carries. A parent that sends texts on this connection counts them from zero. |
| any framework trace, with `replay: true` | the trace's own fields | To the first client only, right after its `ready`: the events from before it connected, oldest first. Timestamps are the events' own; `ts` is the send time. |
| `lifecycle` (`phase: "replay-truncated"`) | `dropped, kept` | After that replay, only when the boot outran the 1,000 kept: how many events were cut after them. |
| `lifecycle` (`phase: "turn-work-done"`) | `texts` | When, after turn work the host has seen (an `inference:started` of an agent that isn't a subagent's, a `text` received, or turn work in flight at a poll or at a client's `ready`), no turn work has been in flight for ≥500 ms. An armed self-restart isn't turn work. Turn work is a turn of an agent that isn't a subagent's run (one assembling, or waiting to retry, included), a wake on its way to a turn, a text whose processing (its modules' `onProcess`) is under way, or an event on the framework's queue. A running background script or subagent run isn't turn work, though a subagent's own request, counted host-wide among gated or parked wakes or on the queue, briefly is. A wake a recipe's wake-gate debounce holds isn't seen: agent-framework 0.30.0 doesn't count it, so `turn-work-done` can come before that turn. `texts` is as for `lifecycle:idle`. Fires once after each stretch of turn work the host sees. Where a stretch ends in `lifecycle:idle` too, `turn-work-done` comes first, since quiet holds only once turn work has ended. |
| `lifecycle` (`phase: "idle"`) | `texts` | When, after at least one `inference:started` or `text` received (or once a self-restart is armed), every framework agent has read idle with nothing in flight but a background script left running for ≥500 ms. An `inference:started`, a `text` received, arming or cancelling a self-restart, or a client's `ready` that reports turn work or finds the host not quiet after its idle, starts the 500 ms again. `texts` is how many texts the host has received on this connection, all of which this quiet covers. Nothing in flight means no turn the framework counts alive (one assembling, or waiting to retry, included), no gated wake, no event on the framework's queue, no `text` whose processing (every module's `onProcess`) is still under way, no subagent run, and no operator's work still under way: a `command`'s follow-up (such as `/newtopic`'s summary), from whichever entry sent the command; a credential action (such as `/auth login` waiting for its code to be entered, which the Codex subscription's login gives up on after 10 min by default); and an action that holds a session switch off (the Web UI's session-changing actions, a session-changing `panel-request`, a release switch's `quiesce`). A background script left running doesn't hold it: in agent-framework 0.28.0, a script that ends cleanly wakes no one. A text a recipe's wake-gate debounce holds isn't seen: agent-framework 0.30.0 doesn't count it, so the idle can come before that turn. Fires once, and again only after the next `inference:started` or `text` received, or a client's `ready` that finds the host not quiet. A text a wake gate declines still ends in an idle, once nothing has been in flight for 500 ms after its processing; texts that arrive together share one. |
| `lifecycle` (`phase: "exiting"`) | `reason` | `shutdown:graceful`, `shutdown:immediate`, `command:/quit`, `SIGTERM`, `SIGINT`, `exit-when-idle`, `self-restart`. A crash emits nothing. |
| `inference:speech` | `agentName, content` | Primary agent only: the text of an inference round that ended without tool calls, without its thinking or any other block; `""` for such a round with no text. None for a stream whose `inference:started` is `silent`, such as a silent heartbeat's. Used by `fleet--relay`. |
| `record:appended` | `sessionId, branchId, entry` | When the record of the transcript's agent (the framework's first) stores a row: `entry` is the row as the Web UI shows it (`WelcomeMessageEntry` in `src/web/protocol.ts`), with its index and id, and as `sentAs` the `corrId` of the `text` it came from. Traces don't tell of an agent's own turns or its tool results, and this does. |
| `record:changed` | `sessionId, branchId` | Within 100 ms of any other change of that record, which a reader then reads again with the `history` op: a move to another session or branch, an undo or a redo, a row edited or removed, or a long body stored as several rows. Changes close together are told once. |
| `command-output` | `text, style, corrId?` | One per line of a `command` reply, carrying the command's `corrId` when it had one. A response, not telemetry (see below). |
| `command-done` | `corrId, error?, refused?` | The end of the answer to a `command` that carried a `corrId`, with `error` when the command threw, and `refused: true` when `/update` answered that it didn't do what was asked; its lines say why. Only `/update` marks an answer so, and another command's refusal, such as `/session new` or `/session switch` while a switch is under way, ends with a plain `command-done`. `/update` marks it for its refusals, such as an install with nothing newer offered, a restart whose turns didn't end in time or a `back keep` for a Go back no longer offered, for words it doesn't take, for a check whose read of the registry failed, and for `back` alone when it can't read the Go back offer or asks a host that isn't an install. |

**Responses** — `snapshot`, `lessons-snapshot`, `workspace-mounts-snapshot`,
`workspace-tree-snapshot`, `workspace-file-snapshot`, `cancel-subagent-result`,
`panel-response`, `update-response`, `command-done` — each echo `corrId`; `command-output` lines answer a
`command` and carry its `corrId` when it had one. A response goes only to the connection that sent the
request: if that connection closes or is replaced while the work is pending,
the reply is dropped and `headless.log` records its type and the reason.
Shapes are in `fleet-types.ts`. A
snapshot looks like:

```jsonc
{"type":"snapshot","corrId":"agg-1","asOfTs":1727700000000,
 "child":{"name":"<recipe.name>","pid":123,"recipe":"<recipe.name>","startedAt":1727690000000},
 "tree":{"nodes":[/* flat AgentNode[] with parent pointers */],"callIdIndex":{"<callId>":"<agent>"}}}
```

`child.name` is the recipe's display name; the parent keys children by the
name it assigned.

### 2.3 Subscription filter

`matchesSubscription` in `fleet-types.ts`:

- `*` matches everything but `record:appended` and `record:changed`: a client
  that doesn't know those would pass whole messages on, so it gets them only by
  naming them. An exact string matches that type.
- A pattern ending in `*` is a prefix match (`tool:*` covers `tool:started`,
  `tool:completed`, `tool:failed`). There are no mid-string globs.
- `lifecycle` is one event type with a `phase` field — subscribe to
  `lifecycle`; `lifecycle:*` does **not** match it.

The ten response types — the nine `corrId` replies and `command-output` —
bypass the filter, so a `command` gets its reply even under `[]`. `lifecycle`
and `inference:speech` do **not**; a narrowed subscription must list them.

---

## 3. Panel ops

`PANEL_OPS` in `src/web/panel-data.ts` — the shared operator-panel layer that
both the WebUI host and headless children run, so a new panel works fleet-wide
without a protocol change.

`runPanelOp` never throws: failures come back as `{ok:false, error, status}`
(400 bad op/params, 404 unknown agent, 429 preview cooldown, 501 unsupported
by the installed libraries). `params.agent` defaults to the primary agent.

| Op | Params (besides `agent`) |
|---|---|
| `history` | `beforeIndex?`, `limit?` (default 200, at most 500), `scopes?`. The record of the transcript's agent, whatever `agent` says: `{agent, sessionId, branchId, entries, startIndex, totalCount}`, ending before `beforeIndex`, or the newest rows without one. `scopes`, an observer's, leaves out what they don't cover. 409 while a session switch is under way |
| `mcpl` | — |
| `tool-classes` | — (`agent` scopes to that agent's tools; omitted = every tool offered, not the primary agent) |
| `settings` | — |
| `settings-update` | `contextBudgetTokens`, `tailTokens`, `transitionPaceTokens`, `immediate`, `persist` (default true), `notify` |
| `settings-reset` | `keys?`, `persist`, `notify` |
| `settings-cancel-transition` | — |
| `pins` | `withCandidates` |
| `pin-add` | `firstMessageId`, `lastMessageId`, `name`, `level`, `maxLevel`, `kind`, `withCandidates` |
| `pin-remove` | `pinId`, `withCandidates` |
| `health` | — |
| `quota` | — |
| `context-makeup` | — |
| `context-coverage` | — |
| `context-curve` | — |
| `context-preview` | `budget` (required), `tail?`, `render?` — serialized, with a cooldown |
| `context-maintenance` | — |
| `debug-context` | `injections` (`true` is **not** transparent: it may run inference or MCPL hooks) |
| `media` | `messageId`, `path` (`<n>` or `<n>.<m>`); images only |

---

## 4. The fleet module

### 4.1 Recipe schema

`"fleet": true` attaches the module with no children and **no allowlist** —
the agent may launch any recipe. The object form:

```jsonc
"modules": { "fleet": {
  "children": [{
    "name": "miner",                  // required, unique
    "recipe": "knowledge-miner.json", // required; relative → the parent recipe's directory (or URL base)
    "dataDir": "./data/miner",        // default ./data/<name>, CWD-relative
    "env": { "K": "v" },              // merged over the parent env; recipe-only
    "subscription": ["lifecycle", "inference:speech", "tool:*"],
    "autoStart": true,                // default true; false = allowlisted but not launched
    "autoRestart": false,             // default false
    "noteDirectMessages": false       // default false; true = note for the parent's agent what a person writes to this child (§4.8)
  }],
  "allowedRecipes": ["recipes/*", "https://trusted.example.com/*"],
  "childCommands": ["/newtopic"],     // default no limit; limits fleet--command to commands that read, and these (below)
  "defaultSubscription": ["*"],       // default ['*']
  "socketWaitTimeoutMs": 15000, "readyTimeoutMs": 10000,
  "gracefulShutdownMs": 10000, "sigtermEscalationMs": 5000
}}
```

Validation rejects a mid-string `*` in `allowedRecipes` (only a bare `*` or a
trailing `*` is allowed — `"recipes/*.json"` fails).

**Paths.** `children[].recipe` resolves at recipe-load time against the parent
recipe file's directory (or URL base); absolute paths and URLs pass through.
`dataDir`, and any `recipe` the agent passes to `fleet--launch`, resolve
against the CWD. A `dataDir` is kept and compared resolved, a restored
record's too, so `data/x/` and `data/x` are one directory. Resolving is
lexical: a path through a symlink is another directory's path.

**Allowlist.** Active when `allowedRecipes` is set or any child is declared; it
then contains `allowedRecipes` plus every declared child recipe (including
`autoStart: false` ones). A launch outside it returns a tool error telling the
agent to ask the user to extend `allowedRecipes` — there is no interactive
prompt. autoStart, autoRestart and `fleet--restart` bypass the check.

**Child commands.** Without `childCommands`, the agent's `fleet--command` sends
a child any slash command but `/bug`, which only a person runs. That includes
`/puppet`, `/undo` and `/session delete`. With `childCommands`, it sends only
commands that read, and the ones listed; `[]` allows only those that read:
`/help`, `/status`, `/usage`, `/history`, `/find`, `/lessons`, `/branches`,
`/tools`, `/recipe`, `/session list` (or `ls`), `/auth status`, `/fast status`
and `/update check`; and, with nothing after them, `/session`, `/auth`, `/fast`,
`/update`, `/budget`, `/checkpoint` and `/restore`. The tool's description then
lists what is allowed. Any other command but `/bug` returns a tool error that
lists it too and tells the agent to ask the user.

An entry is a command or a command and its action, and allows it with anything
after it: `"/auth refresh"` allows that action, `"/auth"` all of them. So leave
out the commands that read: `"/session"` as an entry also allows
`/session delete`, and its short form `/session rm`. An entry matches whole
words, spelled and cased as it is: `"/session delete"` doesn't allow
`/session rm`, nor `"/quit"` `/q`. The commands above that may have anything
after them are taken as entries too. The others are:

- `/puppet`, `/undo`, `/redo`, `/checkout`, `/branchto`, `/newtopic`, `/nudge`,
  `/checkpoint`, `/restore`, `/budget`, `/export`, `/quit`
- `/fast`, or its `on`, `off`
- `/auth`, or its `login`, `refresh`, `recheck`, `token`
- `/session`, or its `new`, `switch`, `rename`, `delete`
- `/mcp`, or its `list`, `add`, `remove`, `env`

The load refuses any other entry, `"/update"` and one with an argument included,
and doesn't quote it: the parent's agent reads the list, so to allow a token's
replacement, list `"/auth token"`, never the token. If an action comes from the
environment, write the space in the recipe, `"/auth ${ACTION}"`: an empty value
then stops the load, where `"/auth${ACTION}"` would become `"/auth"`.

With `/puppet`, the parent's agent can run a tool as the idle child's agent, and
the call and its result are stored in the child's window. The child's own tool
restrictions still apply; the parent's don't follow the call into the child.
`/mcp` and `/mcp list` aren't among the commands that read, because they print
the entries of the working directory's `mcpl-servers.json`, `env` values
included, and a child shares that directory with its parent. `/mcp add`,
`remove` and `env` edit that file. The commands that read can still show private
content: `/find` searches tool calls and results too, and `/auth status` shows
the code of a pending login.

The list is one for all the parent's children. It doesn't cover the commands
that a person sends a child in the Web UI, nor what another client writes to the
child's socket.

### 4.2 Agent tools

| Tool | Input | Summary |
|---|---|---|
| `fleet--launch` | `name, recipe, dataDir?, subscription?, autoRestart?` | Spawn a headless child; resolves once it reports `ready`. Agents cannot pass `env`. |
| `fleet--list` | — | One row per known child. |
| `fleet--status` | `name?` | Detailed record (shows the *requested* subscription, before the forced union below). |
| `fleet--send` | `name, content` | Send a `text` command. |
| `fleet--command` | `name, command` | Send a `command`: any but `/bug`, or only those that `childCommands` allows (§4.1); returns immediately — output arrives as `command-output` events (see `fleet--peek`). For a command that the fleet sent, `/auth` leaves out the credential's two messages, which can hold the provider's words. |
| `fleet--peek` | `name, lines?=50` | Last N events from the child's 500-event ring buffer, each without a failure's own text: an `error` or `attemptError` at any depth that holds text or an object reads `"left out"`, but for a `tool:failed` event's own `error`, which shows, and `stack`, `providerErrorCode`, an alert's `message` and `data`, and an `errorType` of `safety` are left out. The buffer keeps no streamed chunk (`inference:tokens`). When a round with text ends, this host puts its text into the buffer as an `inference:round_text` (`agentName, content`), just before the event that ended the round. Where the child then sends an `inference:speech` for that round, the speech takes its place. A round whose start this host didn't see has none. A reply that the provider refused at its end can still show in either. A `note` in the result says so. The buffer keeps each event that it holds whole, and holds no `panel-response`, which goes only to its request. |
| `fleet--kill` | `name` | `shutdown`, wait `gracefulShutdownMs`, SIGTERM, wait `sigtermEscalationMs`, SIGKILL. |
| `fleet--restart` | `name` | Kill, then relaunch with the same recipe, dataDir, subscription, `env` and `autoRestart`. Cancels a pending automatic restart and starts a fresh retry budget (§4.6), as a `fleet--launch` of the same name does. |
| `fleet--relay` | `from, to, prefix?` | Send to `to` the last `inference:speech` this host has had from `from` since its connection to `from` last opened. Refused when that frame is `""`, a round with no text, and while this host has no connection to a `from` that may be running (below). |
| `fleet--await` | `names[], timeoutMs?=300000, requireAll?=true` | Block until the named children emit `lifecycle:idle`; fails fast on crash/exit and on a child it can't reach (below), partial result on timeout. A child counts as idle while its last `lifecycle:idle` came after its last `inference:started` and covers every `text` this host has sent it on the connection (`texts`), read again on each of its events and every 200 ms. An idle with no `texts`, from an older child, counts. A text a wake-gate debounce holds can be covered before its turn (the idle row). An adopted or reconnected child counts as idle when its `ready` says `idle`. An await already waiting counts a child that went idle and then exited, was restarted or lost its connection; one that exits before going idle fails the wait, and so does an await begun after a child has exited. An await begun on a child this host has no connection to counts no idle from before the loss: only one its next connection brings. A `command` isn't work: an await before a command's turn starts answers from the earlier idle. |

**A closed connection.** A running child's connection is its parent's. When a `ready` child closes it without having said `lifecycle:exiting`, as it does on its deadline for a parent that stopped reading (§1) or when another client connects, the parent connects again at once. The new connection is the child's only once its `ready`, the first line a child writes to each connection, names the recorded pid, within 3 s for the connect and 3 s for the `ready`; until then nothing it carries reaches the parent's record of the child, and the parent then sends `subscribe` with the child's subscription. That closes any other client connected then, so a client attached to a fleet child by hand loses its connection as soon as the parent's comes. The parent doesn't connect again while it is stopping, detaching included, while it is stopping or restarting that child, or once it has seen the child's process end. A connect that fails is logged with its reason. Nothing tries again in the background: each `fleet--send`, `fleet--command`, `fleet--relay` and `fleet--await` for the child, and each of the release switch's `update-request`s to it (§2.1), finding no connection to a child that may be running, tries to connect once, and answers with the reason only if that fails too; one that finds a connect already under way waits for its outcome instead, unless, as for a `fleet--await` already answered by its other children, its answer stops turning on it. If the connection closes again within 30 s of a connect's `ready`, the parent leaves it closed, since another client may hold it, and logs that; until 30 s after that close, those four tools make no connect of their own: unless a connect the switch started is under way, they answer at once, saying so and from when they try again, a `fleet--relay` once a connect under way to its other child has ended. The switch's requests still try then, since a switch sends a child three at most, and a child whose resume can't be sent stays quiesced. A Web UI panel's request (§4.8) doesn't try, since panels poll: it answers 502 with the child's state. A child's reply made while the parent had no connection didn't reach it, so each connect forgets the child's last reply, and `fleet--relay` from it waits for the next one. While the parent has no connection to a child that may be running, `fleet--relay` from it refuses to pass on the reply it holds, which may not be the latest, until it has seen the child's process end.

The conductor is not fed fleet state in its context and is not woken by fleet
events; it learns about children by calling these tools.

### 4.3 Launch

A child is `<process.execPath> <process.argv[1]> <recipePath> --headless`,
spawned detached with env `{...process.env, ...env, AGENT_TIMEZONE, DATA_DIR, CONNECTOME_UPDATE_CHECK=0, MCPL_AGENT_OVERLAY_FILE}`,
less `CONNECTOME_INSTALL_ROOT`, so a child is never an install's host, and `CONNECTOME_FLEET_BEGIN`, which the fleet sets again for a gated child, and
no `cwd`, so it runs in the parent's working directory.
The parent waits for the socket file, connects, sends `subscribe`, and waits
for `lifecycle:ready`.

**Failed launch.** Transient missing-socket and connection-refused errors are retried while the child sets up its socket. `socketWaitTimeoutMs` is checked between attempts, and each connect has its own 3 s timeout, so the final error can come up to 3 s after that deadline. A child that exits while its socket file is present, or after a refused connect, is reported as exiting before the parent could connect, with the refusal, since the file may be one a killed predecessor left. On a failure to keep the child's record at its spawn (§4.5: the store's write, its sync, or the children file), to set up the socket, `subscribe` or become ready, the parent sends SIGKILL to the process this launch spawned if it is still running (unless the parent is detaching, which leaves it running; a child the parent hadn't told to begin yet (§4.5) ends with the parent instead, having done nothing), then waits up to 2 s to observe its exit before returning the error. Unless the parent is detaching and leaves the child running, the error then quotes the end of what the child wrote to `startup.log` during this launch (§1), which names the cause when the stage can't, such as a recipe error or a missing key: its last 20 lines, at most 2,000 characters as printed, under a line naming the file, without escape sequences or control characters other than tab and newline. The parent reads the file as it sees the child exit (or, if it sees none, as it returns the error), since from then on the record allows another launch of the name, whose header and output come after; output written after the parent sees the exit, by anything that inherited the child's descriptor, isn't quoted. If the child wrote nothing, the error says so. A file shorter than where the launch began is quoted from its end under a line saying it was truncated, so what it holds may not be this launch's output. Another file at that path, such as one a link there names by then, isn't the file the child was given, which it goes on writing to through the descriptor it inherited, so the error says it was replaced and doesn't read it. When there's nothing to quote from, the error says why, with the error code where a call failed: when the child started, the parent couldn't open the file, found it wasn't a regular file, such as a FIFO there, or couldn't check it or write the launch's header to it, so the child's console output wasn't kept, which the host's log also says at the launch; or the file, when it's read, isn't a regular file or couldn't be read. A spawn that starts no process (Bun 1.3.14 and 1.4.3, Linux) either reports an error on a later tick, with no pid and no exit to follow, for a runtime that isn't there or that the parent may not run (`ENOENT`, `EACCES`), or throws, for a runtime the system can't execute (`ELOOP`, `ENOTDIR`, `ENOEXEC`), a NUL byte in an argument or an env value, an environment too large (`E2BIG`) or a bad descriptor. Either way the launch ends at once with the spawn's own error and its code, cut before any value it refused, since an env value may be a secret and the record's `exitReason` is saved. The parent then has nothing to stop or wait for, and records the child as `crashed` with that reason, so the name can be launched again. No automatic restart is tried, and for a child with `autoRestart`, `autoRestartStopped` says so. The error's way on follows the cause. A runtime that can't be started is for whoever runs the parent to fix, and calling `fleet--launch` again fails the same way until then. `fleet--launch` refuses a `name`, `recipe` or `dataDir` holding a NUL byte before anything starts, naming that field, as it does a missing one, and it drops env from the agent's input. So a value the spawn refuses comes from the parent's own configuration, such as an env value in its recipe, and only whoever runs the parent can change it, which takes effect when the parent restarts. Anything else, such as a limit the parent ran into, may not recur, and the error's step is `fleet--restart`, which keeps the record's env where `fleet--launch` drops it. A spawn that reports neither, starts no process and never binds the socket is reported the same way at the socket's timeout, as when the child's runtime can't be found. An error reported for a child that did start, such as a kill that failed, goes to the parent's log and changes nothing. The record's `exitReason` keeps the failure, without the quote, beside the exit (`child did not become ready: … (exit: SIGKILL)`), whichever came first. If termination remains unconfirmed, the error says so and the record stays `starting`, blocking another launch of that name until the exit is observed. The SIGKILL is a signal death and does not trigger autoRestart (§4.6), so a start the parent had to stop ends automatic restarts until a manual `fleet--launch` or `fleet--restart`, and `autoRestartStopped` says so, as it does for a signal from anywhere else; a child that exits non-zero on its own remains eligible under that section's conditions. An adopted process (§4.5) that fails its readiness check is not killed: it is left running. At the parent's start, its record stays blocked (`starting`, with the failure in `exitReason`); when a launch's own adoption fails, the record is left as it was, and the launch refuses with the leftover artifacts named.

**Interrupted launch.** A launch that starts while the parent is shutting down is refused at once. Otherwise every launch yields while it loads the recipe and reconciles leftovers, and it is refused, with nothing spawned, if during that time the parent began shutting down, a `fleet--kill` was acknowledged on the generation it replaces (a restart counts from its own start), another launch replaced that generation, or, for an automatic launch, its restart was cancelled; the error names which. A kill that fails (not attached, death unconfirmed) reports its error and refuses nothing. If the launch was adopting a living child, it stops that child rather than leave it unowned, unless it was refused because the parent is detaching. While one launch adopts a child, another launch of that name is refused, since the child keeps only its latest client. These checks guard the spawn: once a launch has spawned, a kill or shutdown acts on the new child like any running one.

**Leftover artifacts.** A launch never spawns into a dataDir that still holds
`ipc.sock` or `headless.pid`. If the parent tracks a child of that name with
the same dataDir and recipe, it first retries adoption (§4.5) when the record
allows it and the PID and socket look alive. Failing that, it removes the two
files only if the tracked PID is confirmed gone, `headless.pid` holds exactly
that PID, and the socket is absent or refuses connections. The refusal check
runs under `node`; a missing `node`, a timeout or any other answer leaves the
files in place. If either file remains, the launch is refused, naming the file
and what can help: with the parent's record of that name in the dataDir,
`fleet--status` and launching again with its recipe, which reattaches once that
child has finished starting and clears the files once the parent can confirm
they're a stopped child's; with another child's record there, that child's
name; with none, another `dataDir` or the host's operator. A parent with no
record of the child never removes them; an operator has to. A launch is also
refused while another of the parent's children is `starting` or `ready` in the
same dataDir and its pid is in use, since that child may be running there
before its files show it. That holds for every launch: a `fleet--restart`, an
automatic restart, whose refusal `autoRestartStopped` records, and an
autoStart. So is a launch of a name whose record the parent isn't attached to,
such as one restored at its start whose child hasn't answered yet, while that
record says `starting` or `ready` and its pid is in use, whatever dataDir it
gives: it would start a second process beside that child, or leave it running
untracked. These checks narrow races but are not a cross-process lock.

**No subfleets.** Every launch path first loads the child recipe in the parent;
if it declares `modules.fleet` (`true` or an object), the launch is refused
before any process starts. If the recipe can't be loaded at all, the check is
skipped and the normal spawn-time failure surfaces instead. Depth-1 keeps the
cross-process agent tree tractable; rationale in
[`history/UNIFIED-TREE-PLAN.md`](./history/UNIFIED-TREE-PLAN.md) §6.

### 4.4 Subscription floor

Every `subscribe` the parent sends passes through `sendToChild`, which adds
any event the tree reducer needs that no existing pattern covers. That set,
`REDUCER_REQUIRED_EVENTS`, is derived from the reducer's handlers in `src/state/agent-tree-reducer.ts` — adding a handler
extends it with no recipe edits — plus the events the host forces:
`usage:updated`; `window:undone` and `presentation:retracted`, at which
the Web UI reads the child's panels again; and `inference:started`,
`inference:stream_resumed`, `inference:tokens`, `inference:tool_calls_yielded`,
`inference:completed`, `inference:failed`, `inference:aborted` and
`inference:exhausted`, from which this host assembles each round's text for
`fleet--peek`; and `record:appended` and `record:changed`, which the child's
chat tab in the Web UI shows and `fleet--peek` leaves out. A recipe's `subscription`
therefore means "events I want *in addition to* what rendering needs".

**Not forced:** `lifecycle` (needed by `fleet--await`), `inference:speech`
(needed by `fleet--relay`) and `ops:alert`. A narrowed recipe must list the
ones it wants. `command-output` needs no entry: it bypasses the child's filter
(§2.3).

### 4.5 Persistence, adoption, detach

- **Persistence.** On every status change the module writes each child's
  record (recipe path, dataDir, socket, pid, status, timestamps, exit info,
  subscription, autoRestart) to its module state in the current session's
  Chronicle store, from the moment a launch spawns the child, and syncs that
  first write to disk at once through the store sync its host gives it
  (`setStoreSync`). While it adopts children on start, it writes once, when
  every child it takes back is in its map, since a write before then would
  record the rest as gone. Env overrides are runtime-only and never persisted:
  an adopted child recovers them from the current configured child with the
  same name, recipe and dataDir, `autoStart: false` entries included, and a
  mismatch logs the differing fields and withholds the overrides, without
  logging their values (#180).
- **The children file.** A host started from an install (with
  `CONNECTOME_INSTALL_ROOT`) whose recipe has a fleet also keeps
  `<DATA_DIR>/fleet-children.json`, which the install's launcher reads before
  a switch: whether any child may still be running, and where each child's
  data is. The module writes it with each persist, after the store's write,
  and at a launch after the store's sync too, so it lists a child only once
  the store has kept it, but for a launch while the module adopts, whose
  child it lists before the adoption's write keeps the record. On such a
  host a child begins only once the file lists it: the module starts it with `CONNECTOME_FLEET_BEGIN` set and a pipe on its
  stdin, and writes a line there after that launch's write. A child whose
  stdin ends or fails before the line comes exits, having done nothing in its
  data directory; only what its runtime and imports print before it waits
  reaches `startup.log`, which the parent opened for it (§1)
  (`src/fleet-begin.ts`). Each entry has the child's name, data directory and
  boot id, and its pid while it's starting or ready. A child leads a process
  group of its own, whose id is its pid, and when the module sees a child end
  it sends what is left of that group SIGKILL, so a helper the child started
  there doesn't go on after it: on the child's exit event, or, stopping an
  adopted child, when its connection to the child was open as the stop began,
  which only the child's own process can hold. A child whose end the module
  didn't see, such as one that ended while no host ran, gets no signal, since
  that group may have emptied and its id been taken since. Either way the
  entry keeps its pid while the group has a member and the record is from
  this boot (told as adoption tells it, below), and the pid becomes null once
  the module finds the group empty: a signal that finds no process in it, a
  stop, which waits up to 2 s after its signal, a write 2 s after an exit it
  saw, or any later write once the child's end is recorded (an adopted child
  whose process ends unseen stays recorded as running until a stop or the
  next host's adoption). A process holding the child's own pid by then shows
  the group has ended, since a pid isn't handed out while a group with that
  id has a member. It stays
  null across a restart of the host, since the record keeps it. A process a
  SIGKILL can't reach or end, such as one under another user, stays, and so
  does the entry. `fleet--kill` of a child whose group still has a process,
  and a failed launch that leaves one, say so, and whether the module's
  signal went out, was refused or wasn't sent. A record whose group has
  ended isn't adopted. A write lists
  the module's own children and keeps what the file already holds that it
  doesn't replace, so it's the host's list across its sessions: another
  directory's entry, its pid kept only while a process of this boot, or a
  member of the group it leads, may hold it; another generation still running
  in a child's own directory; and an entry without a child's shape
  (`isChildEntry`), as it is. A file the module can't read is left as it is,
  and the write fails: at a launch's spawn the launch then fails, and every
  launch that spawns a child fails that way until whoever runs the host fixes
  the file, or removes it once no child it lists is running. A host on trial
  also lists there each fleet child's store audit while it runs (`<child>'s
  store audit`, with its pid), which the launcher's fallback waits for like a
  child (`src/update/audit-stores.ts`).
- **Adopt on start.** For each persisted child whose record allows it (`ready`
  or `starting` with no exit time, or `crashed` by an earlier failed
  adoption): check the pid is alive and the socket path is a socket, connect,
  and require the connection's first line to be a `ready` whose `pid` equals
  the persisted pid (guards against PID reuse) before anything on the
  connection reaches the record, then re-subscribe. A failure kills nothing and
  removes nothing. If the probe fails, the record's `exitReason` is `adoption
  unresolved; …`, and if the handshake fails, `adopt failed: …`. Either way
  the record stays `starting` while it's from this boot and its PID is in use,
  and becomes `crashed` otherwise: when the PID is confirmed gone or isn't a
  usable one, or when the record is from an earlier boot, whatever holds its
  PID now, since no process outlives a boot. A record keeps the boot id it
  launched under, where Linux gives one (`/proc/sys/kernel/random/boot_id`),
  and an adoption gives it this boot's; another id means another boot. A
  record without one, or a host that can't read one, compares the record's
  start time with the machine's uptime, with a minute of slack. That rests on
  the clock: a clock stepped forward after a launch by more than the time
  from the boot to that launch plus a minute, as one without a battery is when
  it syncs after booting, makes that record look older than the boot, and a clock that booted behind makes an earlier boot's
  record look like this boot's. On such a machine, start the host once its
  clock is set. `fleet--restart` on that name, or `fleet--launch` with the
  record's recipe and dataDir, retries, reattaching once the child answers on
  its socket; while the record stays `starting` and its child doesn't answer,
  no other copy of it starts (§4.3). Records that ended for any other reason
  are kept for `status`/`list` but never adopted, even if their old PID is
  alive again.
  autoStart children that weren't adopted go through a normal launch, which
  may adopt, clean up or refuse (§4.3); a refusal is logged.
- **Normal exit** stops every child (`fleet--kill`), with a `process.on('exit')`
  SIGKILL as backstop: to a spawned child's process group while the child
  runs, and to an adopted child's while the module's connection to it is
  open, and otherwise to its pid. Only a hard crash of the parent orphans
  children.
- **Detach** (the `d` answer at the quit prompt) leaves children running; the
  next parent adopts them.

### 4.6 autoRestart

Restarts only on a **non-zero exit code** (signal deaths don't count), and
never when the child was asked to stop or the parent is shutting down. Backoff
is roughly 1 s, 3 s, 10 s plus jitter; after 3 attempts within 60 s,
restarting is disabled for that child. A child's self-restart (exit 75) is a
non-zero exit like any other: the parent restarts it only with `autoRestart`
set, and counts it toward the cap. A child the parent adopted (§4.5) has no
exit the parent sees, so it stays down after a self-restart. A parent's own
self-restart stops its children as any shutdown does: the restarted parent
starts its `autoStart` entries again, and any other child stays down until
it is launched again.

Attempt history carries across automatic replacements, so a crash loop advances the backoff and reaches the cap. When the cap stops automatic restarts, `fleet--status` says so in `autoRestartStopped`, beside `autoRestart`. `fleet--kill`, `fleet--restart`, a `fleet--launch` of the same name and parent shutdown cancel a pending restart, and `fleet--restart` and `fleet--launch` start a fresh budget. A manual launch or restart also cancels an automatic replacement that is under way but hasn't spawned; once one has spawned, a launch answers that the child is already starting, and a restart replaces it. A manual launch takes over before its own checks, so one that is then refused leaves the child down, and `autoRestartStopped` says a manual launch took over. `autoRestartStopped` also names a kill, a signal exit (§4.3), and an automatic replacement that was refused or failed before it spawned. The history and `autoRestartStopped` are kept in the parent's memory, not persisted, so a child adopted by a new parent process starts with a fresh budget.

### 4.7 The unified tree

`FleetTreeAggregator` (`src/state/fleet-tree-aggregator.ts`) keeps one
`AgentTreeReducer` per child. It sends `describe` whenever a child reports
`lifecycle:ready` (cold start, reconnect, restart) and applies the `snapshot`
by wiping and reseeding that child's tree; afterwards, events with
`ts < asOfTs` are dropped. `fleet--launch` calls add a parent edge from the
conductor to the child. The TUI and the WebUI each build their own aggregator;
the local process's own agents are still tracked by the TUI's inline state, not
by a reducer.

### 4.8 Operator surfaces

- **`/fleet`** — `list|ls` (default), `status [name]`, `view`, `peek <name>`,
  `stop|kill <name>`, `restart <name>`.
- **TUI** — `@child message` (or `@child: message`) sends straight to a child,
  bypassing the conductor (`@@` escapes a literal `@`). Tab or Ctrl+F toggles
  chat ↔ fleet tree. With children running, `/quit` or Ctrl+C asks
  `Stop them before exit? [y/N/d]`: `y` kills, `d` detaches, Enter/`n`
  cancels, other text cancels and is restored to the input; a second Ctrl+C
  force-quits.
- **WebUI `?scope=<child>`** — `/debug/context{,/makeup,/coverage,/curve,/preview,/maintenance}`,
  `/healthz`, `/quota` and `/media` accept `?scope=<child>` and are answered by
  that child through `FleetModule.requestPanel()` (404 unknown child, 502 for
  a child it can't reach or whose connection closed before it answered, 504
  after the 30 s default timeout; otherwise the child's own status). WebSocket panel messages carry `scope` the same way, and the
  sidebar's "inspecting:" selector drives it.
- **WebUI chat tabs** — each child has a tab beside the parent's chat. It reads
  the child's record with the `history` op (`request-history` with `scope`),
  follows it by the child's events, and reads the newest rows again, as many as
  it shows (up to 500), in their place, when the child connects again, says
  `record:changed`, or ends a reply that it didn't store. A child whose host is older than the op shows what happens from then
  on, and says why it shows nothing earlier. What a person writes there, or as
  `@child message` in the parent's chat, reaches the child as `text` with
  `from: "console"`, so its prose is the answer. A slash command there is a
  `command` with `scope` and a `corrId`; it goes with `from: "fleet"`, as
  `fleet--command`'s do, since `fleet--peek` shows its answer to the parent's
  agent. The page asks before it sends `/quit`, which ends the child.
- **What a person tells a child, the parent's agent can be told** — for each
  child on its own, off by default. The checkbox below the message box switches
  it, in the child's tab and in the parent's chat once `@child message` is
  typed; the child's `noteDirectMessages` in the recipe is only where it
  starts. While it is on, a message that went through from a
  child's WebUI tab, or by `@child` in the parent's WebUI chat, is noted in the
  context of the parent's agent (`message-to-child`). The note starts no turn,
  and the page shows it as one line. A text over 8,000 characters is cut, and
  the note tells the agent to ask the child for the rest with `fleet--send` and
  to read the answer with `fleet--peek`.
  Slash commands and what is sent from the TUI aren't noted, and a parent
  without an agent notes nothing. Switching it off makes no new notes;
  those already made stay in the agent's context and in the chat.
  The choice goes over `note-child-messages`, which only a client with full
  authority may send, and every page learns it by the child's `noted` in
  `fleet-children`. A message says in `note` what its page showed, and the host
  follows that. The fleet module keeps the choice in its module state, beside
  the children's records (§4.5) and by the child's name: it holds when the child
  stops, is launched again under that name or leaves the recipe, over a restart
  of the host, an undo and a move to another branch, but another session has its
  own.

---

## 5. Known caveats

Behavior of the code as it stands, worth knowing before relying on it:

- **Snapshots saved before #180 may still hold resolved `children[].env`
  values** in the session's Chronicle history and in backups. Current
  snapshots don't, but nothing prunes the old ones, so rotate any credentials
  they carried.
- **Narrow subscriptions hide things.** `recipes/triumvirate.json` does not
  subscribe its children to `ops:alert`, so child ops alerts don't reach the
  parent's TUI.

---

**Sources.** `src/headless.ts`, `src/index.ts`, `src/recipe.ts`,
`src/commands.ts`, `src/tui.ts`, `src/modules/{fleet-types,fleet-module,fleet-socket-probe,tui-module,web-ui-module}.ts`,
`src/state/{agent-tree-reducer,fleet-tree-aggregator}.ts`, `src/web/panel-data.ts`.
Behavior is pinned by the `test/headless-*` and `test/fleet-*` suites.
