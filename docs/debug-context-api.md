# Debug Context API

`GET /debug/context` returns the **membrane-normalized request that would be
emitted if an agent were activated right now** — without activating it. It is a
window into exactly what the model would see on its next turn: the
compiled message history, the assembled system prompt, the generation config,
and the filtered tool set.

Use it to answer questions like:

- "What does the agent's context actually look like after compression?"
- "Is my system prompt / injected content showing up the way I expect?"
- "Which tools is this agent allowed to call right now?"
- "How many messages survived the context strategy's selection?"

It is served by the `webui` module over the same HTTP server as the web UI, so
it inherits that module's auth and bind configuration. If you haven't set up
`webui` yet, read [`webui-deployment.md`](./webui-deployment.md) first.

## Prerequisites

1. **`webui` is enabled** in your recipe — as an object with `basicAuth` (or a
   loopback `host`); `"webui": true` alone binds `0.0.0.0` without credentials
   and the host refuses to start.
2. **Auth is configured.** The default bind is `0.0.0.0`, which *requires*
   `basicAuth` — the host refuses to start otherwise. Every request to
   `/debug/context` must then carry those Basic-Auth credentials, the
   full-access session cookie set by `/auth/basic`, or an observer session
   whose grant includes the `debug` scope (see
   [`webui-deployment.md`](./webui-deployment.md#authentication)). (A
   loopback-only bind, `host: "127.0.0.1"`, skips the auth requirement for
   local dev.)

```jsonc
// recipe.json
{
  "modules": {
    "webui": {
      "basicAuth": { "username": "${WEBUI_USER}", "password": "${WEBUI_PASS}" }
    }
  }
}
```

> **Treat the response as sensitive.** It contains the full system prompt and
> the entire compiled conversation. It is gated by the same auth as the rest of
> the surface — don't expose it more widely than the web UI itself, and grant
> observers the `debug` scope deliberately.

## The endpoint

```
GET /debug/context
```

| Query param   | Default        | Meaning                                                              |
|---------------|----------------|----------------------------------------------------------------------|
| `agent`       | recipe's root agent | Which agent to preview. Use a subagent's name for a child.      |
| `injections`  | *(off)*        | Any value other than `0`/`false` (e.g. `1`) gathers dynamic injections too. **Not transparent** — see below. |
| `pretty`      | *(off)*        | Any value other than `0` (e.g. `1`) pretty-prints the JSON (2-space indent). |
| `scope`       | *(local)*      | A fleet child's name: answer for that child instead (see [Sibling endpoints](#sibling-endpoints)). |

### Responses

- **`200`** — JSON body (see [Response shape](#response-shape)).
- **`404`** — `{ "error": "Agent not found: <name>" }` for an unknown `agent`.
  Any unknown `/debug/*` path also gets a JSON `404`.
- **`401`** — missing/wrong credentials.
- **`405`** — any method other than `GET`/`HEAD`.
- **`503`** — plain-text `Not ready`: server up but no agent session bound yet
  (e.g. mid-restart).

## Transparent by default

This is the important part. By default the endpoint:

- runs **no inference** of its own,
- writes **no messages** to Chronicle,
- contacts **no** external MCPL server.

It compiles the context, assembles the system prompt and filters tools, as
the agent's next turn would, but dry: agent-framework's preview compiles with
`dryRun`, so it persists no fold resolutions, queues no summaries, settles no
context-budget transition, and leaves the render stats the Context page shows
as the last live compile left them. The
one exception: like any compile, it releases a compression hold whose
deadline has passed. context-manager ends a hold at its deadline whoever
looks, and releases it at any compile or hold query.

The trade-off is fidelity: the default response **omits the dynamically
gathered injections** (lessons, retrieval results, MCPL `beforeInference`
context), because gathering those is *not* free or transparent:

- module `gatherContext` can run inference — e.g. the retrieval module makes configured model calls, which cost tokens and add
  latency;
- MCPL `beforeInference` hooks are arbitrary RPCs to external servers with
  side effects, and a preview never sends the paired `afterInference`, which
  can leave a stateful server half-open;
- the retrieval module keeps one result per turn for the agent's later
  starts, in this process, and a preview's gather counts as a start: a
  preview that overlaps a live start's retrieval leaves its own result as the
  turn's, or none when its own keeps nothing, as when its model call fails,
  and then the turn's next start runs the calls again. Like any start, it
  also counts as a use of the agent's entry among the 64 the module keeps,
  so a preview that runs the calls can push out the least recently used
  agent's kept result.

To opt into a preview that includes those injections, pass
`?injections=1` and accept the side effects. An `afterUser` injection that a
start would store as a message (context-manager #155 part 5) is shown where
the start would put it, but isn't capped, sharded or weighed against the
budget as the stored message would be, so where the strategy would do those,
the start's request differs from the preview. The response's
`"transparent"` field tells you which mode actually ran.

## Examples

Transparent preview of the root agent (the common case):

```sh
curl -fsSL -u "$WEBUI_USER:$WEBUI_PASS" \
  'https://admin.example.internal/debug/context?pretty=1'
```

A specific subagent:

```sh
curl -fsSL -u "$WEBUI_USER:$WEBUI_PASS" \
  'https://admin.example.internal/debug/context?agent=researcher-3&pretty=1'
```

Preview with the gathered injections (spends tokens, fires MCPL hooks):

```sh
curl -fsSL -u "$WEBUI_USER:$WEBUI_PASS" \
  'https://admin.example.internal/debug/context?injections=1&pretty=1'
```

Local dev against a loopback bind (no auth needed):

```sh
curl -fsSL 'http://127.0.0.1:7340/debug/context?pretty=1'
```

### Handy `jq` recipes

```sh
BASE='https://admin.example.internal/debug/context'
AUTH=(-u "$WEBUI_USER:$WEBUI_PASS")

# Confirm the call was transparent
curl -fsS "${AUTH[@]}" "$BASE" | jq '.transparent'

# Count compiled messages and show who said what
curl -fsS "${AUTH[@]}" "$BASE" | jq '.request.messages | length'
curl -fsS "${AUTH[@]}" "$BASE" | jq -r '.request.messages[].participant'

# Read the assembled system prompt
curl -fsS "${AUTH[@]}" "$BASE" | jq -r '.request.system'

# List the tools this agent is offered
curl -fsS "${AUTH[@]}" "$BASE" | jq -r '.request.tools[].name'

# With tool presentation on (docs/tool-presentation.md), a hidden tool isn't
# offered but can still be called: list every tool it may call
curl -fsS "${AUTH[@]}" "$BASE" | jq -r '.toolPresentation.available[].name'

# Just the model + token config
curl -fsS "${AUTH[@]}" "$BASE" | jq '.request.config'
```

## Response shape

```jsonc
{
  "agent": "agent",          // the agent previewed
  "injections": false,       // whether dynamic injections were gathered
  "transparent": true,       // true => no injections gathered (no inference, no MCPL hooks)
  "request": {               // the membrane NormalizedRequest
    "messages": [
      {
        "participant": "user",
        "content": [{ "type": "text", "text": "..." }],
        "cacheBreakpoint": true            // present where a cache marker was placed
      },
      { "participant": "agent", "content": [ /* ... */ ] }
    ],
    "system": "…full system prompt…",
    "config": {
      "model": "<model-id>",
      "maxTokens": 16384,
      "temperature": 0.7                    // omitted if the recipe doesn't set one
    },
    "tools": [
      { "name": "send", "description": "…", "inputSchema": { /* … */ } }
    ],
    "promptCaching": true,
    "assistantParticipant": "agent"
  },
  "toolPresentation": null    // the request's tool-presentation snapshot, or null without one
}
```

`request` is the literal `NormalizedRequest` the membrane would receive. The
fields that matter for debugging:

- **`messages`** — the compiled history *after* the context strategy has run
  its selection/compression. This is not your raw Chronicle log; it's what
  survives into the window. A trailing `[Continue]` user message may be
  appended if the last turn was the agent's (some providers reject a trailing
  assistant message).
- **`system`** — the recipe system prompt with any `system`-position
  injections appended (only when `injections=1`).
- **`config`** — model, `maxTokens`, and `temperature` (omitted when unset).
- **`tools`** — only the tools this agent is *allowed* to use (after
  `canUseTool` filtering), or absent if it has none. With tool presentation
  on, only the ones the agent hasn't hidden.

`toolPresentation` is the snapshot agent-framework captured for this request
when the agent has a tool presentation (docs/tool-presentation.md), and `null`
otherwise: `available` holds every tool the agent may call, `advertised` the
ones its request offers, and `entries` each tool's visibility and where its
description came from.

## What it does (and doesn't) mirror

The preview reuses the exact request-builder the live activation path uses
(`Agent.buildActivationRequest`), so the messages, system prompt, tool set, and
config are identical to a real turn.

With `?injections=1` it additionally mirrors the real activation's injection
gathering (module `gatherContext` + MCPL `beforeInference`), so its injected
context is the real activation's, except that an injection the start would
store as a message isn't shaped or budgeted as the stored message would be,
and that a preview of the subconscious leaves out the standing dispositions
its start adds. It never runs the agent's own inference, by design, so there
is no model output in the response, though a module's gather can make model
calls of its own, as above.

## Sibling endpoints

Same server and auth; `agent` defaults to the recipe's root agent.

| Endpoint | Returns |
|---|---|
| `/debug/context/makeup` | `stats`: the segment breakdown of the agent's last live compile, the one a turn makes (head, raw middle, summaries by level, verbatim tail), its render stats, or `null` until one has run since the agent's context was loaded (the host's start, a session or branch switch), and for good where its strategy keeps none, which `statsKept: false` says. `exactTotalTokens`: the next request as the default preview builds it, without what modules add at each turn, counted by Anthropic's `count_tokens` for the agent's own model (`COUNT_TOKENS_MODEL` overrides it. Without that override, a model whose name isn't a Claude model's gets `countSource: "count_tokens_unsupported_model"` and a null total.) A host with no Anthropic credential and no gateway at `ANTHROPIC_BASE_URL` makes no call. Where there is a model to count with, it then gets `countSource: "count_tokens_no_credential"` and a null total. When the host does call, `countHost` names the host that it called, with its port if it has one. The preview is a dry compile, which leaves `stats` as the last live compile left them. And `lastBilledInputTokens`. `moduleInjections`: beside `stats` (else `[]`), each module's system injection the latest turn carried (`module`, `namespace`, `label` — "Dreams", "Future", else the namespace — `chars`, `tokens`, `gatheredAt`), which the system prompt carries and `stats` leaves out, priced as the store prices a text block at `stats.calibration.multiplier`; a preview's gathers (`/debug/context?injections=1`) aren't kept as the turn's. At most one `count_tokens` call. |
| `/debug/context/coverage` | Summary-tree coverage and queued compression work — counts only, no message or summary text. |
| `/debug/context/curve` | One record per compiled entry: kind (raw / L1…Ln), rendered tokens, raw-history tokens covered, date span, text. `/curve` is its HTML visualization. |
| `/debug/context/preview?budget=<tokens>[&tail=<tokens>][&render=1]` | The fold plan at a *hypothetical* budget (and tail window), without applying it — commits nothing. Each run is a full compile that briefly blocks the agent, so runs are serialized process-wide with a 3 s cooldown (`429`). `400` for a bad `budget`/`tail`; `501` when this framework/strategy can't dry-run. |
| `/debug/context/maintenance` | Counts-only state and recent history of periodic context maintenance (no `agent`). |

`?scope=<child>` on any of these (and on `/debug/context`) forwards the request
to that fleet child over the fleet IPC and returns its JSON: `404` if no fleet
module is loaded or the child is unknown, `502` if the child isn't running,
the send fails, or its connection closes before it answers (when the request
may or may not have taken effect), `504` if it doesn't answer within 30 s.

## Troubleshooting

- **`401 Unauthorized`** — add `-u user:pass`. On the default `0.0.0.0` bind
  the endpoint always requires auth (an observer also needs the `debug` scope).
- **`404 Agent not found`** — check the `agent` name. Omit the param to target
  the recipe's root agent; use the exact subagent name otherwise.
- **`503 Not ready`** — the HTTP server is up but no session is bound yet
  (common during a restart/session switch). Retry shortly.
- **`"transparent": false` when you didn't expect it** — you passed an
  `injections` value other than `0`/`false` (even an empty `injections=`).
  Drop it for a transparent call.
- **The response seems to be costing tokens** — the `injections=1` path
  spends tokens on what it gathers. The default spends none of its own,
  though like any compile it releases a compression hold whose deadline has
  passed (see "Transparent by default").
