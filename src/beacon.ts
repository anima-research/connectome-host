/**
 * Liveness beacon: on a timer, tell a watcher outside this machine that the
 * host is alive and whether it can work.
 *
 * Outage notices (modules.notices) tell people through the agent's own
 * channels, which covers a host that is up and knows what is wrong. A host
 * that is dead, cut off or wedged can say nothing, and an agent left to its
 * own work has nobody waiting on an answer who would notice. So the report
 * goes the other way: this sends "alive" out, and the watcher notices when it
 * stops.
 *
 * The protocol is four URLs and a JSON body, POSTed:
 *
 *   <url>          working
 *   <url>/fail     up, but cannot work: an alert that stops it is open
 *   <url>/start    once, when the host starts
 *   <url>/stop     at a clean shutdown
 *
 * An inference gateway that watches its agents takes these (with the agent's
 * gateway token as a bearer), and so does any dead-man's-switch service with
 * ping URLs of that shape (which ignores the body, and `/stop`).
 *
 * What is sent is metadata: the kinds of the open alerts, the host's version,
 * the interval. Nothing the agent said or was told, and no alert's message.
 *
 * "Cannot work" is three things. The open `ops:alert` kinds of this host's
 * agent, its components and its credential, limited to those in `failOn`.
 * `stalled`: an agent holds a turn and none of its own inference traces (or,
 * while it waits on a tool, anyone's) has shown it moving for `stallMs`. `no-session`: a session switch stopped the old
 * session and no new one has started. A
 * wedged event loop needs no detecting: the timer stops with it, and the
 * watcher hears silence.
 */
import type { AgentFramework, TraceEvent } from '@animalabs/agent-framework';
import { followProcessing, type ProcessingFollow } from './idle-stop.js';
import { CLOSES_ON_SUCCESS, COMPONENT_KINDS, DEFAULT_TIERS } from './modules/notices-module.js';

export interface BeaconConfig {
  /** Where to POST; `/fail`, `/start` and `/stop` are appended to it. */
  url: string;
  /** Sent as `Authorization: Bearer`. Without one the URL itself is the secret. */
  token?: string;
  /** How often to report, in ms. Default 60000; 10000 at least, a day at most. */
  everyMs?: number;
  /** Tells this host apart from another that reports for the same agent. */
  instance?: string;
  /** Alert kinds that mean "cannot work". Default: the kinds outage notices reply to. */
  failOn?: string[];
  /** Report `stalled` once an agent has held a turn this long with nothing to show the turn moving. Default 2700000; 0 turns it off. */
  stallMs?: number;
}

export const DEFAULT_EVERY_MS = 60_000;
export const MIN_EVERY_MS = 10_000;
/** A watcher has to wait a few intervals before it calls a host silent; past a day that is no watch at all. */
export const MAX_EVERY_MS = 24 * 3_600_000;
/** Above the least the framework allows a provider call that says nothing (about 31 minutes; more with a large maxTokens). */
export const DEFAULT_STALL_MS = 45 * 60_000;
/** Under the shortest interval, so a watcher that hangs costs no report its turn. */
const SEND_TIMEOUT_MS = 8_000;
/** A clean stop spends this long on its report, no longer: the watcher works without it. */
const STOP_TIMEOUT_MS = 2_000;
/** Of which a report still on its way gets this much to land first. */
const STOP_WAIT_IN_FLIGHT_MS = 1_000;
/** Traces that say a request was put off, not that a turn moved. */
const NOT_PROGRESS: ReadonlySet<string> = new Set(['inference:request_stale', 'inference:request_dropped', 'tool:result_dropped']);
/** A session switch has this long between its two sessions before the host reports `no-session`. */
export const NO_SESSION_GRACE_MS = 60_000;
/** The host's own alert for a watcher that refuses its reports. */
export const REFUSED_KIND = 'beacon-refused';

/** The kinds outage notices answer people about: the host cannot answer while one is open. */
export const DEFAULT_FAIL_ON: readonly string[] = Object.freeze(
  Object.entries(DEFAULT_TIERS).filter(([, tier]) => tier === 'reply').map(([kind]) => kind));

export type BeatState = 'ok' | 'fail' | 'start' | 'stop';

export interface BeaconDeps {
  fetch?: typeof fetch;
  now?: () => number;
  log?: (line: string) => void;
  /** Starts the repeating report; returns what stops it. */
  every?: (ms: number, run: () => void) => () => void;
  /** The host's agent. Another agent's alerts (a subagent's, say) are not this host's condition. */
  agentName?: string;
  /**
   * The process's credential condition when it is not ok (`auth-expired`,
   * `quota-spent`, ...). Asked at each report, since the credential outlives
   * a session and its monitor speaks only when its state changes.
   */
  credential?: () => string | null;
}

type TraceSource = Pick<AgentFramework, 'onTrace'> & Partial<Pick<AgentFramework, 'getQueueDepth'>> & {
  getAllAgents?: () => Array<{ name?: string; model?: string; state: { status: string } }>;
  healthSnapshot?: () => Record<string, unknown>;
  notifyOpsAlert?: (kind: string, agentName: string, message: string, data?: Record<string, unknown>) => void;
};

export class Beacon {
  private readonly everyMs: number;
  private readonly stallMs: number;
  private readonly failOn: ReadonlySet<string>;
  private readonly fetch: typeof fetch;
  private readonly now: () => number;
  private readonly log: (line: string) => void;
  private readonly every: (ms: number, run: () => void) => () => void;
  private readonly agentName: string | undefined;
  private readonly credential: () => string | null;
  private readonly urls: Record<BeatState, string>;
  /** open alerts, as `kind\0subject` (the agent, or a component's id) */
  private readonly open = new Set<string>();
  private framework: TraceSource | null = null;
  /** When the framework was let go, while there is none. */
  private detachedAt: number | null = null;
  /** What was failing when the session was let go, reported until the next one has started. */
  private carried: string[] = [];
  private unsubscribe: (() => void) | null = null;
  private processing: ProcessingFollow | null = null;
  /** When this framework was taken up: no clock below starts earlier. */
  private sinceAt: number;
  /** Per agent, when its own inference traces last showed its turn moving. */
  private readonly moved = new Map<string, number>();
  /** Per agent, when it was last seen holding no turn: time before that is not its turn's. */
  private readonly free = new Map<string, number>();
  /** When any agent's turn last moved, or any tool did. */
  private anyMovedAt = 0;
  /** When an event arrived with none outstanding before it, while one still is. */
  private pendingAt: number | null = null;
  private outstanding = false;
  /** Events seen arriving: only the completion of one of these moves the pending clock. */
  private received = new WeakSet<object>();
  private stopTimer: (() => void) | null = null;
  private started = false;
  private stopped = false;
  private unreachable = false;
  /** The status the watcher refuses reports with, while it does. */
  private refused: number | null = null;
  /** Whether the framework followed now has been told. */
  private refusalRaised = false;
  /** A refusal some framework was told of ended with none followed: the next one is told, for what carries it across sessions. */
  private clearOwed = false;
  /** Whether any framework was told of the refusal now lasting. */
  private everRaised = false;
  /** Reports sent and not yet answered, each with what gives it up. */
  private readonly inFlight = new Map<Promise<void>, AbortController>();

  constructor(private readonly config: BeaconConfig, private readonly version: string | null, deps: BeaconDeps = {}) {
    this.everyMs = Math.min(Math.max(config.everyMs ?? DEFAULT_EVERY_MS, MIN_EVERY_MS), MAX_EVERY_MS);
    this.stallMs = config.stallMs ?? DEFAULT_STALL_MS;
    this.failOn = new Set(config.failOn ?? DEFAULT_FAIL_ON);
    this.fetch = deps.fetch ?? fetch;
    this.now = deps.now ?? Date.now;
    this.log = deps.log ?? ((line) => console.error(line));
    this.every = deps.every ?? ((ms, run) => {
      const timer = setInterval(run, ms);
      (timer as { unref?: () => void }).unref?.();
      return () => clearInterval(timer);
    });
    this.agentName = deps.agentName;
    this.credential = deps.credential ?? (() => null);
    this.urls = reportUrls(config.url);
    this.sinceAt = this.now();
  }

  /**
   * Follow `framework`'s traces for open alerts and for a turn that has
   * stopped moving. Called again after a session switch, with the new
   * framework, and followed by `sessionStarted` once that session runs.
   * What the old one's traces had opened is dropped then, since nothing would
   * ever close it; the credential's condition is the process's and is asked
   * for at each report, so it carries over.
   */
  setFramework(framework: TraceSource): void {
    this.letGo();
    this.framework = framework;
    this.sinceAt = this.now();
    this.processing = followProcessing(framework);
    this.unsubscribe = framework.onTrace((event: TraceEvent) => this.onTrace(event as unknown as Record<string, unknown>), { replay: true });
    // A framework has only its own traces: one that came after the watcher began to refuse is told now.
    this.refusalRaised = false;
    if (this.refused !== null) this.raiseRefusal();
    else if (this.clearOwed) this.clearOwed = !this.alert(`${REFUSED_KIND}-clear`, 'the watcher takes this host\'s liveness reports again');
  }

  /** The session `setFramework` gave is running: the gap a switch opened is over. */
  sessionStarted(): void {
    if (this.framework === null) return;
    this.detachedAt = null;
    this.carried = [];
  }

  /**
   * The session this followed is stopping or failed to start, and there is
   * no other yet. Reports go on and say what they last said, so that a host
   * that was failing is not announced as recovered by its switch;
   * `NO_SESSION_GRACE_MS` after the first such call they also say
   * `no-session`, until a new session has started.
   */
  detach(): void {
    if (this.framework === null) return;
    if (this.detachedAt === null) {
      this.carried = this.failing();
      this.detachedAt = this.now();
    }
    this.letGo();
  }

  private letGo(): void {
    this.unsubscribe?.();
    this.unsubscribe = null;
    this.processing?.stop();
    this.processing = null;
    this.framework = null;
    this.open.clear();
    this.moved.clear();
    this.free.clear();
    this.anyMovedAt = 0;
    this.pendingAt = null;
    this.outstanding = false;
    this.received = new WeakSet<object>();
  }

  /** Say "started", then report on the timer. A second call does nothing. */
  start(): void {
    if (this.started || this.stopped) return;
    this.started = true;
    void this.send('start');
    // One report at a time: a slow one is not overtaken by the next, so they arrive in the order they were made.
    this.stopTimer = this.every(this.everyMs, () => { if (this.inFlight.size === 0) void this.send(this.state()); });
  }

  /**
   * Say "stopping" and end the reports, within `STOP_TIMEOUT_MS` in all. An
   * earlier report still on its way is given a moment to land and then given
   * up, so that it is not sent after the stop; then the stop is sent.
   */
  async stop(): Promise<void> {
    if (!this.started || this.stopped) return;
    this.stopped = true;
    this.stopTimer?.();
    this.stopTimer = null;
    this.letGo();
    const began = Date.now();
    if (this.inFlight.size > 0) {
      let limit: ReturnType<typeof setTimeout> | undefined;
      await Promise.race([
        Promise.allSettled([...this.inFlight.keys()]),
        new Promise<void>((done) => { limit = setTimeout(done, STOP_WAIT_IN_FLIGHT_MS); }),
      ]);
      clearTimeout(limit);
      for (const giveUp of this.inFlight.values()) giveUp.abort();
    }
    await this.send('stop', Math.max(STOP_TIMEOUT_MS - (Date.now() - began), 1));
  }

  /** The kinds that make this host unable to work now, `stalled` among them. */
  failing(): string[] {
    const kinds = new Set<string>();
    for (const key of this.open) {
      const kind = key.slice(0, key.indexOf('\0'));
      if (this.failOn.has(kind)) kinds.add(kind);
    }
    let credential: string | null = null;
    try { credential = this.credential(); } catch { /* a monitor that cannot say is not a failure of the host */ }
    if (credential !== null && this.failOn.has(credential)) kinds.add(credential);
    if (this.stallMs > 0 && this.stalled()) kinds.add('stalled');
    if (this.detachedAt !== null) {
      for (const kind of this.carried) kinds.add(kind);
      if (this.now() - this.detachedAt >= NO_SESSION_GRACE_MS) kinds.add('no-session');
    }
    return [...kinds].sort();
  }

  /**
   * Whether work is under way and has stopped moving for `stallMs`.
   *
   * Each agent that holds a turn has its own clock, moved by its own
   * inference traces: another agent's turn, a subagent's, says nothing of a
   * turn that hangs. The one exception is an agent waiting on a tool, which
   * may be waiting on exactly that other agent, and tool traces mostly do not
   * name theirs: while it waits, a tool trace or another agent's inference
   * trace moves its clock. (So on a host with several busy agents a tool that
   * never returns can go unseen; the docs say so.) Time an agent spent
   * holding no turn is not counted.
   *
   * An event that arrived and is not dispatched yet has no agent: its clock
   * starts when it arrived with nothing outstanding before it, and moves
   * only when an event completes.
   */
  private stalled(): boolean {
    const now = this.now();
    const holders = this.sampleHolders(now);
    for (const holder of holders) {
      const at = Math.max(this.sinceAt, this.free.get(holder.name) ?? 0, this.moved.get(holder.name) ?? 0, holder.onTool ? this.anyMovedAt : 0);
      if (now - at >= this.stallMs) return true;
    }
    if (this.processing?.blocker() === 'processing') {
      return now - Math.max(this.sinceAt, this.pendingAt ?? 0) >= this.stallMs;
    }
    this.outstanding = false;
    this.pendingAt = null;
    return false;
  }

  /**
   * The agents that hold a turn now; each that holds none is noted as free
   * at `now`. An agent's state says it holds one while it infers, streams or
   * waits on a tool. It reads `idle` while the turn is put together and while
   * what it said is delivered, where the framework's health snapshot still
   * shows the turn alive. A turn kept on purpose is not held in this sense: a
   * retry's wait, a budget hold, or a provider hold or stated wait that keeps
   * the agent's own call from starting (see `heldAlive`). Process events do
   * not say: the framework closes one at
   * dispatch, before the inference or the tool it started has run.
   */
  private sampleHolders(now: number): Array<{ name: string; onTool: boolean }> {
    const framework = this.framework;
    if (!framework) return [];
    const holders: Array<{ name: string; onTool: boolean }> = [];
    try {
      const agents = framework.getAllAgents?.() ?? [];
      const health = new Map<string, Record<string, unknown>>();
      const listed = framework.healthSnapshot?.().agents;
      if (Array.isArray(listed)) {
        for (const each of listed) {
          const name = (each as { name?: unknown } | null)?.name;
          if (typeof name === 'string') health.set(name, each as Record<string, unknown>);
        }
      }
      const names = new Set<string>();
      agents.forEach((agent, index) => {
        const name = typeof agent.name === 'string' ? agent.name : `#${index}`;
        names.add(name);
        const status = agent.state.status;
        const holds = status !== 'idle' || heldAlive(health.get(name), agent.model);
        // `ready` has its tool results already: only `waiting_for_tools` can be a wait on someone else.
        if (holds) holders.push({ name, onTool: status === 'waiting_for_tools' });
        else this.free.set(name, now);
      });
      // An agent that is gone (a subagent that ended) leaves no clock behind.
      for (const name of this.moved.keys()) if (!names.has(name)) this.moved.delete(name);
      for (const name of this.free.keys()) if (!names.has(name)) this.free.delete(name);
    } catch {
      return [];
    }
    return holders;
  }

  state(): 'ok' | 'fail' {
    return this.failing().length > 0 ? 'fail' : 'ok';
  }

  private onTrace(event: Record<string, unknown>): void {
    const type = typeof event.type === 'string' ? event.type : '';
    // Only a turn's own traces show it moving. Anything else (a message that arrived for a
    // stuck agent, the framework putting its request off again, a server's chatter) would keep
    // a hung turn from ever reading as stalled. New work marks the start when no turn was held.
    const agent = typeof event.agentName === 'string' ? event.agentName : '';
    if ((type.startsWith('inference:') || type.startsWith('tool:')) && !NOT_PROGRESS.has(type)) {
      const now = this.now();
      // A retry's wait is its own agent's affair: it says nothing of a tool another agent waits on.
      if (type !== 'inference:waiting') this.anyMovedAt = now;
      if (agent && type.startsWith('inference:')) this.moved.set(agent, now);
    } else if (type === 'process:received') {
      // New work: whoever holds no turn now starts from here, and so does the event if none was outstanding.
      const now = this.now();
      this.sampleHolders(now);
      if (typeof event.processEvent === 'object' && event.processEvent !== null) this.received.add(event.processEvent);
      const was = this.outstanding;
      this.outstanding = this.processing?.blocker() === 'processing';
      if (this.outstanding && !was) this.pendingAt = now;
    } else if (type === 'process:completed') {
      // One queued event done: what is still outstanding starts from here. The framework also
      // completes events it never queued (deliveries it coalesces), which say nothing of the queue.
      const queued = typeof event.processEvent === 'object' && event.processEvent !== null && this.received.delete(event.processEvent);
      this.outstanding = this.processing?.blocker() === 'processing';
      if (!this.outstanding) this.pendingAt = null;
      else if (queued) this.pendingAt = this.now();
    }
    if (event.type === 'ops:alert') {
      const kind = typeof event.kind === 'string' ? event.kind : '';
      if (!kind || kind === REFUSED_KIND || kind === `${REFUSED_KIND}-clear`) return;
      if (kind.endsWith('-clear')) {
        this.open.delete(`${kind.slice(0, -'-clear'.length)}\0${agent}`);
        return;
      }
      // Another agent's alert is its own: a subagent that failed and is gone would never close it.
      if (!COMPONENT_KINDS.has(kind) && this.agentName && agent && agent !== this.agentName) return;
      this.open.add(`${kind}\0${agent}`);
    } else if (event.type === 'inference:completed' || event.type === 'inference:turn_ended') {
      // agent-framework sends no clear for these: a turn that ran is their end
      for (const kind of CLOSES_ON_SUCCESS) this.open.delete(`${kind}\0${agent}`);
    } else if (event.type === 'mcpl:server-reconnected' || event.type === 'module:added') {
      // nor for a component that came back
      // a server's module is named `mcpl:<id>`; its alert is open under the id
      const id = type === 'mcpl:server-reconnected' ? (typeof event.serverId === 'string' ? event.serverId : '')
        : typeof event.moduleName === 'string' && event.moduleName.startsWith('mcpl:') ? event.moduleName.slice('mcpl:'.length) : '';
      if (id) for (const kind of COMPONENT_KINDS) this.open.delete(`${kind}\0${id}`);
    }
  }

  /**
   * One report. Never throws, and the timer never waits for it: a watcher
   * that is down costs the host nothing.
   */
  private send(state: BeatState, timeoutMs = SEND_TIMEOUT_MS): Promise<void> {
    const failing = state === 'fail' ? this.failing() : [];
    const body = JSON.stringify({
      everyMs: this.everyMs,
      ...(this.config.instance ? { instance: this.config.instance } : {}),
      ...(this.version ? { version: this.version } : {}),
      alerts: failing,
    });
    const giveUp = new AbortController();
    const sent: Promise<void> = (async () => {
      try {
        const res = await this.fetch(this.urls[state], {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            ...(this.config.token ? { authorization: `Bearer ${this.config.token}` } : {}),
          },
          body,
          signal: AbortSignal.any([AbortSignal.timeout(timeoutMs), giveUp.signal]),
        });
        await res.arrayBuffer().catch(() => undefined);
        // 408 and 429 say "later", as a 5xx does; any other 4xx says "no".
        if (res.status >= 400 && res.status < 500 && res.status !== 408 && res.status !== 429) {
          this.refusedWith(res.status);
          return;
        }
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        if (this.unreachable || this.refused !== null) this.log('[beacon] the watcher takes reports again');
        if (this.refused !== null && (this.refusalRaised || this.everRaised)) {
          this.clearOwed = !this.alert(`${REFUSED_KIND}-clear`, 'the watcher takes this host\'s liveness reports again');
        }
        this.everRaised = false;
        this.unreachable = false;
        this.refused = null;
        this.refusalRaised = false;
      } catch (error) {
        if (giveUp.signal.aborted) return;
        if (state === 'stop') {
          this.log(`[beacon] the watcher at ${origin(this.config.url)} did not take the report of this stop (${this.sayable(error)}); the host stops all the same.`);
          return;
        }
        // Said once per run of failures: the watcher's silence about us is its job, not this log's.
        if (!this.unreachable) {
          this.log(`[beacon] the watcher at ${origin(this.config.url)} did not take a report (${this.sayable(error)}); ` +
            'it will count this host as silent if that goes on. Reports continue.');
        }
        this.unreachable = true;
      }
    })().finally(() => { this.inFlight.delete(sent); });
    this.inFlight.set(sent, giveUp);
    return sent;
  }

  /**
   * The watcher answered and said no. Unlike a watcher that is down, this
   * one may never have enrolled the host, so nobody would be told of its
   * silence: the host says so itself, once per run of refusals, in its log
   * and as an alert of its own on each framework it follows meanwhile.
   */
  private refusedWith(status: number): void {
    if (this.refused !== null) return;
    this.refused = status;
    this.log(`[beacon] ${this.refusalText(status)}`);
    this.raiseRefusal();
  }

  private refusalText(status: number): string {
    const why = status === 401 || status === 403 ? 'it does not accept the token (or, with none, the URL)'
      : status === 404 ? 'it has nothing at that URL'
      : status === 409 ? 'it will not enrol this instance'
      : 'it finds the report wrong';
    return `the liveness watcher at ${origin(this.config.url)} refuses this host's reports with HTTP ${status}: ${why}. ` +
      'A watcher that has never taken a report from a host may not know it exists, so it may tell nobody if this host goes down. ' +
      'Check modules.beacon; reports continue.';
  }

  private raiseRefusal(): void {
    if (this.refused === null || this.refusalRaised) return;
    this.refusalRaised = this.alert(REFUSED_KIND, this.refusalText(this.refused), { status: this.refused });
    this.everRaised ||= this.refusalRaised;
  }

  /** Raise an alert on the framework followed now. False when there is none to raise it on. */
  private alert(kind: string, message: string, data?: Record<string, unknown>): boolean {
    const notify = this.framework?.notifyOpsAlert;
    if (typeof notify !== 'function') return false;
    try {
      notify.call(this.framework, kind, this.agentName ?? 'host', message, data);
      return true;
    } catch {
      return false; // the log line stands
    }
  }

  /** An error's text for the log, without the token a fetch may quote back from a header it rejects. */
  private sayable(error: unknown): string {
    let text = error instanceof Error ? error.message : String(error);
    const token = this.config.token ?? '';
    // The whole token, then each run of it between control characters: a quoted header value can be either.
    for (const part of [token, ...token.split(/[\u0000-\u001f\u007f]+/)]) {
      if (part.length >= 4) text = text.split(part).join('<token>');
    }
    return text.replace(/[\u0000-\u001f\u007f]+/g, ' ');
  }
}

/**
 * Whether a health snapshot's agent holds a live turn that nothing is holding
 * back on purpose. A provider hold or stated wait excuses the turn only while
 * the agent's own call is not under way (`primaryActive` false): a hold also
 * takes in a wake that arrives for a busy agent, and a summarizer's failed
 * call can leave a wait on the agent's own model, neither of which holds a
 * turn that is already running.
 */
function heldAlive(health: Record<string, unknown> | undefined, model: string | undefined): boolean {
  if (!health || health.turnAlive !== true) return false;
  if (health.retrying != null || health.budgetHold != null) return false;
  const admission = (health.providerAdmission ?? {}) as { primaryActive?: unknown; heldRequests?: unknown; providerWaits?: unknown };
  if (admission.primaryActive !== false) return true;
  if (typeof admission.heldRequests === 'number' && admission.heldRequests > 0) return false;
  const waits = Array.isArray(admission.providerWaits) ? admission.providerWaits as Array<{ model?: unknown } | null> : [];
  return !waits.some((wait) => wait?.model === '*' || (model !== undefined && wait?.model === model));
}

/**
 * The four addresses of a base URL: the state goes on the end of its path,
 * whatever follows the path (a query) stays where it was, and a slash at the
 * path's end is not part of it.
 */
export function reportUrls(base: string): Record<BeatState, string> {
  const at = (suffix: string): string => {
    const url = new URL(base);
    const path = url.pathname.replace(/\/+$/, '');
    url.pathname = suffix ? `${path}/${suffix}` : path || '/';
    return url.href;
  };
  return { ok: at(''), fail: at('fail'), start: at('start'), stop: at('stop') };
}

/** The URL without its path: a ping URL's path can be its secret. */
function origin(url: string): string {
  try { return new URL(url).origin; } catch { return 'its URL'; }
}

/** The process's beacon: one, whatever session is open. */
let current: Beacon | null = null;
/** Set once the process has reported its stop: a session made after that gets no beacon. */
let stopReported = false;

/**
 * The beacon for a recipe's `modules.beacon`, made once per process and
 * pointed at each new framework. Undefined when the recipe has none.
 */
export function beaconFor(config: BeaconConfig | undefined, version: string | null, deps: BeaconDeps = {}): Beacon | undefined {
  if (!config || stopReported) return undefined;
  current ??= new Beacon(config, version, deps);
  return current;
}

/** The session the beacon followed is going away or failed to come up. Does nothing without a beacon. */
export function detachBeacon(): void {
  current?.detach();
}

/** The session the beacon was pointed at is running. Does nothing without a beacon. */
export function beaconSessionStarted(): void {
  current?.sessionStarted();
}

/** For tests: a process that has not stopped. */
export function __resetBeaconForTests(): void {
  current = null;
  stopReported = false;
}

/** Report a clean stop, if a beacon runs. For the host's shutdown paths. */
export async function stopBeacon(): Promise<void> {
  const beacon = current;
  current = null;
  stopReported = true;
  try { await beacon?.stop(); } catch { /* a stop that cannot be reported is still a stop */ }
}
