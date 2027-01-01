# Subscription transport ownership

`CodexSubscriptionAdapter` is a host subclass of Membrane's
`OpenAIResponsesAPIAdapter`, constructed in subscription mode, that adds login
lifecycle on top. `CodexAppServerAuth` retains
Codex CLI startup, device login, credential-file reading, refresh-token rotation
via app-server, and disposal. The subclass hands Membrane a credential resolver
that returns a fresh token/account snapshot, and forwards Fast mode fallback
warnings to the host console. It also exposes `readRateLimits()` (app-server
`account/rateLimits/read`, no inference), which the host's quota meter polls
while a UI is open, for the WebUI's `/quota` windows.

Recipes continue to select `openai-codex`; Fast controls and `CODEX_BASE_URL`
retain their existing behavior. The host adapter retains the `openai-codex`
label. Its logging decorator forwards both `usageCacheConvention` and
`requiresNativeResponsesInput`, so Membrane normalizes usage and honors the
participant-aware formatter used by auxiliary calls. Direct provider usage is
cache-inclusive; Membrane supplies disjoint fresh/cached usage to the host.
Logs preserve raw provider counts with an explicit `cacheConvention` marker.

The transport's endpoint, filtering of unsupported parameters, SSE parsing,
error classification, output reconstruction, and provider usage convention now
have one implementation in Membrane. Authentication retries happen there only
for HTTP 401, once per request, before any streamed output. A 403 is surfaced
without forcing a token refresh.

## Companion dependency

The shared transport ships in `@animalabs/membrane` 0.5.85
([Membrane #74](https://github.com/antra-tess/membrane/pull/74), released
2026-09-14). This host now depends on `^0.5.86`; agent-framework and
context-manager resolve the same copy through their own caret ranges, so no
override is needed and both lockfiles carry the registry package. During review
the branch temporarily pinned the PR-branch commit as a git dependency; that
pin never reached a host release.

[Membrane #75](https://github.com/antra-tess/membrane/pull/75) separately adds
Anthropic's rotating-credential seam for issue #69. This OpenAI host migration
does not require it and does not change Anthropic credential acquisition.

## Credential state, alerts and operator actions

The host keeps ONE named state for its subscription credential
(`src/credential-state.ts`) and moves every transition through the ops-alert
pipeline (failures.log, `ops:alert` trace, `CONNECTOME_OPS_WEBHOOK`), so the
TUI status bar, the WebUI alert strip and a fleet parent all learn about it on
the wire they already watch. Kinds and what feeds them:

| kind | fed by | lifts when |
|---|---|---|
| `quota-spent` | quota meter: a non-advisory window for this agent's model at 100%, or refused by the provider's own status | the meter reads the window below 100%; on Claude also when a call on that model succeeds, when the window's reset passes or when the token is replaced |
| `quota-unreadable` | Codex only: three consecutive failed reads and never a good one | the first good read |
| `auth-expiring` | credential file `expiresAt` within 30 min | a rotation, or supersession by a 401 |
| `auth-expired` / `auth-rejected` | a typed authentication error or HTTP 401/403 seen by the logging adapters, including local Codex existing-login refusals; `expired` when the file's expiry has passed | the next successful call, or a passing probe after an action |
| `auth-login-required` | the Codex app-server's device-code prompt (URL + code ride in the alert) | the login completes |
| `credential-unsaved` | a write of the Anthropic credential to its file that failed (after a refresh or a pasted token); raised beside the state, which it leaves as it was, and named by `unsaved` in the state while it stands | the next write that succeeds, including the one `recheck` makes while it stands |

Each alert's `data.actions` lists what the host can run for that state:
`refresh` (rotate with a refresh token / the app-server, when the source has
not established that refresh is unavailable), `login` (Codex device-code flow;
`account/logout` first when supported; omitted under existing-login-only policy), `set-token` (an
operator paste, kept in memory and written to the credentials file when one
was loaded), `recheck` (Claude: one read of the usage endpoint; Codex: a meter
read; and while `credential-unsaved` stands, a write of the credential to its file first). The WebUI renders them as
buttons on the alert row and in the Health tab's credential section (WS
`credential-action`, broadcast answer `credential-state`; `request-credential`
and `GET /credential` read the state; both scope to fleet children over the
panel IPC). The TUI names the matching command in the alert line:
`/auth [status|refresh|login|recheck|token <tok>]`.

Nothing rotates on its own. Membrane retries a 401 once with `forceRefresh`;
the Anthropic source answers that with the SAME token unless
`ANTHROPIC_OAUTH_AUTO_REFRESH=1`, so an expired credential becomes an alert
with a "Refresh token" button rather than a silent rotation. The Codex adapter
keeps its existing automatic app-server refresh on that retry.

### Where the Claude quota comes from

Every answer to a model call carries the account's windows in
`anthropic-ratelimit-unified-{5h,7d,…}-{utilization,reset,status}` headers, a
429 included. membrane reports them (`onRateLimitHeaders`), and
`src/answer-quota-meter.ts` keeps the last word on each window. So the header,
the usage panel, `/quota`, the `quota-spent` alert and the spent-quota hold
need no request of their own, and more pages or agents cause none.

**What still reads `/api/oauth/usage`:** an operator's credential action, and
nothing else. `recheck`, `refresh` and `set-token` each read it once to check
the credential, and the numbers go to the meter too. A `Retry-After` is
honoured for an hour at most: until it has passed, an action says until when
instead of asking. Another token starts afresh, and the check after `refresh`
doesn't wait.
Reads that were considered and left out:

- *Once at start, or when a page opens.* It would fill the header a little
  sooner, at the price of a read per process: a fleet or a host that restarts
  often would poll again, and an account whose reads are refused would gain
  nothing. Until the first answer the UIs say the quota comes with it.
- *While an agent is parked on a spent window.* No answers come then, so a
  quota that came back early (a changed plan) would go unnoticed. Once the
  refusal is an hour old, the hold lets a call through at the end of its
  10-minute slice instead: one call for each parked agent. A 429 that comes
  before an agent's slice ends holds that agent on, so agents parked at
  different times may share one call, and those parked together each make
  their own. After `recheck` (the alert's "Re-read quota") a hold goes on only
  on a refusal that came later, so the next slice to end lets a call ask,
  whatever the usage endpoint said and also when it couldn't be read.

**Age.** An answer needn't carry every window (a model-scoped one comes only
with that model's answers), so each window has its own age. The usage panel
shows it always, the header and the TUI from ten minutes on. A window whose
reset has passed shows `–` in place of its percent until the next answer.
Answers can arrive out of order, so one that gives a window less use within a
minute of a higher reading, with the same reset, is taken for an older one and
ignored for that window. The same goes for an answer within a minute of a
refusal, unless it gives the window more than 100% and more than the refusal
did. After that minute, the answer counts.

**When a window is spent.** When a refused call's headers say `rejected`, or
give 100% without a status. A successful answer shows that the windows of its
model aren't spent, whatever percent or status it gives them (a plan with extra
usage goes on past 100%), save for the late answers above; the percent is still
shown. One without any quota headers changes nothing, except behind a gateway
(below). A read of the usage endpoint has no status: at 100% it raises
`quota-spent` unless the headers allowed calls past that, but it holds nobody
and doesn't renew a refusal; below 100% it ends the spent state. A refusal
without a percent keeps the last one read before the same reset; with none, the
window reads `refused`. A reset that is no valid date counts as unknown.

**Which windows hold an agent.** `5h` and `7d` hold every agent. A window whose
suffix names a model family (`7d_opus`), and `7d_oi`, which comes with Fable's
answers only, hold the agents on that model. Any other suffix is shown under
its own name and holds nobody, since what it limits isn't known. Each window
holds on its own refusal, for an hour (half an hour without a known reset), and
the hold's reset time and reason name only the windows that hold.

**When the answers carry no quota.** Then no spent-quota hold is possible: a
429 that states a retry-after holds the agent's turns until then, and one that
doesn't is retried as a throttle. The header and the TUI say "quota: not
reported", the usage panel says why, and nothing else does: no alert is raised,
so there is no notice, no webhook call and no line in failures.log. Without the
web UI or the TUI, as on a headless host, nothing tells you. That can happen
behind a gateway that drops the headers.

**A replaced token.** Each report names the credential its request was sent
with. `set-token` drops the old one's numbers, and a late answer to a call sent
with it is ignored. A refresh keeps them: it is the same account.

### Anthropic credential sources

- `ANTHROPIC_AUTH_TOKEN` — a bare bearer (typically `claude setup-token`):
  no refresh token, no known expiry, not host-rotatable. The only action is
  `set-token`.
- `ANTHROPIC_OAUTH_CREDENTIALS_FILE` — a JSON file in Claude Code's shape
  (`{ "claudeAiOauth": { "accessToken", "refreshToken", "expiresAt" } }`) or
  the same three keys flat. With a refresh token the host rotates at
  `https://platform.claude.com/v1/oauth/token` (JSON grant, Claude Code's
  public client id) and writes the new pair back to the same file, mode 0600.
  A write that fails leaves the new pair in use and raises
  `credential-unsaved`. Point it at a COPY of `~/.claude/.credentials.json`,
  never at that file: refresh tokens may be single-use, and two processes
  refreshing from one file invalidate each other. The refresh exchange follows
  the CLI's own request shape; it has not yet been exercised against the live
  endpoint from this host — the first operator "Refresh token" click is that
  verification.

### Channel-side notices

A jammed host is silent on the channel side: a quota hold parks the request
before inference starts, so not even the typing indicator appears. The
`notices` module (`modules.notices`) closes that gap for every outage the
framework can name, not only credential ones: it is a sink of the `ops:alert`
stream, and decides where and how loudly each alert kind is told.

```json
"modules": {
  "notices": {
    "statusChannels": ["zulip:ops"],
    "reply": { "in": ["zulip:*"], "not": ["zulip:general"] },
    "kinds": { "hard-down": "reply", "auth-*": "reply", "refusal": "silent" },
    "quietMs": 60000
  }
}
```

- `reply` kinds (by default: `hard-down`, `quota-spent`, `auth-expired`,
  `auth-rejected`, `auth-login-required`, `provider-hold`) mean the agent
  cannot answer. A person who writes to it in a channel matching `reply.in`
  gets one canned host-attributed line per episode ("cannot respond right
  now: its subscription quota is spent. Expected back after …"), the channel
  whose message triggered the failing turn is told the same, and every
  channel that was told gets one "can respond again" line when the outage
  ends. `reply.in` / `reply.not` are channel-id patterns, so "notify on
  Zulip, never on Discord" is one line. Public channels never see error text.
- `status` kinds (`context-refusal`, `mcpl-down`, `quota-unreadable`,
  `auth-expiring`, `credential-unsaved`, …) and all `reply` kinds also go to
  `statusChannels`, as the kind and a fixed line saying what happened
  ("context-refusal: its context couldn't be compiled for a request"). The
  alert's own message, which can carry a provider's error text, never goes
  to a channel: it stays on the TUI's alert line, the Web UI, failures.log
  and the webhook. Status channels follow the kind-level timeline: one line
  once a kind has been active for `quietMs` (so a flap that resolves in
  seconds says nothing), one line when a told kind clears, naming the kind
  still open that is most in force: the newest of the highest tier.
- `silent` kinds (`refusal`, and anything unknown) reach no channel: only
  the TUI's alert line, the Web UI, failures.log and the webhook, as before.

Off-path refusals with subject `host` are process notices about individual calls.
Like other status notices, they post the kind and its fixed line. Model, category,
message count, input-token count, and provider text stay with the existing alert
observers and logs. A burst shares one `quietMs` window. Each configured
status channel also has a `renotifyMs` floor (30 minutes by default) between
successfully acknowledged process posts, including across consumed notices and
reconnects. The same setting controls when a reply channel can be notified again
after its previously announced end. Refusals coalesce into one notice during the process-post floor;
scheduled delivery to a channel proceeds independently of delayed or broken
channels. A reconnect retry can wait for lines already queued for other channels,
until those publishes return or reach their deadlines. A later refusal,
such as Monday followed by Friday, starts fresh delivery after the floor.

Delivery follows an at-least-once retry policy: failed delivery stays pending
for a later event, such as a refusal, reconnect, module being added, MCPL server
connecting or changing its tools, framework replacement, or another status
channel's delayed delivery becoming due. There is no automatic retry loop. An unknown outcome or exception can mean the post succeeded but its
response was lost. Retrying can therefore duplicate a post; the acknowledged
rate bound does not bound these ambiguous-delivery duplicates. The notice is
consumed after every configured status channel acknowledges it (immediately if
there are none). These notices produce no recovery line, agent reply, or context
marker, and a reply-tier override is capped at status. The displayed subject
remains `host`, with an internal identity separate from an agent named `host`.
Agent inference success does not establish recovery of an auxiliary call.

Other episodes close on the kind's `-clear` alert, or, for framework kinds with no
clear (`hard-down`, agent refusals), on the agent's next completed inference; an
`mcpl-down` episode closes when that server reconnects. Channel ids are opaque
and resolved at post time: a notice whose chat server is itself down is parked
on the episode and delivered if the server comes back while the outage is
still on, else dropped. The publish path carries no topic, so on Zulip a
notice lands in the stream's default topic. One chronicle marker per episode
tells the agent, on recovery, that the host spoke in its channel.

### Behind an inference gateway

When the host reaches the provider through a gateway that holds the real
login (anima-research/gate or similar), the gate is the only refresher, and
the host's credential surface narrows to match:

- **Anthropic with a gate token in `ANTHROPIC_API_KEY`** (the knowledge
  resident's shape): no quota meter and no credential monitor are built at
  all; `/auth` reports an API-key host. Outage notices still work — they ride
  the framework's own alerts.
- **Anthropic with `ANTHROPIC_AUTH_TOKEN` through a gate:** the quota is what
  the gate's last answer carried, for the account that answered. The header,
  the TUI, the usage panel and the `quota-spent` alert say so. Each successful
  answer, and each refusal that carries the headers, replaces all windows but
  those of other models, which it could not have carried; with several accounts
  the numbers change from answer to answer, and a model's own window may be
  another account's than the rest. So a successful answer without the headers
  drops the last account's numbers, a spent window's alert and hold with them. A
  gate that always drops the headers shows as "quota: not reported", with no
  alert and no spent-quota hold (see above for a host without the web UI or the
  TUI). A hold lasts one 10-minute slice before a call asks again, since the
  gate may have another account by then. A re-check of a window past 100% that the headers call
  allowed (extra usage) raises `quota-spent` here until the next answer, as the
  usage endpoint gives no status and the headers' one may be another account's.
  The credential actions read `/api/oauth/usage` on `ANTHROPIC_BASE_URL`: a 401/403 from the
  gate there is classified as `auth-rejected`. Never point
  `ANTHROPIC_OAUTH_CREDENTIALS_FILE` at a gate-pooled account's credentials:
  a host-side refresh would race the gate's refresher and invalidate the
  shared refresh token.
- **Codex with `CODEX_GATE_TOKEN`:** the credential source is observe-only.
  A 401 from the gate raises `auth-rejected` naming the gate
  (`openai-codex via <CODEX_BASE_URL>`) with Re-check as the only action;
  refresh and login are refused rather than pretending to fix a token the
  host does not own. The alarm clears on the next accepted call.

## Remaining authentication integration

- The framework's provider hold is still stderr-only and its release is
  private (agent-framework): a quota hold is announced here from the host's
  meter reading, not from the hold itself, and a rotated credential waits for
  the next hold slice (≤10 min) before the parked agent is retried.
- Codex acquisition currently shares one app-server login across callers.
  Aborting inference stops waiting and prevents HTTP, but does not stop that
  shared login ceremony. Cancellation must be coordinated across all callers
  before terminating it, so one aborted request cannot cancel another's login.
  Explicit host disposal still stops app-server and clears pending RPCs.

Co-authored by GPT-6 via OpenAI Codex.

For local Codex existing-login-only refusals, authentication is unavailable
before a provider verdict. Missing or unreadable, malformed or token-less
`CODEX_HOME/auth.json` produces the same nonretryable local auth alert. Re-check
remains available; unavailable Refresh and Login actions give the configured
CLI/file-storage recovery guidance. Sign in externally, restart the host process
(or its service), then retry. Until account/file inspection establishes that
refresh is unavailable, including before the first model call, Refresh remains
available. Default interactive login and other providers retain their actions.
