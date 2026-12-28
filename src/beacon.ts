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
 * `stalled`: an agent is mid-turn (inferring, streaming or waiting on a tool)
 * and the framework has traced nothing at all for `stallMs`. `no-session`:
 * a session switch stopped the old session and no new one has started. A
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
  /** Report `stalled` once an agent has been mid-turn this long with no trace at all. Default 1800000; 0 turns it off. */
  stallMs?: number;
}

export const DEFAULT_EVERY_MS = 60_000;
export const MIN_EVERY_MS = 10_000;
/** A watcher has to wait a few intervals before it calls a host silent; past a day that is no watch at all. */
export const MAX_EVERY_MS = 24 * 3_600_000;
export const DEFAULT_STALL_MS = 30 * 60_000;
const SEND_TIMEOUT_MS = 10_000;
/** A clean stop waits this long for its report, no longer: the watcher works without it. */
const STOP_TIMEOUT_MS = 2_000;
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
  getAllAgents?: () => Array<{ state: { status: string } }>;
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
  private unsubscribe: (() => void) | null = null;
  private processing: ProcessingFollow | null = null;
  private lastTraceAt: number;
  private stopTimer: (() => void) | null = null;
  private started = false;
  private stopped = false;
  private unreachable = false;
  private refused = false;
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
    this.lastTraceAt = this.now();
  }

  /**
   * Follow `framework`'s traces for open alerts and for a turn that has
   * stopped moving. Called again after a session switch, with the new
   * framework. What the old one's traces had opened is dropped, since nothing
   * would ever close it; the credential's condition is the process's and is
   * asked for at each report, so it carries over.
   */
  setFramework(framework: TraceSource): void {
    this.letGo();
    this.framework = framework;
    this.detachedAt = null;
    this.lastTraceAt = this.now();
    this.processing = followProcessing(framework);
    this.unsubscribe = framework.onTrace((event: TraceEvent) => this.onTrace(event as unknown as Record<string, unknown>), { replay: true });
  }

  /**
   * The session this followed is stopping or failed to start, and there is
   * no other yet. Reports go on; `NO_SESSION_GRACE_MS` later they say
   * `no-session`, until `setFramework` gives a new one.
   */
  detach(): void {
    if (this.framework === null) return;
    this.letGo();
    this.detachedAt = this.now();
  }

  private letGo(): void {
    this.unsubscribe?.();
    this.unsubscribe = null;
    this.processing?.stop();
    this.processing = null;
    this.framework = null;
    this.open.clear();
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
   * Say "stopping" and end the reports. An earlier report still on its way
   * is given a moment to land and then given up, so that it cannot arrive
   * after the stop and undo it; then the stop is sent and waited for, briefly.
   */
  async stop(): Promise<void> {
    if (!this.started || this.stopped) return;
    this.stopped = true;
    this.stopTimer?.();
    this.stopTimer = null;
    const framework = this.framework;
    this.letGo();
    if (this.inFlight.size > 0) {
      let limit: ReturnType<typeof setTimeout> | undefined;
      await Promise.race([
        Promise.allSettled([...this.inFlight.keys()]),
        new Promise<void>((done) => { limit = setTimeout(done, STOP_TIMEOUT_MS); }),
      ]);
      clearTimeout(limit);
      for (const giveUp of this.inFlight.values()) giveUp.abort();
    }
    await this.send('stop', STOP_TIMEOUT_MS, framework);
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
    if (this.stallMs > 0 && this.midTurn() && this.now() - this.lastTraceAt >= this.stallMs) kinds.add('stalled');
    if (this.detachedAt !== null && this.now() - this.detachedAt >= NO_SESSION_GRACE_MS) kinds.add('no-session');
    return [...kinds].sort();
  }

  /**
   * Whether a turn is under way. The agents' own state says so for the whole
   * turn. Process events do not: the framework closes one when it has
   * dispatched it, before the inference or the tool it started has run. They
   * cover the time before an agent has taken the event up.
   */
  private midTurn(): boolean {
    if (this.processing?.blocker() === 'processing') return true;
    try {
      return this.framework?.getAllAgents?.().some((agent) => agent.state.status !== 'idle') ?? false;
    } catch {
      return false;
    }
  }

  state(): 'ok' | 'fail' {
    return this.failing().length > 0 ? 'fail' : 'ok';
  }

  private onTrace(event: Record<string, unknown>): void {
    this.lastTraceAt = this.now();
    const agent = typeof event.agentName === 'string' ? event.agentName : '';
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
      const id = typeof event.serverId === 'string' ? event.serverId : typeof event.moduleName === 'string' ? event.moduleName : '';
      if (id) for (const kind of COMPONENT_KINDS) this.open.delete(`${kind}\0${id}`);
    }
  }

  /**
   * One report. Never throws, and the timer never waits for it: a watcher
   * that is down costs the host nothing.
   */
  private send(state: BeatState, timeoutMs = SEND_TIMEOUT_MS, framework: TraceSource | null = this.framework): Promise<void> {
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
        if (res.status >= 400 && res.status < 500) {
          this.refusedWith(res.status, framework);
          return;
        }
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        if (this.unreachable || this.refused) this.log('[beacon] the watcher takes reports again');
        if (this.refused) this.alert(framework, `${REFUSED_KIND}-clear`, 'the watcher takes this host\'s liveness reports again');
        this.unreachable = false;
        this.refused = false;
      } catch (error) {
        if (giveUp.signal.aborted) return;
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
   * and as an alert of its own.
   */
  private refusedWith(status: number, framework: TraceSource | null): void {
    if (this.refused) return;
    this.refused = true;
    const why = status === 401 || status === 403 ? 'it does not accept the token (or, with none, the URL)'
      : status === 404 ? 'it has nothing at that URL'
      : status === 409 ? 'it will not enrol this instance'
      : 'it finds the report wrong';
    const message = `the liveness watcher at ${origin(this.config.url)} refuses this host's reports with HTTP ${status}: ${why}. ` +
      'A watcher that has never taken a report from a host may not know it exists, so it may tell nobody if this host goes down. ' +
      'Check modules.beacon; reports continue.';
    this.log(`[beacon] ${message}`);
    this.alert(framework, REFUSED_KIND, message, { status });
  }

  private alert(framework: TraceSource | null, kind: string, message: string, data?: Record<string, unknown>): void {
    try {
      framework?.notifyOpsAlert?.(kind, this.agentName ?? 'host', message, data);
    } catch { /* the log line stands */ }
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

/**
 * The beacon for a recipe's `modules.beacon`, made once per process and
 * pointed at each new framework. Undefined when the recipe has none.
 */
export function beaconFor(config: BeaconConfig | undefined, version: string | null, deps: BeaconDeps = {}): Beacon | undefined {
  if (!config) return undefined;
  current ??= new Beacon(config, version, deps);
  return current;
}

/** The session the beacon followed is going away or failed to come up. Does nothing without a beacon. */
export function detachBeacon(): void {
  current?.detach();
}

/** Report a clean stop, if a beacon runs. For the host's shutdown paths. */
export async function stopBeacon(): Promise<void> {
  const beacon = current;
  current = null;
  try { await beacon?.stop(); } catch { /* a stop that cannot be reported is still a stop */ }
}
