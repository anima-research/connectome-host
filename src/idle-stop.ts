// https://github.com/anima-research/connectome-host/issues/827
import type { AgentFramework, ContextMaintenanceSnapshot, HostModeStatus, TraceEvent } from '@animalabs/agent-framework';
import { createServer, type Socket } from 'node:net';
import { join } from 'node:path';
import { listenPrivately } from './private-socket.js';

export const IDLE_STOP_ENV = 'CONNECTOME_IDLE_STOP';
export const IDLE_STOP_SOCKET_NAME = 'idle-stop.sock';
export const IDLE_STOP_SCRATCH_PREFIX = '.i-';
export const IDLE_STOP_VERSION = 1;
export const IDLE_STOP_OP = 'stop-if-idle';
export const IDLE_STOP_MAX_LINE_BYTES = 4096;
export const IDLE_STOP_READ_LIMIT_MS = 5_000;
export const IDLE_STOP_FLUSH_LIMIT_MS = 2_000;
export const IDLE_STOP_QUIET_MS = 500;
export const IDLE_STOP_SAMPLE_GAP_MS = 300;

const REQUEST_ID = /^[A-Za-z0-9_-]{1,64}$/;

export function idleStopOptedIn(env: NodeJS.ProcessEnv = process.env): boolean {
  return env[IDLE_STOP_ENV] === '1';
}

export function idleStopSocketOf(dataDir: string): string {
  return join(dataDir, IDLE_STOP_SOCKET_NAME);
}

export type IdleStopBusy =
  | 'not-yet-quiet' | 'turn' | 'text' | 'queue' | 'gated' | 'parked' | 'script' | 'subagent' | 'switch' | 'operator'
  | 'credential' | 'command' | 'quarantine-release' | 'restart-armed' | 'update' | 'quiesced' | 'deferred-writes'
  | 'pending-requests' | 'stream' | 'provider' | 'retry' | 'budget-hold' | 'gate' | 'context-maintenance' | 'processing'
  | 'notices' | 'tts-relay' | 'web-ui' | 'extension' | 'processing-unseen';

export type IdleStopRefusal =
  | 'malformed' | 'version' | 'op' | 'stopping' | 'exit-when-idle' | 'fleet' | 'extensions'
  | 'conversations' | 'notices-home-failed' | 'no-resident' | 'unreadable';

export type IdleStopFailure = 'framework-stop' | 'store-open' | 'store-held-lost';

export interface IdleStopRequest {
  v: typeof IDLE_STOP_VERSION;
  id: string;
  op: typeof IDLE_STOP_OP;
}

export interface IdleStopIdentity {
  pid: number;
  boot: string;
  session: string | null;
}

export type IdleStopNotNow =
  | { result: 'busy'; reason: IdleStopBusy }
  | { result: 'refused'; reason: IdleStopRefusal };

export type IdleStopOutcome =
  | ({ result: 'closed' } & IdleStopIdentity)
  | ({ result: 'failed'; reason: IdleStopFailure } & IdleStopIdentity);

export type IdleStopAnswer = IdleStopNotNow | IdleStopOutcome;

export type IdleStopReply = IdleStopAnswer & { v: typeof IDLE_STOP_VERSION; id: string | null };

export type IdleStopDecision = IdleStopNotNow | 'claimed';

export type UnreadableRequest = { refused: IdleStopRefusal; id: string | null };

export function readIdleStopRequest(line: string): IdleStopRequest | UnreadableRequest {
  let parsed: unknown;
  try {
    parsed = JSON.parse(line);
  } catch {
    return { refused: 'malformed', id: null };
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return { refused: 'malformed', id: null };
  const asked = parsed as Record<string, unknown>;
  const id = typeof asked.id === 'string' && REQUEST_ID.test(asked.id) ? asked.id : null;
  if (id === null) return { refused: 'malformed', id: null };
  const keys = Object.keys(asked).sort().join(',');
  if (keys !== 'id,op,v') return { refused: 'malformed', id };
  if (asked.v !== IDLE_STOP_VERSION) return { refused: 'version', id };
  if (asked.op !== IDLE_STOP_OP) return { refused: 'op', id };
  return { v: IDLE_STOP_VERSION, id, op: IDLE_STOP_OP };
}

export function idleStopReplyLine(id: string | null, answer: IdleStopAnswer): string {
  const reply: IdleStopReply = { v: IDLE_STOP_VERSION, id, ...answer };
  return `${JSON.stringify(reply)}\n`;
}

export interface IdleStopServer {
  listening(): boolean;
  finish(outcome: IdleStopOutcome): Promise<void>;
  close(): void;
}

export interface IdleStopTimings {
  readLimitMs?: number;
  flushLimitMs?: number;
}

export function serveIdleStopRequests(
  socketPath: string, decide: () => IdleStopDecision, log: (line: string) => void, timings: IdleStopTimings = {},
): IdleStopServer {
  const readLimitMs = timings.readLimitMs ?? IDLE_STOP_READ_LIMIT_MS;
  const flushLimitMs = timings.flushLimitMs ?? IDLE_STOP_FLUSH_LIMIT_MS;
  const sockets = new Set<Socket>();
  let claimant: { socket: Socket; id: string } | null = null;

  const answerAndEnd = (socket: Socket, id: string | null, answer: IdleStopAnswer): Promise<'gone' | 'not-gone'> =>
    new Promise((done) => {
      if (socket.destroyed || socket.writableEnded) {
        done('gone');
        return;
      }
      const limit = setTimeout(() => {
        log(`idle-stop socket: the ${answer.result} answer wasn't taken within ${flushLimitMs / 1000} s; closed`);
        done('not-gone');
        socket.destroy();
      }, flushLimitMs);
      socket.end(idleStopReplyLine(id, answer), (error?: Error | null) => {
        clearTimeout(limit);
        done(error ? 'gone' : 'not-gone');
      });
    });

  const server = createServer((socket) => {
    sockets.add(socket);
    socket.on('close', () => sockets.delete(socket));
    socket.on('error', (error) => log(`idle-stop socket error: ${String(error)}`));
    const unread = setTimeout(() => {
      log(`idle-stop socket: no request line within ${readLimitMs / 1000} s; closed`);
      socket.destroy();
    }, readLimitMs);
    socket.on('close', () => clearTimeout(unread));
    let buffer = Buffer.alloc(0);
    const onData = (chunk: Buffer): void => {
      buffer = Buffer.concat([buffer, chunk]);
      const newline = buffer.indexOf(0x0a);
      if (newline < 0) {
        if (buffer.length > IDLE_STOP_MAX_LINE_BYTES) {
          socket.off('data', onData);
          clearTimeout(unread);
          log(`idle-stop socket: a request over ${IDLE_STOP_MAX_LINE_BYTES} bytes refused`);
          void answerAndEnd(socket, null, { result: 'refused', reason: 'malformed' });
        }
        return;
      }
      socket.off('data', onData);
      clearTimeout(unread);
      if (newline > IDLE_STOP_MAX_LINE_BYTES) {
        log(`idle-stop socket: a request over ${IDLE_STOP_MAX_LINE_BYTES} bytes refused`);
        void answerAndEnd(socket, null, { result: 'refused', reason: 'malformed' });
        return;
      }
      const request = readIdleStopRequest(buffer.subarray(0, newline).toString('utf8'));
      if ('refused' in request) {
        log(`idle-stop socket: request refused (${request.refused})`);
        void answerAndEnd(socket, request.id, { result: 'refused', reason: request.refused });
        return;
      }
      let decision: IdleStopDecision;
      try {
        decision = decide();
      } catch (error) {
        log(`idle-stop socket: the decision failed, so nothing was stopped: ${String(error)}`);
        decision = { result: 'refused', reason: 'unreadable' };
      }
      if (decision === 'claimed') {
        claimant = { socket, id: request.id };
        return;
      }
      log(`stop-if-idle ${request.id}: ${decision.result} (${decision.reason})`);
      void answerAndEnd(socket, request.id, decision);
    };
    socket.on('data', onData);
  });

  const stopListening = listenPrivately(server, socketPath,
    { socket: 'idle-stop socket', client: 'connectome stop-if-idle', scratchPrefix: IDLE_STOP_SCRATCH_PREFIX }, log);

  return {
    listening: () => server.listening,
    finish: async (outcome) => {
      const to = claimant;
      if (to === null) return;
      claimant = null;
      if (await answerAndEnd(to.socket, to.id, outcome) === 'gone') {
        log(`stop-if-idle ${to.id}: ${outcome.result}, but its client had gone`);
      }
    },
    close: () => {
      for (const socket of sockets) socket.destroy();
      stopListening();
    },
  };
}

export interface IdleStopFramework {
  getHostModeStatus(): HostModeStatus;
  getQueueDepth(): number;
  healthSnapshot(): Record<string, unknown>;
  getContextMaintenanceSnapshot(): ContextMaintenanceSnapshot;
  readonly eventGate?: unknown;
}

const WAKES_THAT_DONT_BLOCK = new Set<unknown>(['heartbeat', 'reminder', 'sleep-end']);
const wakeBlocks = (wake: unknown): boolean => !WAKES_THAT_DONT_BLOCK.has(record(wake, 'an upcoming wake').kind);

class UnreadableState extends Error {}

function count(value: unknown, what: string): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) throw new UnreadableState(`${what} isn't a count`);
  return value;
}

function text(value: unknown, what: string): string {
  if (typeof value !== 'string') throw new UnreadableState(`${what} isn't text`);
  return value;
}

function list(value: unknown, what: string): unknown[] {
  if (!Array.isArray(value)) throw new UnreadableState(`${what} isn't a list`);
  return value;
}

function record(value: unknown, what: string): Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) throw new UnreadableState(`${what} isn't an object`);
  return value as Record<string, unknown>;
}

export function frameworkIdleStopBlocker(framework: IdleStopFramework): IdleStopBusy | null {
  const host = record(framework.getHostModeStatus(), 'host mode status');
  if (host.quiesced !== false) return 'quiesced';
  if (host.drained !== true || count(host.activeTurns, 'activeTurns') > 0 || list(host.activeTurnAgents, 'activeTurnAgents').length > 0 ||
    (host.unabandonable !== undefined && list(host.unabandonable, 'unabandonable').length > 0)) return 'turn';
  if (count(host.parkedAdmissions, 'parkedAdmissions') > 0) return 'parked';
  if (count(host.gatedRequests, 'gatedRequests') > 0) return 'gated';
  if (count(host.backgroundScripts, 'backgroundScripts') > 0) return 'script';
  if (count(host.deferredWrites, 'deferredWrites') > 0) return 'deferred-writes';
  if (count(framework.getQueueDepth(), 'queue depth') > 0) return 'queue';

  const health = record(framework.healthSnapshot(), 'health snapshot');
  if (count(health.pendingRequests, 'pendingRequests') > 0) return 'pending-requests';
  if (list(health.activeStreams, 'activeStreams').length > 0) return 'stream';
  const eventGate = health.gate === null ? null : record(framework.eventGate, 'the event gate');
  if (eventGate !== null) {
    const gate = record(health.gate, 'gate');
    if (list(gate.inferring, 'gate.inferring').length > 0 || count(gate.bufferedEvents, 'gate.bufferedEvents') > 0 ||
      count(gate.judgeHeldEvents, 'gate.judgeHeldEvents') > 0) return 'gate';
    if (typeof eventGate.policiesInForce !== 'function') throw new UnreadableState('the gate\'s rules can\'t be read');
    for (const each of list(eventGate.policiesInForce(), 'the gate\'s rules')) {
      const behavior = record(each, 'a gate rule').behavior;
      if (typeof behavior === 'object' && behavior !== null && 'judge' in behavior) return 'gate';
    }
  }
  const agents = list(health.agents, 'health agents').map((each) => record(each, 'health agent'));
  for (const agent of agents) {
    if (agent.turnAlive !== false) return 'turn';
    if (agent.retrying !== null) return 'retry';
    if (agent.budgetHold !== null) return 'budget-hold';
    const admission = record(agent.providerAdmission, 'providerAdmission');
    if (admission.primaryActive !== false || admission.primaryPending !== false ||
      count(admission.auxiliaryInFlight, 'auxiliaryInFlight') > 0 || count(admission.auxiliaryDeferred, 'auxiliaryDeferred') > 0 ||
      count(admission.heldRequests, 'heldRequests') > 0) return 'provider';
    if (agent.upcomingWakes !== undefined && list(agent.upcomingWakes, 'upcomingWakes').some(wakeBlocks)) return 'gate';
  }
  if (eventGate !== null) {
    if (typeof eventGate.upcomingWakes !== 'function') throw new UnreadableState('the gate\'s wakes can\'t be read');
    if (list(eventGate.upcomingWakes(agents.map((agent) => text(agent.name, 'an agent\'s name'))), 'the gate\'s wakes').some(wakeBlocks)) return 'gate';
  }

  const maintenance = record(framework.getContextMaintenanceSnapshot(), 'context maintenance snapshot');
  if (maintenance.current !== null) return 'context-maintenance';
  for (const each of list(maintenance.agents, 'maintenance agents')) {
    if (record(each, 'maintenance agent').ready !== true) return 'context-maintenance';
  }
  return null;
}

export type ProcessingTraceSource = Pick<AgentFramework, 'onTrace'> & Partial<Pick<AgentFramework, 'getQueueDepth'>>;

export interface ProcessingFollow {
  blocker(): 'processing' | 'processing-unseen' | null;
  stop(): void;
}

export function followProcessing(framework: ProcessingTraceSource): ProcessingFollow {
  const open = new Set<object>();
  const seenLive = new WeakSet<object>();
  let unseen = false;
  let queuedAtAttach: number | undefined;
  try {
    queuedAtAttach = framework.getQueueDepth?.();
  } catch {
    queuedAtAttach = undefined;
  }
  let replaying = true;
  const listener = (trace: TraceEvent): void => {
    const { type, processEvent } = trace as { type?: unknown; processEvent?: unknown };
    if (type === 'dendrite:early-traces-dropped') {
      if (replaying && queuedAtAttach !== 0) unseen = true;
      return;
    }
    if (typeof processEvent !== 'object' || processEvent === null) return;
    if (type === 'process:received') {
      if (!replaying) seenLive.add(processEvent);
      if ((processEvent as { type?: unknown }).type !== 'tool-result') open.add(processEvent);
    } else if (type === 'process:completed') {
      if (open.has(processEvent) && (processEvent as { type?: unknown }).type !== 'external-message') {
        for (const earlier of open) {
          open.delete(earlier);
          if (earlier === processEvent) break;
        }
      }
      open.delete(processEvent);
      if (seenLive.has(processEvent) && (processEvent as { type?: unknown }).type !== 'external-message') unseen = false;
    }
  };
  let off: (() => void) | null = null;
  try {
    off = framework.onTrace(listener, { replay: true });
  } finally {
    replaying = false;
  }
  return {
    blocker: () => (open.size > 0 ? 'processing' : unseen ? 'processing-unseen' : null),
    stop: () => {
      off?.();
      off = null;
    },
  };
}
