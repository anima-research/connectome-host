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
 * The protocol is three URLs and an optional JSON body, POSTed:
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
 * "Cannot work" is the host's open `ops:alert` kinds, limited to those in
 * `failOn`, and `stalled`: work has been waiting with no trace of any kind
 * for `stallMs`. A wedged event loop needs no detecting: the timer stops with
 * it, and the watcher hears silence.
 */
import type { AgentFramework, TraceEvent } from '@animalabs/agent-framework';
import { followProcessing, type ProcessingFollow } from './idle-stop.js';
import { CLOSES_ON_SUCCESS, DEFAULT_TIERS } from './modules/notices-module.js';

export interface BeaconConfig {
  /** Where to POST; `/fail`, `/start` and `/stop` are appended to it. */
  url: string;
  /** Sent as `Authorization: Bearer`. Without one the URL itself is the secret. */
  token?: string;
  /** How often to report, in ms. Default 60000; 10000 at least. */
  everyMs?: number;
  /** Tells this host apart from another that reports for the same agent. */
  instance?: string;
  /** Alert kinds that mean "cannot work". Default: the kinds outage notices reply to. */
  failOn?: string[];
  /** Report `stalled` once work has waited this long with no trace at all. Default 1800000; 0 turns it off. */
  stallMs?: number;
}

export const DEFAULT_EVERY_MS = 60_000;
export const MIN_EVERY_MS = 10_000;
export const DEFAULT_STALL_MS = 30 * 60_000;
const SEND_TIMEOUT_MS = 10_000;
/** A clean stop waits this long for its report, no longer: the watcher works without it. */
const STOP_TIMEOUT_MS = 2_000;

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
}

type TraceSource = Pick<AgentFramework, 'onTrace'> & Partial<Pick<AgentFramework, 'getQueueDepth'>>;

export class Beacon {
  private readonly everyMs: number;
  private readonly stallMs: number;
  private readonly failOn: ReadonlySet<string>;
  private readonly fetch: typeof fetch;
  private readonly now: () => number;
  private readonly log: (line: string) => void;
  private readonly every: (ms: number, run: () => void) => () => void;
  /** open alerts, as `kind\0agent` */
  private readonly open = new Set<string>();
  private unsubscribe: (() => void) | null = null;
  private processing: ProcessingFollow | null = null;
  private lastTraceAt: number;
  private stopTimer: (() => void) | null = null;
  private started = false;
  private stopped = false;
  private unreachable = false;
  private inFlight: Promise<void> = Promise.resolve();

  constructor(private readonly config: BeaconConfig, private readonly version: string | null, deps: BeaconDeps = {}) {
    this.everyMs = Math.max(config.everyMs ?? DEFAULT_EVERY_MS, MIN_EVERY_MS);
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
    this.lastTraceAt = this.now();
  }

  /**
   * Follow `framework`'s traces for open alerts and for work that has stopped
   * moving. Called again after a session switch, with the new framework: what
   * was open on the old one is dropped, since nothing would ever close it.
   */
  setFramework(framework: TraceSource): void {
    this.unsubscribe?.();
    this.processing?.stop();
    this.open.clear();
    this.lastTraceAt = this.now();
    this.processing = followProcessing(framework);
    this.unsubscribe = framework.onTrace((event: TraceEvent) => this.onTrace(event as unknown as Record<string, unknown>), { replay: true });
  }

  /** Say "started", then report on the timer. A second call does nothing. */
  start(): void {
    if (this.started || this.stopped) return;
    this.started = true;
    this.send('start');
    this.stopTimer = this.every(this.everyMs, () => this.send(this.state()));
  }

  /** Say "stopping" and end the reports. Waits for that one report, briefly. */
  async stop(): Promise<void> {
    if (!this.started || this.stopped) return;
    this.stopped = true;
    this.stopTimer?.();
    this.stopTimer = null;
    this.unsubscribe?.();
    this.unsubscribe = null;
    this.processing?.stop();
    this.processing = null;
    this.send('stop', STOP_TIMEOUT_MS);
    await this.inFlight;
  }

  /** The kinds that make this host unable to work now, `stalled` among them. */
  failing(): string[] {
    const kinds = new Set<string>();
    for (const key of this.open) {
      const kind = key.slice(0, key.indexOf('\0'));
      if (this.failOn.has(kind)) kinds.add(kind);
    }
    if (this.stallMs > 0 && this.processing?.blocker() === 'processing' && this.now() - this.lastTraceAt >= this.stallMs) kinds.add('stalled');
    return [...kinds].sort();
  }

  state(): 'ok' | 'fail' {
    return this.failing().length > 0 ? 'fail' : 'ok';
  }

  private onTrace(event: Record<string, unknown>): void {
    this.lastTraceAt = this.now();
    const agent = typeof event.agentName === 'string' ? event.agentName : '';
    if (event.type === 'ops:alert') {
      const kind = typeof event.kind === 'string' ? event.kind : '';
      if (!kind) return;
      if (kind.endsWith('-clear')) this.open.delete(`${kind.slice(0, -'-clear'.length)}\0${agent}`);
      else this.open.add(`${kind}\0${agent}`);
    } else if (event.type === 'inference:completed' || event.type === 'inference:turn_ended') {
      // agent-framework sends no clear for these: a turn that ran is their end
      for (const kind of CLOSES_ON_SUCCESS) this.open.delete(`${kind}\0${agent}`);
    }
  }

  /** One report. Never throws and is never awaited by the timer: a watcher that is down costs the host nothing. */
  private send(state: BeatState, timeoutMs = SEND_TIMEOUT_MS): void {
    const failing = state === 'fail' ? this.failing() : [];
    const body = JSON.stringify({
      everyMs: this.everyMs,
      ...(this.config.instance ? { instance: this.config.instance } : {}),
      ...(this.version ? { version: this.version } : {}),
      alerts: failing,
    });
    const url = state === 'ok' ? this.config.url : `${this.config.url.replace(/\/+$/, '')}/${state}`;
    const sent = (async () => {
      try {
        const res = await this.fetch(url, {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            ...(this.config.token ? { authorization: `Bearer ${this.config.token}` } : {}),
          },
          body,
          signal: AbortSignal.timeout(timeoutMs),
        });
        await res.arrayBuffer().catch(() => undefined);
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        if (this.unreachable) this.log('[beacon] the watcher answers again');
        this.unreachable = false;
      } catch (error) {
        // Said once per run of failures: the watcher's silence about us is its job, not this log's.
        if (!this.unreachable) {
          this.log(`[beacon] the watcher at ${origin(this.config.url)} did not take a report (${error instanceof Error ? error.message : String(error)}); ` +
            'it will count this host as silent if that goes on. Reports continue.');
        }
        this.unreachable = true;
      }
    })();
    this.inFlight = sent;
  }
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
export function beaconFor(config: BeaconConfig | undefined, version: string | null): Beacon | undefined {
  if (!config) return undefined;
  current ??= new Beacon(config, version);
  return current;
}

/** Report a clean stop, if a beacon runs. For the host's shutdown paths. */
export async function stopBeacon(): Promise<void> {
  const beacon = current;
  current = null;
  try { await beacon?.stop(); } catch { /* a stop that cannot be reported is still a stop */ }
}
