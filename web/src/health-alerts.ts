import type { CredentialAction, HealthSnapshot, OpsAlert } from './Health';
import type { ReleaseProviderWaitMessage } from '@conhost/web/protocol';
import { quarantineAlarmMessage } from '@conhost/web/quarantine-alert';

export interface HealthAlertUpsert {
  kind: string;
  agent: string;
  message: string;
  /** Given for a row whose buttons the plan decides: empty for none. */
  actions?: CredentialAction[];
  /** True for a provider-wait row whose words the planner wrote: only such
   *  a row is rewritten or taken away by a later read. */
  planned?: boolean;
  /** Only the buttons changed: the row keeps its age in the strip. */
  keepAt?: boolean;
}

export interface HealthAlertPlan {
  upsert: HealthAlertUpsert[];
  remove: string[];
}

const QUARANTINE = 'compression-quarantine';
const EXHAUSTED = 'inference-exhausted';
/** The kind agent-framework's own provider-wait alert has. agent-framework
 *  raises it only for a wait held past an hour or until released, and for a
 *  run of shorter waits that spans an hour; it sends no clear for it. A
 *  health read keeps to that policy: it plans a row of its own only for a
 *  wait agent-framework would alert on itself (waitAlertsOnItsOwn), rewrites
 *  and takes away only the rows it wrote, and leaves agent-framework's own
 *  row's words as they are, giving it Release buttons, each naming its
 *  model, for the waits now holding the agent on the model its trace named
 *  and for any that alert on their own; that row stays until it is
 *  dismissed. A row for an
 *  agent the snapshot doesn't list stays, without its Release buttons: a
 *  disposed fork's wait stays recorded, and so does `framework`'s row for
 *  waits that could not be read. No provider-wait row is planned before the
 *  page's first welcome says which session it shows (a read answered then
 *  may be another session's), nor from a read without a session stamp that
 *  was in flight when a welcome came, and every one is dropped when another
 *  session is shown. */
export const PROVIDER_WAIT = 'provider-wait';
/** The kind of the row the host's answer to a Release goes on: a row of its
 *  own in the alert strip, beside the provider-wait row (which a health read
 *  replans), so the answer shows where the Release was clicked whatever view
 *  is open, until it is dismissed or the next Release replaces it. */
export const PROVIDER_WAIT_RELEASED = 'provider-wait-release';

/** What the answer row says from the click until the host answers. */
export const RELEASE_PENDING = 'Release sent, waiting for the host';
/** What it says when no answer comes: the socket closed or the wait timed
 *  out. Not a refusal: the host may yet have released. */
export const RELEASE_UNANSWERED = 'No answer from the host yet; check the wait';

const HARD_DOWN = 'hard-down';
const CONTEXT_REFUSAL = 'context-refusal';
const LOGIN_REQUIRED = 'auth-login-required';
/** Kinds whose alert counts up while the problem lasts and starts over with
 *  the next one. */
const COUNTED = new Set([EXHAUSTED, HARD_DOWN, 'refusal', 'mcpl-down']);
/** Kinds that say a problem goes on, and whose end the page can tell: by a
 *  clear, by a health read or by the count starting over. An alert of any
 *  other kind (dropped messages, say) reports an event, so each is new. */
const LASTING = new Set([
  ...COUNTED, QUARANTINE, PROVIDER_WAIT, CONTEXT_REFUSAL, 'credential-unsaved',
  'quota-spent', 'quota-unreadable', 'auth-expiring', 'auth-expired', 'auth-rejected', LOGIN_REQUIRED,
]);

interface AlertWords {
  kind: string;
  message: string;
  /** When the host entered the state, where the alert says. */
  since?: number;
}

const TURN_UNDER_WAY = 'a turn is under way';
const AGENT_DOWN = 'agent is down';

/** What an alert says is wrong, without what changes while it stays wrong:
 *  times, request ids, counts and amounts. An HTTP status or an error code
 *  stays, as does a number in a name (a model's). A login's code is what the
 *  reader needs, and a quarantine's growth is measured from its count
 *  (staysDismissed), so their words stay whole. */
export function alertProblem(a: AlertWords): string {
  if (a.kind === QUARANTINE || a.kind === LOGIN_REQUIRED) return a.message;
  return a.message
    .replace(/drain breaker [^;]*;/, '')
    .replace(/(?<![-\w])\d{4}-\d\d-\d\d(?:[T ]\d\d:[\d:.]+(?:Z|[+-]\d\d:?\d\d)?)?/g, '<time>')
    .replace(/\b(?:req|msg)_\w+|\b[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}\b|\b[0-9a-f]{16,}\b/gi, '<id>')
    .replace(/(\b(?:HTTP|status|code|error)\W{1,3}|[a-z_.-]|[:(] ?(?=[45]\d\d ))?\d+(?:[.,]\d+)*(?=(?:ms|s|min|m|h|d|k)?(?!\w))/gi,
      (all: string, kept: string | undefined) => (kept ? all : '<n>'));
}

const alertCount = (a: AlertWords): number | undefined => {
  const m = /^(\d+) consecutive|^refusal streak (\d+)|\(attempt (\d+)\)/.exec(a.message);
  return m ? Number(m[1] ?? m[2] ?? m[3]) : undefined;
};

/** The records a quarantine's words count (quarantineHeld). */
const quarantineRecords = (message: string): number => Number(/(\d+) (?:quarantine )?record\(s\)/.exec(message)?.[1]);

/** Whether a dismissed row stays dismissed as `next` is written over it.
 *  `fired`: the host raised the alert again, so a count that didn't grow
 *  started over; a health read can repeat one. agent-framework fires a
 *  provider wait only when a longer one binds or a long run of waits is
 *  noticed, and refuses the calls that would state it again, so each is news.
 *  A quarantine is worse once it holds twice the records it was dismissed at. */
export function staysDismissed(row: AlertWords & { dismissed?: string }, next: AlertWords, fired: boolean): boolean {
  if (row.dismissed === undefined || !LASTING.has(next.kind)) return false;
  if (fired && next.kind === PROVIDER_WAIT) return false;
  if (next.kind === QUARANTINE) return quarantineRecords(next.message) < 2 * quarantineRecords(row.dismissed);
  if (row.since !== undefined && next.since !== undefined && row.since !== next.since) return false;
  if (COUNTED.has(next.kind)) {
    const was = alertCount(row) ?? 0;
    const now = alertCount(next) ?? 0;
    if (fired ? now <= was : now < was) return false;
  }
  const problem = alertProblem(next);
  return problem === row.dismissed ||
    // Dismissed as down, the agent is no worse while it tries another turn.
    // Dismissed during a turn, that it is down is news.
    (next.kind === EXHAUSTED && problem.replace(TURN_UNDER_WAY, AGENT_DOWN) === row.dismissed);
}

/** The host's answer to the Release frame sent with `corrId`, as the strip's
 *  row shows it, or null for any other message. Only an `error` that echoes
 *  this frame's corrId ends it as a refusal (the host's "not ready" does for
 *  a Release): an error without one may be another request's, and the row
 *  waits on for its own answer or the timeout. */
export function releaseAnswer(
  msg: { type: string; corrId?: string; lines?: Array<{ text: string }>; message?: string },
  corrId: string,
): string | null {
  if (msg.type === 'error') {
    if (msg.corrId !== corrId) return null;
    return `Release refused: ${typeof msg.message === 'string' && msg.message.trim() !== '' ? msg.message.trim() : 'the host answered with an error'}`;
  }
  if (msg.type !== 'command-result' || msg.corrId !== corrId || !Array.isArray(msg.lines)) return null;
  return msg.lines.map((l) => l.text.trim()).filter((t) => t !== '').join(' · ');
}

/** The corrId of a Release frame: this prefix, then the click's number. */
const RELEASE_CORR = /^rpw-(\d+)$/;

/** The page's Releases: it numbers each click's corrId, and keeps each
 *  agent's latest one: only that click's answer may write the agent's
 *  answer row, so an earlier click's late answer never overwrites a newer
 *  pending row or its answer. It also keeps the number of the last click
 *  made before another session was shown, so the chat, which takes every
 *  command-result and error, can leave out an answer to any click made
 *  before that switch, however many clicks came since: a number and a
 *  count, not a list of clicks. */
export class LatestReleases {
  private readonly latest = new Map<string, string>();
  private clicks = 0;
  private beforeSwitch = 0;
  /** A new click's corrId, which becomes `agent`'s latest. */
  begin(agent: string): string {
    const corrId = `rpw-${++this.clicks}`;
    this.latest.set(agent, corrId);
    return corrId;
  }
  /** Another session is shown: no click made until now writes a row, or
   *  the chat. */
  forget(): void {
    this.latest.clear();
    this.beforeSwitch = this.clicks;
  }
  isLatest(agent: string, corrId: string): boolean {
    return this.latest.get(agent) === corrId;
  }
  /** Whether a reply with this corrId answers a Release clicked before the
   *  page last showed another session. False for any other reply. A
   *  session left and shown again counts as a switch: a click made in its
   *  earlier showing is left out too, and the next health read shows
   *  whether the wait is still held. */
  answersEarlierSession(corrId: string | undefined): boolean {
    const click = corrId === undefined ? null : RELEASE_CORR.exec(corrId);
    return click !== null && Number(click[1]) <= this.beforeSwitch;
  }
}

/** A provider-wait row's release button's id: the prefix, then the JSON of
 *  the session the snapshot was read in, the agent and the model, and, for
 *  a wait that reads like agent-framework's hold on unreadable records
 *  (looksLikeUnreadableHold), UNREADABLE_RECORDS. */
export const RELEASE_PROVIDER_WAIT = 'release-provider-wait:';
const UNREADABLE_RECORDS = 'unreadable-records';

const releaseActionId = (sessionId: string, agent: string, model: string, unreadable: boolean): string =>
  RELEASE_PROVIDER_WAIT + JSON.stringify(unreadable ? [sessionId, agent, model, UNREADABLE_RECORDS] : [sessionId, agent, model]);

/** The JSON stamp a Release button's id carries, or null for any other id. */
function releaseStamp(actionId: string): string[] | null {
  if (!actionId.startsWith(RELEASE_PROVIDER_WAIT)) return null;
  let stamp: unknown;
  try {
    stamp = JSON.parse(actionId.slice(RELEASE_PROVIDER_WAIT.length));
  } catch {
    return null;
  }
  if (!Array.isArray(stamp) || !stamp.every((part) => typeof part === 'string')) return null;
  if (stamp.length === 3 || (stamp.length === 4 && stamp[3] === UNREADABLE_RECORDS)) return stamp as string[];
  return null;
}

/** Whether a Release button was planned from a wait that reads like
 *  agent-framework's hold for unreadable records (looksLikeUnreadableHold),
 *  which a restart brings back while the records still can't be read. A
 *  look, not a provenance: its confirmation words the restart as an if. */
export function releasesUnreadableRecordsHold(actionId: string): boolean {
  return releaseStamp(actionId)?.[3] === UNREADABLE_RECORDS;
}

const isReleaseAction = (action: { id: string }): boolean => action.id.startsWith(RELEASE_PROVIDER_WAIT);

/** The frame a provider-wait row's Release button sends, or null for any
 *  other row or button. The agent and model go as the row recorded them,
 *  never through a command line: a model with whitespace in it ("alpha ")
 *  is released as itself, not as another model ("alpha"). The frame names
 *  the session the row was read in, and the host refuses it once another
 *  session is open: a release chosen for one session's agent never lifts
 *  the same-named agent's wait in the next. */
export function providerWaitRelease(
  alert: { kind: string; agent: string },
  actionId: string,
): ReleaseProviderWaitMessage | null {
  if (alert.kind !== PROVIDER_WAIT) return null;
  const stamp = releaseStamp(actionId);
  if (stamp === null) return null;
  const [sessionId, agent, model] = stamp as [string, string, string];
  if (sessionId === '' || agent !== alert.agent) return null;
  return { type: 'release-provider-wait', agent, model, sessionId };
}

/** What a Release asks before it is sent. agent-framework takes `*` as
 *  every model, whatever wait it was listed for, so that question always
 *  says every model. `unreadableRecords` (the button's
 *  releasesUnreadableRecordsHold): the wait reads like agent-framework's
 *  hold for unreadable records, an in-process override that a restart
 *  undoes if they still can't be read. A provider's own reason can read the
 *  same, so the question says what follows if it is that hold, and that the
 *  host's answer tells which it was. */
export function releaseConfirmation(frame: ReleaseProviderWaitMessage, unreadableRecords = false): string {
  if (frame.model === undefined || frame.model === EVERY_MODEL) {
    const every = `Lift every one of ${frame.agent}'s provider waits now, on every model? ` +
      'The provider may refuse calls until its limit resets.';
    if (!unreadableRecords) return every;
    return every + " The wait's reason says the recorded provider waits could not be read. " +
      "If this is agent-framework's hold for that, the release lasts only until this host restarts, and the hold is back then if they still can't be read. " +
      'The host\'s answer says which: "in-process override" for that hold, "recorded" for a recorded wait, ' +
      'or "pending" when the release\'s record has not landed yet, which a restart may undo.';
  }
  return `Lift ${frame.agent}'s provider wait on ${JSON.stringify(frame.model)} now? The provider may refuse calls until its limit resets.`;
}

/** The alerts as the strip shows them: a client not known to be
 *  full-authority now (the wire's fullAuthority) sees no Release button,
 *  whatever a row was planned with. A row planned while the client was full
 *  keeps its buttons until the next health read replans it, and that read
 *  may never come (it failed, or the client is now an observer whose reads
 *  are refused): the strip asks the authority as it renders. */
export function withReleaseGated<T extends { actions?: CredentialAction[] }>(alerts: readonly T[], canRelease: boolean): T[] {
  if (canRelease) return [...alerts];
  return alerts.map((a) => (a.actions?.some(isReleaseAction) ? { ...a, actions: a.actions.filter((x) => !isReleaseAction(x)) } : a));
}

/** A model as a row shows it: quoted when it has whitespace in it, so
 *  "alpha " and "alpha" read as the two models they are. */
const modelText = (model: string): string => (/^\S+$/.test(model) ? model : JSON.stringify(model));

/** agent-framework's EVERY_MODEL: the model it lists its hold for
 *  unreadable records under, and what a release takes as every model. */
const EVERY_MODEL = '*';

/** How agent-framework 0.36.0's hold for unreadable records reads
 *  (ProviderWaits.unreadableWait): model EVERY_MODEL, held until released,
 *  and a reason that starts so. It carries no other mark, and a wait
 *  recorded on a model named '*' whose reason is a provider's words can
 *  read the same: this tells a look, not where the wait came from, so
 *  nothing it decides is worded as fact. A snapshot without the reason (an
 *  observer's keeps none) is not taken for it. */
const UNREADABLE_REASON = 'recorded provider waits could not be read (';
export function looksLikeUnreadableHold(w: { model: string; until: string | null; reason?: string }): boolean {
  return w.model === EVERY_MODEL && w.until === null && typeof w.reason === 'string' && w.reason.startsWith(UNREADABLE_REASON);
}

/** agent-framework's PROVIDER_WAIT_ALERT_MS: a wait held longer alerts on its own. */
const PROVIDER_WAIT_ALERT_MS = 60 * 60_000;

/** Whether agent-framework raises its provider-wait alert for this wait on
 *  its own (its waitAlertsOnItsOwn): held until released, or for more than
 *  an hour from when it was set. A shorter wait is a provider's ordinary
 *  retry-after; agent-framework alerts on a run of them itself. */
export function waitAlertsOnItsOwn(w: { until: string | null; setAt: string }): boolean {
  return w.until === null || Date.parse(w.until) - Date.parse(w.setAt) > PROVIDER_WAIT_ALERT_MS;
}

/** A wait as a row shows it. Its reason is quoted as given, so whether a
 *  wait on '*' is agent-framework's hold for unreadable records (which holds
 *  every model) or a wait recorded on a model named '*' is said by its own
 *  words, never by the row. */
const waitText = (w: { model: string; until: string | null; setAt: string; reason?: string }): string =>
  modelText(w.model) +
  ` until ${w.until ?? 'released'} (set ${w.setAt}${w.reason ? `: ${w.reason}` : ''})`;

const sameActions = (a: CredentialAction[] | undefined, b: CredentialAction[]): boolean =>
  (a ?? []).map((x) => x.id).join('\n') === b.map((x) => x.id).join('\n');

function agentOf(key: string, kind: string): string | undefined {
  const suffix = `:${kind}`;
  return key.endsWith(suffix) ? key.slice(0, -suffix.length) : undefined;
}

/** `canRelease`: the client is known to be full-authority (the host
 *  welcomed it without an observer grant: the wire's fullAuthority), so the
 *  host will take its release; only then, and only for a snapshot that names
 *  its session, has a provider-wait row its release buttons. Not yet known
 *  (a page that just loaded) is no buttons. `shownSession`: the session the
 *  page shows, null (or not given) before its first welcome; a snapshot read
 *  in another session, or any snapshot before that welcome, plans no
 *  provider-wait row (the page reads health on mount, before the socket's
 *  welcome, and that read may be another session's: a row it planned for an
 *  agent the shown session lacks would stay). `welcomedSinceAsked`: a
 *  welcome came between asking for this read and its answer. A snapshot
 *  without a session (an observer without the ops scope reads `sessionId`
 *  blank) then can't say it was read in the session now shown, and plans no
 *  provider-wait row either; one asked after the welcome does. */
export function planHealthAlerts(
  h: HealthSnapshot,
  current: ReadonlyMap<string, { message: string; actions?: CredentialAction[]; planned?: boolean; model?: string; dismissed?: string }>,
  opts: { canRelease?: boolean; shownSession?: string | null; welcomedSinceAsked?: boolean } = {},
): HealthAlertPlan {
  const plan: HealthAlertPlan = { upsert: [], remove: [] };
  const quarantine = h.compressionQuarantine;
  for (const [agent, q] of Object.entries(quarantine ?? {})) {
    const key = `${agent}:${QUARANTINE}`;
    if ((q.count ?? 0) > 0) {
      // Kept current, so that a dismissal is of the count now held.
      const message = quarantineAlarmMessage(q);
      if (current.get(key)?.message !== message) {
        plan.upsert.push({ kind: QUARANTINE, agent, message, keepAt: true });
      }
    } else {
      plan.remove.push(key);
    }
  }

  const agents = h.agents;
  for (const a of agents ?? []) {
    const key = `${a.name}:${EXHAUSTED}`;
    const streak = a.consecutiveInferenceFailures ?? 0;
    if (streak >= 3) {
      const message = `${streak} consecutive inference failures — ${a.turnAlive ? TURN_UNDER_WAY : AGENT_DOWN}.`
        + (a.lastInference?.lastError ? ` Last: ${a.lastInference.lastError}` : '');
      if (current.get(key)?.message !== message) {
        plan.upsert.push({ kind: EXHAUSTED, agent: a.name, message });
      }
    } else {
      plan.remove.push(key);
    }
    // Neither has a clear for a turn that completes: a dismissed one ends here.
    if (streak === 0 && !a.budgetHold) {
      for (const ended of [`${a.name}:${HARD_DOWN}`, `${a.name}:${CONTEXT_REFUSAL}`]) {
        if (current.get(ended)?.dismissed !== undefined) plan.remove.push(ended);
      }
    }
  }
  const session = typeof h.sessionId === 'string' ? h.sessionId : '';
  // A read of another session than the one shown (asked before a switch,
  // answered after it) says nothing of this session's waits. A read without
  // a session is taken as the shown one's only if no welcome came while it
  // was in flight: one asked before welcome(B) may be A's.
  const ofShownSession = opts.shownSession != null &&
    (session === opts.shownSession || (session === '' && opts.welcomedSinceAsked !== true));
  const releaseButtons = (agent: string, waits: ReadonlyArray<{ model: string; until: string | null; reason?: string }>, nameModel = false): CredentialAction[] =>
    opts.canRelease && session !== ''
      ? waits.map((w) => ({
        id: releaseActionId(session, agent, w.model, looksLikeUnreadableHold(w)),
        label: w.model === EVERY_MODEL ? 'Release all models' : waits.length === 1 && !nameModel ? 'Release' : `Release ${modelText(w.model)}`,
        // agent-framework takes '*' as every model, whatever wait it is listed for.
        hint: looksLikeUnreadableHold(w)
          ? `Lift every one of ${agent}'s waits, on every model, now (if this is the hold for unreadable records, until this host restarts)`
          : w.model === EVERY_MODEL
            ? `Lift every one of ${agent}'s waits, on every model, now (recorded as your override)`
            : `Lift ${agent}'s wait on ${modelText(w.model)} now (recorded as your override)`,
      }))
      : [];
  for (const a of ofShownSession ? agents ?? [] : []) {
    const key = `${a.name}:${PROVIDER_WAIT}`;
    // No list is no word on the waits (a framework without it): the row stays.
    const waits = a.providerAdmission?.providerWaits;
    if (!Array.isArray(waits)) continue;
    const was = current.get(key);
    if (was !== undefined && was.planned !== true) {
      // agent-framework's own alert (its long wait, or its run of short
      // ones): its words stay, and it stays until dismissed. It offers the
      // release of the waits on the model its trace named, and of any wait
      // that alerts on its own, each button naming its model.
      const offered = waits.filter((w) => w.model === was.model || waitAlertsOnItsOwn(w));
      if (was.dismissed !== undefined && offered.length === 0) {
        plan.remove.push(key);
        continue;
      }
      const actions = releaseButtons(a.name, offered, true);
      if (!sameActions(was.actions, actions)) {
        plan.upsert.push({ kind: PROVIDER_WAIT, agent: a.name, message: was.message, actions, planned: false, keepAt: true });
      }
      continue;
    }
    const alerting = waits.filter(waitAlertsOnItsOwn);
    if (alerting.length === 0) {
      if (was !== undefined) plan.remove.push(key);
      continue;
    }
    const message = 'Held by a provider wait: ' + alerting.map(waitText).join('; ');
    const actions = releaseButtons(a.name, alerting);
    if (was?.message !== message || !sameActions(was.actions, actions)) {
      plan.upsert.push({ kind: PROVIDER_WAIT, agent: a.name, message, actions, planned: true, keepAt: was?.message === message });
    }
  }
  if (Array.isArray(agents)) {
    const present = new Set(agents.map((a) => a.name));
    for (const [key, row] of current) {
      const agent = agentOf(key, EXHAUSTED) ?? agentOf(key, QUARANTINE);
      if (agent !== undefined && !present.has(agent)) plan.remove.push(key);
      // A provider-wait row for an agent no longer listed (a disposed fork)
      // stays, but its wait can't be checked or released here: no button.
      const waiting = ofShownSession ? agentOf(key, PROVIDER_WAIT) : undefined;
      if (waiting !== undefined && !present.has(waiting) && row.actions?.some(isReleaseAction)) {
        plan.upsert.push({
          kind: PROVIDER_WAIT, agent: waiting, message: row.message,
          actions: row.actions.filter((x) => !isReleaseAction(x)), planned: row.planned === true, keepAt: true,
        });
      }
    }
  }
  return plan;
}

export interface AlertWrite extends HealthAlertUpsert {
  /** The model agent-framework's provider-wait trace names. */
  model?: string;
  since?: number;
}

/** The rows with `w` written. `fired`: the host raised the alert, so it
 *  counts, and what an earlier one said of `model` and `since` is over; a
 *  health read or the page's own row keeps them. A row that isn't `planned`
 *  is agent-framework's, and a read keeps its words. `keepAt` keeps the
 *  row's place in the strip, unless this brings a dismissed one back. */
export function writeAlert(rows: ReadonlyMap<string, OpsAlert>, w: AlertWrite, fired: boolean): Map<string, OpsAlert> {
  const { kind, agent, message } = w;
  const key = `${agent}:${kind}`;
  const existing = rows.get(key);
  const since = w.since ?? (fired ? undefined : existing?.since);
  const dismissed = existing && staysDismissed(existing, { kind, message, since }, fired) ? existing.dismissed : undefined;
  const back = existing?.dismissed !== undefined && dismissed === undefined;
  const model = w.planned ? undefined : w.model ?? (fired ? undefined : existing?.model);
  const actions = w.actions ?? existing?.actions;
  return new Map(rows).set(key, {
    key,
    kind,
    agent,
    message,
    at: w.keepAt && existing && !back ? existing.at : Date.now(),
    count: existing && !back ? existing.count + (fired ? 1 : 0) : 1,
    scope: 'local',
    ...(actions ? { actions } : {}),
    ...(w.planned ? { planned: true } : {}),
    ...(model !== undefined ? { model } : {}),
    ...(since !== undefined ? { since } : {}),
    ...(dismissed !== undefined ? { dismissed } : {}),
  });
}

/** The rows with `key`'s dismissed, or shown again. */
export function markAlert(rows: ReadonlyMap<string, OpsAlert>, key: string, dismiss: boolean): Map<string, OpsAlert> {
  const next = new Map(rows);
  const row = rows.get(key);
  if (row) next.set(key, { ...row, dismissed: dismiss ? alertProblem(row) : undefined });
  return next;
}

/** The rows after a health read (planHealthAlerts). */
export function applyHealthRead(
  rows: ReadonlyMap<string, OpsAlert>, h: HealthSnapshot, opts: Parameters<typeof planHealthAlerts>[2],
): Map<string, OpsAlert> {
  const plan = planHealthAlerts(h, rows, opts);
  let next = new Map(rows);
  for (const key of plan.remove) next.delete(key);
  for (const u of plan.upsert) next = writeAlert(next, u, false);
  return next;
}
