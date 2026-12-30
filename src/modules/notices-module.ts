/**
 * A sink of agent-framework's `ops:alert` trace stream: the framework decides
 * when a failure is an outage.
 */

import type {
  AgentFramework,
  Module,
  ModuleContext,
  ProcessEvent,
  ProcessState,
  PublishRefusalReason,
  EventResponse,
  ToolDefinition,
  ToolCall,
  ToolResult,
  TraceEvent,
} from '@animalabs/agent-framework';
import { unknownToolResult } from './unknown-tool.js';
import { addressedPush } from './addressed-push.js';
import { validateNoticeHome, type NoticeHomeConfig } from '../notice-home-config.js';
import { NoticeHome, supersedingClear, type HomeRuntime } from './notice-home.js';

export type NoticeTier = 'silent' | 'status' | 'reply';

export interface NoticesModuleConfig {
  home?: NoticeHomeConfig;
  /** Host-owned persistence/instance identity, never model-supplied. */
  homeRuntime?: HomeRuntime;
  agentName?: string;
  statusChannels?: string[];
  replyIn?: string[];
  replyNot?: string[];
  kinds?: Record<string, NoticeTier>;
  quietMs?: number;
  renotifyMs?: number;
  wakerWindowMs?: number;
  knownServers?: string[];
  now?: () => number;
  timers?: { setTimeout: (fn: () => void, ms: number) => unknown; clearTimeout: (h: unknown) => void };
}

export const DEFAULT_TIERS: Readonly<Record<string, NoticeTier>> = Object.freeze({
  'hard-down': 'reply',
  'quota-spent': 'reply',
  'auth-expired': 'reply',
  'auth-rejected': 'reply',
  'auth-login-required': 'reply',
  'provider-hold': 'reply',
  'context-refusal': 'status',
  'mcpl-down': 'status',
  'quota-unreadable': 'status',
  'auth-expiring': 'status',
  'credential-unsaved': 'status',
  'refusal-offpath': 'status',
  'context-maintenance-failed': 'status',
  'compression-quarantine': 'status',
  'instructions-unavailable': 'status',
  'instructions-truncated': 'status',
  'beacon-refused': 'status',
  'refusal': 'silent',
});

/** Kinds whose episode closes on success, including a context refusal whose
 *  held turn ran after release. A stopped or removed hold can clear earlier. */
export const CLOSES_ON_SUCCESS: ReadonlySet<string> = new Set([
  'hard-down', 'context-refusal', 'refusal', 'refusal-offpath', 'context-maintenance-failed',
]);

const OWN_TURN_KINDS: ReadonlySet<string> = new Set(['hard-down', 'context-refusal', 'refusal']);

/** Alert kinds whose `agentName` is a component id (an MCPL server), not an
 *  agent. */
export const COMPONENT_KINDS: ReadonlySet<string> = new Set(['mcpl-down']);

function isProcessRefusal(key: string, kind: string): boolean {
  // Only this host/kind pair is a process notice; other host alerts still
  // follow the configured agent filter and their existing lifecycle.
  return key === 'host' && kind === 'refusal-offpath';
}

const PROCESS_REFUSAL = Symbol('process-refusal');

type MarkerForm = 'unanswered' | 'status';

const DEFAULT_QUIET_MS = 60_000;
const OWED_LINES_CAP = 20;
const DEFAULT_RENOTIFY_MS = 30 * 60_000;
const DEFAULT_WAKER_WINDOW_MS = 10 * 60_000;

interface ActiveKind {
  tier: NoticeTier;
  until?: number;
  at: number;
  seq: number;
}

interface Episode {
  id: string | symbol;
  key: string;
  kinds: Map<string, ActiveKind>;
  since: number;
  notified: Map<string, number>;
  replyPosting: Set<string>;
  pending: Set<string>;
  statusHeard: Map<string, Set<string>>;
  statusPosting: Map<string, Map<string, number>>;
  statusOwedClear: Map<string, Set<string>>;
  nextSeq: number;
  quietTimer?: unknown;
  quietDue?: number;
  markedForms: Set<MarkerForm>;
}

interface OwedLine {
  text: string;
  key: string;
  clearedKind?: string;
}

const TIER_RANK: Record<NoticeTier, number> = { silent: 0, status: 1, reply: 2 };

function episodeTier(ep: Episode): NoticeTier {
  let best: NoticeTier = 'silent';
  for (const k of ep.kinds.values()) if (TIER_RANK[k.tier] > TIER_RANK[best]) best = k.tier;
  return best;
}

function primaryKind(ep: Episode): { kind: string; until?: number } {
  const tier = episodeTier(ep);
  let pick: [string, ActiveKind] | undefined;
  for (const entry of ep.kinds) {
    if (entry[1].tier !== tier) continue;
    if (!pick || entry[1].at >= pick[1].at) pick = entry;
  }
  const [kind, k] = pick ?? ['', { tier, at: 0 }];
  return { kind, ...(k.until !== undefined ? { until: k.until } : {}) };
}

export function globToRegExp(pattern: string): RegExp {
  const escaped = pattern.split('*').map((s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('.*');
  return new RegExp(`^${escaped}$`);
}

function getSet<K, V>(map: Map<K, Set<V>>, key: K): Set<V> {
  let set = map.get(key);
  if (!set) { set = new Set(); map.set(key, set); }
  return set;
}

function matchesAny(value: string, patterns: readonly RegExp[]): boolean {
  return patterns.some((p) => p.test(value));
}

const REPLY_WORDS: Readonly<Record<string, string>> = Object.freeze({
  'quota-spent': 'its subscription quota is spent',
  'auth-expired': 'its provider credential has expired',
  'auth-rejected': 'its provider credential was rejected',
  'auth-login-required': 'its provider login must be redone',
  'hard-down': 'its model calls keep failing',
  'provider-hold': 'the provider is holding its requests',
});

const STATUS_WORDS: Readonly<Record<string, string>> = Object.freeze({
  'context-refusal': "its context couldn't be compiled for a request",
  'mcpl-down': "this server isn't answering",
  'quota-unreadable': "its subscription quota couldn't be read, so no spent-quota hold is possible; an operator's Re-read quota reads it again",
  'auth-expiring': 'its provider credential expires soon',
  'credential-unsaved': "its provider credential couldn't be saved to its file, so a restart may not find the credential in use; an operator's Re-check writes it again",
  'refusal-offpath': "an auxiliary model call, such as for a summary, couldn't be completed; see failures.log for details",
  'refusal': "a request couldn't be completed",
  'context-maintenance-failed': "its context maintenance didn't finish; failures.log says why",
  'compression-quarantine': "part of its history is held back from summaries and stays whole, which takes room in its context budget; this alone does not stop it, and the host's health report lists what is held",
  'instructions-unavailable': "its instructions couldn't be loaded, so none are injected; failures.log says why",
  'instructions-truncated': "its instructions are longer than their cap, so only their start is injected; failures.log says how long",
  'beacon-refused': "the watcher its liveness reports go to refuses them, so that watcher may tell nobody if this host goes down; the host's log says why",
});

const UNTIL_WORDS: Readonly<Record<string, string>> = Object.freeze({
  'auth-expiring': 'The credential expires at',
});

function wordsFor(table: Readonly<Record<string, string>>, kind: string): string | undefined {
  return Object.hasOwn(table, kind) ? table[kind] : undefined;
}

function plainReason(kind: string): string {
  return wordsFor(REPLY_WORDS, kind) ?? `it is temporarily unavailable (${kind})`;
}

function statusReason(kind: string): string {
  return wordsFor(REPLY_WORDS, kind) ?? wordsFor(STATUS_WORDS, kind) ?? 'the host raised an alert of this kind';
}

function untilText(ep: { kind: string; until?: number }): string {
  return ep.until !== undefined ? ` ${wordsFor(UNTIL_WORDS, ep.kind) ?? 'Expected back after'} ${fmtUntil(ep.until)}.` : '';
}

function fmtUntil(ms: number): string {
  return new Date(ms).toISOString().replace('T', ' ').slice(0, 16) + ' UTC';
}

export function replyNoticeText(agent: string, ep: { kind: string; until?: number }): string {
  return `⚠ [host notice] ${agent} cannot respond right now: ${plainReason(ep.kind)}.${untilText(ep)} An operator has been alerted.`;
}

export function replyClearText(agent: string): string {
  return `✓ [host notice] ${agent} can respond again.`;
}

export function statusNoticeText(subject: string, ep: { kind: string; until?: number }): string {
  return `⚠ [host notice] ${subject} — ${ep.kind}: ${statusReason(ep.kind)}.${untilText(ep)}`;
}

export function statusClearText(subject: string, kind: string, still?: string): string {
  const rest = still ? ` Still: ${still}.` : '';
  return `✓ [host notice] ${subject} — ${kind} cleared.${rest}`;
}

interface Registry {
  publishForAgent?: (channelId: string, text: string, agentName: string) => Promise<PublishResult>;
}

type PublishResult = { success: boolean; error?: string; reason?: PublishRefusalReason };

/**
 * The refusals agent-framework gives when the chat server may simply not be
 * up: the channel isn't registered (yet), its server is gone, connecting or
 * down, or its connection refused the request before writing anything
 * (`not-sent`).
 */
const PARKED_REFUSALS: ReadonlySet<PublishRefusalReason> = new Set<PublishRefusalReason>([
  'channel-not-registered',
  'server-gone',
  'server-connecting',
  'server-down',
  'not-sent',
]);

export class NoticesModule implements Module {
  readonly name = 'notices';

  private framework: AgentFramework | null = null;
  /** The context the framework started this module with, which the markers are written through. */
  private ctx: ModuleContext | null = null;
  private readonly now: () => number;
  private readonly timers: NonNullable<NoticesModuleConfig['timers']>;
  private readonly statusChannels: string[];
  private readonly replyIn: RegExp[];
  private readonly replyNot: RegExp[];
  private readonly defaultTiers: Array<{ re: RegExp; exact: string | null; tier: NoticeTier }>;
  private readonly overrideTiers: Array<{ re: RegExp; exact: string | null; tier: NoticeTier }>;
  private readonly quietMs: number;
  private readonly renotifyMs: number;
  private readonly wakerWindowMs: number;
  private episodes = new Map<string | symbol, Episode>();
  private processLastSuccess = new Map<string, number>();
  private currentWake: string | undefined;
  private failedWake: { channelId: string; at: number } | undefined;
  private unsubscribe: (() => void) | null = null;
  private warnedServers = false;
  private reconnectEpoch = 0;
  private postsOpen = 0;
  private owedLines = new Map<string, OwedLine[]>();
  private flushChain: Promise<void> = Promise.resolve();
  private home: NoticeHome | null = null;
  /** MCP server IDs from config and the runtime overlay: subjects a home may
   * publish by name, including agent-deployed servers loaded from the overlay. */
  private serverIds: string[] = [];

  constructor(private readonly config: NoticesModuleConfig = {}) {
    if (config.home) {
      validateNoticeHome(config.home);
      if (!config.homeRuntime || !config.agentName) throw new Error('notice home requires host runtime and agentName');
      if ([config.statusChannels, config.replyIn, config.replyNot, config.kinds, config.quietMs, config.renotifyMs].some((v) => v !== undefined)) {
        throw new Error('notice home cannot be combined with legacy notice routing/tier options');
      }
    }
    this.now = config.now ?? Date.now;
    this.timers = config.timers ?? {
      setTimeout: (fn, ms) => setTimeout(fn, ms),
      clearTimeout: (h) => clearTimeout(h as ReturnType<typeof setTimeout>),
    };
    this.statusChannels = [...new Set(config.statusChannels ?? [])];
    this.replyIn = (config.replyIn ?? ['*']).map(globToRegExp);
    this.replyNot = (config.replyNot ?? []).map(globToRegExp);
    const compile = (table: Record<string, NoticeTier>) =>
      Object.entries(table).map(([k, tier]) => ({ re: globToRegExp(k), exact: k.includes('*') ? null : k, tier }));
    this.defaultTiers = compile(DEFAULT_TIERS);
    this.overrideTiers = compile(config.kinds ?? {});
    this.quietMs = config.quietMs ?? DEFAULT_QUIET_MS;
    this.renotifyMs = config.renotifyMs ?? DEFAULT_RENOTIFY_MS;
    this.wakerWindowMs = config.wakerWindowMs ?? DEFAULT_WAKER_WINDOW_MS;
  }

  async start(ctx: ModuleContext): Promise<void> {
    this.ctx = ctx;
    if (this.config.home) this.home = new NoticeHome(this.config.home, this.config.homeRuntime!, this.now);
    this.warnUnknownServers(this.config.knownServers);
  }

  async stop(): Promise<void> {
    for (const ep of this.episodes.values()) this.cancelQuiet(ep);
    this.unsubscribe?.();
    this.unsubscribe = null;
    const ctx = this.ctx;
    await this.drainHome();
    if (this.ctx === ctx) {
      this.framework = null;
      this.ctx = null;
    }
  }

  /** Close home admission and await accepted work. Sends share one budget;
   * journal I/O can take longer. A second call only waits. */
  async drainHome(): Promise<void> {
    if (this.home) await this.home.stop();
  }

  setFramework(framework: AgentFramework): void {
    this.framework = framework;
    this.reconnectEpoch++;
    this.unsubscribe?.();
    if (this.config.home) {
      this.home?.bind({
        servers: () => framework.listMcplServers(),
        tools: () => framework.getAllTools(),
        call: (call) => this.ctx!.callTool(call),
      }, [this.config.agentName!, ...(this.config.knownServers ?? []), ...this.serverIds]);
      // The framework buffers bounded create()-time traces for host sinks.
      this.unsubscribe = framework.onTrace((event: TraceEvent) => this.onTrace(event as unknown as Record<string, unknown>), { replay: true });
      return;
    }
    this.unsubscribe = framework.onTrace((event: TraceEvent) => this.onTrace(event as unknown as Record<string, unknown>));
    for (const ep of this.episodes.values()) this.scheduleStatus(ep);
    if (this.episodes.size > 0 || this.owedLines.size > 0) void this.flushPending();
  }

  setKnownServers(ids: string[]): void {
    this.serverIds = [...ids];
    this.warnUnknownServers(ids);
  }

  tierFor(kind: string): NoticeTier {
    const lookup = (table: Array<{ re: RegExp; exact: string | null; tier: NoticeTier }>): NoticeTier | undefined => {
      let glob: NoticeTier | undefined;
      for (const t of table) {
        if (t.exact === kind) return t.tier;
        if (t.exact === null && glob === undefined && t.re.test(kind)) glob = t.tier;
      }
      return glob;
    };
    return lookup(this.overrideTiers) ?? lookup(this.defaultTiers) ?? 'silent';
  }

  mayReplyIn(channelId: string): boolean {
    return matchesAny(channelId, this.replyIn) && !matchesAny(channelId, this.replyNot);
  }

  owedState(): Record<string, string[]> {
    return Object.fromEntries([...this.owedLines].filter(([, l]) => l.length > 0).map(([ch, l]) => [ch, l.map((o) => o.text)]));
  }

  episodeState(): Array<{ key: string; kind: string; kinds: string[]; tier: NoticeTier; since: number; until?: number; notified: string[]; pending: string[]; statusHeard: Record<string, string[]> }> {
    return [...this.episodes.values()].map((ep) => {
      const primary = primaryKind(ep);
      const statusHeard: Record<string, string[]> = {};
      for (const [ch, kinds] of ep.statusHeard) if (kinds.size > 0) statusHeard[ch] = [...kinds];
      return {
        key: ep.key, kind: primary.kind, kinds: [...ep.kinds.keys()], tier: episodeTier(ep), since: ep.since,
        ...(primary.until !== undefined ? { until: primary.until } : {}),
        notified: [...ep.notified.keys()], pending: [...ep.pending], statusHeard,
      };
    });
  }

  getTools(): ToolDefinition[] { return []; }

  /** Read-only inspection/testing hooks, not chat controls or model tools. */
  homeState(): ReturnType<NoticeHome['state']> | null { return this.home?.state() ?? null; }
  homeSettled(): Promise<void> { return this.home?.settled() ?? Promise.resolve(); }

  postsUnderWay(): number { return this.postsOpen; }

  async handleToolCall(call: ToolCall): Promise<ToolResult> {
    return unknownToolResult(this, call.name);
  }

  async onProcess(event: ProcessEvent, _state: ProcessState): Promise<EventResponse> {
    if (this.config.home) return {}; // Never redirect to an inbound/waker locus.
    if (event.type === 'mcpl:channel-incoming') {
      const e = event as unknown as { channelId: string };
      await this.replyIfDown(e.channelId);
    } else {
      const pushed = addressedPush(event);
      if (pushed) await this.replyIfDown(pushed.channelId);
    }
    return {};
  }

  private onTrace(event: Record<string, unknown>): void {
    if (this.config.home) {
      this.home?.observe(event);
      return;
    }
    const type = event.type as string;
    const agentName = typeof event.agentName === 'string' ? event.agentName : undefined;
    const mine = !this.config.agentName || !agentName || agentName === this.config.agentName;
    switch (type) {
      case 'ops:alert':
        this.onOpsAlert(event);
        return;
      case 'inference:started':
        if (!mine) return;
        this.currentWake = typeof event.channelId === 'string' ? event.channelId : undefined;
        return;
      case 'inference:aborted':
        if (!mine) return;
        this.currentWake = undefined;
        return;
      case 'inference:exhausted':
        if (!mine) return;
        if (this.currentWake) {
          this.failedWake = { channelId: this.currentWake, at: this.now() };
          // agent-framework's hard-down alert fires again with each failure, so it may
          // already be open.
          void this.replyToWaker();
        }
        return;
      case 'inference:completed':
      case 'inference:turn_ended':
        if (!mine) return;
        this.failedWake = undefined;
        {
          const ep = this.agentEpisode();
          if (ep) {
            for (const kind of [...ep.kinds.keys()]) {
              if (CLOSES_ON_SUCCESS.has(kind)) this.removeKind(ep, kind, { superseded: false });
            }
          }
        }
        return;
      case 'mcpl:server-reconnected':
      case 'module:added': {
        // A connect or restart the host asked for adds the server's module, `mcpl:<id>`,
        // with no `server-reconnected`. One still retrying can be added unconnected.
        const serverId = typeof event.serverId === 'string' ? event.serverId
          : typeof event.moduleName === 'string' ? event.moduleName.replace(/^mcpl:/, '') : undefined;
        if (serverId) {
          const ep = this.episodes.get(serverId);
          if (ep) {
            for (const kind of [...ep.kinds.keys()]) {
              if (!COMPONENT_KINDS.has(kind)) continue;
              if (type === 'module:added' && !this.isConnected(serverId)) continue;
              this.removeKind(ep, kind, { superseded: false });
            }
          }
        }
        this.reconnectEpoch++;
        void this.flushPending();
        return;
      }
      default:
        return;
    }
  }

  private isConnected(serverId: string): boolean {
    return this.framework?.listMcplServers().some((s) => s.id === serverId && s.connected) ?? false;
  }

  private onOpsAlert(event: Record<string, unknown>): void {
    const kind = typeof event.kind === 'string' ? event.kind : '';
    if (!kind) return;
    const key = typeof event.agentName === 'string' ? event.agentName : '';
    const message = typeof event.message === 'string' ? event.message : '';
    const base = kind.endsWith('-clear') ? kind.slice(0, -'-clear'.length) : null;

    if (base !== null) {
      // A process refusal reports a call, not an outage with a recovery signal.
      if (isProcessRefusal(key, base)) return;
      const ep = this.episodes.get(key);
      if (!ep || !ep.kinds.has(base)) return;
      this.removeKind(ep, base, { superseded: supersedingClear(message) });
      return;
    }

    const component = COMPONENT_KINDS.has(kind);
    if (!component && !isProcessRefusal(key, kind) && this.config.agentName && key && key !== this.config.agentName) return;
    let tier = this.tierFor(kind);
    if ((component || isProcessRefusal(key, kind)) && tier === 'reply') tier = 'status';
    if (tier === 'silent') return;

    const data = (event.data ?? {}) as { until?: unknown };
    const until = typeof data.until === 'number' && Number.isFinite(data.until) ? data.until : undefined;

    const process = isProcessRefusal(key, kind);
    const id = process ? PROCESS_REFUSAL : key;
    const existing = this.episodes.get(id);
    if (existing) {
      const prior = existing.kinds.get(kind);
      const now = this.now();
      const at = process && prior && prior.at + this.quietMs <= now ? now : prior?.at ?? now;
      const seq = prior && !process ? prior.seq : existing.nextSeq++;
      existing.kinds.set(kind, { tier, until, at, seq });
      if (prior && !process) return;
      if (process) for (const heard of existing.statusHeard.values()) heard.delete(kind);
      this.scheduleStatus(existing);
      void this.replyToWaker();
      return;
    }
    const ep: Episode = {
      id, key, kinds: new Map([[kind, { tier, until, at: this.now(), seq: 0 }]]), since: this.now(),
      notified: new Map(), replyPosting: new Set(), pending: new Set(), statusHeard: new Map(), statusPosting: new Map(), statusOwedClear: new Map(), nextSeq: 1, markedForms: new Set(),
    };
    this.episodes.set(id, ep);
    this.scheduleStatus(ep);
    void this.replyToWaker();
  }

  private agentEpisode(): Episode | undefined {
    const ep = this.config.agentName ? this.episodes.get(this.config.agentName) : undefined;
    if (ep) return ep;
    if (this.config.agentName) return undefined;
    for (const e of this.episodes.values()) if (e.id !== PROCESS_REFUSAL && ![...e.kinds.keys()].some((k) => COMPONENT_KINDS.has(k))) return e;
    return undefined;
  }

  private removeKind(ep: Episode, kind: string, opts: { superseded: boolean }): void {
    const wasReply = episodeTier(ep) === 'reply';
    ep.kinds.delete(kind);
    const open = ep.kinds.size > 0;
    const stillReply = open && episodeTier(ep) === 'reply';
    if (!open) {
      this.cancelQuiet(ep);
      this.episodes.delete(ep.id);
      ep.pending.clear();
    }
    const subject = ep.key || this.config.agentName || 'the agent';
    const still = open ? primaryKind(ep).kind : undefined;
    const owedChannels = new Set<string>();
    for (const [ch, heard] of ep.statusHeard) if (heard.delete(kind)) owedChannels.add(ch);
    for (const [ch, owed] of ep.statusOwedClear) if (owed.delete(kind)) owedChannels.add(ch);
    if (!opts.superseded) {
      for (const ch of owedChannels) {
        void this.post(ch, statusClearText(subject, kind, still), ep, { track: false, owe: { key: ep.key, clearedKind: kind } });
      }
    }
    if (opts.superseded || !wasReply || stillReply) return;
    for (const ch of ep.notified.keys()) {
      if (ep.replyPosting.has(ch)) continue;
      void this.post(ch, replyClearText(subject), ep, { track: false, owe: { key: ep.key } });
    }
    ep.notified.clear();
  }

  private consumeProcessRefusal(ep: Episode): void {
    const kind = 'refusal-offpath';
    if (ep.id === PROCESS_REFUSAL && ep.kinds.has(kind) &&
        this.statusChannels.every((ch) => ep.statusHeard.get(ch)?.has(kind))) {
      this.removeKind(ep, kind, { superseded: true });
    }
  }

  private scheduleStatus(ep: Episode): void {
    this.consumeProcessRefusal(ep);
    if (this.statusChannels.length === 0) return;
    if (this.episodes.get(ep.id) !== ep) return;
    const now = this.now();
    this.deliverStatus(ep);
    let next: number | undefined;
    for (const [kind, k] of ep.kinds) {
      for (const ch of this.statusChannels) {
        const posting = ep.statusPosting.get(ch);
        if (ep.statusHeard.get(ch)?.has(kind) ||
            (ep.id === PROCESS_REFUSAL ? posting?.has(kind) : posting?.get(kind) === k.seq)) continue;
        const due = this.statusDue(ep, ch, k);
        // Failed sends wait for an event, rather than a timer retry loop.
        if (due <= now) continue;
        if (next === undefined || due < next) next = due;
      }
    }
    if (next === undefined) { this.cancelQuiet(ep); return; }
    if (ep.quietTimer !== undefined && ep.quietDue !== undefined && ep.quietDue <= next) return;
    this.cancelQuiet(ep);
    ep.quietDue = next;
    ep.quietTimer = this.timers.setTimeout(() => {
      ep.quietTimer = undefined;
      ep.quietDue = undefined;
      if (this.episodes.get(ep.id) !== ep) return;
      this.scheduleStatus(ep);
    }, Math.min(next - now, 2_147_483_647));
  }

  private statusDue(ep: Episode, channelId: string, k: ActiveKind): number {
    const last = ep.id === PROCESS_REFUSAL ? this.processLastSuccess.get(channelId) : undefined;
    return Math.max(k.at + this.quietMs, last === undefined ? -Infinity : last + this.renotifyMs);
  }

  private deliverStatus(ep: Episode): void {
    const now = this.now();
    for (const [kind, k] of ep.kinds) {
      if (k.at + this.quietMs > now) continue;
      for (const ch of this.statusChannels) void this.postStatus(ep, ch, kind);
    }
  }

  private cancelQuiet(ep: Episode): void {
    if (ep.quietTimer !== undefined) {
      this.timers.clearTimeout(ep.quietTimer);
      ep.quietTimer = undefined;
      ep.quietDue = undefined;
    }
  }

  private async replyIfDown(channelId: string): Promise<void> {
    const ep = this.agentEpisode();
    if (!ep || episodeTier(ep) !== 'reply') return;
    if (!this.mayReplyIn(channelId)) return;
    if (this.statusChannels.includes(channelId)) return;
    const last = ep.notified.get(channelId);
    const now = this.now();
    if (last !== undefined) {
      const until = primaryKind(ep).until;
      const announcedEndPassed = until !== undefined && until <= now;
      if (!announcedEndPassed || now - last < this.renotifyMs) return;
    }
    await this.postReply(ep, channelId);
  }

  private async replyToWaker(): Promise<void> {
    const ep = this.agentEpisode();
    const fw = this.failedWake;
    if (!ep || episodeTier(ep) !== 'reply' || !fw) return;
    if (this.now() - fw.at > this.wakerWindowMs) return;
    if (!this.mayReplyIn(fw.channelId) || this.statusChannels.includes(fw.channelId)) return;
    if (ep.notified.has(fw.channelId)) return;
    await this.postReply(ep, fw.channelId);
  }

  private async postStatus(ep: Episode, channelId: string, kind: string): Promise<void> {
    const k = ep.kinds.get(kind);
    if (!k || this.episodes.get(ep.id) !== ep) return;
    if (this.statusDue(ep, channelId, k) > this.now()) return;
    const process = ep.id === PROCESS_REFUSAL;
    const heard = getSet(ep.statusHeard, channelId);
    let posting = ep.statusPosting.get(channelId);
    if (!posting) { posting = new Map(); ep.statusPosting.set(channelId, posting); }
    if (heard.has(kind) || (process ? posting.has(kind) : posting.get(kind) === k.seq)) return;
    posting.set(kind, k.seq);
    const subject = ep.key || this.config.agentName || 'the agent';
    const epoch = this.reconnectEpoch;
    const r = await this.post(channelId, statusNoticeText(subject, { kind, ...(k.until !== undefined ? { until: k.until } : {}) }), ep, { track: true, kind });
    if (posting.get(kind) === k.seq) posting.delete(kind);
    if (process && r.ok) this.processLastSuccess.set(channelId, this.now());
    if (r.reflush) this.reflush(ep, channelId);
    const live = this.episodes.get(ep.id) === ep ? ep.kinds.get(kind) : undefined;
    if (process) {
      if (live && live.seq !== k.seq) { this.scheduleStatus(ep); return; }
      if (!r.ok) {
        // Retain even non-parked failures for the next real alert or reconnect;
        // do not start an automatic retry loop.
        if (live) {
          ep.pending.add(channelId);
          // A replacement may have flushed before this unknown result arrived.
          if (!r.reflush && this.reconnectEpoch !== epoch) this.reflush(ep, channelId);
        }
        return;
      }
      if (live) { heard.add(kind); this.consumeProcessRefusal(ep); }
      return;
    }
    if (!r.ok) return;
    if (live?.seq === k.seq) { heard.add(kind); return; }
    // Raised again meanwhile: the end of that owes this clear.
    if (live) { getSet(ep.statusOwedClear, channelId).add(kind); this.scheduleStatus(ep); return; }
    const still = this.episodes.get(ep.id) === ep && ep.kinds.size > 0 ? primaryKind(ep).kind : undefined;
    const line = { text: statusClearText(subject, kind, still), key: ep.key, clearedKind: kind };
    // The same, where the outage is on again as a new episode.
    if (this.absorbIfOvertaken(channelId, line)) return;
    void this.post(channelId, line.text, ep, { track: false, owe: { key: ep.key, clearedKind: kind } });
  }

  private async postReply(ep: Episode, channelId: string): Promise<void> {
    const subject = ep.key || this.config.agentName || 'the agent';
    const primary = primaryKind(ep);
    ep.notified.set(channelId, this.now());
    ep.replyPosting.add(channelId);
    const r = await this.post(channelId, replyNoticeText(subject, primary), ep, { track: true, kind: primary.kind });
    ep.replyPosting.delete(channelId);
    if (!r.ok) ep.notified.delete(channelId);
    if (r.reflush) this.reflush(ep, channelId);
    if (!r.ok) return;
    const live = this.agentEpisode();
    if (live === ep && episodeTier(ep) === 'reply') return;
    ep.notified.delete(channelId);
    if (live && episodeTier(live) === 'reply') {
      if (!live.notified.has(channelId)) live.notified.set(channelId, this.now());
      return;
    }
    void this.post(channelId, replyClearText(subject), ep, { track: false, owe: { key: ep.key } });
  }

  private reflush(ep: Episode, channelId: string): void {
    if (this.episodes.get(ep.id) === ep) ep.pending.add(channelId);
    void this.flushPending();
  }

  private flushPending(): Promise<void> {
    const run = this.flushChain.then(() => this.doFlushPending());
    this.flushChain = run.catch(() => undefined);
    return run;
  }

  private async doFlushPending(): Promise<void> {
    await this.flushOwed();
    for (const ep of [...this.episodes.values()]) {
      for (const channelId of [...ep.pending]) {
        if (this.episodes.get(ep.id) !== ep) break;
        ep.pending.delete(channelId);
        if (this.statusChannels.includes(channelId)) {
          const now = this.now();
          for (const [kind, k] of [...ep.kinds]) {
            if (k.at + this.quietMs > now) continue;
            // Per-channel guards serialize process sends. Sends here do not
            // block this loop, but reaching them can wait for earlier owed lines.
            if (ep.id === PROCESS_REFUSAL) void this.postStatus(ep, channelId, kind);
            else await this.postStatus(ep, channelId, kind);
          }
        } else {
          await this.replyIfDown(channelId);
        }
      }
    }
  }

  private async flushOwed(): Promise<void> {
    for (const channelId of [...this.owedLines.keys()]) {
      const lines = this.owedLines.get(channelId);
      if (!lines) continue;
      this.owedLines.delete(channelId);
      for (let i = 0; i < lines.length; i++) {
        const line = lines[i]!;
        if (this.absorbIfOvertaken(channelId, line)) continue;
        const r = await this.post(channelId, line.text, undefined, { track: false, owe: false });
        if (r.ok) continue;
        const meanwhile = this.owedLines.get(channelId) ?? [];
        this.owedLines.set(channelId, [...lines.slice(i), ...meanwhile].slice(-OWED_LINES_CAP));
        break;
      }
    }
  }

  private absorbIfOvertaken(channelId: string, line: OwedLine): boolean {
    const ep = this.episodes.get(line.key);
    if (!ep) return false;
    if (line.clearedKind === undefined) {
      if (episodeTier(ep) !== 'reply') return false;
      if (!ep.notified.has(channelId)) ep.notified.set(channelId, this.now());
      return true;
    }
    if (!ep.kinds.has(line.clearedKind)) return false;
    getSet(ep.statusOwedClear, channelId).add(line.clearedKind);
    return true;
  }

  private owe(channelId: string, line: OwedLine): void {
    const owed = this.owedLines.get(channelId) ?? [];
    this.owedLines.set(channelId, [...owed, line].slice(-OWED_LINES_CAP));
  }

  private async post(
    channelId: string,
    text: string,
    ep: Episode | undefined,
    opts: { track: boolean; kind?: string; owe?: { key: string; clearedKind?: string } | false },
  ): Promise<{ ok: boolean; reflush: boolean }> {
    this.postsOpen += 1;
    try {
      return await this.postOnce(channelId, text, ep, opts);
    } finally {
      this.postsOpen -= 1;
    }
  }

  private async postOnce(
    channelId: string,
    text: string,
    ep: Episode | undefined,
    opts: { track: boolean; kind?: string; owe?: { key: string; clearedKind?: string } | false },
  ): Promise<{ ok: boolean; reflush: boolean }> {
    const registry = this.framework?.channels as Registry | undefined;
    if (!registry?.publishForAgent) return { ok: false, reflush: false };
    const epoch = this.reconnectEpoch;
    let result: PublishResult;
    try {
      result = await registry.publishForAgent(channelId, text, this.config.agentName ?? 'host');
    } catch (err) {
      result = { success: false, error: err instanceof Error ? err.message : String(err) };
    }
    if (result.success) {
      ep?.pending.delete(channelId);
      if (ep && opts.track && opts.kind !== undefined && !COMPONENT_KINDS.has(opts.kind) && ep.id !== PROCESS_REFUSAL) {
        const form = this.markerForm(opts.kind);
        if (!ep.markedForms.has(form)) {
          ep.markedForms.add(form);
          this.writeMarker(ep, channelId, text, opts.kind, form);
        }
      }
      return { ok: true, reflush: false };
    }
    const absent = result.reason !== undefined && PARKED_REFUSALS.has(result.reason);
    if (!absent) {
      console.error(`[notices] post to ${channelId} failed: ${result.error ?? 'unknown error'}`);
      return { ok: false, reflush: false };
    }
    const reflush = this.reconnectEpoch !== epoch;
    if (opts.track) {
      if (ep && this.episodes.get(ep.id) === ep) ep.pending.add(channelId);
      return { ok: false, reflush };
    }
    if (reflush) return this.post(channelId, text, ep, opts);
    if (opts.owe) this.owe(channelId, { text, ...opts.owe });
    return { ok: false, reflush: false };
  }

  private markerForm(kind: string): MarkerForm {
    return this.tierFor(kind) === 'reply' || OWN_TURN_KINDS.has(kind) ? 'unanswered' : 'status';
  }

  /** The marker is written through this module's context for the agent
   *  (`forAgent`), so it is stamped for that agent alone and enters its
   *  window as any row for it does (agent-framework #291): at once while no
   *  turn of it is alive, and otherwise at a point of its turn that can carry
   *  it, never between rounds a request didn't carry. A row stored straight
   *  into the agent's context manager would be stamped for no one and shown
   *  only at the agent's next presentation point, to every resident. */
  private writeMarker(ep: Episode, channelId: string, text: string, kind: string, form: MarkerForm): void {
    if (!this.config.agentName) return;
    const marker = form === 'unanswered'
      ? `[host-notice] While you could not respond (${kind}), the host posted this in ${channelId}: "${text}"`
      : `[host-notice] The host posted this status notice in ${channelId} about ${kind}, for whoever runs ` +
        `it; nothing in it needs you to act: "${text}"`;
    try {
      // An agent that isn't registered, as during a session switch, gets none.
      if (!this.ctx || !this.framework?.getAgent(this.config.agentName)) return;
      this.ctx.addMessage(
        'user',
        [{
          type: 'text',
          text: marker,
        }],
        { system: true, kind: 'host-notice', alertKind: kind, channelId } as unknown as Record<string, unknown>,
        { forAgent: this.config.agentName },
      );
    } catch (err) {
      console.error('[notices] could not record the host-notice marker:', err instanceof Error ? err.message : err);
    }
  }

  private warnUnknownServers(ids: string[] | undefined): void {
    if (!ids || this.warnedServers) return;
    this.warnedServers = true;
    const known = new Set(ids);
    const literal = [...this.statusChannels, ...(this.config.replyIn ?? []), ...(this.config.replyNot ?? [])]
      .filter((p) => !p.includes('*') && p.includes(':'));
    const missing = [...new Set(literal.map((id) => id.slice(0, id.indexOf(':'))))].filter((s) => !known.has(s));
    if (missing.length > 0) {
      console.warn(`[notices] channel ids name MCPL servers not in this recipe: ${missing.join(', ')} — notices there will never be delivered`);
    }
  }
}
