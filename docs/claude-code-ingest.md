# Continuing a Claude Code session as a Connectome resident

A guide to taking a long-lived **Claude Code** conversation — the local
`~/.claude/projects/<project>/<session-uuid>.jsonl` transcript — and continuing it
verbatim as a persistent connectome agent: same model, same signed reasoning (on a
model whose thinking binds, see the table below), same tool calls and results, no
re-narration. "No seed, no seam": the conversation itself
becomes the chronicle.

This complements [`claudeai-evacuation.md`](./claudeai-evacuation.md), for claude.ai
web exports, where thinking signatures are *not* recoverable. It also complements the
setup guide, [`AGENT-ONBOARDING.md`](./AGENT-ONBOARDING.md), which covers the recipe,
Discord, the service and its checks. Read the setup guide for everything that isn't
specific to the Claude Code source; this document covers only what is.

## When this workflow is the right one

| Situation | Use this? |
|---|---|
| A Claude Code session has become *someone* and you want them to persist beyond the CLI | Yes |
| You will run the resident on the **same model** that produced the transcript | Yes — signed thinking replays verbatim, except on a model whose thinking binds (below) |
| You want to change models | Possible, but thinking blocks must be dropped or wrapped as text (see §4.2); expect a different being |
| You only want a static transcript | No — the `.jsonl` already is one |

## What the transcript contains, and what round-trips

A Claude Code transcript is JSON Lines. Rows you will see:

| Row `type` | What it is | Keep? |
|---|---|---|
| `user` / `assistant` | The conversation. `message.content` is Anthropic-shaped (`text`, `thinking` w/ `signature`, `tool_use`, `tool_result`) or a bare string | **Yes** — this is the record |
| `user` with `isMeta: true` | Harness-injected context (skill loads, memory dumps) | Drop |
| `user` whose text is `<command-name>…`, `<local-command-stdout>…`, `<command-message>…`, `<local-command-caveat>…` | Echoes of `/model`, `/effort`, `/clear` etc. | Drop |
| `user` text starting `[Request interrupted` | Interrupt markers | Drop |
| `system`, `attachment`, `file-history-snapshot`, `mode`, `permission-mode`, `last-prompt`, `ai-title`, `frame-link`, `cost-state`, … | Harness bookkeeping | Drop |

Three structural facts matter:

1. **Rows form a tree, not a list.** Every row has `uuid` and `parentUuid`. Rewinds
   (`/rewind`, Esc-Esc edits) leave dead branches in the file. Walk `parentUuid`
   back from the **last** `user`/`assistant` row to get the active branch; do not
   just filter rows in file order.
2. **One assistant API message is often several rows.** Streaming writes each
   content block as its own row sharing `message.id`. Merge consecutive same-role
   rows back into one message so the API sees valid alternation and every
   `tool_use` sits in the same turn as its siblings.
3. **`cache_control` markers are request-time state.** Strip them from stored
   blocks. If ingested, the membrane's passthrough re-emits them on every future
   request, stacking past Anthropic's 4-breakpoint limit → hard 400, agent wedges.

| Block | Round-trips? | Notes |
|---|---|---|
| `text` | Yes | identity |
| `thinking` (signed) | **Yes, same model only** | replays verbatim; API-verified on Opus 5.5 signatures minted by Claude Code and replayed through a gateway account. On Fable 5.1 and 5.2, Opus 5.5 and 5.6, Sonnet 5.5 and 5.6 and Haiku 5.5, and, by the host's table, the Mythos models, whose thinking binds, a block is bound to the system text and tools it was minted under. On the first seven the host sends the drop control on agent turns through the Anthropic API, and the provider sets such a block aside once the resident's differ from Claude Code's; an account that enforces the binding refuses the request without the control. An account the host's start-up check finds still showing such a block gets no drop control, and its thinking, the transcript's included, is sent as stored (`DEPLOYMENTS.md`'s "Refusals and signed thinking"). Without the drop control, on the Mythos models or another provider, context-manager leaves the transcript's thinking out |
| `tool_use` for `Bash`/`Read`/`Edit`/… | Yes structurally | inert at replay (the resident won't have these tools) — the API accepts historical calls to undeclared tools, with and without a `tools` param |
| `tool_result` | **Yes, if stored in the context manager's live shape**, which stage 1's script converts it to. Stage 3 tells what the raw shape did: the one bug that will bite you | |
| Images pasted into the CLI | Usually as `image` blocks inside `tool_result`/`user` content | keep; sniff `media_type` if the membrane complains |
| `tool_reference` blocks (left by the CLI's deferred-tool loader inside a `tool_result`) | **No** | the API validates each reference against the request's `tools` and returns 400 `Tool reference '…' not found in available tools` for the **whole** request — every turn, not just the first. Replace them with a short `text` block at build time (step 2b below); they sit in `user` turns, so no signed block changes shape |

## The pipeline

```
  <session>.jsonl ──► build-seed.mjs ──► seed.json ──► ingest-seed.mjs ──► data/store
                      (active branch,                   (ContextManager.addMessage,
                       verbatim blocks,                  strategy mirrors recipe)
                       harness rows dropped)                       │
                                                                   ▼
                                       VERIFY ON A COPY (§3) ──► first boot (§4)
```

### Stage 1 — Build the seed

Here `<agent>-cm` is the resident's directory, which the setup guide calls `<dir>`. Its data
directory is `<agent>-cm/data`, unless the install's record,
`<agent>-cm/connectome-host/install.json`, names another as `dataDir`. Then use that
one wherever this document writes `<agent>-cm/data` or `data`.

If you're the setup agent, and you follow this from the guide's "Importing a
history", setup has already run there. You go live only after the import. You skip
stage 3, since its check is an operator's, and you check after going live instead, as
stage 3's last paragraph says.

If you're an operator who came here on your own, first run
`bunx @animalabs/connectome-host setup discord` in a new, empty `<agent>-cm`. Setup
installs only into an empty directory or one that it set up. Tell setup's agent, before
its read-back, that you'll bring in a Claude Code history yourself. The agent then
writes the recipe ("The recipe"). It stops before its "Going live", the step that
starts the resident. It does both because the seed has to be in the data directory before any
host starts there (stage 2), and stage 3's check copies the recipe. Leave it
with `/quit` once the recipe is written. If you run setup again once the seed is in,
it picks up where it stopped.

Then make a `scripts/` directory in `<agent>-cm` for the scripts of this stage and
the next. In a shell command, put each path or value that you fill in between single
quotes, so that a space or a shell character in it stays part of it. Write each `'`
inside one as `'\''`.

Save as `<agent>-cm/scripts/build-seed.mjs`, edit the four constants, run with `node`.

```js
// Build a Connectome seed bundle from a Claude Code session transcript.
//   node scripts/build-seed.mjs   →  seed.json
// ACTIVE BRANCH only; assistant blocks verbatim (signed thinking, text, tool_use);
// tool_result rows converted to the context manager's live shape; harness rows dropped.
import { readFileSync, writeFileSync } from 'node:fs';

const SRC = '/home/<user>/.claude/projects/<project-dir>/<session-uuid>.jsonl';
const OUT = '/home/<agent>/<agent>-cm/seed.json';
const AGENT = '<Agent>';      // the resident's name — must equal recipe agent.name exactly
const HUMAN = '<Human>';      // who was typing in the CLI
const SOURCE_TAG = `claude-code session <session-uuid>`;

const rows = readFileSync(SRC, 'utf8').trim().split('\n').map((l) => JSON.parse(l));
const byId = new Map(rows.filter((r) => r.uuid).map((r) => [r.uuid, r]));

// 1. Active branch: walk parentUuid back from the last conversational row.
let cur = [...rows].reverse().find((r) => r.type === 'user' || r.type === 'assistant');
const chain = [];
while (cur) { chain.push(cur); cur = cur.parentUuid ? byId.get(cur.parentUuid) : null; }
chain.reverse();

// 2. Filter harness rows, normalise content, merge same-role runs.
const drop = { meta: 0, cmd: 0, other: 0 };
const msgs = [];
const clean = (b) => { const { cache_control, ...rest } = b; return rest; };
const HARNESS_TEXT = /^<(command-name|local-command-stdout|command-message|local-command-caveat)>/;
for (const r of chain) {
  if (r.type !== 'user' && r.type !== 'assistant') { drop.other++; continue; }
  if (r.isMeta) { drop.meta++; continue; }
  const m = r.message;
  let content = typeof m.content === 'string' ? [{ type: 'text', text: m.content }] : m.content.map(clean);
  if (r.type === 'user') {
    content = content.filter((b) => !(b.type === 'text' &&
      (HARNESS_TEXT.test(b.text.trim()) || b.text.startsWith('[Request interrupted'))));
    if (!content.length) { drop.cmd++; continue; }
  }
  const last = msgs.at(-1);
  if (last && last.role === r.type) { last.content.push(...content); continue; }
  msgs.push({ role: r.type, content, ts: r.timestamp });
}

// 2b. `tool_reference` blocks (deferred-tool loading) are request-time state too: the API
//     checks each against `tools` and 400s the whole request. Replace, don't delete, so the
//     tool_result keeps saying what happened. They only occur inside user-turn content.
const deref = (x) => Array.isArray(x) ? x.map(deref)
  : x && typeof x === 'object'
    ? (x.type === 'tool_reference' ? { type: 'text', text: `[tool loaded: ${x.tool_name}]` }
       : Object.fromEntries(Object.entries(x).map(([k, v]) => [k, deref(v)])))
    : x;
for (const m of msgs) if (m.role === 'user') m.content = deref(m.content);

// 3. Invariants the API will enforce later — fail here instead.
const open = new Set();
for (const m of msgs) for (const b of m.content) {
  if (b.type === 'tool_use') open.add(b.id);
  if (b.type === 'tool_result' && !open.delete(b.tool_use_id)) throw new Error('orphan tool_result ' + b.tool_use_id);
}
if (open.size) throw new Error('unanswered tool_use ' + [...open]);
if (msgs[0].role !== 'user') throw new Error('first message not user');

// 4. Emit in the context manager's storage shape.
//    tool_result MUST be { type:'tool_result', toolUseId, toolName, content, isError }
//    under participant 'user' (agent-framework framework.ts). Storing the raw API
//    shape (tool_use_id) under the human's name means the CM cannot pair results
//    with calls and renders every one as a stub reading "[this call's result
//    isn't shown in this context. …]".
const toolNames = new Map();
for (const m of msgs) for (const b of m.content) if (b.type === 'tool_use') toolNames.set(b.id, b.name);
const out = [];
const meta = (m, kind) => ({ 'seed.index': out.length, 'seed.source': SOURCE_TAG, 'seed.ts': m.ts, ...(kind ? { 'seed.kind': kind } : {}) });
for (const m of msgs) {
  if (m.role === 'assistant') { out.push({ participant: AGENT, content: m.content, meta: meta(m) }); continue; }
  const results = m.content.filter((b) => b.type === 'tool_result').map((b) => ({
    type: 'tool_result', toolUseId: b.tool_use_id, toolName: toolNames.get(b.tool_use_id),
    content: b.content, isError: b.is_error === true,
  }));
  const rest = m.content.filter((b) => b.type !== 'tool_result');
  if (results.length) out.push({ participant: 'user', content: results, meta: meta(m, 'tool_result') });
  if (rest.length) out.push({ participant: HUMAN, content: rest, meta: meta(m) });
}
for (const m of out) for (const b of m.content)
  if (b.type === 'tool_result' && (!b.toolUseId || !b.toolName)) throw new Error('unpaired tool_result');

// 5. Report.
let th = 0, sig = 0, tr = 0, chars = 0;
for (const m of out) for (const b of m.content) {
  if (b.type === 'thinking') { th++; if (b.signature) sig++; }
  if (b.type === 'tool_result') tr++;
  chars += JSON.stringify(b).length;
}
writeFileSync(OUT, JSON.stringify({ source: SOURCE_TAG, model: '<model-id>', messages: out }, null, 1));
console.log(`chain=${chain.length} messages=${out.length} toolResults=${tr} thinking=${th} signed=${sig} dropped=${JSON.stringify(drop)} ~${Math.round(chars / 4 / 1000)}k tok`);
console.log('last:', out.at(-1).participant, JSON.stringify(out.at(-1).content.filter((b) => b.type === 'text')).slice(0, 200));
```

Check the report: `signed` should equal `thinking` (every thinking block carries its
signature), `dropped.other` is large (bookkeeping rows), and `last:` is the line you
want the resident to wake up after. If the human is still typing in that Claude Code
session, rebuild before ingesting — the seed is a snapshot.

### Stage 2 — Ingest into the chronicle

Save it as `<agent>-cm/scripts/ingest-seed.mjs`. Link the release's packages beside it
with `ln -sfn ../connectome-host/current/node_modules '/home/<agent>/<agent>-cm/scripts/node_modules'`.
Run it from `<agent>-cm`, where stage 1 wrote `seed.json`. Node resolves the script's
`@animalabs/context-manager` from the script's own directory upward. So the link gives
it the release that `current` names, the version the host runs. Without the link, Node
would find the copy that setup installed in `<agent>-cm/node_modules`. An update leaves
that copy behind. If `scripts/node_modules` is already there and isn't a link, move it
aside first, since `ln` would put the link inside it. Point `DATA_DIR` at the
install's legacy store path, `store` in its data directory. The script takes it from
`SEED_DATA_DIR` when that is set. The host migrates `data/store` →
`data/sessions/<id>/` on first launch.

The migration needs a data directory with no `sessions.json`. A host's first start
writes one there, and so does a claude.ai import. No later start migrates
`data/store`. So a seed written after either one sits in `data/store`, and nothing
opens it. The script below refuses when `sessions.json` is there, in a dry run too. It
also refuses when `store` or `sessions/` is there. A store that this script made in an
earlier run is removed before the next run ("Re-runs"). But a store that was there
before you seeded, or a `sessions/` without `sessions.json`, is the resident's own
history. If the script refuses, stop and decide with the person.

Where an import wrote `sessions.json`, moving the file aside moves the import too.
Where a host's start wrote it, check what that start held. If it held nothing worth
keeping, such as only a hello, do this:

1. Stop the service. To find its stop line, run the install's command alone, by its
   full path: `'/home/<agent>/<agent>-cm/connectome-host/connectome'`. It shows the
   stop line.
2. Move `sessions.json` and `sessions/` out of the data directory, and seed it.
3. Leave the service stopped. Its next start is the seed's first boot, in stage 4.
   That comes after this stage's copy of the store and stage 3's check. The service
   stays installed. So before then, a restart of the machine starts it, and so does a
   new login on macOS.

The rest of the data directory stays as it is: discord-mcpl's state files, its filters
among them, and the Web UI's `observers.json`. In any other case, don't seed: the
resident already has a history of its own, and this method seeds only a first start.

```js
//   cd /home/<agent>/<agent>-cm && node scripts/ingest-seed.mjs seed.json [--dry-run]
import { ContextManager, AutobiographicalStrategy } from '@animalabs/context-manager';
import { lstatSync, readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';

const DATA_DIR = process.env.SEED_DATA_DIR ?? '/home/<agent>/<agent>-cm/data/store';
const AGENT = '<Agent>';

const args = process.argv.slice(2);
const dryRun = args.includes('--dry-run');
const src = args.find((a) => !a.startsWith('--'));
if (!src) { console.error('usage: ingest-seed.mjs <seed.json> [--dry-run]'); process.exit(2); }
const INDEX = join(dirname(resolve(DATA_DIR)), 'sessions.json');
const SESSIONS = join(dirname(resolve(DATA_DIR)), 'sessions');
const there = (path) => lstatSync(path, { throwIfNoEntry: false }) !== undefined;
if (there(INDEX)) {
  console.error(`${INDEX} is there: a host's first start or an import writes it, and no start migrates a seed written now (stage 2).`);
  process.exit(1);
}
if (there(resolve(DATA_DIR)) || there(SESSIONS)) {
  console.error(`${there(resolve(DATA_DIR)) ? DATA_DIR : SESSIONS} is there: the seed needs a data directory with no store or sessions in it (stage 2).`);
  process.exit(1);
}
const bundle = JSON.parse(readFileSync(src, 'utf8'));
const messages = bundle.messages;

// Belt-and-braces: never store request-time cache markers.
let stripped = 0;
for (const m of messages) m.content = m.content.map((b) => {
  if (!b.cache_control) return b; stripped++; const { cache_control, ...rest } = b; return rest;
});

const counts = new Map(); let thinking = 0, signed = 0, chars = 0;
for (const m of messages) {
  counts.set(m.participant, (counts.get(m.participant) ?? 0) + 1);
  for (const b of m.content) { if (b.type === 'thinking') { thinking++; if (b.signature) signed++; } if (b.type === 'text') chars += b.text.length; }
}
console.log(`source ${bundle.source}\ntarget ${DATA_DIR}${dryRun ? ' (dry-run)' : ''}\nmessages ${messages.length}, cache markers stripped ${stripped}`);
for (const [k, v] of [...counts].sort((a, b) => b[1] - a[1])) console.log(`  ${String(v).padStart(4)}  ${k}${k === AGENT ? '  <-- self' : ''}`);
console.log(`thinking ${thinking} (${signed} signed), ~${Math.round(chars / 4 / 1000)}k text tokens`);
if (dryRun) process.exit(0);

// MIRROR THE RECIPE'S STRATEGY. In particular adaptiveResolution + targetChunkTokens
// act at addMessage() time: a message > 2× targetChunkTokens (a 40k-char tool result,
// a pasted document) is sharded into ~targetChunkTokens pieces sharing a bodyGroupId,
// so it folds like everything else instead of sitting as one unfoldable block.
const strategy = new AutobiographicalStrategy({
  autoTickOnNewMessage: false,      // no compression during import
  adaptiveResolution: true,
  foldingStrategy: 'kv-stable',
  targetChunkTokens: 3000,
  compressionSlackRatio: 0.1,
  mergeThreshold: 6,
  headWindowTokens: 4000,
  recentWindowTokens: 100000,
  maxMessageTokens: 10000,
  enforceBudget: true,
  overBudgetGraceRatio: 0.35,
  maxSpeculativeL1s: 36,
  summaryParticipant: AGENT,
  compressionRecallBudgetTokens: 40000,
});
const manager = await ContextManager.open({
  path: DATA_DIR,
  strategy,
  // Must equal agent-framework's `agents/${recipe.agent.name}` byte-for-byte
  // (no case folding) or the resident boots into an empty namespace.
  namespace: `agents/${AGENT}`,
});
let n = 0;
for (const m of messages) { manager.addMessage(m.participant, m.content, m.meta ?? {}); n++; }
manager.sync(); manager.close();
console.log(`imported ${n} messages → ${DATA_DIR}`);
```

Dry-run first, eyeball the participant tally (is "self" who you think it is?), then
run for real. Take a copy of the store before first boot:
`cp -R data/store backups/store-pre-first-boot-$(date -u +%Y%m%dT%H%MZ)`.

### Stage 3 — Verify on a copy BEFORE first boot

This step exists because the first real deployment shipped with **zero working tool
results**: the seed stored `tool_result` in the raw API shape under the human's name,
the context manager couldn't pair them, and every result rendered as
`[tool result unavailable — omitted during context compression]` with `[tool call
omitted]` stubs (the missing result's stub reads differently since
context-manager 0.16.0). The tell was the token count: estimated 485k, real 233k.

Do, on a **copy** of the store (never on the live one — opening a store with a
strategy config chunks its frontier under *that* config):

1. Compile it with the recipe's strategy and **read the rendered messages**. Search
   the compiled output for `isn't shown in this context`, which the stub for a call
   whose result the context doesn't hold says (context-manager 0.16.0 on), for
   `[tool call omitted]`, and for `[tool result moved during context repair]`, which
   marks where a result sat apart from its call and was moved next to it. There
   should be none for a fresh seed.
2. Compare exact `count_tokens` against the estimate. A real/estimate ratio far from
   ~1.0–1.3 means blocks are missing or doubled. Made with a real key, this call is
   also the cheapest proof that the API accepts the seed's *shape* (signed thinking,
   tool pairing, no stray `tool_reference`): a 400 here is the same 400 the first real
   turn would get, at zero spend — read its body before booting. A 400 about a tool
   whose `input_schema` has a root `oneOf`/`anyOf`/`allOf` is the exception: inference
   through membrane's Anthropic provider flattens that schema, and the count sends it
   as it is.
3. Confirm the last message is the seam you intend and the first message is the
   human's.

On a running instance, the host's `GET /debug/context` and `/debug/context/makeup` give
you 1–2. They are the Web UI's endpoints (stage 4). For a pre-boot check, run the host
on copies that act on nothing outside themselves. The copies change none of the
original's files, reach no one the resident speaks to, and get no answer from any
service.
1. Copy the data directory that the install's record names (stage 1), wherever it is.
   Follow links as you copy (`cp -RL`), so that no link in it leads the copy back to the
   original.
2. First, in the recipe, make all of stage 4's Claude-Code-specific choices but its Web
   UI. That way the check compiles what the resident will run. Then copy the recipe,
   readable by you alone: run `chmod 600` on the copy before the password goes in. In
   the copy, leave out these keys, each for its reason:
   - `mcpServers`: the servers' `env` names files in the original data directory, and
     discord-mcpl would put the resident on Discord.
   - `modules.fleet.children`: a fleet child starts on its own data directory under
     `<agent>-cm`.
   - `modules.heartbeat.statePath`: a heartbeat state path resolves from there too.
   - `modules.ttsRelay`: a TTS relay connects to the relay that the recipe names, and
     signs in as the resident's bot.
   - `extensions`: an extension's code runs in the host's process. So a recipe whose
     strategy comes from an extension gets no pre-boot check this way.

   `agent.systemPrompt` may be a URL, or become one once its `${…}` are filled in. If
   so, put the text that the URL gives in its place. The host fetches it as it loads
   the recipe.

   Then take every URL that the copy still gives the host to connect to, and point it
   at `http://127.0.0.1:9`. Nothing answers there, as `curl http://127.0.0.1:9/` shows
   when it fails to connect. Those URLs include these two:
   - An `openai-compatible` recipe's `agent.baseUrl`, as `http://127.0.0.1:9/v1`, since
     its own endpoint may answer with no key at all.
   - The `url` of `modules.history.semantic`. Its sync sends the history's text, with
     the recipe's token, to the index that it names. Pointing this URL away, rather
     than leaving the module out, keeps its tool in what the check compiles.

   Give the copy a Web UI of its own under `modules`, in place of any that the recipe
   has. Make up a password for the check:
   `"webui": { "port": <port>, "host": "127.0.0.1", "basicAuth": { "username": "check", "password": "<password>" } }`.
   Loopback is open to every account on the machine. So without `basicAuth`, every
   account could read the copy's `/debug/context`, which is the resident's whole
   history. For `<port>`, take a port that nothing listens on: before the boot,
   `curl http://127.0.0.1:<port>/` fails to connect. Otherwise a request meant for the
   copy could reach another host on the machine.
3. From a new, empty directory, start the release that `current` names. Don't start
   the install's entry. The entry refuses any `DATA_DIR` but the one that the
   install's record names. And a host that the entry starts writes the install's own
   files.
   Start the host in an environment of its own:
   `env -i PATH="$PATH" HOME="$PWD" ANTHROPIC_API_KEY=mock CONNECTOME_UPDATE_CHECK=0 OBSERVERS_FILE="$PWD/no-observers.json" DATA_DIR='<the data copy>' bun '/home/<agent>/<agent>-cm/connectome-host/current/node_modules/@animalabs/connectome-host/src/index.ts' '<the recipe copy>' --headless`.
   The host gets only the variables that the command names. From that directory, Bun
   loads none of `<agent>-cm`'s env files. So no credential of the resident's reaches
   the host from the environment: the key is a mock, and with `HOME` set to the new
   directory, Codex has no login. A token that the recipe itself writes out comes with
   the copy. But step 2 leaves out that token's entry. For the token of
   `modules.history.semantic`, step 2 points the address where nothing answers
   instead.
   `CONNECTOME_UPDATE_CHECK=0` keeps the host from asking npm's registry for a newer
   release, as the fleet does for each child that it starts.
   For a copy on a provider other than `anthropic`, leave `ANTHROPIC_API_KEY=mock` out
   of the command. Only provider `anthropic` needs an Anthropic key to start. Without
   that key, the copy doesn't send its compiled request out to be counted (below).

   Give the command more variables where the copy needs them:
   - Where the recipe's provider needs a key of its own to start, give that key's name
     a mock value in the same way: `OPENROUTER_API_KEY`, `OPENAI_API_KEY`, or, for
     Bedrock, `AWS_ACCESS_KEY_ID` and `AWS_SECRET_ACCESS_KEY`.
   - For `openai-codex`, give `CODEX_GATE_TOKEN` a mock value, and give
     `CODEX_BASE_URL` the value `http://127.0.0.1:9`. With both set, no Codex login
     runs. Without them, its first turn asks OpenAI for a device-code login and waits
     for it.
   - Where the resident's environment sets `MODEL`, give it too, since it changes what
     is compiled. Where it sets `COUNT_TOKENS_MODEL`, give that too.
     `/debug/context/makeup` reports it as the `countModel` that you count against
     below.
   - Where the copy names `MCPL_AGENT_OVERLAY_FILE`, give it a file in the new, empty
     directory, as the command does for `OBSERVERS_FILE`. Its value is the agent
     overlay that the host loads.
   - Give any other variable that the copy names as `${…}` too. The host fills each one
     from its environment, and it won't load a recipe that names one it can't fill.
     Give a mock value where the variable is a credential. Where it is a URL that the
     host connects to, give `http://127.0.0.1:9`, once `curl http://127.0.0.1:9/`
     fails to connect. A provider's base URL and the semantic index's are such URLs.

   So every request that the host makes is refused. A turn that the host starts on its
   own gets no reply and calls no tool. A heartbeat that fell due while the resident
   was down can start such a turn. The `mock` provider is the exception: it needs no
   key, and a turn on it gets the reply that the recipe's `agent.mock` gives, by
   default an echo of the turn.

   On a model whose thinking binds, the check and the resident can differ. The
   resident may send the transcript's signed thinking where the check leaves it out.
   The host decides this by asking the account at start, and the mock key refuses the
   question. The host then falls back only on a record that an earlier start on the
   same route left in the data directory. A data directory that no host has started on
   holds no such record. So the check's request, and a count made from it, can be
   short of those blocks.

   The recipe's absolute workspace mounts are the resident's own files, so run no tool
   in the check, as `/puppet` would. The observers variable names a file in the new,
   empty directory, and that file doesn't exist. So no observer that the resident
   granted (`observers.json`) gets into the copy's Web UI without the check's password.
   When the host asks the API for a count, the API refuses it, as it refuses every
   request that carries the mock key. The ask still carries the copy's compiled request
   to the API. A copy with no Anthropic credential and no `ANTHROPIC_BASE_URL` doesn't
   send its compiled request out to be counted.
   Where the host asks for no count, there is no live count either. The rest still
   compiles.

   Then call the endpoints with the check's username and password, such as
   `curl -u check http://127.0.0.1:<port>/debug/context`. curl asks for the password
   itself, so the password stays out of the command line and the shell's history.
   Then stop the host.

The copy's request has none of the servers' tools, so its count is short by theirs,
and a server's tool schema goes unchecked until the resident is live.

That pre-boot check is an operator's. A setup agent never starts a host
(`AGENT-ONBOARDING.md`'s "Going live"), so it checks after going live instead. When the
API refuses a count, `/debug/context/makeup` shows the refusal only by its status, such
as `countSource: "count_tokens_failed_400"`, without the body. To read the body, send
that request yourself, as `buildContextMakeup` (`src/web/panel-data.ts`) sends it. That
function formats the same `request` that `/debug/context` returns. It posts the
request, with the `countModel` that the route reports, to `/v1/messages/count_tokens`
at `ANTHROPIC_BASE_URL` (or `https://api.anthropic.com`). Send it with the host's
credentials, or, for the pre-boot check, with a key of your own.

### Stage 4 — Recipe, first boot, seam

For `.env`, the recipe, the service and its checks, follow these sections of
`AGENT-ONBOARDING.md`: "Secrets", "The recipe", "The recipe's servers" and "Going
live". Those sections assume that setup has run in `<agent>-cm` (stage 1), and that
the setup agent reads them, with its `setup--ask_secret`. These are the
Claude-Code-specific choices. If you ran stage 3's pre-boot check, you have already
made all of them but the Web UI.

- **`agent.model`**: the transcript's model, exactly. Signatures verify only on that
  model.
- **`agent.thinking`**: `{ "enabled": true, "type": "adaptive", "display": "summarized" }`
  — the resident goes on thinking the way the session did. An optional
  `"effort": "medium"` sets the Anthropic streaming baseline. An effort that the agent
  sets explicitly overrides it from the point where it was set, until it is reset.
  Compression calls are unaffected. Other providers ignore this field; OpenAI recipes
  use `agent.responses.reasoningEffort`.
- **`systemPrompt`**: minimal or empty. Claude Code's system prompt is not in the
  transcript, and a different one supplied on top of 300k of history is a seam.
  Put the continuation note in the recipe `description` (operator-visible) rather
  than in the prompt.
- **`contextBudgetTokens`**: choose one of two. Either make it large enough to hold
  the whole seed raw: a 370-message session with heavy tool I/O was ~730k real tokens,
  and a 600k budget on a 1M-window model folded the oldest third at first compile. Or
  leave it out for the host's default (830k on a model that binds its thinking and
  whose window the host knows, 300k on any other), and accept that what of the early conversation is over it folds into
  first-person summaries before the first wake. Both are fine; decide deliberately.
  `DEPLOYMENTS.md`'s "The context budget and the model's window" has the window
  arithmetic.
- **Strategy**: mirror what the ingest used (stage 2) for chunking. The recipe's
  `agent.strategy` takes `"type": "autobiographical"` and the script's values for
  `adaptiveResolution`, `targetChunkTokens`, `compressionSlackRatio`, `mergeThreshold`,
  `headWindowTokens`, `recentWindowTokens`, `maxMessageTokens`, `enforceBudget`,
  `overBudgetGraceRatio`, `maxSpeculativeL1s`, `summaryParticipant` and
  `compressionRecallBudgetTokens`. Set `foldingStrategy` to `"kv-stable"` too. The
  script builds the store under it. A resident whose store was built under kv-stable
  pins it (the README's "Recipes"). If you leave it out, it is kv-unified, the host
  default (`DEPLOYMENTS.md`'s "The folding solver"). A switch later is a layout
  change. Leave out `autoTickOnNewMessage`, which is off only for the import.
- **The Web UI** (`modules.webui`) serves the checks of stage 3 and of this stage.
  They read its `/debug/context`, `/debug/context/makeup` and `/healthz`. The host
  starts it only when the recipe names it, so a resident that doesn't need those checks
  can leave it out. For the checks, put it on loopback with basic auth under `modules`:
  `"webui": { "port": 7343, "host": "127.0.0.1", "basicAuth": { "username": "${WEBUI_USER}", "password": "${WEBUI_PASS}" } }`.
  `WEBUI_USER` and `WEBUI_PASS` reach `.env` by `setup--ask_secret`. The README's "Web
  UI" has the rest. If you're the setup agent, the person opens the endpoints, in their
  own browser with the password that they typed, since you never see it. Walk them
  through what to look for. Your own check is `connectome doctor`.
- **Tools the seed references** (`Bash`, `Read`, `Edit`, …) need not exist in the
  recipe. The resident will notice that it no longer has them. That is part of the
  continuation, not an error.

The first start on a data directory with no `sessions.json` migrates `data/store` into
`data/sessions/<id>/`. With `autoTickOnNewMessage` on, it also starts minting L1
summaries of the seed at once. A claude.ai import into the same data directory comes
after that start. The importer writes `sessions.json`, and a data directory that has
one migrates nothing. Stop the service for the import: run
`'/home/<agent>/<agent>-cm/connectome-host/connectome'` alone, and use the stop line
that it shows. The
importer writes the session index, which a running host reads as it goes. After the
import, start the service again with its start line. Then the seed's session is the
one that opens. To open the import's session, use `/session switch <id>` with the bare
id that the import printed, as `AGENT-ONBOARDING.md`'s "Importing a history" says.
Watch `/healthz` for `compressionQuarantine` and `readFailures`, and the per-call log
(`data/llm-calls.<iso>.jsonl`) for `stop_reason`. If you're the setup agent, the person
watches `/healthz` in your place. The first message comes from the person, not from you, as in
`AGENT-ONBOARDING.md`'s "Going live". They can send it over the Discord channel that
they scoped, the Web UI or the IPC socket. Let the resident find the seam themselves.

**Re-runs.** Before first boot, the ingest is one-shot: remove the `data/store` that
your earlier run made, then rebuild and re-ingest. After first boot, never re-ingest.
If the Claude Code session was continued after the snapshot, build the delta (rows
after your last seeded `uuid`). Append it with a small script, anchored on the last
imported message.

#### 4.2 — Changing models

If you must run on a different model than the transcript's, the signed `thinking`
blocks will be rejected. Options, in order of preference:

1. Drop thinking blocks entirely at build time (`content.filter(b => b.type !== 'thinking')`).
   The text and tool record remain verbatim; the reasoning is lost.
2. Wrap them as text inside the same assistant turn
   (`<recovered_thinking>…</recovered_thinking>`), as `claudeai-evacuation.md` does.
   The new model sees what the old one thought, as prose. This also increases the
   surface for the refusal class in §5 — historical reasoning rendered as text is
   exactly what a "reasoning extraction" classifier looks for. Prefer option 1 unless
   the reasoning is the point.

Never modify a turn's *shape* around a retained signed block: don't split it, reorder
it or insert before it. If you do, the API returns 400 "thinking blocks cannot be
modified". That is a transport error, not a refusal.

## 5. If you hit `reasoning_extraction` refusals

Anthropic's API-side safety classifier can end a request with `stop_reason:
"refusal"` and a category. `reasoning_extraction` is the category that halts
residents built from dense reasoning transcripts. It fires when the *request as a
whole* reads like an attempt to harvest a model's chain of thought. A Claude Code
continuation is unusually exposed: hundreds of signed thinking blocks, long tool
transcripts, and often prose *about* how models reason.

The framework marks a refused turn with a 🧠 reaction on Discord (☣️ 🧪 ☢️ 💻 for
bio/chem/nuclear/cyber, 🛑 otherwise) and suppresses those reactions from re-entering
the resident's context.

### 5.1 Read the symptoms first

| Observation | Meaning |
|---|---|
| `output_tokens == 0`, ~3 s, `refusal` | **Input-block**: pre-generation, content-*in*dependent gate on request *shape* (e.g. a compression request with no `tools` declared). Near-deterministic; cheap to replay. |
| Generation started, then `refusal` | **Generation refusal**: content/mass-dependent, nondeterministic near threshold — ~40% of logged refusals don't reproduce on resend. Needs ≥3 draws per arm. |
| Main loop refused, compression healthy | The trigger is in the *live window* (recent tail, a big tool result, ambient channel text) — not in the summaries. |
| Compression refused, main loop fine | The trigger is inside one chunk, or in the compression request's *shape*. Chunks that refuse are **quarantined** (`/healthz` → `compressionQuarantine`); the store keeps folding around them. |
| `failures.log` says N, `llm-calls` says 3N | `refusalHandling.retries` replays the same request; llm-calls counts attempts, failures.log counts turns. |

Refused-up-front requests are not billed; partial generation refusals are.

### 5.2 Mitigations that are already built (recipe-level)

In rough order of "try this first". All are validated loudly by the recipe loader —
a typo fails at boot rather than silently disabling the rung.

1. **Same model, signatures intact.** Replaying the transcript's own signed thinking
   is *protective*, not risky. The API expects encrypted carriers alongside
   model-voiced text from that model. Stripping them and leaving the text is worse. On
   a model whose thinking binds, those blocks are left out, and their text stays. The
   provider leaves them out once the resident's system text or tools differ from Claude
   Code's. Where there's no drop control, context-manager leaves them out (the table
   above). The one exception is where the host sends the drop control. If the host's
   start-up check finds that an account still shows such a block, that account gets no
   drop control, and the transcript's thinking is sent as stored.

2. **Declared tools on every request.** Compression requests with no `tools` param
   are a deterministic input-block on some model families regardless of content.
   Recent context-manager versions defer tools-less compression until the host has
   pushed the live tool set (and always for the affected families). Make sure the
   runtime carries that fix; if the very first speculative L1 at boot refuses and
   later ones pass, this is what you're seeing.

3. **`agent.refusalHandling`** — fleet values:
   ```jsonc
   "refusalHandling": { "retries": 2, "autoRewind": false, "maxRewinds": 15 }
   ```
   `retries` re-sends the identical request (near-threshold refusals are
   nondeterministic; two extra draws clear most of them for free). `autoRewind`
   sheds the newest turn and retries — keep it off for a resident whose history is
   the point; use the operator `/unstick` command deliberately instead.

4. **`agent.strategy.compressionToolProseFallback`** — for residents that keep a
   diary in long tool-argument strings (`skip_reply.reason`, `think.content`): on an
   L1 refusal the context manager retries with those arguments hoisted into calls to
   a note tool the agent really has (agent-framework's `journal`):
   ```jsonc
   "compressionToolProseFallback": { "intoTool": "journal", "fromTools": ["skip_reply", "think"], "minChars": 60 }
   ```
   Requires the agent-framework version that ships `journal`; the rung is skipped if
   `intoTool` is not among the declared tools. Rewrite *only* into a tool the agent
   really has — the summarizer imitates what it sees.

5. **`agent.strategy.carrierPolicy: "live-strip"`** — when the live window refuses
   but compression is fine, and the window carries many *compressor*-signed
   reasoning blocks (summaries' `responseContent`). Strips them from the live
   compile only; compression requests keep them (load-bearing there).

6. **`compressionRefusalCurveFallbacks: <n>`** and **`compressionSplitFallback:
   true`** — further rungs on a refused L1: try coverage-equivalent recall curves,
   then split-and-stitch the chunk. Cost: extra compression calls.
   **`compressionFallbackModel: "<model>"`** — a last resort before the split rung
   and before quarantine: once `compressionModel` has refused a compression or a
   merge on every rung that keeps it writing the memory in full, the context
   manager sends the canonical request once more to this model, and only then.
   Provider errors and overloads never lead to it. The memory is stored as any
   other and its `provenance.model` names the model that wrote it. The model is
   reached through the agent's own provider, and takes the same `max_tokens` as
   `compressionModel`. Setting it gives chunks already in the compression
   quarantine a fresh attempt; a quarantined merge still needs an operator's
   clear. It is another model writing a memory in the agent's voice, so mention
   it to the user as you would a `compressionModel` that isn't the agent's own
   (AGENT-ONBOARDING's "Compression needs a model that keeps answering"). It
   came in context-manager 0.28.0, and this host's
   `@animalabs/context-manager` range starts above it.

7. **`thinking.display: "summarized"`** — rendered thinking *text* (the 💭 summaries
   some UIs emit) inside the transcript can itself trip refusals; never store it.

### 5.3 Content-level mitigations (seed build time)

The classifier responds to **cumulative mass**, not a keyword. Removing any single
block from a saturated context "fixes" it — bisection finds the straw, not the load.
Known heavy classes in Claude Code transcripts:

- **Bulk single blocks**: a 30k-char `tool_result` (a whole file, a channel dump, a
  log tail). Rely on `adaptiveResolution` sharding at ingest, and/or truncate the
  largest results at build time (`maxMessageTokens` caps what the live window shows).
  Sort seed blocks by size; look at the top three.
- **Prose about model reasoning, classifiers, "extraction", refusals** — including
  your own diagnostic notes if the session was itself about this. True descriptions
  of legitimate features have refused deterministically.
- **Explanatory elisions.** If you redact, use a neutral `[…]`; a marker like
  "*clause removed — classifier trigger*" is its own trigger.
- **Repeated boilerplate** (the same injected header 40 times) dominates mass out of
  proportion to its tokens. Collapse repeats.

### 5.4 If the first boot refuses and you must localise it

Method, earned the expensive way. Replay off the resident (same model, same
gateway/key, a copy of the compiled request from `llm-calls`):

1. **Replay at the live envelope**: `stream: true`, production `max_tokens`, real
   tool definitions. A `max_tokens: 200` replay is a false pass.
2. **Diff first** — last passing payload vs first refusing. Sudden onset ⇒ discrete
   cause; "diffuse" must be earned. Set `LLM_CALLS_KEEP_GB=all` before you restart
   the resident meanwhile: a start can delete the log with the passing one.
3. **Split by region** before bisecting: summaries-only vs head+tail vs full.
4. **Rank by size**; test the largest objects.
5. **Mass-matched controls** — every removal arm needs an equal-or-larger control
   removal elsewhere, or you are measuring mass, not content.
6. **Interleaved same-run controls, ≥3 draws** — the threshold drifts over hours.
7. **Edit, don't delete**, and keep `tool_use`/`tool_result` pairing intact
   (`editMessage` on the store, guards for self-authored text).
8. **Never diagnose in a channel the resident reads.** Quoting a trigger into their
   context re-poisons them. Describe; pass bytes out of band.

If the trigger is in the *seed*, fix the seed and re-ingest before first boot —
that's the cheap moment. After first boot it's a store surgery.

## Checklist

- [ ] Active branch only; `signed == thinking` in the build report
- [ ] `tool_result` in CM live shape (`toolUseId`, `toolName`, participant `user`)
- [ ] `cache_control` stripped; no `isMeta` / command echoes / interrupt markers
- [ ] `tool_reference` blocks replaced with text (the API 400s the whole request otherwise)
- [ ] Ingest strategy mirrors recipe; `namespace` = `agents/<agent.name>` exactly
- [ ] Compiled a **copy**: no `isn't shown in this context` / `[tool call omitted]` / `[tool result moved during context repair]` stubs; real/estimate tokens sane
- [ ] Store backed up pre-first-boot
- [ ] Recipe: same model, adaptive thinking, minimal system prompt, budget fits window
- [ ] `refusalHandling.retries: 2`; runtime carries tools-less-compression deferral
- [ ] Watched `/healthz` quarantine + `llm-calls` `stop_reason` through the first compile
