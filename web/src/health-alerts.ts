import type { CredentialAction, HealthSnapshot } from './Health';
import type { ReleaseProviderWaitMessage } from '@conhost/web/protocol';
import { quarantineAlarmMessage } from '@conhost/web/quarantine-alert';

export interface HealthAlertUpsert {
  kind: string;
  agent: string;
  message: string;
  /** Given for a row whose buttons the plan decides: empty for none. */
  actions?: CredentialAction[];
}

export interface HealthAlertPlan {
  upsert: HealthAlertUpsert[];
  remove: string[];
}

const QUARANTINE = 'compression-quarantine';
const EXHAUSTED = 'inference-exhausted';
/** The kind agent-framework's own provider-wait alert has: a health read
 *  rewrites that row with the wait as it stands, gives it its release
 *  buttons, and takes it away once no wait holds the agent (agent-framework
 *  sends no clear for it). A row for an agent the snapshot doesn't list
 *  stays, without its Release buttons: a disposed fork's wait stays
 *  recorded, and so does `framework`'s row for waits that could not be read. */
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

/** Each agent's latest Release, by corrId: only that click's answer may
 *  write the agent's answer row, so an earlier click's late answer never
 *  overwrites a newer pending row or its answer. */
export class LatestReleases {
  private readonly latest = new Map<string, string>();
  begin(agent: string, corrId: string): void {
    this.latest.set(agent, corrId);
  }
  isLatest(agent: string, corrId: string): boolean {
    return this.latest.get(agent) === corrId;
  }
}

/** A provider-wait row's release button's id: the prefix, then the JSON of
 *  the session the snapshot was read in, the agent and the model. */
export const RELEASE_PROVIDER_WAIT = 'release-provider-wait:';

const releaseActionId = (sessionId: string, agent: string, model: string): string =>
  RELEASE_PROVIDER_WAIT + JSON.stringify([sessionId, agent, model]);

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
  if (alert.kind !== PROVIDER_WAIT || !actionId.startsWith(RELEASE_PROVIDER_WAIT)) return null;
  let stamp: unknown;
  try {
    stamp = JSON.parse(actionId.slice(RELEASE_PROVIDER_WAIT.length));
  } catch {
    return null;
  }
  if (!Array.isArray(stamp) || stamp.length !== 3 || !stamp.every((part) => typeof part === 'string')) return null;
  const [sessionId, agent, model] = stamp as [string, string, string];
  if (sessionId === '' || agent !== alert.agent) return null;
  return { type: 'release-provider-wait', agent, model, sessionId };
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
 *  (a page that just loaded) is no buttons. */
export function planHealthAlerts(
  h: HealthSnapshot,
  current: ReadonlyMap<string, { message: string; actions?: CredentialAction[] }>,
  opts: { canRelease?: boolean } = {},
): HealthAlertPlan {
  const plan: HealthAlertPlan = { upsert: [], remove: [] };
  const quarantine = h.compressionQuarantine;
  for (const [agent, q] of Object.entries(quarantine ?? {})) {
    const key = `${agent}:${QUARANTINE}`;
    if ((q.count ?? 0) > 0) {
      if (!current.has(key)) {
        plan.upsert.push({
          kind: QUARANTINE,
          agent,
          message: quarantineAlarmMessage(q),
        });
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
      const message = `${streak} consecutive inference failures — ${a.turnAlive ? 'a turn is under way' : 'agent is down'}.`
        + (a.lastInference?.lastError ? ` Last: ${a.lastInference.lastError}` : '');
      if (current.get(key)?.message !== message) {
        plan.upsert.push({ kind: EXHAUSTED, agent: a.name, message });
      }
    } else {
      plan.remove.push(key);
    }
  }
  const session = typeof h.sessionId === 'string' ? h.sessionId : '';
  for (const a of agents ?? []) {
    const key = `${a.name}:${PROVIDER_WAIT}`;
    // No list is no word on the waits (a framework without it): the row stays.
    const waits = a.providerAdmission?.providerWaits;
    if (!Array.isArray(waits)) continue;
    if (waits.length === 0) {
      plan.remove.push(key);
      continue;
    }
    const message = 'Held by a provider wait: ' + waits.map((w) =>
      `${modelText(w.model)} until ${w.until ?? 'released'} (set ${w.setAt}${w.reason ? `: ${w.reason}` : ''})`).join('; ');
    const actions: CredentialAction[] = opts.canRelease && session !== ''
      ? waits.map((w) => ({
        id: releaseActionId(session, a.name, w.model),
        label: waits.length === 1 ? 'Release' : `Release ${modelText(w.model)}`,
        hint: `Lift ${a.name}'s wait on ${modelText(w.model)} now (recorded as your override)`,
      }))
      : [];
    const was = current.get(key);
    if (was?.message !== message || !sameActions(was.actions, actions)) {
      plan.upsert.push({ kind: PROVIDER_WAIT, agent: a.name, message, actions });
    }
  }
  if (Array.isArray(agents)) {
    const present = new Set(agents.map((a) => a.name));
    for (const [key, row] of current) {
      const agent = agentOf(key, EXHAUSTED) ?? agentOf(key, QUARANTINE);
      if (agent !== undefined && !present.has(agent)) plan.remove.push(key);
      // A provider-wait row for an agent no longer listed (a disposed fork)
      // stays, but its wait can't be checked or released here: no button.
      const waiting = agentOf(key, PROVIDER_WAIT);
      if (waiting !== undefined && !present.has(waiting) && row.actions?.some(isReleaseAction)) {
        plan.upsert.push({ kind: PROVIDER_WAIT, agent: waiting, message: row.message, actions: row.actions.filter((x) => !isReleaseAction(x)) });
      }
    }
  }
  return plan;
}
