/**
 * `/bug <text>`: a report someone in trouble can send us in one step, with
 * nothing in it they didn't mean to share.
 *
 * Reports go to connectome-host's public issues, so a report must not be
 * able to carry conversation text at all. The rule that gives that:
 * **nothing a session wrote, and nothing a user chose, goes in, except the
 * text the user wrote for the report.** Every other line is built from a
 * field with a known shape, read through an allowlist:
 * - versions, the commit, the runtime and the mode;
 * - the setup as structure: the provider, a model id only when it matches
 *   the provider's public id pattern, our built-in modules by name, budget
 *   numbers, and each MCP server by ordinal with its kind, transport,
 *   family and state;
 * - provider failures as classifications (time, status, membrane error
 *   type, retryable, a known provider code);
 * - host errors as shapes: how often each happened, a known class name, and
 *   where in our own code it was thrown, as package-relative `path:line`.
 *
 * No log line, error message, request, response, prompt, server name,
 * command, argument, url or env value is copied, nor any path but a
 * frame's package-relative one in our own code, and that holds for the
 * local file too. The error logs can't be cleaned of conversation text
 * reliably (they hold all of stderr, a server's included, and a provider
 * can echo a whole request in its error), so they are read only for
 * shapes.
 *
 * Nothing is sent from here. The command shows the report, writes it to a
 * file, and gives a link to GitHub's new-issue form, filled in; the user
 * reads it there and submits it themselves.
 */

import { closeSync, existsSync, openSync, readFileSync, readSync, realpathSync, statSync } from 'node:fs';
import { arch, platform, release } from 'node:os';
import { dirname, join, relative, resolve, sep } from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { createHash } from 'node:crypto';
import { applyAgentOverlay, loadMcplServers, mergeRecipeServers } from './mcpl-config.js';
import { CALL_LOG_READ_BUDGET, readLinesFromEnd } from './call-log-tail.js';
import { SESSION_MARKER, ROLLOVER_NOTICE, reopenedLive } from './session-marker.js';
import { LINE_STAMP } from './headless-stamp.js';

export const BUG_REPORT_REPO = 'anima-research/connectome-host';
/** The issue form the link fills (.github/ISSUE_TEMPLATE/bug_report.yml). */
export const BUG_REPORT_TEMPLATE = 'bug_report.yml';
export const BUG_REPORT_MARKER = 'connectome-host /bug v1';
/** Prefilled links much longer than this risk GitHub's 414. */
export const BUG_REPORT_URL_CAP = 6_000;
const TITLE_CHARS = 80;

const PROVIDERS = new Set(['anthropic', 'openai-responses', 'openai-codex', 'openrouter', 'bedrock', 'openai-compatible', 'mock']);

/**
 * A model id goes in only when every word of it is from this fixed
 * vocabulary of public model names, the rest being numbers, dates and
 * version marks. A pattern with a free tail would let a user's words
 * through after a public-looking prefix (`claude-<anything>`, which a proxy
 * behind the anthropic provider accepts); a fine-tune's or a custom
 * endpoint's name is the user's choice of words, and a Bedrock ARN holds an
 * account number.
 */
const MODEL_WORDS = new Set([
  'claude', 'opus', 'sonnet', 'haiku', 'fable', 'mythos', 'instant', 'latest', 'anthropic', 'us', 'eu', 'apac', 'global',
  'gpt', 'chatgpt', 'codex', 'mini', 'nano', 'pro', 'turbo', 'preview', 'chat', 'max', 'high', 'low', 'medium',
  'instruct', 'search', 'audio', 'realtime', 'thinking',
  'gemini', 'gemma', 'flash', 'lite', 'exp', 'llama', 'mistral', 'mixtral', 'large', 'small', 'codestral',
  'deepseek', 'coder', 'reasoner', 'qwen', 'qwq', 'grok', 'beta', 'vision', 'command', 'r', 'plus', 'free',
]);
const OPENROUTER_VENDORS = new Set([
  'anthropic', 'openai', 'google', 'meta-llama', 'mistralai', 'deepseek', 'qwen', 'x-ai', 'cohere',
]);
const MODEL_NUMBER = /^(?:\d{1,8}|v\d{1,3}|o\d{1,2}|\d{1,3}[a-z]?)$/;

function modelWords(id: string): boolean {
  const words = id.split(/[-.:_]/);
  return words.length <= 12 && words.every((word) => MODEL_WORDS.has(word) || MODEL_NUMBER.test(word));
}

const MODEL_FAMILY: Record<string, (first: string) => boolean> = {
  anthropic: (first) => first === 'claude',
  bedrock: (first) => first === 'anthropic' || ['us', 'eu', 'apac', 'global'].includes(first),
  'openai-responses': (first) => ['gpt', 'chatgpt', 'codex'].includes(first) || /^o\d{1,2}$/.test(first),
  'openai-codex': (first) => ['gpt', 'codex'].includes(first) || /^o\d{1,2}$/.test(first),
};

const BUILT_IN_MODULES = [
  'subagents', 'lessons', 'retrieval', 'wake', 'workspace', 'instructions', 'activity', 'notices',
  'mcplAdmin', 'history', 'identity', 'fleet', 'webui', 'ttsRelay', 'subscriptionGc', 'channelMode',
  'selfRestart', 'setup', 'fetch', 'selfUpdate', 'beacon',
];
const LIVE_MODULE_NAMES = new Set([
  'about', 'activity', 'api', 'channel-mode', 'discord', 'fetch', 'fleet', 'health', 'history', 'identity', 'instructions',
  'lessons', 'lifecycle', 'mcpl-admin', 'notices', 'observers', 'openai-codex', 'retrieval', 'settings', 'setup',
  'subagent', 'subscription-gc', 'time', 'tts-relay', 'tui', 'webui', 'workspace',
]);

const FORMATTERS = new Set(['native', 'anthropic-xml']);
const PROSE_ROUTING = new Set(['locus', 'explicit', 'hybrid', 'disabled', 'locked']);
const CACHE_TTLS = new Set(['5m', '1h']);

const MEMBRANE_ERROR_TYPES = new Set([
  'rate_limit', 'context_length', 'invalid_request', 'auth', 'server', 'network', 'timeout', 'abort',
  'safety', 'unsupported', 'unknown',
]);

const PROVIDER_ERROR_CODES = new Set([
  'invalid_request_error', 'authentication_error', 'permission_error', 'not_found_error', 'request_too_large',
  'rate_limit_error', 'api_error', 'overloaded_error', 'billing_error', 'timeout_error',
  'rate_limit_exceeded', 'insufficient_quota', 'context_length_exceeded', 'invalid_api_key', 'model_not_found',
  'server_error', 'content_filter',
  'ThrottlingException', 'ValidationException', 'ServiceUnavailableException', 'ModelTimeoutException',
  'AccessDeniedException', 'ModelNotReadyException', 'ModelErrorException', 'InternalServerException',
  'ResourceNotFoundException', 'ServiceQuotaExceededException', 'ModelStreamErrorException',
]);

const ERROR_CLASSES = new Set([
  'Error', 'TypeError', 'RangeError', 'SyntaxError', 'ReferenceError', 'URIError', 'EvalError', 'AggregateError',
  'MembraneError', 'McplRequestError', 'McplProtocolVersionError', 'McplUnreapedLaunchError',
  'McplResponseSerializationError', 'CoalesceError', 'OverBudgetError', 'DiscordAwarenessAccountingError',
  'HandshakeCleanupError', 'AbortError', 'TimeoutError',
]);

/**
 * The bracketed tags our own code starts a log line with (connectome-host,
 * agent-framework, membrane, context-manager). An MCP server's stderr lands
 * in the same log and can start with any bracketed text, so only these are
 * named; every other tag is counted as "other".
 */
export const HOST_LOG_TAGS = new Set([
  'agent-settings', 'anthropic-credentials', 'autobiographical', 'batch', 'beacon', 'budget-preflight',
  'cache-keepalive', 'channel', 'cm-cache', 'coalescing', 'compression-quarantine', 'context-maintenance',
  'credential', 'credential-monitor', 'deprecated', 'diagnostics', 'discord', 'discord-awareness', 'echo',
  'estimator-calibration', 'fit', 'fleet', 'framework', 'gate', 'gate-telemetry', 'heartbeat', 'host', 'host-command',
  'host-mode', 'host-notice', 'identity', 'image', 'inference-dropped', 'inference-failed',
  'inference-hard-down', 'inference-refusal', 'inference-rewind', 'inference-stale', 'inference-timeout', 'interrupt',
  'kv-continuity-relaxation', 'kv-diag', 'kv-escalation', 'kv-overlap', 'kv-timing', 'kv-unified',
  'lessons', 'liveness-watchdog', 'llm-calls', 'mcp', 'mcpl', 'membrane', 'membrane-oversize', 'membrane:bedrock',
  'membrane:content', 'membrane:cost', 'membrane:gemini', 'membrane:normalize-tool-pairs',
  'membrane:openrouter', 'membrane:usage', 'merge-quarantine', 'merge-topology', 'message-store',
  'mint-preimage', 'model-facts', 'notices', 'notices:home', 'nudge', 'openai-codex', 'operator', 'operator-log', 'ops-alert', 'own-settings',
  'picker-config-drift', 'picker-dead-ids', 'picker-unrealizable', 'pins', 'prose', 'provider-admission',
  'provider-cooldown', 'puppet', 'push-event-rejected', 'reasoning', 'reasoning-effort', 'refusal-retry',
  'refusal-rewind', 'rfc005', 'routespeech', 'routing', 'section', 'self-restart', 'self-wake', 'settings', 'shutdown',
  'sleep', 'spill', 'store-topology', 'subagent', 'subscription-gc', 'thinking', 'thinking-binding', 'tool', 'tool-boundary',
  'tool-result-guard', 'tool_result', 'tools', 'tts-relay', 'turn', 'unstick', 'update', 'voice', 'webui', 'webui-observers',
  'windowed-passthrough', 'workspace',
]);

const CODE_DIRECTORIES = ['src', 'dist'];
const OUR_PACKAGES = ['agent-framework', 'membrane', 'context-manager', 'mcpl-core', 'chronicle'];

export type RuntimeMode = 'tui' | 'headless' | 'readline' | 'batch';

export interface HostVersions {
  host: { version: string | null; commit: { sha: string; modified: boolean | null } | null };
  packages: Array<{ name: string; version: string | null }>;
}

export interface BugReportFacts extends HostVersions {
  now: Date;
  mode: RuntimeMode;
  runtime: { os: string; release: string | null; arch: string; bun: string | null; node: string | null };
  setup: {
    provider: string | null;
    model: string | null;
    formatter: string | null;
    maxTokens: number | null;
    contextBudgetTokens: number | null;
    cacheTtl: string | null;
    proseRouting: string | null;
    thinking: boolean | null;
    modules: string[];
    customModules: number;
  };
  servers: ServerRow[];
  configNotes: string[];
  providerCalls: ProviderCallSummary | null;
  hostErrors: HostErrorSummary | null;
}

export interface ServerRow {
  kind: string;
  transport: 'stdio' | 'websocket' | 'http' | 'unknown';
  family: 'legacy' | 'modern' | 'unknown';
  connected: boolean;
  retrying: boolean;
  refused: boolean;
  toolCount: number;
}

export interface ProviderFailure {
  at: string;
  kind: 'complete' | 'stream' | 'keepalive' | null;
  provider: string | null;
  status: number | null;
  type: string | null;
  retryable: boolean | null;
  code: string | null;
}

export interface ProviderCallSummary {
  calls: number;
  failed: number;
  recent: ProviderFailure[];
  omitted: number;
  skipped: number;
  truncated: boolean;
  readable: boolean;
}

export interface HostErrorShape {
  className: string;
  frames: string[];
  count: number;
  signature: string;
}

export interface HostErrorSummary {
  log: 'tui-error.log' | 'headless.log' | 'headless.log.1 + headless.log' | 'readline-error.log';
  readable: boolean;
  truncated: boolean;
  tags: Array<[string, number]>;
  otherTags: number;
  errors: HostErrorShape[];
}

/** A version's numeric core only: a prerelease tag in an edited
 *  package.json, or a self-built kernel's local version, could be words. */
const VERSION = /^\d{1,6}(?:\.\d{1,6}){1,3}/;
const SHA = /^[0-9a-f]{7,40}$/;
const ISO = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,9})?Z$/;

function version(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  return VERSION.exec(value)?.[0] ?? null;
}

function count(value: unknown): number | null {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : null;
}

export function publicModelId(provider: string | null, model: unknown): string | null {
  if (typeof model !== 'string' || model === '') return null;
  if (model.length > 100) return 'custom';
  if (provider === 'openrouter') {
    const slash = model.indexOf('/');
    if (slash < 0) return 'custom';
    const vendor = model.slice(0, slash);
    if (!OPENROUTER_VENDORS.has(vendor)) return 'custom';
    return modelWords(model.slice(slash + 1)) ? model : `${vendor}/custom`;
  }
  const family = provider ? MODEL_FAMILY[provider] : undefined;
  return family && family(model.split(/[-.:_]/)[0]!) && modelWords(model) ? model : 'custom';
}

interface RecipeLike {
  agent?: {
    provider?: unknown; model?: unknown; formatter?: unknown; maxTokens?: unknown; contextBudgetTokens?: unknown;
    cacheTtl?: unknown; proseRouting?: unknown; thinking?: unknown;
  };
  modules?: object;
  extensions?: object;
}

export interface ServerConfigLike {
  command?: unknown;
  url?: unknown;
  transport?: unknown;
  protocol?: unknown;
  source?: { npm?: unknown; url?: unknown };
}

export interface LiveServerLike {
  id: string;
  connected?: unknown;
  retrying?: unknown;
  toolCount?: unknown;
  refused?: unknown;
  family?: unknown;
  transport?: unknown;
  command?: unknown;
  url?: unknown;
}

const OUR_SERVER_PACKAGES = ['discord-mcpl', 'slack-mcpl', 'heartbeat-mcpl', 'portal-mcpl', 'mcpl-harness'];
const OUR_PACKAGE_SPEC = new RegExp(`^@animalabs/(?:${OUR_SERVER_PACKAGES.join('|')})@\\d{1,6}(?:\\.\\d{1,6}){2}$`);

export interface LiveSetup {
  agent?: { model?: unknown; maxTokens?: unknown; thinking?: unknown; proseRouting?: unknown; cacheTtl?: unknown; contextBudgetTokens?: unknown };
  modules?: readonly string[];
  wake?: boolean;
  /** The liveness beacon reports: it is the host's own, not a framework module, so the module list leaves it out. */
  beacon?: boolean;
}

export function setupFacts(recipe: RecipeLike, live: LiveSetup = {}): BugReportFacts['setup'] {
  const agent = recipe.agent ?? {};
  const running = live.agent ?? {};
  const pick = <K extends keyof NonNullable<LiveSetup['agent']>>(key: K): unknown =>
    running[key] !== undefined ? running[key] : (agent as Record<string, unknown>)[key];
  const provider = typeof agent.provider === 'string' && PROVIDERS.has(agent.provider)
    ? agent.provider
    : agent.provider === undefined ? 'anthropic' : 'other';
  const modules = (recipe.modules ?? {}) as Record<string, unknown>;
  const enabled = (value: unknown): boolean => value !== undefined && value !== false && value !== null;
  const thinkingValue = pick('thinking');
  const thinking = thinkingValue && typeof thinkingValue === 'object'
    ? (thinkingValue as { enabled?: unknown }).enabled === true
    : null;
  const cacheTtl = pick('cacheTtl');
  const proseRouting = pick('proseRouting');
  let named: string[];
  let custom: number;
  if (live.modules) {
    named = [...new Set(live.modules.filter((name) => LIVE_MODULE_NAMES.has(name)))].sort();
    if (live.wake) named = ['wake', ...named];
    if (live.beacon) named = [...named, 'beacon'].sort();
    custom = live.modules.filter((name) => !LIVE_MODULE_NAMES.has(name)).length;
  } else {
    named = BUILT_IN_MODULES.filter((name) => Object.hasOwn(modules, name) && enabled(modules[name]));
    custom = Object.keys(recipe.extensions ?? {}).length
      + Object.keys(modules).filter((name) => !BUILT_IN_MODULES.includes(name) && enabled(modules[name])).length;
  }
  return {
    provider,
    model: publicModelId(provider, pick('model')),
    formatter: typeof agent.formatter === 'string' && FORMATTERS.has(agent.formatter) ? agent.formatter : null,
    maxTokens: count(pick('maxTokens')),
    contextBudgetTokens: count(pick('contextBudgetTokens')),
    cacheTtl: typeof cacheTtl === 'string' && CACHE_TTLS.has(cacheTtl) ? cacheTtl : null,
    proseRouting: typeof proseRouting === 'string' && PROSE_ROUTING.has(proseRouting) ? proseRouting : null,
    thinking,
    modules: named,
    customModules: custom,
  };
}

export function composedServerConfigs(
  recipeServers: Record<string, object> | undefined,
  configPath: string,
  overlayPath: string,
): { configFor: (id: string) => ServerConfigLike | undefined; notes: string[] } {
  const notes: string[] = [];
  let fileServers: ReturnType<typeof loadMcplServers> = [];
  try {
    fileServers = loadMcplServers(configPath);
  } catch {
    notes.push("the servers file couldn't be read");
  }
  let merged: Array<{ id: string } & Record<string, unknown>> = [];
  try {
    merged = mergeRecipeServers(
      (recipeServers ?? {}) as Record<string, Record<string, unknown>>,
      fileServers as unknown as Array<{ id: string } & Record<string, unknown>>,
    ) as unknown as Array<{ id: string } & Record<string, unknown>>;
  } catch {
    notes.push("the recipe's servers couldn't be composed with the servers file");
  }
  let final: Array<{ id: string } & Record<string, unknown>> = merged;
  try {
    final = applyAgentOverlay(merged, overlayPath);
  } catch {
    notes.push("the agent overlay couldn't be read");
  }
  const byId = new Map(final.map((server) => [server.id, server as ServerConfigLike]));
  return { configFor: (id) => byId.get(id), notes };
}

export function serverRows(
  live: readonly LiveServerLike[],
  configFor: (id: string) => ServerConfigLike | undefined,
): ServerRow[] {
  return live.map((server) => {
    const config = configFor(server.id) ?? {};
    const npm = config.source && typeof config.source.npm === 'string' ? config.source.npm : undefined;
    const hasUrl = (typeof config.url === 'string' && config.url !== '') || (typeof server.url === 'string' && server.url !== '');
    const hasCommand = typeof config.command === 'string' || (typeof server.command === 'string' && server.command !== '');
    const kind = npm && OUR_PACKAGE_SPEC.test(npm)
      ? npm
      : npm ? 'a registry package'
      : hasUrl ? 'a url server'
      : hasCommand ? 'a local command'
      : 'unknown';
    // The framework's own reading when it gives one (a newer framework dials
    // an https url as modern MCP over HTTP); otherwise the configuration's,
    // as an older framework reads it: any url is a WebSocket.
    // A framework that gives the field but leaves it null (a refused server)
    // means it has no usable value: unknown.
    const transport: ServerRow['transport'] = server.transport === 'stdio' || server.transport === 'websocket' || server.transport === 'http'
      ? server.transport
      : Object.hasOwn(server, 'transport') ? 'unknown'
      : config.transport === 'websocket' || (hasUrl && config.transport !== 'stdio')
        ? 'websocket'
        : config.transport === 'stdio' || hasCommand ? 'stdio' : 'unknown';
    const family: ServerRow['family'] = server.family === 'legacy' || server.family === 'modern'
      ? server.family
      : Object.hasOwn(server, 'family') ? 'unknown'
      : config.protocol === 'modern' ? 'modern' : 'legacy';
    return {
      kind,
      transport,
      family,
      connected: server.connected === true,
      retrying: server.retrying === true,
      // `refused` is a sentence naming the server, and it can quote the url:
      // only whether there is one goes in.
      refused: server.refused !== undefined && server.refused !== null && server.refused !== false,
      toolCount: count(server.toolCount) ?? 0,
    };
  });
}

export function summarizeProviderCalls(
  lines: readonly string[],
  now: Date,
  opts: { recentMax?: number; fallbackProvider?: string | null } = {},
): Omit<ProviderCallSummary, 'truncated' | 'readable'> {
  const recentMax = opts.recentMax ?? 50;
  const since = now.getTime() - 60 * 60 * 1000;
  let calls = 0;
  let failed = 0;
  let skipped = 0;
  const failures: ProviderFailure[] = [];
  for (const line of lines) {
    if (line.trim() === '') continue;
    let record: Record<string, unknown>;
    try {
      const parsed: unknown = JSON.parse(line);
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) { skipped++; continue; }
      record = parsed as Record<string, unknown>;
    } catch {
      skipped++;
      continue;
    }
    const at = typeof record.timestamp === 'string' && ISO.test(record.timestamp) ? record.timestamp : null;
    if (!at || Date.parse(at) > now.getTime() + 60_000) { skipped++; continue; }
    if (Date.parse(at) < since) continue;
    if (record.type !== 'call' && record.type !== 'error') continue;
    calls++;
    if (record.type !== 'error') continue;
    failed++;
    const status = typeof record.httpStatus === 'number' && Number.isInteger(record.httpStatus)
      && record.httpStatus >= 100 && record.httpStatus <= 599 ? record.httpStatus : null;
    const provider = typeof record.provider === 'string'
      ? PROVIDERS.has(record.provider) ? record.provider : null
      : opts.fallbackProvider ?? null;
    failures.push({
      at: at.replace(/\.\d+Z$/, 'Z'),
      kind: record.kind === 'complete' || record.kind === 'stream' || record.kind === 'keepalive' ? record.kind : null,
      provider,
      status,
      type: typeof record.errorType === 'string' && MEMBRANE_ERROR_TYPES.has(record.errorType) ? record.errorType : null,
      retryable: typeof record.retryable === 'boolean' ? record.retryable : null,
      code: typeof record.providerErrorCode === 'string'
        ? PROVIDER_ERROR_CODES.has(record.providerErrorCode) ? record.providerErrorCode : 'other'
        : null,
    });
  }
  const recent = failures.slice(-recentMax).reverse();
  return { calls, failed, skipped, recent, omitted: failures.length - recent.length };
}

const LEADING_STAMP = /^\[\d{4}-\d{2}-\d{2}T[\d:.]+Z\]\s*/;
const TAG = /^\[([A-Za-z0-9:_./-]{1,40})\]/;
const FRAME_LINE = /^\s+at\s+/;
const ERROR_HEADER = /(?:^|[\s(\[])((?:[A-Z][A-Za-z0-9]*)?Error)(?::|\s*$)/;

export function frameLocation(line: string): { path: string; line: string } | null {
  if (!FRAME_LINE.test(line)) return null;
  const trimmed = line.trim();
  // `at name (location)`: the location opens at the first parenthesis
  // followed by an absolute path, and runs to the line's last character.
  const open = trimmed.search(/ \((?:\/|file:\/\/\/)/);
  const location = open >= 0 && trimmed.endsWith(')')
    ? trimmed.slice(open + 2, -1)
    : trimmed.replace(/^at\s+/, '');
  const match = /^(.*?):(\d{1,7})(?::\d{1,7})?$/.exec(location);
  if (!match) return null;
  const path = match[1]!;
  if (!path.startsWith('/') && !path.startsWith('file:///')) return null;
  return { path, line: match[2]! };
}

export interface FrameScope {
  hostRoot: string;
  tracked: ReadonlySet<string> | null;
  packageRoots: ReadonlyMap<string, string>;
  realpath: (file: string) => string | null;
}

function realpathOrNull(file: string): string | null {
  try {
    return realpathSync(file);
  } catch {
    return null;
  }
}

/** Git's repository-local variables (`git rev-parse --local-env-vars`, less
 *  its configuration variables), which git takes over -C when they are
 *  absolute: a hook in a linked worktree exports GIT_DIR and GIT_INDEX_FILE
 *  so, and a tool that runs the host inside its own git call can export any
 *  of them. With one of them inherited, the report carried another
 *  repository's commit as connectome-host's, or called a clean checkout
 *  modified; with GIT_OBJECT_DIRECTORY or GIT_COMMON_DIR, the status read
 *  "unknown" (#804). Exported for the tests' own git runs. */
export const GIT_REPOSITORY_LOCAL_VARIABLES = [
  'GIT_DIR', 'GIT_WORK_TREE', 'GIT_INDEX_FILE', 'GIT_COMMON_DIR', 'GIT_OBJECT_DIRECTORY',
  'GIT_ALTERNATE_OBJECT_DIRECTORIES', 'GIT_IMPLICIT_WORK_TREE', 'GIT_SHALLOW_FILE', 'GIT_GRAFT_FILE',
  'GIT_REPLACE_REF_BASE', 'GIT_NO_REPLACE_OBJECTS', 'GIT_PREFIX',
];

/** The environment git runs in for the host's own checkout: the host's,
 *  without the variables that would point git at another repository. The
 *  configuration passed in the environment (GIT_CONFIG_COUNT and the pairs,
 *  GIT_CONFIG_PARAMETERS) is kept on purpose: an operator's safe.directory
 *  for a checkout owned by another user travels that way, and without it the
 *  version line would lose its commit. GIT_OPTIONAL_LOCKS=0 keeps git status
 *  from refreshing the index under index.lock, since this runs at every start
 *  beside whatever else works in the checkout. */
function gitEnv(): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env, GIT_OPTIONAL_LOCKS: '0' };
  for (const key of GIT_REPOSITORY_LOCAL_VARIABLES) delete env[key];
  return env;
}

export function frameScope(root: string): FrameScope {
  const hostRoot = realpathOrNull(root) ?? root;
  let tracked: Set<string> | null = null;
  if (existsSync(join(root, '.git'))) {
    const listed = spawnSync('git', ['-C', root, 'ls-files', '-z', '--', ...CODE_DIRECTORIES], { encoding: 'utf8', timeout: 1000, env: gitEnv() });
    tracked = new Set(listed.status === 0 ? listed.stdout.split('\0').filter((name) => name !== '') : []);
  }
  const packageRoots = new Map<string, string>();
  for (const pkg of OUR_PACKAGES) {
    const found = dependencyRoot(`@animalabs/${pkg}`, root);
    const real = found ? realpathOrNull(found) : null;
    if (real) packageRoots.set(pkg, real);
  }
  return { hostRoot, tracked, packageRoots, realpath: realpathOrNull };
}

export function ourFrame(path: string, line: string, scope: FrameScope): string | null {
  if (!/^\d{1,7}$/.test(line)) return null;
  let file: string;
  try {
    file = path.startsWith('file://') ? fileURLToPath(path) : path;
  } catch {
    return null;
  }
  const real = scope.realpath(file);
  if (!real) return null;
  const within = (root: string): string[] | null => {
    if (!real.startsWith(root + sep)) return null;
    const rest = relative(root, real).split(sep);
    return rest.length >= 2 && CODE_DIRECTORIES.includes(rest[0]!) && !rest.includes('node_modules') && !rest.includes('..') ? rest : null;
  };
  let located: string | null = null;
  for (const [pkg, root] of scope.packageRoots) {
    const rest = within(root);
    if (rest) { located = `@animalabs/${pkg}/${rest.join('/')}`; break; }
  }
  if (!located) {
    const rest = within(scope.hostRoot);
    if (rest && (!scope.tracked || scope.tracked.has(rest.join('/')))) located = `connectome-host/${rest.join('/')}`;
  }
  if (!located || !/^[@A-Za-z0-9_./-]{1,200}$/.test(located)) return null;
  return `${located}:${line}`;
}

/** A headless.log session that opened at a live rollover: its first lines
 *  after the marker carry the notice headless.ts writes there. */
export function rolledOverLive(session: string): boolean {
  return session.split('\n', 3).some((line) => ROLLOVER_NOTICE.test(line.trim()));
}

export function currentSession(text: string): string {
  const lines = text.split('\n');
  for (let i = lines.length - 1; i >= 0; i--) {
    if (SESSION_MARKER.test(lines[i]!.trim())) return lines.slice(i + 1).join('\n');
  }
  return text;
}

export function parseErrorLog(
  text: string,
  scope: FrameScope,
  opts: { everyLineStamped?: boolean } = {},
): { tags: Map<string, number>; otherTags: number; errors: HostErrorShape[] } {
  const tags = new Map<string, number>();
  let otherTags = 0;
  const shapes = new Map<string, HostErrorShape>();
  let current: { className: string; frames: string[]; framed: boolean } | null = null;
  const close = (): void => {
    if (current && (current.className !== '' || current.frames.length > 0)) {
      const className = current.className || 'an unnamed error';
      const key = `${className}|${current.frames.join('|')}`;
      const seen = shapes.get(key);
      if (seen) seen.count++;
      else shapes.set(key, { className, frames: current.frames, count: 1, signature: createHash('sha256').update(key).digest('hex').slice(0, 8) });
    }
    current = null;
  };
  for (const written of text.split('\n')) {
    const raw = opts.everyLineStamped ? written.replace(LINE_STAMP, '') : written;
    const frame = frameLocation(raw);
    if (frame) {
      if (!current) current = { className: '', frames: [], framed: true };
      current.framed = true;
      if (current.frames.length < 3) {
        const where = ourFrame(frame.path, frame.line, scope);
        if (where && !current.frames.includes(where)) current.frames.push(where);
      }
      continue;
    }
    const line = raw.replace(LEADING_STAMP, '');
    const tag = TAG.exec(line);
    const header = ERROR_HEADER.exec(line);
    const newRecord = tag !== null || header !== null || LEADING_STAMP.test(raw) || SESSION_MARKER.test(raw.trim());
    if (current && !current.framed && !newRecord) continue;
    close();
    if (tag) {
      const name = tag[1]!.toLowerCase();
      if (HOST_LOG_TAGS.has(name)) tags.set(name, (tags.get(name) ?? 0) + 1);
      else otherTags++;
    }
    if (header) current = { className: ERROR_CLASSES.has(header[1]!) ? header[1]! : 'another error class', frames: [], framed: false };
  }
  close();
  const errors = [...shapes.values()].sort((a, b) => b.count - a.count);
  return { tags, otherTags, errors };
}

export interface BugReport {
  title: string;
  what: string;
  report: string;
}

const LEFT_OUT = 'Left out: every log line and error message; llm-calls requests, responses and errors; '
  + 'the system prompt and all other recipe text; the names of the recipe, of servers, of custom modules and '
  + 'custom models, and of packages other than our own MCP servers; commands, args, URLs and env values; '
  + 'and file paths outside our own code. We may ask whether you can share more.';

type Detail = 'full' | 'brief';

const FULL_LIST = 50;

function onOff(value: boolean | null): string {
  return value === null ? 'unknown' : value ? 'on' : 'off';
}

function points(text: string): string[] {
  return [...text];
}

/** Text without lone surrogates, which a URL can't carry. */
export function wellFormed(text: string): string {
  return text.replace(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/g, '\uFFFD');
}

export function formatBugReport(text: string, facts: BugReportFacts, detail: Detail = 'full'): BugReport {
  const what = wellFormed(text);
  const firstLine = what.split('\n').find((line) => line.trim() !== '')?.trim() ?? '';
  const titlePoints = points(firstLine);
  const titleText = titlePoints.length > TITLE_CHARS ? `${titlePoints.slice(0, TITLE_CHARS - 1).join('')}…` : firstLine;
  const lines: string[] = [];
  const more = (n: number, what: string): void => { if (n > 0) lines.push(`  (${n} more ${what} not listed)`); };
  lines.push(`${BUG_REPORT_MARKER} · ${facts.now.toISOString().replace(/\.\d+Z$/, 'Z')}`);
  lines.push('This part was assembled by /bug. "What happened" is the reporter\'s own words.');
  lines.push('');
  lines.push('Environment');
  lines.push(`  ${hostVersionLine(facts.host)} · mode: ${facts.mode}`);
  lines.push(`  ${packageVersionsLine(facts.packages)}`);
  const rt = facts.runtime;
  lines.push(`  ${rt.bun ? `bun ${rt.bun}` : 'no bun'}${rt.node ? ` (node ${rt.node})` : ''} · ${rt.os}${rt.release ? ` ${rt.release}` : ''} ${rt.arch}`);
  lines.push('');
  lines.push('Setup');
  const s = facts.setup;
  lines.push(`  provider: ${s.provider ?? 'unknown'} · model: ${s.model ?? 'unknown'}${s.formatter ? ` · formatter: ${s.formatter}` : ''}`);
  lines.push(`  maxTokens: ${s.maxTokens ?? 'default'} · contextBudgetTokens: ${s.contextBudgetTokens ?? 'default'} · cacheTtl: ${s.cacheTtl ?? 'default'} · proseRouting: ${s.proseRouting ?? 'default'} · thinking: ${s.thinking === null ? 'default' : onOff(s.thinking)}`);
  lines.push(`  modules: ${s.modules.length > 0 ? s.modules.join(', ') : 'none'}${s.customModules > 0 ? ` · custom: ${s.customModules}` : ''}`);
  lines.push('');
  const state = (row: ServerRow): string => (row.refused ? 'refused' : row.connected ? 'connected' : row.retrying ? 'retrying' : 'not connected');
  if (detail === 'full') {
    lines.push(`MCP servers${facts.servers.length === 0 ? ': none' : ''}`);
    facts.servers.forEach((row, index) => {
      lines.push(`  server ${index + 1}: ${row.kind} · ${row.transport} · ${row.family} · ${state(row)} · ${row.toolCount} tools`);
    });
  } else if (facts.servers.length === 0) {
    lines.push('MCP servers: none');
  } else {
    const byState = new Map<string, number>();
    for (const row of facts.servers) byState.set(state(row), (byState.get(state(row)) ?? 0) + 1);
    lines.push(`MCP servers: ${facts.servers.length} (${[...byState].map(([name, n]) => `${name} ${n}`).join(', ')})`);
  }
  for (const note of facts.configNotes) lines.push(`  (${note})`);
  lines.push('');
  const pc = facts.providerCalls;
  if (!pc) {
    lines.push('Provider calls: no call log in this process');
  } else if (!pc.readable) {
    lines.push('Provider calls: this process\'s call log couldn\'t be read');
  } else {
    lines.push(`Provider calls, last hour: ${pc.calls}, ${pc.failed} failed`);
    if (pc.truncated) lines.push(`  (only the call log's last ${CALL_LOG_READ_BUDGET >> 20} MiB were read)`);
    if (pc.skipped > 0) lines.push(`  (${pc.skipped} records couldn't be read)`);
    if (detail === 'full') {
      const shown = pc.recent.slice(0, FULL_LIST);
      for (const f of shown) {
        lines.push(`  ${f.at} ${f.kind ?? '?'} ${f.provider ?? '?'} ${f.status ?? '?'} ${f.type ?? '?'}${f.retryable === null ? '' : f.retryable ? ' retryable' : ' not retryable'}${f.code ? ` ${f.code}` : ''}`);
      }
      more(pc.recent.length - shown.length + pc.omitted, 'failures');
    } else if (pc.failed > 0) {
      lines.push(`  (the failures are listed in the saved report, not in this link)`);
    }
    const newest = pc.recent[0];
    if (newest) lines.push(`  signature: ${newest.provider ?? '?'}/${newest.status ?? '?'}/${newest.type ?? '?'}/${newest.code ?? '-'}`);
  }
  lines.push('');
  const he = facts.hostErrors;
  if (!he) {
    lines.push('Host errors: this mode keeps no error log (it prints to the terminal)');
  } else if (!he.readable) {
    lines.push(`Host errors: ${he.log} couldn't be read`);
  } else {
    lines.push(`Host errors this run (${he.log})`);
    if (he.truncated) lines.push(`  (only ${he.log}'s last 4 MiB were read)`);
    const tagList = detail === 'full' ? he.tags : he.tags.slice(0, 5);
    const tagText = tagList.map(([name, n]) => `${name} ${n}`);
    const otherTags = he.otherTags + he.tags.slice(tagList.length).reduce((sum, [, n]) => sum + n, 0);
    if (otherTags > 0) tagText.push(`other ${otherTags}`);
    lines.push(`  tags: ${tagText.length > 0 ? tagText.join(', ') : 'none'}`);
    if (he.errors.length === 0) lines.push('  errors: none');
    const shown = he.errors.slice(0, detail === 'full' ? FULL_LIST : 3);
    for (const error of shown) {
      lines.push(`  ${error.className} ×${error.count} · sig ${error.signature}`);
      if (detail === 'full') for (const frame of error.frames) lines.push(`    ${frame}`);
    }
    more(he.errors.length - shown.length, 'distinct errors');
  }
  lines.push('');
  lines.push(LEFT_OUT);
  return { title: `[/bug] ${titleText}`, what, report: lines.join('\n') };
}

export function bugReportUrl(report: BugReport): string {
  const params = new URLSearchParams({
    template: BUG_REPORT_TEMPLATE,
    title: report.title,
    what: report.what,
    report: report.report,
  });
  return `https://github.com/${BUG_REPORT_REPO}/issues/new?${params.toString()}`;
}

export function buildBugReport(text: string, facts: BugReportFacts): { full: BugReport; linked: BugReport; url: string; cut: string[] } {
  const full = formatBugReport(text, facts, 'full');
  const fits = (report: BugReport): boolean => bugReportUrl(report).length <= BUG_REPORT_URL_CAP;
  let linked = full;
  const cut: string[] = [];
  if (!fits(linked)) {
    const brief = formatBugReport(text, facts, 'brief');
    if (brief.report !== linked.report) {
      linked = brief;
      cut.push('the server rows, the failure list and the error frames');
    }
  }
  if (!fits(linked)) {
    const all = points(linked.what);
    const note = (omitted: number): string => `\n\n[${omitted} characters cut to fit the link; the whole text is in the report file]`;
    let lo = 0;
    let hi = all.length;
    while (lo < hi) {
      const mid = Math.ceil((lo + hi) / 2);
      if (fits({ ...linked, what: `${all.slice(0, mid).join('')}${note(all.length - mid)}` })) lo = mid;
      else hi = mid - 1;
    }
    linked = { ...linked, what: `${all.slice(0, lo).join('')}${note(all.length - lo)}` };
    cut.push('part of "What happened"');
  }
  return { full, linked, url: bugReportUrl(linked), cut };
}

export function runtimeMode(argv: readonly string[] = process.argv, stdinIsTTY = !!process.stdin.isTTY): RuntimeMode {
  if (argv.includes('--headless')) return 'headless';
  if (!stdinIsTTY) return 'batch';
  if (argv.includes('--no-tui')) return 'readline';
  return 'tui';
}

let callLogPath: string | null = null;

export function setCallLogPath(path: string): void {
  callLogPath = path;
}

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');

function readJson(path: string): Record<string, unknown> | null {
  try {
    const parsed: unknown = JSON.parse(readFileSync(path, 'utf8'));
    return parsed && typeof parsed === 'object' ? parsed as Record<string, unknown> : null;
  } catch {
    return null;
  }
}

/** Where a dependency is installed: the nearest node_modules that has it,
 *  as Node resolves a package from `from`. */
function dependencyRoot(name: string, from: string): string | null {
  for (let dir = from; ; dir = dirname(dir)) {
    const candidate = join(dir, 'node_modules', name);
    if (existsSync(join(candidate, 'package.json'))) return candidate;
    if (dirname(dir) === dir) return null;
  }
}

function dependencyVersion(name: string, from: string): string | null {
  const root = dependencyRoot(name, from);
  return root ? version(readJson(join(root, 'package.json'))?.version) : null;
}

const STACK_PACKAGES = ['@animalabs/agent-framework', '@animalabs/membrane', '@animalabs/context-manager', '@animalabs/chronicle'];

export function readHostVersions(root: string = ROOT, git = true): HostVersions {
  return {
    host: { version: version(readJson(join(root, 'package.json'))?.version), commit: git ? hostCommit(root) : null },
    packages: STACK_PACKAGES.map((name) => ({ name, version: dependencyVersion(name, root) })),
  };
}

export function hostVersionLine(host: HostVersions['host']): string {
  const commit = host.commit
    ? ` (commit ${host.commit.sha.slice(0, 12)}, modified: ${host.commit.modified === null ? 'unknown' : host.commit.modified ? 'yes' : 'no'})`
    : '';
  return `connectome-host ${host.version ?? 'unknown'}${commit}`;
}

export function packageVersionsLine(packages: HostVersions['packages']): string {
  return packages.map((p) => `${p.name.replace('@animalabs/', '')} ${p.version ?? 'unknown'}`).join(' · ');
}

function hostCommit(root: string): BugReportFacts['host']['commit'] {
  if (!existsSync(join(root, '.git'))) return null;
  const head = spawnSync('git', ['-C', root, 'rev-parse', 'HEAD'], { encoding: 'utf8', timeout: 1000, env: gitEnv() });
  const sha = head.status === 0 ? head.stdout.trim() : '';
  if (!SHA.test(sha)) return null;
  const status = spawnSync('git', ['-C', root, 'status', '--porcelain', '--untracked-files=no'], { encoding: 'utf8', timeout: 1000, env: gitEnv() });
  return { sha, modified: status.status === 0 ? status.stdout.trim() !== '' : null };
}

export function tailLines(path: string, bytes: number): { lines: string[]; truncated: boolean; readable: boolean } | null {
  if (!existsSync(path)) return null;
  let fd: number | undefined;
  try {
    const size = statSync(path).size;
    const start = Math.max(0, size - bytes);
    const buffer = Buffer.alloc(size - start);
    fd = openSync(path, 'r');
    readSync(fd, buffer, 0, buffer.length, start);
    const lines = buffer.toString('utf8').split('\n');
    return { lines: start > 0 ? lines.slice(1) : lines, truncated: start > 0, readable: true };
  } catch {
    return { lines: [], truncated: false, readable: false };
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

const LOG_WINDOW = 4 * 1024 * 1024;

export interface GatherOptions {
  now?: Date;
  mode: RuntimeMode;
  dataDir: string;
  recipe: RecipeLike;
  liveServers: readonly LiveServerLike[];
  serverConfig: (id: string) => ServerConfigLike | undefined;
  configNotes?: string[];
  callLog?: string | null;
  live?: LiveSetup;
  root?: string;
}

export function gatherBugReportFacts(opts: GatherOptions): BugReportFacts {
  const now = opts.now ?? new Date();
  const root = opts.root ?? ROOT;
  const versions = readHostVersions(root);
  const setup = setupFacts(opts.recipe, opts.live);
  const callLog = opts.callLog === undefined ? callLogPath : opts.callLog;
  let providerCalls: ProviderCallSummary | null = null;
  if (callLog && existsSync(callLog)) {
    const newestFirst: string[] = [];
    let truncated = false;
    let readable = true;
    try {
      truncated = readLinesFromEnd(callLog, CALL_LOG_READ_BUDGET, (line) => { newestFirst.push(line); }).truncated;
    } catch {
      newestFirst.length = 0;
      readable = false;
    }
    const summary = summarizeProviderCalls(newestFirst.reverse(), now, {
      fallbackProvider: setup.provider === 'anthropic' || setup.provider === 'bedrock' ? setup.provider : null,
    });
    providerCalls = { ...summary, truncated, readable };
  }
  const errorLogName = opts.mode === 'tui' ? 'tui-error.log'
    : opts.mode === 'headless' ? 'headless.log'
    : opts.mode === 'readline' ? 'readline-error.log'
    : null;
  let hostErrors: HostErrorSummary | null = null;
  if (errorLogName) {
    const read = tailLines(join(opts.dataDir, errorLogName), LOG_WINDOW);
    let session = currentSession((read?.lines ?? []).join('\n'));
    let log: HostErrorSummary['log'] = errorLogName;
    let truncated = read ? read.truncated : false;
    // A headless.log rolled over live opens its session with a notice: the
    // run's earlier lines (its boot lines among them) are in headless.log.1,
    // back to that file's own marker, so they are read too, within the same
    // window, or the report would say little of a run that just rolled over.
    if (errorLogName === 'headless.log' && read && rolledOverLive(session)) {
      const earlier = tailLines(join(opts.dataDir, 'headless.log.1'), Math.max(0, LOG_WINDOW - Buffer.byteLength(session)));
      if (earlier?.readable) {
        session = `${currentSession(earlier.lines.join('\n'))}\n${session}`;
        log = 'headless.log.1 + headless.log';
        // Cut short where the run's part of headless.log.1 outran the window:
        // its tail then holds no marker, and the report says so, as it does
        // for headless.log alone.
        if (earlier.truncated && !earlier.lines.some((line) => SESSION_MARKER.test(line))) truncated = true;
      } else {
        // The notice says the run's earlier lines are in headless.log.1, and
        // that file can't be read (gone, or unreadable): the report holds the
        // part after the rollover alone, and says it is cut (R4-5).
        truncated = true;
      }
    } else if (errorLogName === 'headless.log' && read && reopenedLive(session)) {
      // The session opened after a reopen with no rollover: the run's earlier
      // lines were in a file something else moved, or went to stderr. This
      // file holds the part after the reopen alone, and the report says so (R5-4).
      truncated = true;
    }
    const parsed = parseErrorLog(session, frameScope(root), { everyLineStamped: errorLogName === 'headless.log' });
    hostErrors = {
      log,
      readable: read ? read.readable : true,
      truncated,
      tags: [...parsed.tags.entries()].sort((a, b) => b[1] - a[1]),
      otherTags: parsed.otherTags,
      errors: parsed.errors,
    };
  }
  return {
    now,
    mode: opts.mode,
    ...versions,
    runtime: {
      os: platform(),
      release: version(release()),
      arch: arch(),
      bun: version(process.versions.bun),
      node: version(process.versions.node),
    },
    setup,
    servers: serverRows(opts.liveServers, opts.serverConfig),
    configNotes: opts.configNotes ?? [],
    providerCalls,
    hostErrors,
  };
}
