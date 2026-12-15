/**
 * When a headless host started by src/sleeper.ts may stop until something
 * wakes it, and what the two tell each other. A stop here is the stop a
 * self-restart makes, with the start left until later, so it needs what a
 * restart needs (nothing in flight) and also that nothing would be missed:
 * every wake that is due is on disk, and every server that can push is one the
 * sleeper holds a link to.
 */
import { execFileSync } from 'node:child_process';
import type { AgentFramework } from '@animalabs/agent-framework';
import type { RecipeSleep } from './recipe-schema.js';

export const SLEEPER_ENV = 'CONNECTOME_SLEEPER';

export type Door = { path: string } | { host: string; port: number };

export interface SleepPlan {
  /** Servers whose links the sleeper keeps: what one sends wakes the host. */
  wakeBy: string[];
  /** When the next heartbeat or reminder is due (ms), if one is. */
  wakeAt: number | null;
  /** Where the sleeper answers in the host's place. */
  doors: Door[];
}

export type FromHost = { type: 'ready' } | { type: 'sleep'; plan: SleepPlan } | { type: 'awake' };

/** A host woken for something that started no turn sleeps again after this long, or after `afterMinutes` if that's less. */
const NO_TURN_MS = 60_000;
/** A wake nearer than this is waited for. */
const SHORTEST_SLEEP_MS = 5 * 60_000;
const LOOK_MS = 5_000;
/** What the sleeper's held links are given to show work that came just before they were taken. */
const SETTLE_MS = 500;
/** agent-framework lists at most this many of an agent's wakes: at that many, a later one may be missing. */
const WAKES_LISTED = 8;

const relayUrl = process.env[SLEEPER_ENV];
delete process.env[SLEEPER_ENV];
export const underSleeper = relayUrl !== undefined;

/** The server's config with its link run through the sleeper, where the recipe names it in `sleep.wakeBy`.
 *  A url with userinfo is dialed as it is: the client, not the sleeper, makes a header of it. */
export function throughSleeper<T extends { id: string; url?: string }>(server: T, sleep: RecipeSleep | undefined, relay = relayUrl): T {
  return relay && /^wss?:\/\/[^/@]+(\/|$)/.test(server.url ?? '') && sleep?.wakeBy?.includes(server.id)
    ? { ...server, relay: `${relay}${encodeURIComponent(server.id)}/` } : server;
}

type Watched = Pick<AgentFramework, 'listMcplServers' | 'healthSnapshot'>;

/** Why the host can't sleep now, or when its next wake is due. */
export function sleepUntil(framework: Watched, wakeBy: readonly string[], now = Date.now()): { wakeAt: number | null } | { awake: string } {
  for (const server of framework.listMcplServers()) {
    if (server.retrying) return { awake: `${server.id} is being dialed` };
    if (wakeBy.includes(server.id) || !server.connected) continue;
    if (server.effectiveGrant.some((path) => /^(pushEvents|channels)\b/.test(path))) {
      return { awake: `${server.id} can send events, and sleep.wakeBy doesn't name it` };
    }
  }
  const agents = framework.healthSnapshot().agents as Array<{
    name: string; providerAdmission: { auxiliaryInFlight: number }; upcomingWakes?: Array<{ at?: number; kind?: string }>;
  }>;
  let wakeAt: number | null = null;
  for (const { name, providerAdmission, upcomingWakes } of agents) {
    if (providerAdmission.auxiliaryInFlight > 0) return { awake: `${name}'s memory is being written` };
    if (!upcomingWakes || upcomingWakes.length >= WAKES_LISTED) return { awake: `${name}'s wakes can't all be read` };
    for (const { at, kind } of upcomingWakes) {
      if (at === undefined || (kind !== 'heartbeat' && kind !== 'reminder')) return { awake: `${name} has a ${kind} wake that is only in memory` };
      wakeAt = Math.min(at, wakeAt ?? at);
    }
  }
  return wakeAt !== null && wakeAt - now < SHORTEST_SLEEP_MS ? { awake: 'its next wake is near' } : { wakeAt };
}

/** The processes that this host's children run: a tool server's jobs, and the server itself behind a wrapper such as npx. */
function grandchildren(): Set<number> {
  const below = new Map<number, number[]>();
  for (const line of execFileSync('ps', ['-axo', 'pid=,ppid='], { encoding: 'utf8' }).trim().split('\n')) {
    const [pid, parent] = line.trim().split(/\s+/).map(Number) as [number, number];
    below.set(parent, [...below.get(parent) ?? [], pid]);
  }
  const found = new Set<number>();
  const add = (parent: number): void => { for (const pid of below.get(parent) ?? []) { found.add(pid); add(pid); } };
  for (const child of below.get(process.pid) ?? []) add(child);
  return found;
}

export interface SleepWatch {
  /** A turn started. */
  turn(): void;
}

/** Tell the sleeper that the host is up, and stop the host once it may sleep. */
export function watchForSleep(sleep: RecipeSleep, host: {
  framework(): Watched;
  /** Nothing is in flight and nobody is connected. */
  quiet(): boolean;
  doors(): Door[];
  stop(): void;
  stopping(): boolean;
  log(line: string): void;
}): SleepWatch {
  const wakeBy = sleep.wakeBy ?? [];
  const afterMs = sleep.afterMinutes * 60_000;
  let atStart = grandchildren();
  let quietSince = Date.now();
  let turned = false;
  let said = '';
  let asked = false;
  const say = (line: string): void => {
    if (line !== said) host.log(`[sleep] ${line}`);
    said = line;
  };
  const tell = (message: FromHost): void => { process.send!(message); };

  const look = (): void => {
    if (asked || host.stopping()) return;
    if (!turned) atStart = grandchildren();
    if (!host.quiet()) { quietSince = Date.now(); return; }
    if (Date.now() - quietSince < (turned ? afterMs : Math.min(afterMs, NO_TURN_MS))) return;
    const next = sleepUntil(host.framework(), wakeBy);
    if ('awake' in next) return say(`staying awake: ${next.awake}`);
    // A job that a tool left running would end with its server.
    const started = [...grandchildren()].filter((pid) => !atStart.has(pid));
    if (started.length > 0) return say(`staying awake: a tool's process is running (pid ${started.join(', ')})`);
    asked = true;
    tell({ type: 'sleep', plan: { wakeBy, wakeAt: next.wakeAt, doors: host.doors() } });
  };
  process.on('message', (answer: { missing: string[] }) => {
    if (answer.missing.length > 0) {
      asked = false;
      return say(`staying awake: no link through the sleeper to ${answer.missing.join(', ')}`);
    }
    const heldAt = Date.now();
    setTimeout(() => {
      if (host.stopping()) return;
      if (host.quiet() && quietSince < heldAt) return host.stop();
      asked = false;
      tell({ type: 'awake' });
    }, SETTLE_MS);
  });
  // The sleeper is gone, and with it whatever would start this host again.
  process.on('disconnect', () => host.stop());
  setInterval(() => {
    try { look(); } catch (error) { say(`staying awake: ${error instanceof Error ? error.message : String(error)}`); }
  }, Math.min(afterMs, LOOK_MS));
  tell({ type: 'ready' });
  return { turn: () => { turned = true; quietSince = Date.now(); } };
}
