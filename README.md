# connectome-host

connectome-host runs long-lived agents. A **recipe** — one JSON file —
describes an agent: its name, model and provider, memory strategy, MCP
servers and modules. The host keeps that agent running: in a terminal, as a
headless daemon under systemd or launchd, or as one process in a supervised
fleet, with a browser console for whoever looks after it.

Most agents it runs are **residents**: agents with a name and a history who
live on Discord or Zulip for months, remembering in their own voice —
sometimes continuing a conversation that began on claude.ai, in Claude Code or
in Codex. Most of the host's work goes into what that takes: memory that folds
instead of truncating, prompt caches that stay warm at half-million-token
contexts, honest cost and subscription-quota accounting, an operator who can
see and repair a live context, and ways to bring an agent in from somewhere
else. It started as a knowledge-mining TUI, and those recipes still ship
([what we set out to build, and what became of it](docs/history/README.md)).

Built on the Connectome stack: [@animalabs/agent-framework](https://github.com/anima-research/agent-framework) + [@animalabs/context-manager](https://github.com/anima-research/context-manager) + [@animalabs/chronicle](https://github.com/anima-research/chronicle) + [@animalabs/membrane](https://github.com/anima-research/membrane).

## A resident, from one line

Setup needs Bun 1.4.4 or later and Node 22.12.0 or later. `curl -fsSL https://bun.sh/install | bash` installs Bun. On the machine where the resident will live, run:

```bash
bunx @animalabs/connectome-host setup discord
```

Setup puts the resident in the directory that you run it in, if that directory is empty or is already the resident's. Otherwise it puts the resident in `~/resident`. It says which directory before it asks anything. If `~/resident` holds other files and isn't the resident's either, setup stops and says so.

If `bunx` doesn't have the package yet, it first downloads the package and what it depends on, and shows its own progress. This comes before setup says anything.

From there, the host's own agent sets the resident up. It asks you only what only you can answer. Afterwards, the install's own `connectome` command looks after the resident. In the resident's directory, the command is `./connectome-host/connectome`. Once its directory comes first on your PATH, it is plain `connectome`. With nothing after it, the command says how the install is. Type the package's whole name, `bunx @animalabs/connectome-host`. Never type `bunx connectome`, which is another package on npm.

## What people run on it

| Use | Start here |
|---|---|
| **A resident** — a persistent agent on Discord (or other surfaces), headless on a VPS, with autobiographical memory | `bunx @animalabs/connectome-host setup discord` (above), which hands over to the setup agent's guide, [`docs/AGENT-ONBOARDING.md`](docs/AGENT-ONBOARDING.md); [`docs/DEPLOYMENTS.md`](docs/DEPLOYMENTS.md) for running one |
| **A continued conversation** — bring a claude.ai conversation, a Claude Code session or a Codex rollout across and keep going | [`docs/claudeai-evacuation.md`](docs/claudeai-evacuation.md), [`docs/claude-code-ingest.md`](docs/claude-code-ingest.md), `scripts/import-codex-rollout.ts` |
| **A fleet** — a conductor agent supervising headless child processes, one agent tree in the TUI and WebUI | [`docs/fleet-protocol.md`](docs/fleet-protocol.md), [`recipes/TRIUMVIRATE-SETUP.md`](recipes/TRIUMVIRATE-SETUP.md) |
| **Knowledge mining** — miner / reviewer / clerk agents over Zulip and GitLab | [`recipes/SETUP.md`](recipes/SETUP.md), [`docs/LIBRARY-PIPELINE.md`](docs/LIBRARY-PIPELINE.md) |
| **A workbench** — a plain assistant with tools in your terminal | Quick start below |

All the documentation is indexed in [`docs/README.md`](docs/README.md); how
the host is put together is in [ARCHITECTURE.md](ARCHITECTURE.md).

## Quick start

Install a release from npm, in a folder of its own. You need [Bun](https://bun.sh/) 1.4.3 or later, the host's own floor. Setup needs 1.4.4. You also need credentials for one provider, or none for the offline run. The package carries the rest, with the Web UI built.

```bash
mkdir my-agent && cd my-agent
bun add @animalabs/connectome-host        # or: npm install @animalabs/connectome-host
export ANTHROPIC_API_KEY=sk-ant-...       # or ANTHROPIC_AUTH_TOKEN (Claude subscription)

H=node_modules/@animalabs/connectome-host
bun $H/src/index.ts                               # generic assistant (or the last recipe you loaded)
bun $H/src/index.ts $H/recipes/mock-test.json     # zero-cost offline smoke run, no credentials needed
bun $H/src/index.ts path/to/recipe.json           # load a recipe
bun $H/src/index.ts https://example.com/r.json    # recipe from URL
```

Bun loads `.env` from the folder you run in; `$H/.env.example` lists the common variables. An install from npm can update itself once it's set up: [`docs/DEPLOYMENTS.md`](docs/DEPLOYMENTS.md), "Updating an install".

**From a clone** instead, check out a release, since `main` holds work that isn't released yet. A clone needs git, and Node.js 22.12+ and npm to build the Web UI.

```bash
git clone --branch "v$(npm view @animalabs/connectome-host version)" https://github.com/anima-research/connectome-host
cd connectome-host
bun install
bun run build:web     # the Web UI; the host runs without it
bun src/index.ts      # and the rest as above, with the clone's own paths
```

A clone updates by hand, as [`docs/DEPLOYMENTS.md`](docs/DEPLOYMENTS.md), "Updating an install", says under "By hand", and builds the Web UI again after each update. A clone that runs a resident can also move to an install, as ["Moving from a clone to an install"](docs/DEPLOYMENTS.md#moving-from-a-clone-to-an-install) says. The rest of this README writes commands as they run in a clone: from an npm install, put `node_modules/@animalabs/connectome-host/` before `src/`, `recipes/` and `scripts/`.

## Recipes

A recipe is a JSON file that configures everything specific to one agent:

```json
{
  "name": "My Agent",
  "description": "What this agent does",
  "agent": {
    "name": "researcher",
    "model": "claude-opus-4-6",
    "timezone": "America/Los_Angeles",
    "systemPrompt": "You are a ...",
    "maxTokens": 16384
  },
  "mcpServers": {
    "my-server": {
      "command": "node",
      "args": ["path/to/server.js"],
      "env": { "API_KEY": "${MY_SERVER_API_KEY}" }
    }
  },
  "modules": {
    "subagents": true,
    "workspace": { "mounts": [{ "name": "notes", "path": "./notes", "mode": "read-write" }] }
  },
  "sessionNaming": {
    "examples": ["Thread Archaeology", "Pipeline Debug"]
  }
}
```

Every string value may reference the environment as `${VAR}` or
`${VAR:-default}`; a missing required variable fails the load, naming it.
Values and combinations are validated at load time and fail loudly, naming
the key, with each fault on its own line. An unrecognized key (`mcplServers`,
a leftover `modules.files`) doesn't stop the load: the host warns, naming
it and, where one is close, the key it was probably meant to be. Some
objects refuse a key they don't have, naming it and the keys they take,
such as `modules.workspace` and each of its mounts, `modules.history`,
`agent.retry`, `agent.clock` and `agent.toolPresentation`. A custom
strategy's own options, the wake gate's rules, and an extension's `config`,
`source` and `sourceMeta` and a server's `sourceMeta` aren't checked this
way. `src/recipe-schema.ts` holds every key.

`agent.timezone` is an IANA zone used only for times rendered to the agent.
Chronicle and MCPL protocol timestamps remain epoch/UTC. If the recipe omits
it, `AGENT_TIMEZONE` is used, then the process timezone.

`agent.clock` gives the agent clock rows in that zone, every ten minutes
when the recipe omits it; `false` turns them off. With
`{ "intervalMinutes": 10 }`, the default, once a ten-minute boundary of its local
wall clock (counted from local midnight) has passed, the window takes one
`Clock: 10:50 Europe/Berlin (UTC+02:00)` row at the next of these: before
an incoming event such as a message, at the start of a turn (a silent
heartbeat tick too), or, mid-turn, after a tool round's results. A window
with no clock row yet, as when the clock is first turned on, takes one at
the next of these. Only the latest boundary is written. It reads the
boundary's time where that boundary falls among the rows, and the time it
is written where it can't (after a tool round that spanned it), and it
shows the weekday and date when the day has changed.
`{ "intervalSeconds": 15 }` gives clocks finer than a minute (read to the
second; `"precision": "seconds"` asks for that at any interval). A recipe
gives one of the two intervals, as a positive whole number of at most a
day, and `"precision": "minutes"` only for whole minutes; anything else
stops the load, naming the key.

Where the clock doesn't reach: with the `anthropic-xml` formatter
(membrane's XML prefill path), a tool round's results take no clock, and
the next event or turn start writes it. On some models a clock after a
tool's results drops the loop's earlier thinking from the request, as any
message heard while acting does there, at most once an interval. Subagents
take no clock rows: a fork keeps the rows it inherits and gets no more, and
its start orientation names its clock rows as off beside its parent's.
Agents that share one window read each other's clock rows, one with no
clock of its own included. The subconscious takes none of its own and reads
them through its merged view.

**Memory defaults**: `agent.strategy` may be omitted entirely. The default is
the autobiographical memory strategy with adaptive resolution, **kv-unified
folding** (a cost-aware solver that weighs budget fit, prompt-cache cost and
continuity), a context budget with a verbatim tail, compression by
the agent's own model, and summaries voiced as the agent itself
(`summaryParticipant` defaults to the agent's name), each introduced by
context-manager's default label unless a recipe sets its own
(`summaryContextLabel`). The sizes come in two sets, and the model picks one
(`src/memory-defaults.ts`). A model that binds a reply's thinking to its
request (Fable 5.1 and 5.2, Opus 5.5, Sonnet 5.5, Haiku 5.5, the Mythos
models, and a Claude model the host doesn't list) loses the thinking behind
every reply after a fold's first change, on an account that enforces the
binding. So its set folds seldom, and far each
time: a budget of 830k, a tail of 40% of the budget up to 100k, 32,000 for
`maxTokens` where the recipe leaves the budget out too (beside a budget of its
own it is 16,384, so that budget keeps the room it had), and a solver block
that holds the layout while recent thinking is
live and then folds to 60-71% of the budget. Every other model (OpenAI's and
Gemini's, and Claude up to Fable 5 and Opus 5) keeps its thinking across a
fold, so its set folds a little at a time: a budget of 300k, a tail of 40% of
the budget, and 16,384 for `maxTokens`. On a model the host knows a
window for (Claude from 4.5 on, on Anthropic's API), with an `agent.maxTokens`
that is unset or a positive number, the budget is the smaller
of its set's budget and the window less the system prompt and 32k for the
tools. On a 1M-window model that is 830k (a 100k tail) with a system prompt
under 138k tokens, or 300k (a 120k tail) with one under 668k, and on
a 200k-window model 168k less the system prompt, so a compile that keeps to
the budget less `maxTokens` leaves `maxTokens` of the window for the reply. Otherwise it's 300k in either set, so set
`agent.contextBudgetTokens` yourself. Where the
head and that tail wouldn't fit in the budget less
`maxTokens` (with context-manager's over-budget grace), the tail is 40% of the
budget less `maxTokens`, and on a model that binds, no more than the same
100k. On Anthropic's API
a recipe load that resolves the system prompt refuses a `maxTokens` over the
model's maximum output, a budget that leaves the conversation too little room
for the head and the tail once `maxTokens` is kept for the reply, or a budget
whose prompt, not counting the tools, would pass the window, and says which
number to change. Set a `strategy` block only to tune windows/budgets, to pin
`foldingStrategy: "kv-stable"` for a resident whose store was built under it,
or to opt into a different strategy type (`frontdesk`
for channel-staffing agents, `passthrough` for none) — see
`docs/DEPLOYMENTS.md`'s "A resident's memory: sizing, folding and repair" for
sizing guidance on long-lived agents and
[`docs/AGENT-MEMORY-GUIDE.md`](docs/AGENT-MEMORY-GUIDE.md) for how it works.

`maintenanceIntervalMs`, at the recipe's top level, is how often
agent-framework runs its context maintenance pass, in milliseconds: a whole
number from 0 to 2147483647, and the framework's own 5000 when the recipe
leaves it out. 0 turns the timer off, and with it the pass at start. Work
only a pass would take then waits for something else to start it. Queued
compression waits for, say, the next message, an over-budget compile or a
`maintain` from an MCPL server the recipe allows host commands. After a
start, compression that needs the agent's tool definitions (of history that
holds tool calls, or any with a Fable- or Mythos-family compression model)
waits for the agent's first request or a `maintain`. And no timer retries
failed tool-result storage of a subagent run or fork that has ended, so a
process that ends without a stop can lose it. Set 0 only for a short run in
which a pass at a point that depends on the machine's load would make runs
differ, such as a test fixture's.

`inferenceBounds`, at the recipe's top level, is how long agent-framework
lets a model call go without progress before it cuts it, passed to the
framework as written. Left out, agent-framework's defaults stand. Its
`progressBounds` takes `beforeContentMs` (how long a streamed call may go
from its send with no content), `betweenEventsMs` (once content has begun,
how long after its last provider event) and `thinkTokensPerSecond` (the rate
a thinking block's allowance assumes: a lower rate allows a slower think);
the object takes `flatMinimumMs` beside it (the least the flat bound on a
stream can be); and `false` sets none of these bounds.
`{"progressBounds": {"beforeContentMs": 90000}}` sets the bound before
content to 90 seconds. The defaults, which calls each bound applies to, and
what a cut call does next are in the "Inference bounds" section of
agent-framework's README, which its package ships
(`node_modules/@animalabs/agent-framework/README.md` in an install). A key it
doesn't know, or a value that isn't a finite number above 0, stops the load,
naming it.

`toolResultInlineMaxChars`, at the recipe's top level, is the residence's
inline cap for tool results, in characters, passed to agent-framework as its
`FrameworkConfig.toolResultInlineMaxChars`. Left out, agent-framework's
default stands. A resident's own `agent_settings` value
`tool_result_inline_max_chars` wins over it for that agent. The default,
what becomes of a result over the cap and how the cap in effect is reached
are in that option's doc in agent-framework's types, which its package ships
(`node_modules/@animalabs/agent-framework/dist/src/types/framework.d.ts` in
an install). A value that isn't a finite number of at least 1000,
agent-framework's own minimum, stops the load, naming it.

### Prose routing

Plain assistant text (anything the model writes that is not a tool call) is
delivered by Agent Framework according to `agent.proseRouting`:

| Mode | Behavior |
|------|----------|
| `"locus"` (default) | Text is auto-published to the turn's locus: the channel of the delivery that woke the turn, a conversation fork's home channel, or a channel the agent opened during the turn (`speech.locus: "delivery"`, the default). A turn with none of these keeps its text private, unless an open all-except tune-out names a channel (a heartbeat's turn takes no fallback). Text emitted in a tool-call round is delivered live, as narration, unless that round also calls `skip_reply`, or, with `agent.sendSilencing` on (below), an explicit send tool. |
| `"hybrid"` | Like `locus`, but a leading `>>>destination` envelope routes that segment elsewhere through the authorized channel resolver. |
| `"explicit"` | Text must start with `>>#channel` / `>>@person` / `>>skip_reply`; unprefixed text is never delivered and bounces to a clipboard for a prefixed resend. |
| `"disabled"` | Text is never auto-published. The only way anything reaches a channel is an explicit send tool (`send_message`, `channel_publish`, `reply_message`, `send_dm`, ...). Authored text stays in Chronicle and the turn-end `[delivered] nothing` receipt tells the agent how many segments were withheld. |
| `"locked"` | Text goes to one destination the agent chose, on every turn, heartbeats included. Nothing moves it automatically: not the channel a message comes from, an addressed message, or `channel_open`. The agent's `prose_locus` tool moves it, to a channel or to `"drafts"` (held, posted nowhere unless resent). An `allowedTools` list must name `prose_locus` for the agent to move it, and `drafts` for it to resend drafts; without `agent.proseLock`, a list that doesn't name `prose_locus` is refused at load. The choice survives restarts. Subagents it launches run `"disabled"`. `agent.proseLock` (`"#channel"`, `"@person"`, an id or `"drafts"`) is the destination until the agent first chooses; without it, text is held as drafts, and a `proseLock` that doesn't resolve holds text as drafts and logs why at each turn's start. Once the agent has chosen, editing `agent.proseLock` changes nothing, even when it chose the recipe's own default, and the choice survives leaving `"locked"` and coming back; an operator's `/puppet prose_locus {"to": …}` moves it for later turns, unless an `allowedTools` list leaves `prose_locus` out. Refused beside `conversations`: per-channel conversation forks speak in their own channel, as in `"locus"`. |

From agent-framework 0.29.0, a turn the heartbeat opens (a tick or a reminder) takes no fallback to the channel that last had a message for its plain speech; an explicit send reaches someone from it. agent-framework's notes say where such text goes in each mode.

Use `"disabled"` for agents that run multi-step tool tasks from a busy shared
channel: in `locus` mode a stray one-line narration between two tool calls
("checking page 2") is published to that channel as an ordinary message, and
the only mitigation is behavioral (never narrate in tool rounds, always end
tool-only turns with `skip_reply`). With `"disabled"` the agent replies by
calling a send tool, and nothing else leaks. Ephemeral subagents inherit the
caller's mode, except that subagents a `"locked"` resident launches run `"disabled"`:
a subagent has no lock of its own, so it publishes no plain text, and its
result still reaches its parent (through `subagent--return`, or its final
text).

`agent.sameRoundThinkTextPolicy` (`"public"` default, or `"private"`) governs
only text emitted **beside a `think()` call** in the same round. It does not
cover tool-call rounds without `think()`; use `proseRouting: "disabled"` for
that. The think policy can be inspected and switched at runtime through
`agent_settings` (in the agent's built-in `settings` toolset, or its tool list
if its `allowedTools` doesn't permit both `toolsets--open` and `toolsets--act`)
and the web UI; `proseRouting` is fixed for the
process lifetime.

`agent.sendSilencing` (`false` default) decides whether an explicit send
(`send_message`, `channel_publish`, a `drafts` resend and the like) holds
back, as drafts, the plain text the agent writes in the same round and in the
turn's later rounds, where that text would land where the send may have
posted. With `false`, text beside a send is posted like any other. The agent
can switch it for itself through `agent_settings` (`send_silencing`), and its
choice persists across restarts. The setting came in Agent Framework
0.35.0.

```json
{
  "agent": {
    "proseRouting": "disabled",
    "sameRoundThinkTextPolicy": "private"
  }
}
```

`agent.sameRoundSkipReplyTextPolicy` is `"private"` by default, or `"ask"`. It
covers plain text that the agent writes beside a `skip_reply` call. Under
`"private"`, that text stays private and isn't held. Under `"ask"`, it is held
as a draft. With native tools, the framework may refuse the turn's first such
`skip_reply` once. It refuses only if some of that text would otherwise have
been posted or bounced. The refusal names the drafts and asks where they
should go. Calling `skip_reply` again ends the turn and keeps the drafts. With
the XML formatter, the framework refuses nothing, and it holds all of the
turn's unsent text when the turn ends. That formatter runs when `formatter` is
`"anthropic-xml"` and the provider is neither `openai-responses` nor
`openai-codex`. `"ask"` holds nothing while `proseRouting` is `"disabled"`.
With native tools and `sameRoundThinkTextPolicy: "private"`, text beside a
`think` call stays private. The recipe sets the policy's starting value. The
agent can see and change its own value through `agent_settings`
(`same_round_skip_reply_text_policy`), and its choice persists across
restarts. Both features came in Agent Framework 0.35.1.

See Agent Framework's `docs/disabled-prose-routing.md`,
`docs/explicit-prose-routing.md`, `docs/hybrid-prose-routing.md`, and
`docs/locked-prose-routing.md` for the full semantics of each mode.

`agent.autoContinue` (off when omitted) keeps an agent going until it says
it's done: a turn the model ends itself, with prose or with nothing, is
followed by another turn straight away instead of a pause until the next
event. The run stops when the agent calls `skip_reply` (or another tool that
ends the turn), ends on a `>>skip_reply` / `>>>skip_reply` envelope, or has
continued `maxConsecutive` times in a row (default 3, 1 to 20). Each next turn
reads a short `[continue]` row naming `skip_reply` as the way to stop, with
the count once the cap is near, and speaks in the same locus. Every
continuation is a full inference, and in `locus` mode its prose is published
(a continuation in a run the heartbeat started takes no fallback to the
channel that last had a message either),
so keep the cap low. Ephemeral subagents don't inherit it: their streams run
with it off, and a fork's or spawn's orientation lists `auto-continue` beside
the parent's. It rests on `AgentConfig.autoContinue` (agent-framework#744),
which every agent-framework this host can install has. See Agent Framework's
`docs/auto-continue.md`.

```json
{ "agent": { "autoContinue": { "maxConsecutive": 3 } } }
```

### Recipe loading

| Command | Behavior |
|---------|----------|
| `bun src/index.ts` | Reuse last saved recipe, or start with generic default when there is none; a saved recipe that can't be used stops startup, naming it |
| `bun src/index.ts <path>` | Load recipe from local file |
| `bun src/index.ts <url>` | Fetch recipe from HTTP URL |
| `bun src/index.ts --no-recipe` | Reset to default generic assistant (a directory at the saved recipe's path stops it instead) |

The loaded recipe is saved to `$DATA_DIR/.recipe.json` (mode 0600) in its
**unresolved** form — `${VAR}` references kept, a URL system prompt kept as
the URL — and re-resolved against the current environment on each bare start,
so rotated credentials take effect on restart. The exceptions are fleet
children's `recipe` and extensions' `path`, which are stored resolved: keep
secrets out of them, since a `${TOKEN}` in a child-recipe URL lands in the
snapshot as the token itself. Treat the data directory as sensitive anyway —
it holds the agent's history, and a fleet parent currently persists its
children's resolved `env` there (#162). A variable that has disappeared since
fails the start loudly instead of falling back to the default recipe.

### System prompt from URL

If `systemPrompt` is an HTTP(S) URL (no spaces or newlines), it's fetched as plain text:

```json
{
  "agent": {
    "systemPrompt": "https://example.com/prompts/researcher.md"
  }
}
```

### MCP servers

A recipe's `mcpServers` decides which servers the agent gets. An entry can
define a server outright (`command` + `args`, or `url` for WebSocket), or name
an id from **`mcpl-servers.json`** — a registry in the working directory
(edited with `/mcp add|remove|env`). Registry servers are **opt-in**: one
loads only when a recipe names its id. For a named id the registry supplies
the command, args and env, and the recipe entry may carry only policy fields —
no `command` or `url` needed: `channelSubscription`, `toolPrefix`, feature-set
and tool toggles, reconnect settings, WebSocket transport, `access`,
`toolLifecycle`, `toolHints`, `presentation` and `inheritEnv` (`RECIPE_OVERRIDABLE_SERVER_FIELDS` in
`src/mcpl-config.ts`).
An id-only entry the registry doesn't define is a startup error. Changes take
effect on restart.

Agents with `modules.mcplAdmin` can also deploy, restart and unload their own
servers; those are kept in `mcpl-servers.agent.json` in the working directory,
or a fleet child's own, `mcpl-servers.agent.child.json`, in its data directory
([`docs/fleet-protocol.md`](docs/fleet-protocol.md)), and load regardless of
the recipe. Their relative `./` args resolve against the working directory.

Per server, `requestTimeoutMs` raises the framework's JSON-RPC timeout (60 s
by default) for slow tools. For provider failures, see [`agent.retry`](#provider-retries-agentretry).

Stdio servers do **not** inherit the host environment. A child gets agent-framework's allowlist (`CHILD_ENV_ALLOWLIST`: `PATH`, `HOME`, `USER`, `LOGNAME`, `SHELL`, `TERM`, `LANG`, `LC_*`, `TZ`, temp and XDG dirs, `DISPLAY`/`WAYLAND_DISPLAY`, TLS CA bundles, `HTTP_PROXY`/`HTTPS_PROXY`/`NO_PROXY` in either case, and the Windows system variables), then the entry's `env`, then the host's `AGENT_TIMEZONE`. agent-framework then adds its derived `DISCORD_SUPPRESSED_REACTIONS_BASELINE` when the child spawns, unless the entry's `env` sets one with tokens, or, for an `inheritEnv` entry, the host's own environment does. A server that needs a value from `.env` must declare it, e.g. `"DISCORD_GUILD_ID": "${DISCORD_GUILD_ID}"`; a variable left only in `.env` is unset for the server.

Operator-owned recipe/file entries can set `inheritEnv: true` to pass the full host environment, including credentials. Prefer explicit `env` entries for needed variables. Explicit recipe `false` overrides file `true`; omission preserves the file's policy. Agent-owned `mcpl-servers.agent.json` overlays strip `inheritEnv`, including when replacing an operator-defined server, as they strip `allowHostCommands`, `enabledCapabilities` and `toolLifecycle`, and the startup warnings name each one an overlay entry sets. Put `inheritEnv` or `toolLifecycle` in the recipe, or in `mcpl-servers.json` for a server the recipe names, instead, and `allowHostCommands` or `enabledCapabilities` in a server the recipe defines itself, with its own command or url and an id `mcpl-servers.json` doesn't define, since neither `mcpl-servers.json` nor a recipe's override of a server from it passes those two on.

Check legacy configuration variables before enabling full inheritance. For Discord MCPL, an inherited `DISCORD_SUPPRESS_REACTION_EMOJIS=""` seeds an explicit empty suppression list when its configured filters file does not yet exist; that durable file then overrides the protective baseline. Remove an unintended stale variable before the first startup, or configure the intended suppression in the filters file. Likewise, a `DISCORD_SUPPRESSED_REACTIONS_BASELINE` with tokens in the host's environment becomes an inheriting child's whole baseline, in place of agent-framework's protective default. The framework logs when it does.

### Provider retries (`agent.retry`)

`agent.retry` governs framework **turns** as well as Membrane's other calls
(compression and merging, retrieval, session naming and the TUI status line).
Omitted or `{}` leaves the framework's default turn policy untouched. A non-empty
object installs a framework-wide policy, preserving the framework's turn defaults
for omitted fields, including nested `overloaded` fields. Recipe validation still
runs first; unknown keys, negative values and non-finite numbers are rejected.

The policy applies to the resident, conversation forks and subagents, not just
the named recipe agent. Fleet children each load their own recipe and get their
own framework policy; they do not inherit the parent's policy.

Despite its name, `maxRetries` counts **total sends including the first**, not
additional retries, in the pinned Membrane API. For example,
`"agent": { "retry": { "maxRetries": 4 } }` allows 4 sends and 3 waits for an
ordinary retryable failure (1 s, 2 s, 4 s by default). The base default is 3
sends; retryable rate limits get at least 5 sends even with `maxRetries: 0`.
Zero stops ordinary resends, not the initial send, nor the class-specific floors.

Turn policies retain the framework's 529 schedule: 13 sends unless
`overloaded.maxRetries` is specified, with `retryDelayMs: 10000`,
`backoffMultiplier: 2` and `maxRetryDelayMs: 300000` by default. The send limit
is the larger of the base and overloaded counts; waits use equal jitter
(half to just below the exponential step). Setting `overloaded.maxRetries: 0`
disables that special schedule: 529s then use the base schedule without jitter.
Non-turn calls retain the existing default of `overloaded.maxRetries: 0`,
unless the recipe overrides it. Their behavior is unchanged by this wiring fix;
explicit recipe fields still reach those calls too.

These backoff schedules assume the provider states no wait. Turn schedules keep
stated-wait ceilings of at least 10 minutes (or their maximum delay if longer),
including for partial recipe overrides. These policy ceilings apply to
**subagents**, which run as ephemeral bounded jobs without a home channel.
A subagent can wait and retry inside the same run for stated waits up to the
framework's separate 10-minute ephemeral cap; longer waits end its run with a
provider-wait error. Residents and conversation forks instead hold for the
provider's full stated wait **before** the error policy runs, so this ceiling
does not shorten their holds. Retry fields do not configure provider holds or
admission rules. No maximum-delay workaround is needed to retain turn patience.

Non-retryable errors stop immediately. Stream deadline cuts retain the
framework's separate schedule: one fresh call after 1 s; a second consecutive
cut ends that cycle, regardless of `agent.retry` (including `maxRetries: 0`).
Provider quota holds and other framework admission rules are unchanged.

Send counts above are per policy cycle, not lifetime totals. Exhausted resident
turns can be re-armed independently by `exhaustedTurnRearmMs` (by default after
2, 8 and 32 minutes); these re-arms apply under either policy.

### Feature sets and tool names

An MCPL server declares feature sets, and each server entry chooses which of
them to enable:

- `enabledFeatureSets` **omitted**: every set the server declares is enabled,
  subject to the `uses` rule below.
- `enabledFeatureSets: []` in a recipe or in `mcpl-servers.json`: **no** set is
  enabled (deny-all). Only the agent's own overlay (`mcpl-servers.agent.json`,
  or a fleet child's `mcpl-servers.agent.child.json`) reads an empty list as
  unset, since strict function calling makes some models send
  `[]` for "unspecified" (`resolveOverlayEntry` in `src/mcpl-config.ts`).
- A `*` in a pattern matches exactly one dot-separated segment (`memory.*`
  matches `memory.retrieval`, not `memory.a.b`). `disabledFeatureSets` wins
  over `enabledFeatureSets`.
- A set whose declaration has no `uses`, an empty one or an unrecognized
  value stays disabled whatever the lists say, as does one whose `uses` names
  a capability the server was not granted. Each such set is logged on stderr
  as `[mcpl] <server>/<set> disabled: …`.

The model sees an MCPL server's tools as **`mcpl--<serverId>--<tool>`**:
that is agent-framework's default prefix, and the host sets none of its own.
An entry's `toolPrefix` replaces the `mcpl--<serverId>` part. Tool-name
patterns elsewhere in a recipe match that model-facing form, so
`toolClassOverrides` keys and `toolLifecycle` `tools` narrowings are written
`mcpl--blender--*`, not `blender--*`. Host module tools are
`<module>--<tool>` (`fleet--send`). `enabledTools` and `disabledTools` are
the exception: they take bare names, as the server exports them.

### Tool lifecycle and tool classes (MCPL RFC-007 / RFC-008)

An MCPL server can follow the agent's calls to *other* tools: a desktop avatar picking up a prop while a shell command runs, or pointing where the agent clicks. It receives `tools/lifecycle` notifications (`started`, then `completed` / `failed` / `aborted`) and never tool results. Both permissions are **off by default**. A `toolLifecycle` block on the server's entry, in the recipe or in `mcpl-servers.json`, is the grant:

```json
"mcpServers": {
  "avatar": {
    "command": "node",
    "args": ["avatar-mcpl.mjs"],
    "toolLifecycle": {
      "observe": {},
      "inputs": { "classes": "default" }
    }
  }
}
```

- `observe` sends metadata (tool, class, provider, phase, duration). `{}` means every call. Narrow it with `tools` (patterns over model-facing names such as `mcpl--cua--*`, `*` = any run), `classes`, or `conversations` (agent names).
- `inputs` sends argument fields, but only the fields the server asks for with `tools/observe`. It needs a `tools` or `classes` term to deliver anything (`"default"` = computer, shell, files, web, media, body). It never carries `comms` or unclassed tools' arguments. `maxInputBytes` bounds the payload (default 16 KiB).

A tool's class comes from, in order:
1. the recipe's `toolClassOverrides`;
2. this host's table of its own module tools (`HOST_TOOL_CLASSES` in `src/tool-lifecycle-config.ts`) or the framework's built-ins;
3. the server's own `_meta["mcpl/class"]`.

Third-party MCP servers never declare a class, so class them in the recipe:

```json
"toolClassOverrides": {
  "mcpl--cua--*": ["computer"],
  "mcpl--blender--*": ["media"]
}
```

An unclassed tool is treated as the most restrictive class: observable that it ran, never what it was given.

To check what each tool ended up as, and which of the three sources decided it, run `/tools [agent]`, open the web UI's MCP tab, or `GET /debug/tool-classes`. With `mcplAdmin` enabled, the agent's `mcpl_list` shows the same for each server's tools.

Servers an agent deploys for itself (`mcpl-servers.agent.json`, or a fleet child's `mcpl-servers.agent.child.json`) can never hold either permission. The overlay denies `toolLifecycle` and strips any `toolLifecycle` block, as it already does for context hooks and server-initiated inference. To let such a server observe, the operator moves it into the recipe. These settings take effect with an agent-framework that includes tool lifecycle (anima-research/agent-framework#199); older ones ignore them.

### Tool hints and toolsets (MCPL RFC-014)

From agent-framework 0.29.0 the host advertises RFC-014 `toolHints` to every server unless its entry says `toolHints: false`. A server that speaks RFC-014 then lists every tool with hints: static or dynamic, visible or not, and which toolset it belongs to. Its toolsets (a game, a builder) can then be opened and closed instead of all being present at once. Hints confer no authority: what the server may do is still its grant. A server that doesn't speak RFC-014 ignores the advertisement.

```json
"mcpServers": {
  "games": { "url": "wss://games.example/mcpl" },
  "legacy": { "url": "wss://legacy.example/mcpl", "toolHints": false }
}
```

Set `toolHints` in the recipe, or in `mcpl-servers.json` for a server the recipe names. A recipe naming such a server may override it. It must be `true` or `false`: anything else stops the load. In the agent's own overlay (`mcpl-servers.agent.json`, or a fleet child's `mcpl-servers.agent.child.json`), anything else is left out and named in a startup line, and the server gets the default.

### The host's own toolsets: `settings` and server tabs

From agent-framework 0.29.0 the tools an agent reaches for rarely live in a built-in toolset, `settings`, out of the tool list: agent-framework's own (agent settings, wake rules, gate status, event tags, tool visibility, heartbeat status and trigger, workspace status), every module utility, and this host's MCPL administration (`mcpl-admin--*`) and observer grants (`observers--*`). An agent opens it with `toolsets--open {"toolset": "settings"}`, calls one with `toolsets--act {"tool": "<name>", "args": {...}}`, and `toolsets--look {"toolset": "settings"}` lists them. The framework's single `utils` tool is gone; its utilities are in `settings`. An agent whose `allowedTools` doesn't permit both `toolsets--open` and `toolsets--act` has no `settings` toolset: the tools placed there stay in its tool list, and it calls a module utility, which is never in a tool list, by its own name, with no schema shown.

Each MCPL server can also be presented as a tab. `presentation` on its entry sets how agents are shown it at first: `"full"` (the default: its tools in the tool list), `"tab"` (connected, its events still arriving, its tools starting out of the tool list: `toolsets--open {"server": "<id>"}` lists them for `toolsets--act`, and `toolsets--open {"server": "<id>", "full": true}` puts them back in the list), or `"closed-tab"` (a tab that also starts out disconnected). Each agent can change how it's shown a server later, which this setting doesn't decide. An agent whose `allowedTools` doesn't permit both `toolsets--open` and `toolsets--act` isn't shown tabs. A release on trial commits without connecting a closed tab, since it's kept disconnected on purpose.

```json
"mcpServers": {
  "games": { "url": "wss://games.example/mcpl", "presentation": "tab" }
}
```

Set it in the recipe, in `mcpl-servers.json`, or (for an agent's own servers) with `mcpl-admin--mcpl_deploy`'s `presentation`. A value other than those three stops the load, or in the agent's own overlay is left out, named in a startup line.

### A resident's own settings (`ownSettings`)

The top-level key `ownSettings` lets the resident read and change some of its own settings. The resident keeps its values in a file of its own, and the host applies that file at each start. The key takes one of three forms:

- **A list of setting names**, such as `["agent.proseRouting", "agent.timezone"]`: the resident may read and change those settings, and no others. If the list names no setting of the table, the resident may read and change none, and the host parks the file, as below.
- **`"all"`**: the resident may read and change every setting of the table below. When a release adds a setting to the table, `"all"` covers it too. `connectome doctor` lists the settings that `"all"` covers.
- **`"read"`**: the resident may read every setting of the table, and change none.

Without the key, the host adds no mount, offers no tool and applies no file. If an earlier grant left a file, the host parks it, as below.

The resident's file is `own-settings/own.json` in the data directory. It holds one JSON object. Each key is a setting's name, and each value is the whole value that the recipe would hold at that path, such as `{"agent.proseRouting": "explicit"}`. Where the grant lets the resident change a setting and the workspace is on, the host adds the mount `_settings` over that directory. The resident then writes `_settings/own.json` with its file tools. Any agent of the host that can call `workspace--write` can write it too, such as a subagent or a fork of the resident's. The mount is direct, and it holds that file and `own.not-used.json` and nothing else. A recipe that has `ownSettings` can't name a mount of its own `_settings`. Without a workspace, the resident's tool gives the file's path on disk.

At each start, the host checks each entry of the file:
- Its name is in the table and in the grant.
- Its setting is available on this host.
- Its value is one that the setting takes. A numeric setting takes a whole number from the file, up to 9007199254740991, the largest safe integer. If the setting's words say what 0 does, the number can be 0. Otherwise it must be 1 or more. `agent.strategy.summaryTargetTokens` takes at most 10666, so that a summary request asks for no more output than the default's 16000 tokens. `agent.strategy.summaryParticipant` takes at most 64 characters, `agent.strategy.summaryContextLabel` 200, and `agent.strategy.identityReminder` 2000. The recipe's own value can be any value that the recipe takes.

The host then adds the entries to the recipe one at a time. It keeps each entry with which the recipe still passes the load's checks. An entry that fails costs only that entry, and the start goes on. A value of the file gets no `${VAR}` substitution. The recipe file and the saved recipe never hold a resident's value. A change takes effect at the next start. While the grant names a setting, the resident's value wins over the recipe's.

The resident's tool is `settings--own`, a utility in the built-in `settings` toolset. It changes nothing. For each setting that the resident may read, it shows the value in force, where that value comes from, and what the setting takes. It also shows what the file changes at the next start. The tool answers only the recipe's agent. The host adds a note to that agent's conversation at a start only when the file did not take effect as written, or when the host moves the file. Where the recipe gives a setting by a `${VAR}` reference, the tool and the start's log show the reference as written, and not its value.

The recipe can stop letting the resident change settings: the key is left out, it is `"read"`, or it is a list that names no setting of the table. Then the host parks `own.json` as `own.not-used.json`, and tells the resident. A later start's recipe can let the resident change a setting again. If there is then no `own.json`, the host applies the parked file, puts it back, and tells the resident. It does this only if it can read the parked file as a plain file of 5 MiB or less. Otherwise it leaves the parked file where it is, and its note says why. The host moves the file only after the framework has started and the note is written. So a start that fails before then moves nothing, and the next start does the same again, with its note.

The operator can see the resident's values in three places:
- **The file itself.**
- **The start's log.** It has a line for each entry in force, with the recipe's own value, and a line for each entry not used. Of the entries that are no setting of the table, it lists the first 20 and a count of the rest.
- **`connectome doctor`.** It prints what the next start would do with the file. It reads the recipe that the service's unit names, and it works with the host up or down. A recipe can be given by URL. With the host up, doctor fetches it only if the own-settings directory is there, so a host that has not used the key costs no fetch.

The start and `connectome doctor` give these warnings:
- The list names a setting whose resident value the host doesn't use on this host.
- An `agent.allowedTools` list leaves out `settings--own`.
- An `agent.allowedTools` list leaves out `workspace--write`, where the grant lets the resident change a setting and the workspace is on.
- The list names a setting that the table doesn't hold. If the name is a setting of the recipe, the warning says that. Otherwise, if a name of the table is near it, the warning gives that name. Such a name loads, and it grants nothing. So a recipe written for an earlier release still starts, even if that release's table held a setting that this one doesn't.

| Setting | Available |
| --- | --- |
| `agent.proseRouting`, `agent.timezone`, `agent.autoContinue`, `agent.clock`, `agent.refusalHandling.autoRewind`, `speech.locus` | on every host |
| `agent.strategy.maxLiveImages`, `agent.strategy.imageStripDepthTokens`, `agent.strategy.toolResultMaxLastN`, `agent.strategy.toolUseInputMaxTokens`, `agent.strategy.maxMessageTokens`, `agent.strategy.summaryTargetTokens`, `agent.strategy.summaryParticipant`, `agent.strategy.summaryContextLabel`, `agent.strategy.identityReminder` | with the strategy `autobiographical` (the default) or `frontdesk` |
| `tuneOut.announce` | with a reader (`subconscious`) on |
| `modules.retrieval.maxInjected` | with `modules.retrieval` and `modules.lessons` on |
| `modules.subagents.orientation` | with `modules.subagents` on |
| `modules.ttsRelay.notifyOnInterruption` | with the voice relay on |
| `modules.wake.judge.onError` | with the gate on and its reply judge not switched off |

An entry never switches a module on. The words that the resident reads about each setting are in `src/own-settings-table.ts`. Two settings can leave a resident unable to read its tools' results: `agent.strategy.toolResultMaxLastN: 0`, and a small `agent.strategy.maxMessageTokens`. The resident's words for each setting say so.

### Code execution (`codeExecution`)

`"codeExecution": { "enabled": true }`, at the top level beside `modules`, gives the agent agent-framework's `code_execution` tool. The agent writes JavaScript that calls its own tools by name, such as `await tools["module--tool"]({...})`. Only what the script writes or returns comes back, with how each call ended. The calls, and the results between them, stay out of the context. So reading ten files, querying every channel or paging through a log takes one tool round instead of ten. The window keeps the answer, not the haystack.

A script that runs long yields and keeps going. The agent can wait on it, stop it, or leave it running past its turn. A script can wake the agent with `wake_agent(payload)`. The agent is also woken if the script fails or reaches its lifetime.

Each script starts fresh, and reaches nothing but the agent's tools: no network, files, timers or packages. So by design it adds no authority: anything a script does, the agent could already do one call at a time. That holds as far as the engine holds. The script runs in QuickJS's WebAssembly sandbox, inside a child process of the host, as the host's user. No operating-system sandbox is around it. agent-framework claims no containment beyond its engine and its glue (see the security note on `RecipeCodeExecution` in `src/recipe-schema.ts`). A resident that already has a shell tool can already do far more than a script can. For a resident without one, weigh that before you turn code execution on.

There is nothing to install. The engine, QuickJS in a child process, ships with agent-framework 0.24 and later. Releases before that ran Python and took other keys (`pythonPath`, `idleReclaimMs`, `env`, `scriptTimeoutMs` …). In a block with `"enabled": true`, current hosts refuse those keys, with a message that says what replaced each. Every limit has a default (`yieldMs`, `maxYieldMs`, `scriptLifetimeMs`, `maxRunningScripts`, `maxScriptChildren`, `toolCallTimeoutMs`, `wakeMinIntervalMs`, `maxWakesPerScript`, `memoryMaxBytes`). So `{ "enabled": true }` is the whole setting. Code execution is off unless the recipe turns it on. The host's built-in default recipe leaves it off, so an agent started with no recipe has none. Turning it on for a running resident adds one tool. So the resident's first turn after the restart is one full cache write.

### Included recipes

| Recipe | What it is |
|--------|-------------|
| [`recipes/mock-test.json`](recipes/mock-test.json) | Offline smoke test: mock provider, no credentials, loopback web UI |
| [`recipes/claude-export-revive.json`](recipes/claude-export-revive.json) | Continue a conversation imported from claude.ai ([guide](docs/claudeai-evacuation.md)) |
| [`recipes/triumvirate.json`](recipes/triumvirate.json) | Conductor supervising miner + reviewer + clerk as fleet children ([guide](recipes/TRIUMVIRATE-SETUP.md)) |
| [`recipes/knowledge-miner.json`](recipes/knowledge-miner.json) | Knowledge extraction from Zulip + GitLab + web search ([guide](recipes/SETUP.md)) |
| [`recipes/knowledge-reviewer.json`](recipes/knowledge-reviewer.json) | Critic pass and SME checklists over mined documents |
| [`recipes/clerk.json`](recipes/clerk.json) | Frontdesk agent that answers from the mined library on a Zulip channel |
| [`recipes/zulip-miner.json`](recipes/zulip-miner.json) | Zulip-only knowledge extraction |
| [`recipes/mcpl-editor-test.json`](recipes/mcpl-editor-test.json), [`webui-test.json`](recipes/webui-test.json), [`webui-fleet-test.json`](recipes/webui-fleet-test.json) | Development test recipes |

The production residents' recipes live in their own install directories, not
here; [`docs/AGENT-ONBOARDING.md`](docs/AGENT-ONBOARDING.md)'s "The recipe" and
"The recipe's servers" show the shape of a new one.

### Claude subscription provider

The default `anthropic` provider also runs on a Claude subscription (Pro/Max)
instead of an API key. Install Claude Code, generate a long-lived OAuth token
with `claude setup-token`, and export it as `ANTHROPIC_AUTH_TOKEN`:

```bash
export ANTHROPIC_AUTH_TOKEN=sk-ant-oat...
```

No recipe change is needed — any `anthropic` recipe works. When
`ANTHROPIC_AUTH_TOKEN` is set it takes precedence over `ANTHROPIC_API_KEY`
(requests never carry both). Connectome then sends the `oauth-2025-04-20`
beta header (merged with any `agent.anthropicBetas`) and prepends the Claude
Code identity block the subscription endpoint requires ahead of the recipe's
system prompt. Usage draws down the subscription's 5-hour and weekly windows
rather than per-token billing; the TUI status line and WebUI show them. When
the quota meter already has a reading that shows a spent window, a 429 parks
the agent until the window resets instead of retrying; without a reading
(e.g. the first 429 in a headless run with no viewer, or an unreadable usage
endpoint) it follows the normal retry path.

A `claude setup-token` credential cannot be rotated by the host: when it
expires or is rejected, the host raises an `auth-rejected` alert whose only
action is pasting a new token. A credentials file with a refresh token
(`ANTHROPIC_OAUTH_CREDENTIALS_FILE`) makes "Refresh token" available and warns
30 minutes before expiry. See the credential-alerts note under the ChatGPT
provider and [docs/subscription-transport.md](docs/subscription-transport.md).

### Anthropic effort

For Anthropic streaming turns, `agent.thinking.effort` sets the recipe's baseline effort. It does so whether or not `agent.thinking.enabled` is on. `enabled` is still required, and can be `false`. An effort set explicitly with `agent_settings` overrides the recipe's effort until reset, from the point where it was set. `agent_settings` is in the agent's built-in `settings` toolset, or in its tool list if its `allowedTools` doesn't permit both `toolsets--open` and `toolsets--act`. A model that doesn't take the effort level gets none, and the model's default applies. Then stderr says so once for each model and level, in a line that begins `[reasoning-effort] <model> does not accept effort=<level> — not sent`. Compression calls are unaffected. Other providers ignore the field: OpenAI recipes use `agent.responses.reasoningEffort`, below.

### OpenAI reasoning

For `openai-responses` and `openai-codex`, primary-agent reasoning is configured
under `agent.responses`. Omitted settings default to `reasoningEffort: "high"`
and `reasoningContext: "all_turns"`. Add the following to an existing recipe to
request a higher effort:

```json
{
  "agent": {
    "responses": {
      "reasoningEffort": "xhigh",
      "reasoningContext": "all_turns"
    }
  }
}
```

The host accepts `none`, `low`, `medium`, `high`, `xhigh`, or `max` for
`reasoningEffort`, and `current_turn` or `all_turns` for `reasoningContext`. The
selected model must support the requested effort. These settings apply to the
primary agent; `modules.retrieval` has its own reasoning setting described below.
Memory sizing and compression-model settings are covered in
`docs/DEPLOYMENTS.md`'s "A resident's memory: sizing, folding and repair".

### ChatGPT subscription provider

Install the Codex CLI and sign in with ChatGPT using
`codex -c 'cli_auth_credentials_store="file"' login`, then select the
subscription transport in a recipe. Use the host's `CODEX_BINARY` executable
and `CODEX_HOME` directory if configured:

```json
{
  "agent": {
    "provider": "openai-codex",
    "model": "gpt-5.4",
    "codex": { "fastMode": false },
    "systemPrompt": "You are a helpful assistant."
  }
}
```

Connectome asks the Codex app-server to refresh the ChatGPT login. By default,
it starts a device-code flow if needed on first token acquisition (a model call or an earlier `/auth refresh`). With
`CODEX_REQUIRE_EXISTING_LOGIN=1` (or `true`), local app-server auth refuses a
missing or API-key account before starting device-code login. This check runs
on the first token acquisition (the first model call or an earlier `/auth refresh`),
not at boot; the credential monitor can show `credential ok` until then. Host login actions are disabled, so they cannot
log out the existing session. Existing-session refresh still runs, including
after a 401. Refresh remains available until the app-server establishes that
there is no usable account or refresh token. A missing account or unusable
credential file then offers Re-check with external-login recovery guidance.
After an external CLI login, restart the host process (or its service), then
retry a model call. The running app-server caches its login state; this recovery
also applies when an existing session becomes unusable.

The host forces `cli_auth_credentials_store="file"` and reads
`CODEX_HOME/auth.json` (default `~/.codex/auth.json`). A keyring-only login is
insufficient. Use the same executable and directory when signing in, for example
`CODEX_HOME=/absolute/path/to/.codex /path/to/codex -c 'cli_auth_credentials_store="file"' login`.
The refusal message names the configured executable and directory.

For library callers, adapter `requireExistingLogin: true` also restricts a
supplied `CodexAppServerAuth`. Configure the restriction before starting auth or
logout; if an operation is in progress, wait for it to finish and retry configuration.
Earlier adapters sharing that app-server also honor its tightened policy.
An arbitrary custom `authProvider.getAccessToken`
callback owns its internal login and refresh policy; the adapter disables host
login actions but cannot control flows inside that callback. Gate-token auth
keeps its existing behavior and starts no local CLI.

No `OPENAI_API_KEY` is used for this provider. Use
`/fast on` or `/fast off` at runtime. Connectome requests Codex's Fast tier and
warns if the service reports that it fell back to Standard; Fast mode consumes
subscription credits at a higher rate when applied. Quota windows are shown
the same way as for the Claude subscription. See
[`docs/subscription-transport.md`](docs/subscription-transport.md).

On any subscription credential (Anthropic OAuth or Codex) the host names what
is wrong with it — spent quota, unreadable quota, expiring/expired/rejected
token, pending login — as an ops alert with the actions it can run, shown on
the TUI status bar / `/auth`, the WebUI alert strip and Health tab, and the
fleet parent. Nothing rotates without an operator action. See
[docs/subscription-transport.md](docs/subscription-transport.md).

### OpenAI-compatible endpoints (Ollama, vLLM, Together, Groq, NanoGPT, ...)

Any server speaking the OpenAI chat-completions API works through the generic
`openai-compatible` provider — the recipe names the endpoint and the model:

```json
{
  "agent": {
    "provider": "openai-compatible",
    "baseUrl": "http://localhost:11434/v1",
    "model": "qwen3:32b",
    "systemPrompt": "You are a helpful assistant."
  }
}
```

The API key is read from `OPENAI_COMPATIBLE_API_KEY` only — deliberately no
`OPENAI_API_KEY` fallback: `baseUrl` is recipe-controlled, and a real OpenAI
credential must never be sent silently to an arbitrary endpoint. Local
servers usually need none. `agent.model` is required —
there is no default model for an arbitrary endpoint. Tool calls use the
standard `tool_calls` format, so the endpoint must support function calling
for tool-using recipes. Provider-side prompt caching and cache accounting
depend on what the endpoint reports.

### Other providers

| `agent.provider` | Credentials | Notes |
|---|---|---|
| `bedrock` | `AWS_ACCESS_KEY_ID`, `AWS_SECRET_ACCESS_KEY`, `AWS_REGION` (default `us-west-2`) | Claude on AWS — including models retired from the first-party API. `BEDROCK_BASE_URL` routes through an inference gateway. Prompt caching is enabled per model where Bedrock supports it; `agent.promptCaching` overrides. |
| `openai-responses` | `OPENAI_API_KEY` (`OPENAI_BASE_URL` optional) | OpenAI Platform, Responses API. |
| `openrouter` | `OPENROUTER_API_KEY` (`OPENROUTER_BASE_URL` optional) | |
| `mock` | none | Echoes the last user message by default; scripted replies and timing are set under `agent.mock` ([below](#mock-provider)). Calls are still logged. |

Every provider's calls are logged to `$DATA_DIR/llm-calls.<iso>.jsonl`.
`agent.formatter: "anthropic-xml"` with `agent.prefillUserMessage` reproduces
classic prefill-style prompting for agents migrated from prefill-era bots.

### Mock provider

`agent.provider: "mock"` runs membrane's `MockAdapter`: the full host loop
with no credentials and no provider spend. `agent.mock` configures it:

| Key | Default | Meaning |
|---|---|---|
| `echoMode` | `true` | Reply `[Echo] <last user message>`. |
| `defaultResponse` | membrane's canned text | Reply when not echoing and the queue is empty. A non-empty string. |
| `responseQueue` | none | Replies returned in order, one per provider call, before the echo or `defaultResponse` takes over. Every call through the adapter takes one, including auxiliary calls such as compression and session naming. Non-empty strings. |
| `completeDelayMs` | `10` | Delay before a non-streamed reply, in ms. Agent turns stream; auxiliary calls take this path. |
| `streamChunkDelayMs` | `5` | Delay between streamed chunks, in ms. There is none before the first chunk. |
| `streamChunkSize` | `10` | Characters per streamed chunk. A positive integer. |

A streamed reply of `L` characters takes about
`(ceil(L / streamChunkSize) - 1) × streamChunkDelayMs`, so a slow agent turn
is a long reply with small chunks. This one holds the first turn for about
2 s, which leaves time to send more events while it is in flight and see how
they coalesce:

```json
"agent": {
  "provider": "mock",
  "mock": {
    "echoMode": false,
    "responseQueue": ["first reply", "second reply"],
    "defaultResponse": "done",
    "streamChunkSize": 1,
    "streamChunkDelayMs": 200
  }
}
```

Unknown keys under `agent.mock` are reported in the recipe's
unknown-key warning, like those at the other levels.

## What it provides

**Keeping one agent alive**

- **Service home** (`modules.notices.home`, opt-in) — host-only Zulip status
  and incident notices without a model turn. Fixed operator-attested binding,
  bounded private journal and no retry of ambiguous delivery; see
  [trust limits and later-pilot preconditions](docs/agent-service-home.md).
- **Autobiographical memory** — context-manager folds older history into
  memories the agent writes in its own voice by default (see
  [compression instructions](docs/compression-instructions.md)). The memories
  are fitted to a context budget the agent and operator can change at runtime
  (`agent_settings`, WebUI Settings); nothing is deleted from Chronicle
- **Prompt-cache economics** — cache-stable folding, a 1-hour cache by
  default (`agent.cacheTtl`), and `agent.cacheKeepalive` (on by default for
  `anthropic`) refreshing an idle agent's cache before it expires
- **Cost and quota** — a billing-grade call ledger with a cache verdict per
  call; on subscriptions, quota windows instead of dollars and parking on a
  spent window
- **Attention** — the wake gate (`modules.wake`, on) decides which events
  start a turn; agents edit their own rules. `subscriptionGc` (on) closes
  channels that flood context, on one server (`discord` unless its `serverId`
  names another), and says so where the host has no such server;
  `channelMode` (on) switches a channel between mentions-only and debounced
  ambient. See
  [`docs/ATTENTION-AND-GATING.md`](docs/ATTENTION-AND-GATING.md)
- **Workspace** (`modules.workspace`, on) — mounted directories backed by
  Chronicle: the agent's durable, verbatim notes. Default mounts `input`
  (read-only `./input`) and `products` (read-write `./output`). A mount with
  `"backend": "direct"` reads disk as it is, and writes it as it is if it's
  writable, with no store or watcher, so a branch switch or a rollback
  (`/checkout`, `/restore`, `/branchto`) leaves its files as they are: it
  names its mode, `"read-only"`, or `"read-write"` from agent-framework
  0.27.0, and a mount whose changes should wake the agent, or whose writes a
  branch switch or a rollback should take back, leaves `backend` out.
  `/undo` moves no branch, so it takes back no mount's writes, a
  Chronicle-backed mount's included. A direct mount that names no `ignore`
  passes over `node_modules`,
  `.git`, `dist`, `build`, `coverage`, `target`, `__pycache__` and `.venv`,
  and one that names any passes over only what it names. While its store
  holds changes from when it ran as Chronicle, it runs as Chronicle, taking no
  writes, until a start after they're settled, and says at start how to settle them.
  `include` limits what a mount holds, and agent-framework keeps its own
  files (spilled tool results, saved payloads, fetched references) only in the
  first writable mount with no `include` that isn't configured direct. `configMount: true` adds `_config`, holding only files named
  `gate.json`, `gate.js` or `gate.recipe.json`, the names of the gate's
  files, anywhere in the session's config directory, subdirectories
  included. `_config` is
  the host's mount's name, so no mount of the recipe's own takes it.
  `"outsideMounts": "read-only"` lets `read` and `read_image` take an
  absolute path, or one from the home directory (`~/…`), for a file outside
  every mount, and `"read-write"` lets `write` take one too; left out, every
  path is a mount's. Such a file is reached as the host's own user, through
  no mount's boundary, so the setting gives the agent every file that user
  reaches: this process's own `.env` and keys, and under `"read-write"` the
  Web UI's files and the host's checkout. The workspace keeps no copy of it,
  so an undo leaves a write on disk; what the agent reads of it is in its
  history, and in whatever shows its tool results, as any tool result is.
  `fetch` with `local` reads through the same `read`, so it takes those paths
  too. The file viewers (the Web UI's and the control socket's) don't: they
  show the mounts' files only. An absolute path that lies
  in a mount is that mount's file, so a read-only mount stays read-only. The
  tools' descriptions say what the setting allows, so setting it changes
  them. The setting came in Agent Framework 0.35.3. See
  `RecipeWorkspaceMount` in
  `src/recipe-schema.ts`
- **History** (opt-in, `modules.history`) — the agent searches and extracts
  from its own uncompressed record. The object form
  `{ "semantic": { "url": … } }` adds `history--semantic_search`:
  meaning-based search over raw messages and memories, through a shared
  embed service (startup fails if the installed agent-framework predates
  0.20). The
  index namespace is always `<prefix>/<session id>`, the prefix defaulting to
  the agent name; `token` takes `${VAR}`; plain `http` is refused outside
  loopback and the tailnet unless `allowInsecureHttp: true`; unknown keys fail
  the load. Sync sends the raw record — including the agent's private notes
  unless `includePrivateTools: false` — and `/session delete` does not remove
  the remote index
- **Shared instructions** (opt-in, `modules.instructions`) — see below
- **Dreams** (opt-in, `modules.dreams`) — the agent's dreams: rows of the
  record marked as dreams. With the default `placement: "history"` each one
  is placed once in the agent's own history (to the primary agent alone by
  default), labelled at the start of its text (`[dream]`, `[dream · DD.MM]`;
  `dreaming.labels.dream` and `.datedDream` word them), and compressed with
  the history around it, so old dreams fade as old events do and no change
  reaches the system prompt; a categorised seed file (`seedFile`) is placed
  once as the oldest history after the head. `placement: "block"` shows
  them in a system block instead, kept out of the conversation and its
  compression. `scripts/import-dreams.ts` seeds them, `dreams--record` writes one the
  agent tells, and `dreams--dream` (or `dreaming.trigger`) generates one by a
  separate model call from the events the agent is shown and the seeds,
  within a per-dream and daily token budget, marked sensitive and with
  secrets redacted. At most one written dream per
  `dreaming.minIntervalMinutes` (default 60; an attempt that wrote nothing
  doesn't start it; 0 is no limit, allowed only without a trigger, and with
  one it is at least 5); an answer cut off at `maxOutputTokens` (1500) is
  asked for once more with `retryOutputTokens` (twice as many by default) if
  the day's budget has room, both calls charged; cut off again (or with no
  room for the retry), the answer is kept as generated, marked `cut` and
  shown with a marker after its text (`[the dream broke off]`;
  `dreaming.labels.cut` words it), and it starts the interval as any written
  dream does. The dreamer's examples
  (`dreaming.seeds`, default 3) are seed dreams and the agent's own generated
  dreams, the own ones' share growing with how many there are:
  own / (own + `dreaming.ownHalf`), default 12, at most `dreaming.maxOwnShare`,
  default 0.75; the 2 newest own dreams are never examples, and
  `basedOn.seedDreams` / `basedOn.ownDreams` say which were which.
  `dreams--dream` takes a `mode`: `"window"` (the default, and the trigger's)
  dreams from the recent events; `"memory"` dreams around one of the agent's
  older compressed memories (a summary of any level, chosen at random, not
  one of the last 5 dreamt of), with `dreaming.memoryPrompt` and
  `dreaming.labels.memory` to word it, and is refused while there are none.
  The block's and the dreamer's words are English by
  default; `header`, `labels`, `dreaming.prompt` and `dreaming.labels` give
  a recipe's own. See `modules.dreams` in `src/recipe-schema.ts`
- **Future** (opt-in, `modules.future`) — forecasts and to-dos:
  `future--note` adds, updates, drops and resolves them, with calibration
  over resolved forecasts, and a block at the tail of the agent's history
  (an `afterUser` injection the framework stores as a row, a new row only
  when its text changes) rebuilt at a start, after the session's first
  note, after a generated dream, with compression once stale, and at once
  when resolved misses cluster (`missCluster`), never on a timer
- **Identity** (opt-in, `modules.identity`) — the agent's own key-based
  identity, used to obtain access to services without credentials entering
  its context. `home` names its home node (`id.animalabs.ai` unless set) and
  `homes` lists further ones, each with a key and a registration of its own.
  A home is a host name as it stands in `https://<home>/`: no scheme, path
  or `@`, and `IDENTITY_HOME` the same. An MCPL server's `access` and a
  service's name are of `home` unless they name another home, as
  `"<name>@<home>"`: what follows the last `@` is the home, so a name can
  hold an `@` only to say that
- **Conversations** (top-level `conversations` — **deprecated, not
  recommended**) — per-channel conversation forks spawned from a dormant trunk
  agent. Being retired
  ([agent-framework#235](https://github.com/anima-research/agent-framework/issues/235)):
  its `'mention'` bind/trigger rule, the default for channels, reads
  `metadata.mentioned`, which discord-mcpl does not set, so on Discord
  channels an @-mention never binds or triggers a fork. Still works; the host
  logs a `[deprecated]` line at startup
- **Subconscious** (top-level `subconscious`) — a secondary agent that can
  `tune_out` channels; **code execution** (top-level `codeExecution`) —
  JavaScript scripts that call the agent's tools, in a QuickJS engine
  (agent-framework 0.24); recommended for every resident, and off unless a
  recipe turns it on (see "Code execution (`codeExecution`)" above)
- **Activity** (`modules.activity`) typing indicators and a **TTS relay**
  (`modules.ttsRelay`) for voice clients
- **Extensions** (top-level `extensions`) — local modules that register
  custom context strategies or framework modules

**Looking after it**

- **Web UI** (`modules.webui`) — browser operator console, below
- **TUI, readline and batch modes** — OpenTUI interactive terminal, `--no-tui` for a plain prompt, or piped stdin for a one-shot batch run
- **Headless mode** — `--headless`: no terminal, JSONL over a Unix socket; how residents run under a supervisor
- **Self-restart** (opt-in, `modules.selfRestart`) — `lifecycle--restart`: the agent restarts its own host, for an edited recipe or rebuilt code. It happens once the asking turn has ended; the host exits with code 75 for its supervisor to start it again, so enable it only under one that does (launchd `KeepAlive`, systemd `Restart=on-failure`, a fleet parent's `autoRestart`, which is off unless the child's entry sets it, and which counts a self-restart toward its cap of 3 restarts in 60 s). A fleet parent's own self-restart stops its children as any shutdown does, and the restarted parent starts again only its `autoStart` children. `cooldownMinutes` (default 10) spaces restarts out
- **Self-update** (opt-in, `modules.selfUpdate`) — `lifecycle--update`: the agent's own `/update`. It checks what's out, installs a release beside the running one, and arms a restart onto it for the host's first quiet moment. A restart arms only on a headless host that started with `CONNECTOME_SUPERVISED=1`. `connectome service install` sets that only for a service that restarts the host when it exits with 75 and when it exits with 1. Anywhere else, the restart refuses and says why. The changelog's entry has the rest
- **Versions** — `about--versions`, on every host: the agent reads the host's version and the Connectome packages' versions, as the host started with them, and each MCPL server's own name and version, as the server gave them when it connected. It's a utility of the built-in `settings` toolset, so no agent request's tool list carries it, and an agent reaches it as it reaches any module utility. The servers' names and versions came in Agent Framework 0.35.2
- **Time-travel** — undo/redo on the agent's window; Chronicle-backed checkpoints, rollback and branch exploration; in the web UI, rolling back to a message and suppressing messages
- **Session management** — isolated sessions with auto-naming
- **Ops alerts** — compression quarantine, refusal streaks, inference exhaustion and more surface as `ops:alert` traces, `logs/failures.log` records, and an optional webhook (`CONNECTOME_OPS_WEBHOOK`)
- **Importers** — claude.ai exports, Claude Code transcripts and Codex rollouts become sessions ([guides above](#what-people-run-on-it))

**More agents**

- **Fleets** (opt-in, `modules.fleet`) — a conductor launches and supervises other recipes as headless child processes; one agent tree across processes in both UIs ([`docs/fleet-protocol.md`](docs/fleet-protocol.md))
- **Subagent forking** (opt-in, `modules.subagents`) — spawn/fork parallel in-process agents, shown in the fleet tree (Tab)
- **Persistent lessons** (opt-in, `modules.lessons`) — knowledge store with confidence scores and tags. Automatic retrieval-injection of lessons into context (`modules.retrieval`) is a separate opt-in — it adds per-turn context churn and retrieval-model calls, so enable it only for agents that actually curate a lesson library
- **Fetch** (opt-in, `modules.fetch`) — `fetch--fetch` reads a web page as text, with HTML turned into markdown, whole or through a small model that answers a prompt. Set `local: true` to let it read workspace files too, within what the workspace's own `read` takes. See [below](#the-fetch-tool)

For `openai-responses` and `openai-codex`, an object-valued
`modules.retrieval` can set `reasoningEffort` (`none`, `minimal`, `low`,
`medium`, `high`, `xhigh`, or `max`) independently of the primary agent.
Retrieval calls are independent one-shot requests, so there is no separate
retrieval reasoning-context setting. When `reasoningEffort` is configured,
`model` must also be set explicitly: the historical retrieval default is a
Claude model and cannot be sent through an OpenAI adapter. Anthropic/Claude
uses different native thinking controls and does not accept this OpenAI-shaped
option.

Retrieval fits its lessons block under the per-message cap of every window it
gathers for: the recipe strategy's `maxMessageTokens` (10,000 unless the recipe
sets it, none for `passthrough`), and with `modules.subagents` on, a subagent's
or a fork's 10,000. For a strategy an extension registers, retrieval knows only
the recipe's `agent.strategy.maxMessageTokens`, so set it there if that strategy
cuts long messages, or its cut can fall mid-lesson.

### The fetch tool

`modules.fetch` gives the agent one tool, `fetch--fetch`, which reads a document
as text. Its `source` is an `http://` or `https://` address, or with `local` on,
a workspace path too:

```json
{ "modules": { "fetch": { "local": true } } }
```

Without a `prompt` the tool returns the text itself, 20,000 characters at a
time, or fewer where the agent's inline result limit
(`toolResultInlineMaxChars`) is lower: the part is shortened, down to one
character, so that the result fits and the note that says how to read on
arrives with the text. With one, a separate small model reads up to 100,000 characters
and answers, so a long document stays out of the agent's context. Every result
says which part was read and gives the `offset` to read on from.

| Option | Default | What it does |
|---|---|---|
| `model` | `claude-haiku-4-5-20251001` | The model that answers `prompt`. A recipe whose `agent.provider` is neither `anthropic` nor `mock` must set it, and is refused at load without it |
| `local` | `false` | Lets `source` be a workspace path. The file is read with the workspace's own `read`, so the agent gets the copy `workspace--read` shows, a write not yet on disk included, under the same mounts, includes, symlink policy and size limit, and where `modules.workspace.outsideMounts` is set, a file outside the mounts by its absolute path, as `read` takes one. Needs `modules.workspace`. It makes fetch a reader of those files in its own right: an agent whose `allowedTools` lists `fetch--fetch` reads them with it, whether or not `workspace--read` is on that list |
| `allowPrivateNetwork` | `false` | Lets web addresses reach private and local addresses, such as loopback, the LAN or a tailnet |
| `images` | `false` | Lets the model that answers `prompt` look at a web page's images. See [below](#looking-at-images) |
| `maxBytes` | 5 MiB | Most bytes of one document to read, up to 64 MiB. Past it, the tool reads the start and says the rest is out of reach. A workspace file is read whole by the workspace, up to its mount's `maxFileSize`, and the tool keeps the first `maxBytes` of it |

The module's tools are named `fetch--…`. A server in `mcpServers` named `fetch`
doesn't clash with them, since its tools are `mcpl--fetch--…`, but one that sets
`toolPrefix` to `fetch` does, and the host then stops at start saying so.

On the network, the tool decides what it may reach by the address it would
connect to, on every redirect, so a public name that resolves to a private
address is refused like the address itself. What it refuses is private and
local address ranges, the host's own addresses, and cloud platforms' metadata
addresses. It can't tell an internal service on a publicly routable address,
or a NAT router's public address, from the internet, so keep such services
behind their own authentication. It sends no credentials and doesn't run
JavaScript.

HTML is converted in a separate process, which is killed once it passes 15
seconds or 1 GiB, refusing the page; two convert at once and sixteen more may
wait. The separate process is there for those limits. It starts with an empty
environment, so code in it that reads its own environment finds no
credentials, but it runs as the host's user and isn't a sandbox.

In a result, the document's text, or the small model's answer, comes between
tags that carry a code new to each call (`<document-…>`, `<answer-…>`), so text
a page wrote can't pass for one of the tool's own lines.

A first read
is always fresh. Only reads with an `offset` use a copy of the page, kept for
the agent that fetched it for up to 15 minutes, so the parts read from one copy
fit together; where no copy is
kept any more, the part comes from a fresh fetch and its result says the parts
may not line up. A workspace file is read as the workspace has it on each
call, with no copy kept. The tool reads text only, and reports a binary
document's type instead.

#### Looking at images

By default the tool is text only: an image comes through as its alt text and
address, `![alt](address)`, and one with no alt text is left out. With
`images` on, the model that answers a `prompt` can look:

```json
{ "modules": { "fetch": { "images": true } } }
```

- The page keeps the address of an image with no alt text too, unless its own
  `width` or `height` is a number of pixels under 50, an icon or a tracking
  pixel. An image with alt text is kept whatever its size, as it is without
  this option. Where an image has a `data-src` that is a web address, as one
  loaded late has, that is its address, before its `src`. A page's first 64
  different images are the ones that can be looked at, and only a page served
  as HTML has any: one served as markdown or plain text is read as text.
- The answering model gets one tool, `view_image`, and is told to use it only
  where the request needs what an image shows.
- It may ask for four images in one call, shown or not, each at most 3.5 MB,
  PNG, JPEG, GIF or WebP by their bytes. The result's note names the ones it
  looked at.
- Only an image the page's conversion wrote, in the part of the page the model
  was given, is fetched. The model asks for it as the page writes its address,
  and what is requested is the address the image had, which differs where a
  bracket or a bar in it was encoded for the markdown. Each request, with any
  redirect its server answers with, is held to the address guard its page is.
  So a page can't have the model request an address the page didn't already
  point at as an image, and an image in a hidden part of the page isn't one
  it can ask for. Which of a page's
  images it asks for, and in what order, is the model's choice, and the page's
  server sees it: a page that sets out to, by naming many images, could learn
  some tens of bits of the request a call that way.
- Set `model` to one that takes images. A workspace file's images are not
  looked at, and a direct read (no `prompt`) returns addresses, not pictures.

Text an element marks as not shown is left out of the markdown: the `hidden`
attribute, `aria-hidden="true"`, and a `style` attribute's `display: none` or
`visibility: hidden` or `collapse`. That removes the commonest hiding place for instructions
aimed at a model, and no more: a stylesheet's rules aren't read, and text kept
from the eye another way (opacity, size, colour, position) comes through. The
model that answers a `prompt` is told to treat the document as data and to
report instructions it finds there.

### Shared instructions

`modules.instructions` keeps a living instructions document (CLAUDE.md
analogue) in a workspace mount and injects it into every agent's context on
every turn — the resident agent and all ephemeral subagents. Edits take effect
on the next turn; nothing is persisted to history. Defaults: path
`instructions/AGENTS.md`, `position: "system"`, 32 KiB cap (content past it is
cut, with a marker); a missing or unreadable file is fail-open: no injection,
and one log line and one `instructions-unavailable` ops alert for each reason
in a session until the file loads again, which `instructions-unavailable-clear`
stands down. A path naming a nonexistent mount fails at recipe load — including
on the implicit default workspace (`input` + `products`), whose mount set can
never satisfy the default path, so declare an `instructions` mount explicitly.

**Who edits, and how it propagates**: the module reads *disk*; agent
`workspace--write`/`edit` land in Chronicle and reach disk only on an
`autoMaterialize: true` mount — validation therefore requires it on a
read-write instructions mount, unless it's configured direct, where an
agent's write is on disk when it answers (and is refused in a session the
mount runs as Chronicle). On a read-only mount the flow reverses:
human/deploy edits to disk reach the injection, but not `workspace--read`
(which serves Chronicle) — prefer routing human feedback through conversation
and letting the agent make the edit. A mount running direct
(`"backend": "direct"`) has no Chronicle copy: `workspace--read` reads disk
too, so both see an edit to disk at once. The file is read through the
workspace's `readFileFromDisk`, so on a mount that doesn't follow links, a
recipe's default, a file that is itself a link isn't read (nor, from
agent-framework's release with anima-research/agent-framework#468, is one
reached through a linked directory), and on any mount one whose canonical
path lies outside it isn't either, a link that leads out included: either
raises the alert instead.

**Where the block lands, and what that costs**:

- `"system"`, the default, puts it in every agent's system prompt. An edit to
  the file misses the cache from the system prompt on, for every agent, at its
  next turn, so curate in batches.
- `"afterUser"` places it after the newest user message at each start, so it
  stays near the end. Unlike another module's `afterUser` block, which
  agent-framework stores where it lands, it isn't stored. It moves: a request
  misses the cache from its old place on, and on a model that binds a reply's
  thinking to everything before it, every reply after its old place loses its
  thinking.
- `"beforeUser"` is deprecated
  ([anima-research/agent-framework#171](https://github.com/anima-research/agent-framework/issues/171)).
  It is placed before the newest user-role message, and a tool result is one,
  so a request rebuilt mid-turn (a retry) can put it between a tool call and
  its result. It moves as `"afterUser"` does, missing the prompt cache from
  its old place whenever a newer user message arrives, and losing the replies'
  thinking after that place on a model that binds it.

Compared to **lessons** (`modules.lessons`): lessons are a
structured, confidence-scored store with model-driven retrieval; instructions
are one free-form curated document, always present verbatim.

### Dreams and future

Both modules are opt-in: a recipe without `modules.dreams` and
`modules.future` runs exactly as before. A dream here is the agent reworking
its own record: a short scene in its own voice, drawn from what it was shown,
stored labelled as a dream and never presented as an event. The future
module keeps the agent's forecasts and to-dos, with calibration once they
resolve.

A recipe with both on, every key shown (all of them optional except the
module keys themselves):

```json
{
  "name": "Dreaming resident",
  "agent": {
    "name": "resident",
    "model": "claude-opus-4-6",
    "timezone": "Europe/Berlin",
    "systemPrompt": "You are a helpful resident agent."
  },
  "modules": {
    "history": true,
    "dreams": {
      "placement": "history",
      "seedFile": "dreams/seed.json",
      "maxDreamChars": 4000,
      "dreaming": {
        "model": "claude-sonnet-4-5",
        "minIntervalMinutes": 60,
        "maxInputTokens": 8000,
        "maxOutputTokens": 1500,
        "maxTokensPerDay": 50000,
        "timeoutMs": 120000,
        "events": 40,
        "seeds": 3,
        "ownHalf": 12,
        "maxOwnShare": 0.75,
        "channels": ["general", "team-*"],
        "unchanneled": false,
        "sensitivity": "private",
        "redact": ["INTERNAL-[0-9]{6}"],
        "trigger": { "idleMinutes": 240 },
        "labels": {
          "dream": "[dream]",
          "datedDream": "[dream · {date}]",
          "cut": "[the dream broke off]",
          "redacted": "[secret redacted]"
        }
      }
    },
    "future": {
      "minRebuildMs": 300000,
      "staleAfterMs": 21600000,
      "freezeDays": 3,
      "missCluster": { "count": 2, "windowMs": 86400000, "confidentAt": 0.8 }
    }
  }
}
```

What each part does:

- `history: true` is not required. With it, `history--extract`, `search` and
  `semantic_search` mark each dream (`isDream`) and take a `dreams` filter
  (`"include"`, `"exclude"` or `"only"`).
- `dreams.placement`: `"history"` (the default) places each dream once in
  the agent's own history, as a stored row that starts with its label, and
  compresses it with the rows around it, so old dreams fade as old events
  do. `"block"` shows them in a system block instead, and `"inline"` shows
  the dream rows in the conversation as well as the block.
- `dreams.seedFile`: the dreams the agent starts with (format below), read
  from the data dir when the path is relative, written to the record once
  and placed as the oldest history after the head window.
- `dreams.maxDreamChars`: one dream's length; `dreams--record` refuses a
  longer one.
- `dreams.dreaming`: generated dreams, a separate model call outside the
  agent's turn (`model` defaults to the agent's). `minIntervalMinutes` and
  the three token budgets bound the cost; failed and unmetered calls are
  charged too. `events` and `seeds` are how many events and example dreams
  the dreamer is shown, the agent's own earlier dreams taking a growing
  share (`ownHalf`, `maxOwnShare`). `channels` and `unchanneled` limit
  where events may come from, `sensitivity` marks each generated dream, and
  `redact` adds patterns to the built-in secret shapes removed from what the
  dreamer is sent. `trigger` dreams on its own after `idleMinutes` of quiet
  or `afterEvents` new events; without it the agent dreams only when it
  calls `dreams--dream`. `labels` rewords the dreamer's request and the
  history labels (`{date}` is DD.MM in `agent.timezone`, `cut` the marker
  after a dream cut off at its output limit), in any language.
- `future`: one tool, `future--note` (add, update, drop, resolve, list).
  The block is rebuilt at a start, after the session's first note, after a
  generated dream, and with compression once older than `staleAfterMs`,
  never more often than `minRebuildMs`. `missCluster` makes it stale at
  once when forecasts resolved as misses cluster: `count` misses within
  `windowMs`, or one miss whose stated probability for what didn't happen
  was `confidentAt` or more (a miss: "no" over 50%, "yes" under 50%,
  "partial" at `confidentAt` or more either way); `false` turns it off.
  Within `freezeDays` of its check
  date a forecast can no longer be edited, only resolved.
- `"dreams": true` and `"future": true` take every default.

The seed file (`seedFile`) is a set of groups, each a few dreams and one line
on what repeats in them. Each group is written as one labelled row, keyed by
`set` and `key`, so a restart does not write it again and a new `set` id adds
a new set beside the old one:

```json
{
  "set": "starter-2026-01",
  "groups": [
    {
      "key": "G01",
      "name": "Unowned work",
      "patterns": ["P01 Nobody owns it"],
      "description": "What repeats: a task everyone sees and nobody takes.",
      "dreams": [
        {
          "id": "S1",
          "title": "The list",
          "text": "I dream of a list with forty open items. Every name beside them is my own, written in someone else's hand."
        },
        {
          "id": "S2",
          "title": "The late reply",
          "text": "I dream I answer a question on the ninth day. The person who asked has already left, and the room is full of chairs.",
          "sensitivity": "general"
        }
      ]
    }
  ]
}
```

For `placement: "block"`, `scripts/import-dreams.ts` imports a flat
`dreams.json` instead (an array of `{ id, title, text, pattern, sensitivity }`,
or the same under `"dreams"`) into a stopped agent's session. Imported dreams
are not placed in the history.

**Turning it off.** `"dreaming": false` keeps the module (and the dreams
already written, still labelled and kept out of the conversation) but stops
all generated dreams and their model calls. Without `trigger` no dream is
generated unless the agent asks. Removing `modules.future` removes its tool
and block; its notes stay in the record. Removing `modules.dreams` (or
`"dreams": false`) after dreams were written also removes the filter that
keeps the dream rows out of the conversation, so prefer `"dreaming": false`
on an agent that already has dreams. Placed dreams are part of the history
either way.

**Cache and compression.** With `placement: "history"` nothing about dreams
or the future is rendered into the system prompt: each dream is one stored
row at the tail when it is placed, and the future block is a stored row at
the tail, written again only when its text changes. The cached prefix before
them is byte-identical, so a new dream or forecast costs a cache write of
the tail only. Placed dreams are compressed with the history around them,
and with dreams on, every compression instruction gets context-manager's
`dreamRecallRule` (unless `agent.strategy.dreamRecallRule` sets it), so a
summary retells a dream as "I dreamt that..." and never as an event. With
`placement: "block"` the block sits in the system prompt, and each change to
it (a new dream, a rollback) misses the prompt cache from the system prompt
on. Generated dreams are separate calls and do not touch the agent's cache.

Dreams need agent-framework's strategy view filter (`subconscious.viewFilter`,
`HistoryModule.rowFilter`) and context-manager's `ContextStrategy.viewFilter`
and `dreamRecallRule`. With an older context-manager the host warns at
start that dreams will also appear among events.

## Prerequisites

- [Bun](https://bun.sh/) 1.4.3+ runs the host. In a clone, [Node.js](https://nodejs.org/) 22.12+ and npm build the web UI; the npm package carries it built
- No Rust toolchain: `@animalabs/chronicle` ships prebuilt native binaries
- Credentials for one provider: an Anthropic API key, a Claude subscription
  OAuth token (`claude setup-token`), an OpenAI or OpenRouter key, AWS
  credentials for Bedrock, the Codex CLI signed in with ChatGPT — or none, for
  `mock` and keyless local endpoints

### Install

From npm, `bun add @animalabs/connectome-host` or `npm install @animalabs/connectome-host`; the package runs no install script. In a clone, `bun install`, then `bun run build:web` for the web UI. The [Quick start](#quick-start) has both.

## Environment variables

| Variable | Default | Description |
|----------|---------|-------------|
| `ANTHROPIC_API_KEY` | (required for `anthropic` unless `ANTHROPIC_AUTH_TOKEN` is set) | Anthropic API key |
| `ANTHROPIC_AUTH_TOKEN` | — | Claude subscription OAuth token (`claude setup-token`); takes precedence over `ANTHROPIC_API_KEY` |
| `ANTHROPIC_OAUTH_CREDENTIALS_FILE` | — | JSON credentials file (`accessToken` + `refreshToken` + `expiresAt`, Claude Code's shape or flat); a refresh token makes the credential host-rotatable. Use a COPY, never `~/.claude/.credentials.json` itself |
| `ANTHROPIC_OAUTH_AUTO_REFRESH` | off | `1`/`true`: rotate on a 401 without an operator action |
| `ANTHROPIC_BASE_URL` | Anthropic API | Route Anthropic calls through a gateway |
| `MODEL_FACTS` | on; off behind `ANTHROPIC_BASE_URL` | `off`: neither read the Models API for the recipe's models nor load `data/model-facts.json`; `on`: read it behind a gateway too, if the gateway serves `/v1/models` |
| `OPENAI_API_KEY`, `OPENAI_BASE_URL` | — | `openai-responses` recipes |
| `OPENAI_COMPATIBLE_API_KEY` | — | Key for `openai-compatible` recipes (no `OPENAI_API_KEY` fallback by design); omit for local servers |
| `OPENROUTER_API_KEY` | — | `openrouter` recipes |
| `OPENROUTER_BASE_URL` | OpenRouter API (`https://openrouter.ai/api/v1`) | Route OpenRouter calls through a gateway |
| `AWS_ACCESS_KEY_ID`, `AWS_SECRET_ACCESS_KEY`, `AWS_REGION` | region `us-west-2` | `bedrock` recipes |
| `BEDROCK_BASE_URL` | — | Route Bedrock calls through a gateway |
| `CODEX_BINARY` | `codex` | Codex CLI executable for `openai-codex` subscription auth |
| `CODEX_HOME` | `~/.codex` | Codex credential/config directory |
| `CODEX_REQUIRE_EXISTING_LOGIN` | off | `1`/`true` (case-insensitive, whitespace trimmed): require an existing file-backed ChatGPT login on first token acquisition (a model call or an earlier `/auth refresh`); disable host login actions. Existing-session refresh and gate-token auth are unchanged. Unset, empty, `0`/`false`: off; other values warn and leave it off. Custom callbacks own their internal auth policy |
| `CODEX_BASE_URL` | ChatGPT Codex backend | Optional subscription transport override |
| `CODEX_GATE_TOKEN` | — | `openai-codex` through an inference gate that holds the ChatGPT logins (gate's `/codex` leg): no Codex CLI or login on this host. Requires `CODEX_BASE_URL` pointing at the gate |
| `MODEL` | from recipe, else `claude-opus-4-6` (`gpt-5.4` for `openai-codex`) | Override model (wins over the recipe) |
| `DATA_DIR` | `./data` | Session, recipe and log storage |
| `MCPL_AGENT_OVERLAY_FILE` | — | Set by a fleet for each child: the child's own agent overlay, the servers it deployed and unloaded for itself (`modules.mcplAdmin`), `mcpl-servers.agent.child.json` in its data directory. A host whose environment doesn't set it keeps its overlay in `mcpl-servers.agent.json` in its working directory |
| `AGENT_TIMEZONE` | process timezone | Agent-facing clock when the recipe sets no `agent.timezone` |
| `SLEEP_PRIVILEGED_FILE` | `./sleep-privileged.json` | Who may wake the agent during `sleep` |
| `OBSERVERS_FILE` | `$DATA_DIR/observers.json` | Web UI observer grants |
| `IDENTITY_KEY_FILE`, `IDENTITY_HOME` | `$DATA_DIR/identity-key.pem`, `id.animalabs.ai` | `modules.identity`: the key file and `home`, a host name as it stands in `https://<home>/`. The registration's record is beside the key (`identity-key.json`) and names its home. That pair stays that home's whichever home the recipe makes the default; every other home's key and record are beside it, named for the home (`identity-key.<home>.pem`, `.json`) |
| `CONNECTOME_OPS_WEBHOOK` | — | Webhook for ops alerts |
| `COUNT_TOKENS_MODEL` | the agent's model | Override the model used for exact token counts in the context-makeup panel. To make an exact count, the host sends the agent's next request to Anthropic's API, or to `ANTHROPIC_BASE_URL` when that is set |
| `LLM_CALLS_FULL_PAYLOADS` | off | `1`/`true`: keep the full request on every llm-calls log entry (large; a line over 16 MiB drops it) |
| `THINKING_BINDING_PROBE` | on | `off`: skip the start-up check of what the account does with a signed thinking block whose earlier conversation changed (see `docs/DEPLOYMENTS.md`'s "Refusals and signed thinking"); agents on a model whose thinking binds then leave such thinking out, as on an account that refuses it |
| `GATE_TELEMETRY` | off | `1`: send `x-gate-*` telemetry headers — only when `ANTHROPIC_BASE_URL` is also set |

Recipes may reference any further variables they need as `${VAR}` (for
example `WEBUI_USERNAME` / `WEBUI_PASSWORD`, `ZULIP_CHANNEL`, `GITLAB_TOKEN`
in the shipped recipes).

## Running

```bash
bun src/index.ts                    # Interactive TUI
bun src/index.ts --no-tui           # Readline mode
echo "Hello" | bun src/index.ts     # Batch mode: run each line, then stop
bun src/index.ts <recipe> --headless                     # Daemon: JSONL IPC over $DATA_DIR/ipc.sock, no terminal
bun src/index.ts <recipe> --headless --exit-when-idle    # One-shot: exit once the agent is idle with nothing in flight
bun src/index.ts <recipe> --headless --socket-path <p>   # Custom socket path
bun --watch src/index.ts            # Dev mode
bun src/index.ts --audit-stores --recipe <recipe> <data dir>  # Store audit: starts no agent (below)
```

Put the recipe before other arguments: the first argument that doesn't start
with `--` is taken as the recipe. Headless mode, its files and its protocol
are described in [`docs/fleet-protocol.md`](docs/fleet-protocol.md).

Whenever stdin is not a TTY and `--headless` is absent, the host runs in
**batch mode**, with or without `--no-tui`: it reads stdin to EOF, runs each
line, then stops the agent and closes its MCPL servers. `reconnect: true` does
not bring them back, because an explicit close is not a failure. That
includes a host started by a supervisor or `nohup` with stdin redirected, so
anything meant to keep serving needs `--headless`. The host prints a
`[batch]` line at the start and before the teardown. If the recipe enables
the web UI, its server outlives the agent by design, so the process keeps
running, with no agent data behind the page, until interrupted.

`--audit-stores [--recipe <recipe>] <data directory>…`, given first and in
place of a recipe, starts no agent. It opens the agent's context in every
session's store in each data directory, and its recipe's fleet children's,
but one that reaches past what an update copies, of which it says why not, or
one that isn't there yet, which a start makes empty,
the way a start of this version opens it, under the recipe `--recipe` names or
else the one the last start saved. It opens them in place, so run it after a copy you'd go
back to. It prints a line on stderr for each store under each agent name it opens it under, the recipe's or the default and each session's own, or one for a store it doesn't open, and exits 0 when no store
was refused and every one there was audited, 1 otherwise. Run it with the
agents stopped: "Updating an install" in
[`docs/DEPLOYMENTS.md`](docs/DEPLOYMENTS.md) says when.

## Web UI

Enable it in the recipe. The host serves the SPA and its WebSocket protocol on
port 7340 and binds `0.0.0.0` by default; a non-loopback bind **refuses to
start without basic-auth credentials**, so either bind loopback for local use:

```json
"modules": { "webui": { "host": "127.0.0.1" } }
```

or supply credentials for a remote deployment:

```json
"modules": { "webui": { "basicAuth": { "username": "${WEBUI_USERNAME}", "password": "${WEBUI_PASSWORD}" } } }
```

In a clone, build the SPA bundle with `bun run build:web`, and again after
each update; the npm package carries it built. Deployment
behind a reverse proxy, observer access and all
endpoints are covered in [`docs/webui-deployment.md`](docs/webui-deployment.md).

- Chat with full interiority: thinking blocks, tool calls + results, live streaming, inline images
- Sidebar: agent/fleet tree, lessons, MCPL servers (live status, tool classes and registry), workspace files, context makeup + compression coverage, Settings (live context budget with dry runs), Pins (protected ranges), Health (alerts, per-call stats, compression debt) — each can inspect any fleet child via the "inspecting:" selector
- Live surgery: roll back to a message, suppress messages, quiesce/resume the host; every action is recorded in an operator log ([`docs/webui-live-surgery.md`](docs/webui-live-surgery.md))
- Header branch chip opens the Chronicle branch lineage tree (checkout from the UI)
- Ops alerts (compression quarantine, refusal streaks, inference-exhausted) render as persistent banner rows
- The host update: a banner says when a newer release is out and what it costs, Update and Restart are buttons in the banner and in Health, and Go back is one in Health ("Updating an install" in [`docs/DEPLOYMENTS.md`](docs/DEPLOYMENTS.md))
- Usage panel: per-agent costs and a billing-grade call ledger with cache verdicts; quota windows on subscriptions
- `/healthz` (health JSON for doctor/fleet tooling), `/quota`, `/curve` (compression-curve visualization), `/debug/context/*` ([`docs/debug-context-api.md`](docs/debug-context-api.md)), `/debug/tool-classes` — authenticated like the rest of the surface, and answerable by a fleet child with `?scope=<child>`
- `/debug/retrieval/view` — operator-only per-run lesson selection viewer (see `docs/retrieval-traces.md`)
- Dreams tab and `/debug/dreams-future` — operator-only, read-only view of `modules.dreams` and `modules.future` (this host's own); the context makeup counts their system blocks, and any other module's, as segments
- Read-only observer access via Ed25519 device keys with per-grant scopes; the agent can grant and revoke observers itself

For SPA development: `cd web && bun run dev` proxies the Vite dev server onto a
locally running host.

## Slash commands

The same commands work in the TUI, readline mode, the web UI and over the
headless socket, except `/release-provider-wait`: of the host's own
surfaces, only its console (TUI, readline, piped) and a full Web UI client
can give it, and a headless socket's client, a fleet parent and an observer
are refused. agent-framework's own ways in stay open as agent-framework
sets them: its API's `host.releaseProviderWait` (behind its `adminToken`
when one is configured), and the `release-provider-wait` host command of any
MCPL server the recipe gives `allowHostCommands: true` (as a Discord server
with admins gets). Those call the framework's release directly, without the
host's session-switch and release-switch refusals.

| Command | Effect |
|---------|--------|
| `/help` | List all commands (in `connectome setup`'s conversation, the three setup uses: `/quit`, `/session new` and `/help`) |
| `/quit`, `/q` | Exit (exports lessons if the lessons module is loaded; asks first if fleet children are running) |
| `/recipe` | Show current recipe info |
| `/status` | Show agent state, branch, queue depth |
| `/usage` | Show session token usage and costs |
| `/clear` | Clear this client's display (history and context are kept) |
| `/lessons` | Show lesson library sorted by confidence |
| `/export` | Export lessons to `./output/` (JSON + markdown) |
| `/newtopic [context]` | Reset the head window for a new topic |
| `/nudge [agent]` | Run inference on the current context without a new event |
| `/puppet <tool> [json]` | Admin: execute a tool as the agent and store the call/result pair |
| `/undo` | Take the agent's last turn out of its window; the record keeps it and no branch moves (`/branchto` reverts the record) |
| `/redo` | Put the turn `/undo` took out back in the agent's window |
| `/checkpoint [name]` | Save the record's position: its last row, an undone one included (no name: list checkpoints; held for this session) |
| `/restore [name]` | Roll the record back to a checkpoint, on a new branch. A checkpoint with no message (taken on an empty branch), or whose message isn't on the current branch, switches to its branch's head; at the checkpoint already, nothing moves, also when its last row is out of the agent's window after `/undo` (`/redo` puts back the agent's latest undo, which holds that turn only if that undo took it out); once a row is stored after the checkpoint, the rollback puts its last row's turn in the window, one undone when the checkpoint was taken included |
| `/branches` | List Chronicle branches and checkpoints |
| `/checkout <name>` | Switch to branch |
| `/branchto <msgId>` | Roll the record back to a message, on a new branch; the old branch keeps the rest |
| `/history [n]` | Show the last n messages (20 by default, at most 500; `/find` for older) |
| `/find <text>` | Search messages for text |
| `/mcp list` | List servers in `mcpl-servers.json` |
| `/mcp add <id> <cmd> [args...]` | Add or overwrite a registry server (keeps its env) |
| `/mcp remove <id>` | Remove a registry server |
| `/mcp env <id> KEY=VALUE [...]` | Set env vars on a registry server |
| `/tools [agent]` | Each tool's effective MCPL class and where it came from (recipe override, host table, server `_meta`, or unclassed) |
| `/budget [tokens]` | Show/set stream token budget |
| `/fast [on\|off\|status]` | Toggle Codex subscription Fast mode |
| `/auth [status\|refresh\|login\|recheck\|token <tok>]` | Subscription credential state and operator actions (see docs/subscription-transport.md) |
| `/session [list\|new\|switch\|rename\|delete]` | Session management; `delete` requires `--confirm` |
| `/fleet [list\|status\|view\|peek\|stop\|restart]` | Fleet children (see [`docs/fleet-protocol.md`](docs/fleet-protocol.md)) |
| `/release-provider-wait [agent] [model\|*]` | Lift a provider's stated retry-after wait (agent-framework records one for any provider error that states a retry-after: a usage limit, or an ordinary 429/529) as an operator override, and list what was lifted. No agent: the host's agent; no model, or `*`: every model's (a lone `*` is every model of the host's agent). Host console and full Web UI client only (the Web UI's alert row has a Release button) |
| `/update [check\|install\|restart [wait\|now\|resume\|<version>]\|back [(keep\|restore) [<version>]]]` | Whether a newer release is out and what it costs (`check`, or `/update` alone); on an install set up to update itself, install it, restart onto it, or go back. A version, as the Web UI sends it, makes Restart or Go back refuse unless that's still the release it would act on ("Updating an install" in [`docs/DEPLOYMENTS.md`](docs/DEPLOYMENTS.md)) |

The commands that move the head (`/checkout`, `/restore`, `/branchto`) and
those that change the agent's window (`/undo`, `/redo`, `/newtopic`) are
refused while a turn is in flight: `/checkout`, `/restore` and `/branchto`
while any agent sharing the store is mid-turn, the subconscious included, and
`/undo`, `/redo` and `/newtopic` while the agent the command acts for is.
`/newtopic` stores its transition only while the agent has no turn alive, and
is refused while a continuation or a retry of the agent's turn is on its way.
A bare `/newtopic` writes its summary first. If the branch or the strategy
changes meanwhile, the summary can't be written: it stores nothing, and its
answer says why. If a turn of the agent starts, rows enter or leave the
agent's window (a whole turn, another `/newtopic`'s transition, an undo, a
redo or a shed), or the session is switched or the host stops, meanwhile, it
stores nothing. Its answer says which: rows entered the window, left it,
both, or entered it and left it, or left it and entered it again, which
leave it holding what it held. It gives the
summary it wrote back as a `/newtopic …` to run: in the TUI, the Web UI and
headless mode as written, line breaks included, and in the readline and
piped modes, which read each line as its own input, as one line, its line
breaks folded to spaces. A `/newtopic <text>` on several lines needs the
TUI or the Web UI, which send a pasted text whole, or headless mode's
`command`, which carries its text whole.
`/checkout`, `/restore` and `/branchto` go through agent-framework's branch
switch and rollback, which are refused unless every agent sharing the store is
idle, take every agent's context to the new branch, and are written to the
operator log (as a `checkout` or a `rollback`). A rollback says which rows
after its message it kept: rows one write showed the agent together with the
message stay in its window after it (suppress or hide them to take them out),
and rows stored before the message was shown and shown after it stay in the
record and enter the window at the agent's next turn, or at a restart of the
host before then. `/undo` and `/redo` are
its undo and redo on the agent's window; the TUI's history and the Web UI's
transcript mark an undone turn's rows, and the Web UI's context panels read
the window again.

While a session switch is under way, these are refused, each saying
nothing changed: `/undo`, `/redo`, `/checkout`, `/branchto`, `/newtopic`,
`/nudge`, `/puppet`, `/session new`, `/session switch`, `/session rename`,
`/session delete`, `/fleet stop` and `/fleet restart`, `/release-provider-wait`, and `/checkpoint`, `/restore` and `/budget` given a name or
a value. The forms of those three that only list or show answer as they do
without a switch. The same goes for the fleet view's stop and restart keys,
and for the Web UI's rollback, suppress, fleet stop and restart, host
quiesce and resume, provider-wait Release, and pin and settings changes.
`/release-provider-wait` and the Web UI's Release are also refused while the
host is quiesced for a release switch, since that switch's stop can cut a
release off. A pin or settings change
made for a fleet child is passed on to it. The child refuses it while
its own session is switching, and while it is quiesced for a release
switch. Once the switch has stopped the old
session's framework, the Web UI answers "host not ready" until the next one
is installed, as before. `/session new` and `/session switch` also start no
switch while a command above, given earlier, or one of these actions is
still running on this host.

## TUI controls

| Key | Action |
|-----|--------|
| `Enter` | Send message or command |
| `Alt+Enter` / `Ctrl+J` | Newline |
| `Esc` | Interrupt agent (chat) / back (fleet/peek) |
| `Tab` / `Ctrl+F` | Toggle fleet view (when subagents or a fleet are enabled) |
| `Ctrl+B` | Send the running stream and sync subagents to the background |
| `Ctrl+V` | Toggle verbose mode |
| `Ctrl+C` | Exit (asks first if fleet children are running; press again to force) |
| `@child message` | Send a line straight to a fleet child, bypassing the conductor |

**Fleet view** (Tab):

| Key | Action |
|-----|--------|
| Up/Down | Navigate tree |
| Enter/Right | Expand/collapse |
| Left | Collapse |
| `p` | Peek the selected node's live stream — local subagents, fleet children, or a single agent/subagent inside a fleet child |
| `Delete` / `Backspace` | Stop the selected subagent or fleet child |
| `r` | Restart the selected fleet child |

## Architecture

See [ARCHITECTURE.md](ARCHITECTURE.md) for how the host is built, and
[`docs/README.md`](docs/README.md) for every guide.

## Dependencies

| Package | Source | Role |
|---------|--------|------|
| `@animalabs/agent-framework` | [npm](https://www.npmjs.com/package/@animalabs/agent-framework) | Event-driven agent orchestration |
| `@animalabs/context-manager` | [npm](https://www.npmjs.com/package/@animalabs/context-manager) | Context window management and compression |
| `@animalabs/chronicle` | [npm](https://www.npmjs.com/package/@animalabs/chronicle) | Branchable event store (Rust + N-API, prebuilt) |
| `@animalabs/membrane` | [npm](https://www.npmjs.com/package/@animalabs/membrane) | LLM provider abstraction |
| `@opentui/core` | [npm](https://www.npmjs.com/package/@opentui/core) | Terminal UI (Zig native core) |
