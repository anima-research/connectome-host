/** Private, bounded delivery state for NoticesModule. No checkpoint dependence,
 * no event bus, no timers polling health, no replay/retry worker. */
import { constants } from 'node:fs';
import { mkdir, lstat, open, rename } from 'node:fs/promises';
import { join } from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { homeBindingKey, validateNoticeHome, type NoticeHomeConfig } from '../notice-home-config.js';
import { SHUTDOWN_BUDGET_EXHAUSTED, ZulipHomeDelivery,
  type HomeBackend, type HomeOutcome } from './notice-home-zulip.js';

export const DEFAULT_HOME_SEND_TIMEOUT_MS = 5000;

const MAX_RECORDS = 128;
const MAX_ACTIVE = 64;
const MAX_QUEUED = 64;
const MAX_FILE_BYTES = 2 * 1024 * 1024;
const ATTESTATION = {
  verification: 'operator-attested/unverified',
  selfEchoReadiness: 'operator-attested-preflight/not-runtime-verified',
} as const;

// No producer-defined labels enter the journal or attachment; a refusal
// category enters only the message text, and only when bounded. Unknown kinds
// still get distinct incident keys and can be cleared by the original kind.
export const ALERT_KINDS = [
  'hard-down', 'quota-spent', 'auth-expired', 'auth-rejected', 'account-refused', 'auth-login-required',
  'provider-hold', 'context-refusal', 'mcpl-down', 'quota-unreadable', 'auth-expiring',
  'credential-unsaved', 'refusal-offpath', 'context-maintenance-failed', 'compression-quarantine',
  'instructions-unavailable', 'instructions-truncated', 'beacon-refused', 'refusal', 'context-reinit-failed', 'deferred-import',
  'discord-awareness-unresolved', 'presentation-legacy', 'provider-wait', 'recovery-sync',
  'store-held-long', 'store-held-lost', 'stream-cancel-failed', 'thinking-binding-loss',
  'unknown-alert-kind',
] as const;
type AlertKind = typeof ALERT_KINDS[number];
// AF 0.35.1 emits completed before reporting refusal and without a stop reason.
// It signals a successful turn, which closes these kinds (AF emits no source
// clear for them), but not that a main refusal has ended. No turn closes
// `refusal-offpath`: a turn says nothing about a background call, and AF emits
// completed for a refused turn too.
const COMPLETED_CLOSES = ['hard-down', 'context-maintenance-failed'] as const;
const TURN_END_CLOSES = [...COMPLETED_CLOSES, 'context-refusal', 'refusal'] as const;
const HOME_TRACES = ['ops:alert', 'inference:completed', 'inference:turn_ended', 'mcpl:server-reconnected', 'module:added',
  'dendrite:agent-ended'] as const;
/** AF uses `framework` for framework-wide alerts, but agents can use that name
 * too. Keep these alerts keyed apart from every string subject. */
const FRAMEWORK_SUBJECT = Object.freeze(['framework-pass'] as const); // Keep the existing pass-scope key.
/** The shared adapter cannot tell which agent made an off-path call, so its
 * alert names `host` (offPathRefusalAlert). That process-wide refusal is keyed
 * apart from every string subject: neither turns nor agent ends match it, even
 * for an agent named `host`, and repeats count on one incident. */
const HOST_SUBJECT = Object.freeze(['host-offpath'] as const);
type Subject = string | null | typeof FRAMEWORK_SUBJECT | typeof HOST_SUBJECT;
const oneOf = <T extends string>(values: readonly T[], value: unknown): value is T => values.some(v => v === value);
const digest = (s: string) => createHash('sha256').update(s).digest('hex');
const incidentKey = (kind: string | null, subject: Subject) => digest(JSON.stringify([kind, subject]));
const subjectKey = (subject: Subject) => digest(JSON.stringify(subject));
/** The producer's fixed supersession message (credential monitor). A
 * superseding clear marks the incident; the successor's alert ends it, not a recovery. */
export const supersedingClear = (message: unknown): boolean => typeof message === 'string' && /^superseded by /.test(message);
const successorKind = (message: unknown): string | null =>
  supersedingClear(message) ? (message as string).slice('superseded by '.length).trim() || null : null;
const time = (n: number) => Number.isFinite(n) && Math.abs(n) <= 8.64e15;
export function noticeHomeDirectory(dataDir: string, logicalAgent: string): string {
  return join(dataDir, 'notice-home', digest(logicalAgent));
}

export interface HomeRuntime {
  directory: string;
  instanceId: string;
  /** Internal test seam, not recipe/operator policy. */
  sendTimeoutMs?: number;
}

interface SourceRef { type: 'startup' | typeof HOME_TRACES[number]; timestamp: number | null }
/** Delivery-only lines for a refusal alert. Neither enters the journal record or the attachment. */
interface RefusalNotice { heading: string | null; categoryLine: string }

function refusalNotice(kind: AlertKind, data: Record<string, unknown> | null): RefusalNotice | undefined {
  if (kind !== 'refusal' && kind !== 'refusal-offpath') return;
  const category = data?.category;
  // The token is shown in a code span so Zulip cannot autolink it or read it as
  // a mention or markup; the character check also keeps backticks out.
  // Older AF releases (0.36.0 and earlier) substitute 'unknown' for a
  // main-turn refusal with no category before they alert, so for kind
  // 'refusal' that value cannot be told apart from a supplied 'unknown'. The
  // off-path alert passes an absence through.
  const categoryLine = category == null || category === '' ? 'No provider category supplied.'
    : typeof category === 'string' && category.length <= 64 && !/[^A-Za-z0-9._-]/.test(category)
      ? `Provider category: \`${category}\`` + (kind === 'refusal' && category === 'unknown'
        ? ' (older Agent Framework releases also send this when none was supplied)' : '')
      : 'Provider category was invalid or too long.';
  // Only an explicit caller marker in the off-path alert can name the summarizer.
  const heading = kind !== 'refusal-offpath' ? null
    : data?.caller === 'summarizer' ? 'Summarizer refused.' : 'Background model request refused.';
  return { heading, categoryLine };
}
/** Known subjects can appear verbatim, including MCP server IDs from the
 * runtime overlay (see subjectLabel). */
interface TrackedIncident { id: string; kind: AlertKind; subject: string }
interface Tracking { activeIncidents: TrackedIncident[]; forgottenActive: number }
interface ActiveIncident {
  key: string; id: string; kind: AlertKind; subject: string;
  /** Digest of the raw subject, so an ended agent's incidents can be found. */
  subjectKey: string;
  /** Successor's incident key from a superseding clear; that successor's alert closes this incident. */
  supersededBy?: string;
}
interface HomeRecord {
  id: string;
  eventKey: string;
  lastEventKey: string;
  phase: 'incident' | 'recovery-observed' | 'superseded' | 'subject-ended' | 'status';
  incidentId: string | null;
  incidentKey: string | null;
  subject: string | null; // Null only for status records.
  instanceId: string;
  kind: AlertKind | 'startup-observation' | 'status-change';
  tracking?: Tracking; // Only status records.
  forgotten?: true; // Only the last incident record of a capacity-forgotten identity.
  source: SourceRef;
  lastSource: SourceRef;
  observedAt: number;
  lastSeen: number;
  count: number;
  outcome: HomeOutcome;
}
interface HomeJournal {
  version: 4;
  bindingId: string;
  currentInstance: string;
  retention: { evicted: number; forgottenActive: number };
  records: HomeRecord[];
  active: ActiveIncident[];
  lastStatus: string | null;
}

const statusKey = (tracking: Tracking) => digest(JSON.stringify([tracking.activeIncidents.map(a => a.id), tracking.forgottenActive]));

const anchorsIncident = (r: HomeRecord, a: ActiveIncident): boolean =>
  r.incidentId === a.id && r.phase === 'incident' && r.kind === a.kind && r.incidentKey === a.key;
/** An existing journal that could not be archived must not be replaced. */
class JournalStuck extends Error {}

let aHomeFailed = false;
/** Whether any home of this process has disabled itself. No home reads this,
 *  and nothing takes it back: the notices it skipped stay unsent.
 *  All test files of one `bun test` run share this record. */
export const noticeHomeFailedInThisProcess = (): boolean => aHomeFailed;

const missing = (error: unknown) => {
  const code = (error as NodeJS.ErrnoException).code;
  return code === 'ENOENT' || code === 'ENOTDIR';
};
const statEntry = (path: Buffer) => lstat(path).catch(error => {
  if (!missing(error)) throw error;
  return null;
});

async function syncDirectory(path: string): Promise<void> {
  const dir = await open(path, constants.O_RDONLY | constants.O_DIRECTORY);
  try { await dir.sync(); } finally { await dir.close(); }
}

export class NoticeHome {
  private readonly journal: HomeJournal;
  private chain: Promise<void> = Promise.resolve();
  private queued = 0;
  private disabled: string | null = null;
  private shutdownDeadline: number | null = null;
  private readonly sendTimeoutMs: number;
  private readonly bindingId: string;
  private readonly instanceId: string;
  private bound = false;
  private delivery: ZulipHomeDelivery | null = null;
  private dropped = 0;
  private overflowReported = false;
  private observationDeliveryFailed = false;
  /** Verbatim labels: framework, the host agent name, and known MCP server IDs. */
  private operatorSubjects = new Set<string>(['framework']);

  constructor(private readonly binding: NoticeHomeConfig, private readonly runtime: HomeRuntime,
    private readonly now: () => number) {
    validateNoticeHome(binding);
    this.binding = Object.freeze({ ...binding });
    this.runtime = Object.freeze({ ...runtime });
    this.sendTimeoutMs = runtime.sendTimeoutMs ?? DEFAULT_HOME_SEND_TIMEOUT_MS;
    if (!runtime.directory || !runtime.instanceId || runtime.instanceId.length > 256 ||
        /[\x00-\x1f\x7f]/.test(runtime.instanceId)) throw new Error('notice home requires a host directory and current runtime instance identity');
    this.bindingId = digest(homeBindingKey(this.binding));
    this.instanceId = digest(runtime.instanceId);
    this.journal = { version: 4, bindingId: this.bindingId, currentInstance: this.instanceId,
      retention: { evicted: 0, forgottenActive: 0 }, records: [], active: [], lastStatus: null };
  }

  /** `operatorSubjects` includes MCP server IDs loaded from the runtime overlay,
   * which can come from an agent deployment, not just operator configuration. */
  bind(backend: HomeBackend, operatorSubjects: Iterable<string> = []): void {
    if (this.bound) return;
    this.bound = true;
    for (const s of operatorSubjects) {
      if (typeof s === 'string' && s && s.length <= 256 && !/[\x00-\x1f\x7f]/.test(s)) this.operatorSubjects.add(s);
    }
    this.delivery = new ZulipHomeDelivery(this.binding, backend, this.sendTimeoutMs);
    const at = this.now();
    this.enqueue(async () => {
      if (!time(at)) throw new Error('invalid host clock');
      await this.startJournal();
      await this.status({ type: 'startup', timestamp: at }, at);
    });
  }

  observe(event: Record<string, unknown>): void {
    if (!this.bound || this.shutdownDeadline !== null || this.disabled) return;
    const type = event.type;
    if (!oneOf(HOME_TRACES, type)) return;
    const rawSubject = typeof event.agentName === 'string' && event.agentName ? event.agentName : null;
    const ended = type === 'dendrite:agent-ended';
    if (ended && rawSubject === null) return;
    const turnCloses = type === 'inference:completed' ? COMPLETED_CLOSES
      : type === 'inference:turn_ended' ? TURN_END_CLOSES : null;
    if (turnCloses && rawSubject === null) return;
    const at = this.now();
    const source: SourceRef = { type, timestamp: typeof event.timestamp === 'number' && Number.isFinite(event.timestamp) ? event.timestamp : null };
    // Only fixed fields and digests enter the queue. The trace ID helps
    // identify replay, but it is not trusted as a publishable identifier.
    const traceId = typeof event.traceId === 'string' ? event.traceId : null;
    const sourceId = digest(JSON.stringify([source, traceId,
      source.timestamp === null && traceId === null ? randomUUID() : null]));
    // An agent-ended trace's `kind` is the agent's kind, not an alert kind.
    const rawKind = !ended && typeof event.kind === 'string' && event.kind ? event.kind : null;
    const clear = rawKind?.endsWith('-clear') ?? false;
    const base = clear ? rawKind!.slice(0, -6) : rawKind;
    const successor = clear ? successorKind(event.message) : null;
    const kind = oneOf(ALERT_KINDS, base) ? base : 'unknown-alert-kind';
    const data = event.data && typeof event.data === 'object' ? event.data as Record<string, unknown> : null;
    // AF 0.35.1 also emits per-agent provider-wait; only the unreadable
    // wait store uses the all-models marker with no expiration.
    const frameworkWide = type === 'ops:alert' && (
      (base === 'context-maintenance-failed' && data?.scope === 'pass') ||
      (rawSubject === 'framework' && (base === 'recovery-sync' || base === 'deferred-import' ||
        (base === 'provider-wait' && data?.model === '*' && data.until === null))));
    const subject: Subject = frameworkWide ? FRAMEWORK_SUBJECT
      : type === 'ops:alert' && base === 'refusal-offpath' && rawSubject === 'host' ? HOST_SUBJECT : rawSubject;
    const component = type === 'mcpl:server-reconnected' && typeof event.serverId === 'string' ? event.serverId
      : type === 'module:added' && typeof event.moduleName === 'string' && event.moduleName.startsWith('mcpl:') ? event.moduleName.slice(5) : null;
    if (type !== 'ops:alert' && !turnCloses && !component && !ended) return;
    const boundServerObserved = component === this.binding.serverId;
    const alertKey = type === 'ops:alert' ? incidentKey(base, subject) : null;
    const refusal = alertKey !== null && !clear ? refusalNotice(kind, data) : undefined;
    const successorKey = type === 'ops:alert' && successor !== null ? incidentKey(successor, subject) : null;
    const who = alertKey !== null ? { subject: this.subjectLabel(subject, alertKey), subjectKey: subjectKey(subject) } : null;
    const endedKey = ended ? subjectKey(subject) : null;
    const recoveries = turnCloses ? turnCloses.map(k => incidentKey(k, subject))
      : component ? [incidentKey('mcpl-down', component)] : [];
    this.enqueue(async () => {
      if (!time(at)) throw new Error('invalid host clock');
      this.observationDeliveryFailed = false;
      let reportStatus = false;
      if (alertKey !== null) reportStatus = await this.alert(kind, alertKey, clear, source, sourceId, at, successorKey, who, refusal);
      else if (endedKey !== null) reportStatus = await this.endSubject(endedKey, source, sourceId, at);
      else {
        for (const incident of [...this.journal.active]) {
          if (recoveries.includes(incident.key) &&
              await this.alert(incident.kind, incident.key, true, source, sourceId, at)) reportStatus = true;
        }
      }
      // Ordinary inference traces are not a status feed. A reconnect or
      // registration of the destination can report a previously unsent view.
      if (reportStatus || boundServerObserved) await this.status(source, at);
    });
  }

  state(): { disabled: string | null; deliveryHalted: boolean; queued: number; records: number; dropped: number } {
    return { disabled: this.disabled, deliveryHalted: this.disabled !== null, queued: this.queued, records: this.journal.records.length, dropped: this.dropped };
  }
  settled(): Promise<void> { return this.chain; }
  async stop(): Promise<void> {
    // Close admission, not the accepted queue. An in-flight send already has
    // a deadline no later than this one; every subsequent send shares the rest.
    this.shutdownDeadline ??= performance.now() + this.sendTimeoutMs;
    await this.chain;
  }

  /** Publish known names verbatim; label other nonempty subjects with a
   * fixed prefix and part of the incident key. */
  private subjectLabel(subject: Subject, key: string): string {
    if (subject === FRAMEWORK_SUBJECT) return 'framework';
    if (subject === HOST_SUBJECT) return 'host';
    if (subject === null) return 'none';
    return this.operatorSubjects.has(subject as string) ? subject as string : `unlisted-${key.slice(0, 12)}`;
  }

  /** An ended agent never completes another turn, so its incidents close here
   * (one `subject-ended` post each). Framework-wide, `host` off-path and `mcpl-down` incidents stay. */
  private async endSubject(key: string, source: SourceRef, sourceId: string, at: number): Promise<boolean> {
    const ending = this.journal.active.filter(a => a.subjectKey === key && a.kind !== 'mcpl-down');
    if (!ending.length) return false;
    this.journal.active = this.journal.active.filter(a => !ending.includes(a));
    for (const a of ending) {
      await this.publish({ phase: 'subject-ended', incidentId: a.id, incidentKey: a.key, kind: a.kind, subject: a.subject, source,
        eventKey: digest(JSON.stringify([sourceId, a.key, 'subject-ended'])), at });
    }
    return true;
  }

  private readonly remainingShutdownMs = () => (this.shutdownDeadline ?? Infinity) - performance.now();

  private fail(reason: string, error: unknown): void {
    const stuck = error instanceof JournalStuck;
    const cause = stuck ? error.cause : error;
    if (!this.disabled) console.error(`[notices:home] delivery disabled: ${reason}; journal=${join(this.runtime.directory, 'journal.json')}; ` +
      `cause=${cause instanceof Error ? cause.message : String(cause)}. ` +
      (stuck ? 'No old entries were overwritten: check the journal and archives before restarting. '
        : 'Preserve the journal; check permissions and disk. ') +
      'No fallback/replay. ' +
      (this.shutdownDeadline === null ? 'Agent core continues.' : 'Framework teardown continues.'));
    this.disabled ??= reason;
    aHomeFailed = true;
  }
  private enqueue(work: () => Promise<void>): void {
    if (this.shutdownDeadline !== null || this.disabled) return;
    if (this.queued >= MAX_QUEUED) {
      if (!this.overflowReported) {
        console.error(`[notices:home] queue full; dropping new observations while at capacity. journal=${join(this.runtime.directory, 'journal.json')}`);
      }
      this.overflowReported = true;
      this.dropped = Math.min(Number.MAX_SAFE_INTEGER, this.dropped + 1);
      return;
    }
    this.queued++;
    this.chain = this.chain.then(async () => {
      try {
        if (!this.disabled) await work();
      }
      catch (error) {
        this.fail(error instanceof JournalStuck ? 'journal-not-moved-aside; later observations are not retained'
          : 'journal-unavailable-or-full; later observations are not retained', error);
      }
      finally { if (--this.queued === 0) this.overflowReported = false; }
    });
  }

  private async startJournal(): Promise<void> {
    const dir = this.runtime.directory;
    await mkdir(dir, { recursive: true, mode: 0o700 });
    const d = await lstat(dir);
    if (!d.isDirectory() || d.isSymbolicLink() || (d.mode & 0o077)) throw new Error('private directory required');
    await this.moveAside(dir);
    await this.save();
  }

  /** Only move the two fixed entries. Neither lstat nor rename follows the
   * final component, so link text and target names never enter a path lookup. */
  private async moveAside(dir: string): Promise<void> {
    let moved = false;
    try {
      for (const name of ['journal.json', 'journal.next']) {
        const path = Buffer.from(join(dir, name));
        if (!await statEntry(path)) continue;
        let aside: Buffer;
        // One active host owns this private directory. Check even UUID names
        // so rename never replaces an archive already present.
        do {
          aside = Buffer.from(join(dir, `journal.archived-${new Date().toISOString().replace(/[:.]/g, '-')}-${randomUUID()}.json`));
        } while (await statEntry(aside));
        await rename(path, aside);
        console.error(`[notices:home] journal moved aside: ${path} -> ${aside}`);
        await syncDirectory(dir);
        moved = true;
      }
    } catch (error) {
      throw new JournalStuck('journal entries could not be moved aside durably', { cause: error });
    }
    if (moved) console.error('[notices:home] starting a fresh journal. Host restart or session switch loses correlation with earlier incidents. No replay.');
  }

  /** Fixed two-file atomic replacement: <= 2 MiB each. No append-only growth,
   * fsync intent + rename + directory BEFORE entering the side-effect boundary. */
  private async save(): Promise<void> {
    this.compact(this.journal.records.at(-1)?.id);
    const body = JSON.stringify(this.journal);
    if (Buffer.byteLength(body) > MAX_FILE_BYTES) throw new Error('retention byte cap');
    const path = join(this.runtime.directory, 'journal.next');
    // Startup moved any old staging name aside. If it reappears, fail
    // exclusive creation rather than deleting or truncating it.
    const file = await open(path, constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY | constants.O_NOFOLLOW, 0o600);
    try {
      const stat = await file.stat();
      if (!stat.isFile() || (stat.mode & 0o077)) throw new Error('private regular temp file required');
      await file.writeFile(body); await file.sync();
    } finally { await file.close(); }
    await rename(path, join(this.runtime.directory, 'journal.json'));
    await syncDirectory(this.runtime.directory);
  }

  /** Report status when tracking changes or an earlier unsent incident first delivers. */
  private async alert(kind: AlertKind, key: string, clear: boolean, source: SourceRef, sourceId: string, at: number,
    successorKey: string | null = null, who: { subject: string; subjectKey: string } | null = null,
    refusal?: RefusalNotice): Promise<boolean> {
    const eventKey = digest(JSON.stringify([sourceId, key, clear]));
    if (this.journal.records.some((r) => r.eventKey === eventKey || r.lastEventKey === eventKey)) return false;
    let active = this.journal.active.find((a) => a.key === key);
    const subject = active?.subject ?? who?.subject ?? 'none';
    if (successorKey !== null) {
      // A superseding clear changes nothing visible: the incident stays tracked
      // until its successor's alert is processed, which closes it (one status).
      // If the successor is never admitted, the incident stays open; a further
      // superseding clear of that successor moves the mark to the next one.
      // A chain that returns to an incident itself (A -> B dropped -> A) clears
      // its mark: an incident never supersedes itself, so it stays open as is.
      for (const a of this.journal.active) {
        if (a.supersededBy !== key && a !== active) continue;
        if (a.key === successorKey) delete a.supersededBy; else a.supersededBy = successorKey;
      }
      this.journal.records.push({ id: randomUUID(), eventKey, lastEventKey: eventKey, phase: 'superseded',
        incidentId: active?.id ?? null, incidentKey: key, subject, instanceId: this.instanceId, kind, source, lastSource: source,
        observedAt: at, lastSeen: at, count: 1, outcome: { state: 'not-dispatched', detail: 'superseded-not-posted' } });
      await this.save();
      return false;
    }
    let changed = clear ? !!active : !active;
    // The successor's alert closes what it superseded; its ordinary clear, tracked
    // or not (its alert may have been dropped), closes it with a recovery post each.
    const predecessors = this.journal.active.filter((a) => a.supersededBy === key);
    if (predecessors.length) {
      this.journal.active = this.journal.active.filter((a) => !predecessors.includes(a));
      changed = true;
      if (clear) {
        for (const p of predecessors) {
          await this.publish({ phase: 'recovery-observed', incidentId: p.id, incidentKey: p.key, kind: p.kind, subject: p.subject, source, eventKey, at });
        }
        if (!active) return true;
      }
    }
    if (!clear && !active) {
      if (this.journal.active.length >= MAX_ACTIVE) {
        const forgotten = this.journal.active.shift()!;
        // Compaction evicts older rows first once the identity is untracked,
        // so the marker lives at least as long as its earlier incident rows.
        const anchor = [...this.journal.records].reverse().find(r => anchorsIncident(r, forgotten));
        if (!anchor) throw new Error('forgotten incident has no anchor');
        anchor.forgotten = true; // Forget tracking, never claim a recovery.
        const retention = this.journal.retention;
        retention.forgottenActive = Math.min(Number.MAX_SAFE_INTEGER, retention.forgottenActive + 1);
      }
      active = { key, id: randomUUID(), kind, subject, subjectKey: who?.subjectKey ?? '' };
      this.journal.active.push(active);
    }
    if (!clear) {
      const prior = [...this.journal.records].reverse().find((r) => r.incidentId === active!.id && r.phase === 'incident' &&
        r.outcome.state !== 'not-dispatched');
      if (prior) {
        // Order by most recent observation so the repeat is the active anchor.
        // Keep its original identity and receipt; prose is not an identity.
        this.journal.records.splice(this.journal.records.indexOf(prior), 1);
        prior.count = Math.min(Number.MAX_SAFE_INTEGER, prior.count + 1);
        prior.lastSeen = at; prior.lastSource = source; prior.lastEventKey = eventKey;
        this.journal.records.push(prior);
        await this.save();
        return changed;
      }
    } else if (active) this.journal.active = this.journal.active.filter((a) => a !== active);
    const sent = await this.publish({ phase: clear ? 'recovery-observed' : 'incident', incidentId: active?.id ?? null,
      incidentKey: key, kind, subject, source, eventKey, at, refusal });
    return changed || (!clear && sent);
  }

  private async status(source: SourceRef, at: number): Promise<void> {
    const startup = source.type === 'startup';
    const tracking = { activeIncidents: this.journal.active.map(({ id, kind, subject }) => ({ id, kind, subject })),
      forgottenActive: this.journal.retention.forgottenActive };
    const key = statusKey(tracking);
    if (!startup && key === this.journal.lastStatus) return;
    await this.publish({ phase: 'status', incidentId: null, incidentKey: null, subject: null, kind: startup ? 'startup-observation' : 'status-change',
      tracking, source, eventKey: digest(randomUUID()), at, statusKey: key });
  }

  private async publish(input: Pick<HomeRecord, 'phase' | 'incidentId' | 'incidentKey' | 'subject' | 'kind' | 'source' | 'eventKey' | 'tracking'> &
    { at: number; statusKey?: string; refusal?: RefusalNotice }): Promise<boolean> {
    const { at, statusKey, refusal, ...observation } = input;
    const r: HomeRecord = { ...observation, id: randomUUID(), lastEventKey: input.eventKey, instanceId: this.instanceId,
      lastSource: input.source, observedAt: at, lastSeen: at, count: 1, outcome: { state: 'intent' } };
    this.journal.records.push(r);
    if (this.remainingShutdownMs() <= 0) {
      r.outcome = { state: 'not-dispatched', detail: SHUTDOWN_BUDGET_EXHAUSTED };
    } else if (this.observationDeliveryFailed) {
      r.outcome = { state: 'not-dispatched', detail: 'earlier-delivery-failed-for-this-observation' };
    } else {
      await this.save();
      const attachment = JSON.stringify({ ...ATTESTATION, record: r });
      const text = `[host service-home observation; ${ATTESTATION.verification}; self-echo ${ATTESTATION.selfEchoReadiness}]\n` +
        `${new Date(r.observedAt).toISOString()} ${r.phase}: ${r.kind}${r.subject === null ? '' : `; subject=${r.subject}`}\n` +
        // The blank line puts the category in its own Markdown paragraph, so a
        // backtick earlier in the message (e.g. an agent name ending in one)
        // cannot pair with the category's code span.
        (refusal ? `${refusal.heading ? `${refusal.heading}\n` : ''}\n${refusal.categoryLine}\n` : '') +
        `event=${r.id}; incident=${r.incidentId ?? 'not applicable'}; count=${r.count}\n` +
        (r.tracking ? `Tracked incidents: ${r.tracking.activeIncidents.map(a => `${a.id} ${a.kind} subject=${a.subject}`).join('; ') || 'none'}\n` +
          `Forgotten: ${r.tracking.forgottenActive}\n` : '') +
        `Pre-dispatch record: ${r.id}.json. Repeats update the private journal, not this message.`;
      const topic = r.phase === 'status' ? this.binding.statusTopic : this.binding.incidentsTopic;
      r.outcome = await this.delivery!.send(r.id, topic, text, attachment, this.remainingShutdownMs);
    }
    if (r.outcome.state !== 'sent') {
      // Suppress only the rest of this observation (e.g. its derived status).
      // Future independent observations may dispatch; old records NEVER replay.
      this.observationDeliveryFailed = true;
      console.error(`[notices:home] record ${r.id}: ${r.outcome.state}; detail=${r.outcome.detail}; serverId=${this.binding.serverId}; journal=${join(this.runtime.directory, 'journal.json')}; no replay. ` +
        (this.shutdownDeadline === null ? 'Agent core continues.'
          : 'Normal shutdown waits for pending journal I/O; failed-setup cleanup has a teardown deadline.' +
            (r.outcome.state === 'uncertain' ? ' The send deadline does not cancel pending sends; they may complete or be lost.' : '')));
    }
    // An uncertain status may be what Zulip shows, so no baseline is known.
    if (statusKey && r.outcome.state !== 'not-dispatched') this.journal.lastStatus = r.outcome.state === 'sent' ? statusKey : null;
    await this.save();
    return r.outcome.state === 'sent';
  }

  /** Oldest records leave the explicit <=128-record dedupe window.
   * Includes unknown outcomes: this is a finite diagnostic window, not an audit log. Keep the newest incident
   * record of every active identity (even if a later status/clear is terminal). */
  private compact(currentId?: string): void {
    while (this.journal.records.length > MAX_RECORDS) {
      const anchors = new Set(this.journal.active.map(a => [...this.journal.records].reverse()
        .find(r => anchorsIncident(r, a))?.id));
      const index = this.journal.records.findIndex(r =>
        r.id !== currentId && !anchors.has(r.id));
      if (index < 0) throw new Error('protected backlog full; no evidence discarded');
      this.journal.records.splice(index, 1);
      this.journal.retention.evicted = Math.min(Number.MAX_SAFE_INTEGER, this.journal.retention.evicted + 1);
    }
  }
}
