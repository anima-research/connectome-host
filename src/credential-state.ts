import type { QuotaMeter, QuotaSnapshot } from './quota-meter.js';

export type CredentialStateKind =
  | 'ok'
  | 'quota-spent'
  | 'quota-unreadable'
  | 'account-refused'
  | 'auth-expiring'
  | 'auth-expired'
  | 'auth-rejected'
  | 'auth-login-required';

export type CredentialActionId = 'refresh' | 'login' | 'set-token' | 'recheck';

export interface CredentialAction {
  id: CredentialActionId;
  /** Button / command label. */
  label: string;
  /** One line of operator guidance, e.g. what to paste. */
  hint?: string;
}

/** The wire shape (health snapshot, `credential` panel op, alert data). Never
 *  carries a token. */
export interface CredentialState {
  kind: CredentialStateKind;
  provider: string;
  /** Operator-facing one-liner; also the alert message. */
  message: string;
  /** Epoch ms the current state was entered. */
  since: number;
  /** Epoch ms the condition is expected to lift by itself (quota reset,
   *  token expiry for `auth-expiring`), when known. */
  until?: number;
  /** Spent window labels (`weekly`, `5h`, …) for `quota-spent`. */
  windows?: string[];
  /** Why the provider refuses the account (`account-refused`): host vocabulary, not the provider's text. */
  reason?: AccountRefusalReason;
  /** The source can rotate the credential without operator input, which it
   *  can't while a login is pending. */
  rotatable: boolean;
  /** Epoch ms of the credential's own expiry, when the source knows it. */
  expiresAt?: number;
  /** Actions the host can run for this state, in the order to offer them. */
  actions: CredentialAction[];
  /** Device-code login in progress (`auth-login-required`). */
  login?: { verificationUrl: string; userCode: string };
  /** Outcome of the last operator action, for the panel. */
  lastAction?: { id: CredentialActionId; at: number; ok: boolean; message: string; said: string };
  /** While the last write of the credential to its file failed: what the
   *  `credential-unsaved` alert said. */
  unsaved?: string;
}

export interface CredentialSource {
  readonly provider: string;
  canRefresh(): boolean;
  refresh?(): Promise<void>;
  /** Recovery guidance when this source cannot refresh its credential. */
  refreshDisabledReason?: string;
  login?(): Promise<void>;
  /** Recovery guidance for an intentionally unavailable host login action. */
  loginDisabledReason?: string;
  cancelLogin?(): Promise<boolean>;
  setToken?(token: string): Promise<void> | void;
  expiresAt?(): number | undefined;
  /** Only 401/403 count as an auth verdict: an inference-only token answers
   *  429 on the usage endpoint. */
  probe?(): Promise<void>;
  currentToken?(): string | undefined;
  writeBack?(): void;
}

export interface CredentialMonitorOptions {
  source: CredentialSource;
  quotaMeter?: QuotaMeter | null;
  modelFor?: () => string | undefined;
  alert: (kind: string, message: string, data: Record<string, unknown>) => void;
  now?: () => number;
  expiryWarningMs?: number;
  unreadableAfterErrors?: number;
}

export const JAM_ALERT_KINDS: ReadonlySet<string> = new Set([
  'quota-spent',
  'auth-expired',
  'auth-rejected',
  'account-refused',
  'auth-login-required',
]);

const DEFAULT_EXPIRY_WARNING_MS = 30 * 60_000;
/** The longest one step of the account-refused settle timer waits: a longer timer fires at once (2^31-1 ms). */
const UNTIL_TIMER_STEP_MS = 60 * 60_000;
const DEFAULT_UNREADABLE_AFTER = 3;
const EXPIRING_RECHECK_MS = 60_000;

function isRecord(v: unknown): v is Record<string, unknown> {
  return !!v && typeof v === 'object';
}

/** Membrane's typed auth verdict, or a bare HTTP 401/403 from another layer. */
export function isAuthFailure(error: unknown): boolean {
  if (!isRecord(error)) return false;
  if (error.type === 'auth') return true;
  const status = error.httpStatus ?? error.status;
  return status === 401 || status === 403;
}

export type AccountRefusalReason = 'usage-limit' | 'low-balance' | 'org-disabled';

export interface AccountRefusal {
  reason: AccountRefusalReason;
  // Epoch ms the provider says access returns, where its text names a time (read as UTC).
  until?: number;
}

const ACCOUNT_HINTS: Readonly<Record<AccountRefusalReason, string>> = Object.freeze({
  'usage-limit': "Wait for the limit to reset, or raise it in the provider's console. The next model call tells; a re-check can't see this, and another key of the same account is refused the same way.",
  'low-balance': "Top up the account's balance in the provider's console. The next model call tells; a re-check can't see this, and another key of the same account is refused the same way.",
  'org-disabled': "Ask the provider about the organization. The next model call tells; a re-check can't see this, and another key of the same account is refused the same way.",
});

// The provider refusing the account, not the credential. Membrane types these `auth`, on purpose, so that no
// caller retries them (its ACCOUNT_REFUSAL_PATTERN), and gives only the text, so the text is matched here: the
// usage limit of an organization or a workspace, a credit balance too low, an organization disabled. The fourth
// text membrane types this way, a Claude subscription's token "only authorized for use with Claude Code", is the
// credential itself refused, and stays with auth-rejected: another credential does help there.
export function accountRefusal(text: string): AccountRefusal | undefined {
  if (/reached your specified (?:workspace )?API usage limits/i.test(text)) {
    const m = /regain access on (\d{4}-\d{2}-\d{2})(?: at (\d{1,2}):(\d{2})(?::(\d{2}))?)?/i.exec(text);
    if (!m) return { reason: 'usage-limit' };
    const until = Date.parse(`${m[1]}T${(m[2] ?? '0').padStart(2, '0')}:${m[3] ?? '00'}:${m[4] ?? '00'}Z`);
    return Number.isNaN(until) ? { reason: 'usage-limit' } : { reason: 'usage-limit', until };
  }
  if (/credit balance is too low/i.test(text)) return { reason: 'low-balance' };
  if (/organization has been disabled/i.test(text)) return { reason: 'org-disabled' };
  return undefined;
}

export class CredentialMonitor {
  private readonly source: CredentialSource;
  private readonly meter: QuotaMeter | null;
  private readonly modelFor: () => string | undefined;
  private readonly alert: CredentialMonitorOptions['alert'];
  private readonly now: () => number;
  private readonly expiryWarningMs: number;
  private readonly unreadableAfter: number;
  private state: CredentialState;
  private meterErrors = 0;
  private meterVerdict: PendingState | null = null;
  private unsubMeter: (() => void) | null = null;
  private expiryTimer: ReturnType<typeof setTimeout> | null = null;
  /** Fires at the time a refused account's provider named, and settles optimistically (R2-2). */
  private untilTimer: ReturnType<typeof setTimeout> | null = null;
  private actionChain: Promise<void> = Promise.resolve();
  private actionsRunning = 0;
  private loginInFlight = false;
  private disposed = false;
  private unsaved: string | undefined;

  constructor(options: CredentialMonitorOptions) {
    this.source = options.source;
    this.meter = options.quotaMeter ?? null;
    this.modelFor = options.modelFor ?? (() => undefined);
    this.alert = options.alert;
    this.now = options.now ?? Date.now;
    this.expiryWarningMs = options.expiryWarningMs ?? DEFAULT_EXPIRY_WARNING_MS;
    this.unreadableAfter = options.unreadableAfterErrors ?? DEFAULT_UNREADABLE_AFTER;
    this.state = this.okState();
    if (this.meter) {
      this.unsubMeter = this.meter.onChange((snapshot) => this.observeMeter(snapshot));
      const current = this.meter.getSnapshot();
      if (current) this.observeMeter(current);
    }
    this.armExpiryTimer();
  }

  get provider(): string {
    return this.source.provider;
  }

  snapshot(): CredentialState {
    return {
      ...this.current(),
      actions: [...this.state.actions],
      ...(this.unsaved !== undefined ? { unsaved: this.unsaved } : {}),
    };
  }

  private current(): CredentialState {
    const { expiresAt: _entered, ...state } = this.state;
    const expiresAt = this.expiry();
    return {
      ...state,
      ...(state.kind === 'auth-login-required' ? {} : { rotatable: this.source.canRefresh() }),
      ...(expiresAt !== undefined ? { expiresAt } : {}),
    };
  }

  bearer(): string | undefined {
    try {
      return this.source.currentToken?.();
    } catch {
      return undefined;
    }
  }

  private authHasPrecedence(): boolean {
    return (this.state.kind.startsWith('auth-') && this.state.kind !== 'auth-expiring') || this.state.kind === 'account-refused';
  }

  private armUntilTimer(until: number | undefined): void {
    this.clearUntilTimer();
    if (this.disposed || until === undefined) return;
    // A refusal that arrives at or after its own stated return time is evidence against that time
    // (a host clock ahead of the provider's, or a stale text): nothing is armed on it.
    if (until <= this.now()) return;
    // At the time the provider named, the state settles optimistically, as a re-check can't see the account:
    // channels hear "can respond again" then, and if the provider was wrong the next call raises it again.
    // Waited in steps of at most an hour, as armExpiryTimer waits: a timer longer than 2^31-1 ms (24.8 days)
    // fires at once in Node and Bun, and a monthly limit's return date is often further off than that.
    const tick = (): void => {
      this.untilTimer = null;
      if (this.disposed || this.state.kind !== 'account-refused') return;
      const left = until - this.now();
      if (left <= 0) {
        this.settleAfterAuth();
        return;
      }
      this.untilTimer = setTimeout(tick, Math.min(left, UNTIL_TIMER_STEP_MS));
      this.untilTimer.unref?.();
    };
    this.untilTimer = setTimeout(tick, Math.min(until - this.now(), UNTIL_TIMER_STEP_MS));
    this.untilTimer.unref?.();
  }

  private clearUntilTimer(): void {
    if (this.untilTimer) clearTimeout(this.untilTimer);
    this.untilTimer = null;
  }

  private accountRefused(refusal: AccountRefusal, detail: string): PendingState {
    const reason = refusal.reason === 'usage-limit' ? 'its API usage limit is reached'
      : refusal.reason === 'low-balance' ? 'its credit balance is too low' : 'the organization is disabled';
    return {
      kind: 'account-refused',
      // The return time is in the message, as quota-spent's "resets" and auth-expiring's time are: the Web UI
      // renders the message alone. It rides in `until` too, for the notices' own line and a fleet parent.
      message: `${this.source.provider} refuses the account: ${reason}${refusal.until !== undefined ? `; access returns ${new Date(refusal.until).toISOString()}` : ''} — not the credential (${trim(detail)})`,
      // The source's capability, as for every other state; that no refresh is offered here is said by `actions`.
      rotatable: this.source.canRefresh(),
      reason: refusal.reason,
      ...(refusal.until !== undefined ? { until: refusal.until } : {}),
      actions: [
        { id: 'recheck', label: 'Re-check', hint: ACCOUNT_HINTS[refusal.reason] },
        ...(this.source.setToken ? [{ id: 'set-token' as const, label: 'Use another account', hint: 'Pastes a token of a different account for this process.' }] : []),
      ],
    };
  }

  private applyMeterVerdict(): void {
    if (this.authHasPrecedence()) return;
    if (this.meterVerdict) {
      this.transition(this.meterVerdict);
      return;
    }
    if (this.state.kind === 'auth-expiring') return;
    this.transition(this.okState());
    this.checkExpiry();
  }

  dispose(): void {
    this.disposed = true;
    this.unsubMeter?.();
    this.unsubMeter = null;
    if (this.expiryTimer) clearTimeout(this.expiryTimer);
    this.expiryTimer = null;
    if (this.untilTimer) clearTimeout(this.untilTimer);
    this.untilTimer = null;
  }

  observeError(error: unknown): void {
    if (this.disposed) return;
    if (!isAuthFailure(error)) return;
    if (this.state.kind === 'auth-login-required') return;
    const detail = isRecord(error) && typeof error.message === 'string' ? error.message : 'authentication rejected';
    const refusal = accountRefusal(detail);
    if (refusal) {
      this.transition(this.accountRefused(refusal, detail));
      this.armUntilTimer(refusal.until);
      return;
    }
    const expiresAt = this.expiry();
    const expired = expiresAt !== undefined && expiresAt <= this.now();
    const status = isRecord(error) ? error.httpStatus ?? error.status : undefined;
    const disabledLogin = status !== 401 && status !== 403 && detail === this.source.loginDisabledReason;
    this.transition({
      kind: expired ? 'auth-expired' : 'auth-rejected',
      message: expired
        ? `${this.source.provider} credential expired ${new Date(expiresAt).toISOString()} — the provider rejects it (${trim(detail)})`
        : disabledLogin
          ? `${this.source.provider} authentication unavailable: ${detail}`
          : `${this.source.provider} rejected the credential (${trim(detail)})`,
      rotatable: this.source.canRefresh(),
      ...(expiresAt !== undefined ? { expiresAt } : {}),
      actions: this.authActions(),
    });
  }

  observeSuccess(): void {
    if (this.disposed) return;
    if (this.authHasPrecedence()) this.settleAfterAuth();
    else if (this.state.kind === 'auth-expiring') this.checkExpiry();
  }

  private settleAfterAuth(): void {
    if (this.meterVerdict) {
      this.transition(this.meterVerdict);
      return;
    }
    this.transition(this.okState());
    this.checkExpiry();
  }

  loginRequired(details: { verificationUrl: string; userCode: string }): void {
    if (this.disposed) return;
    this.transition({
      kind: 'auth-login-required',
      message: `${this.source.provider} login required — open ${details.verificationUrl} and enter code ${details.userCode}`,
      rotatable: false,
      login: { ...details },
      actions: [
        ...(this.source.login ? [{ id: 'login' as const, label: 'Restart login', hint: 'Starts a new device-code login and shows a fresh code.' }] : []),
        { id: 'recheck', label: 'Re-check' },
      ],
    });
  }

  observeWriteBack(file: string, error?: string): void {
    if (this.disposed) return;
    const provider = this.source.provider;
    if (error === undefined) {
      if (this.unsaved === undefined) return;
      this.unsaved = undefined;
      this.emit('credential-unsaved-clear', `${provider} credential written to ${file}`, { provider });
      return;
    }
    const why = error.trim() ? ` (${trim(error)})` : '';
    this.unsaved = `${provider} credential couldn't be written to ${file}${why} — the credential in use may not be in that file, which is what a restart reads`;
    this.emit('credential-unsaved', this.unsaved, {
      provider,
      actions: [{ id: 'recheck', label: 'Re-check', hint: 'Writes the credential to its file again, then re-checks it.' }],
    });
  }

  private observeMeter(snapshot: QuotaSnapshot): void {
    if (this.disposed || !this.meter) return;
    const model = this.modelFor();
    const spent = this.meter.spentWindows(model);
    const until = this.meter.blockedUntil(model);
    if (spent.length > 0 && (until !== undefined || this.meter.spentWithUnknownReset(model))) {
      const labels = spent.map((w) => w.label);
      this.meterVerdict = {
        kind: 'quota-spent',
        message: `${this.source.provider} subscription quota spent (${labels.join(', ')}) — ` +
          (until !== undefined ? `resets ${new Date(until).toISOString()}` : 'reset time not reported'),
        rotatable: this.source.canRefresh(),
        windows: labels,
        ...(until !== undefined ? { until } : {}),
        actions: [
          { id: 'recheck', label: 'Re-read quota' },
          ...(this.source.setToken ? [{ id: 'set-token' as const, label: 'Use another token', hint: 'Paste a token from a different subscription.' }] : []),
        ],
      };
      this.applyMeterVerdict();
      return;
    }
    if (snapshot.error && snapshot.fetchedAt === 0) {
      this.meterErrors++;
      if (this.meterErrors >= this.unreadableAfter) {
        this.meterVerdict = {
          kind: 'quota-unreadable',
          message: `${this.source.provider} quota cannot be read (${trim(snapshot.error)}) — ` +
            'no spent-quota hold is possible for this credential; a 429 that states a retry-after holds ' +
            "the agent's turns until then, and one that doesn't is retried as a throttle",
          rotatable: this.source.canRefresh(),
          actions: [{ id: 'recheck', label: 'Re-read quota' }],
        };
        this.applyMeterVerdict();
      }
      return;
    }
    if (!snapshot.error) {
      this.meterErrors = 0;
      this.meterVerdict = null;
      this.applyMeterVerdict();
    }
  }

  private checkExpiry(): void {
    if (this.disposed) return;
    const expiresAt = this.expiry();
    this.armExpiryTimer();
    if (expiresAt === undefined) {
      if (this.state.kind === 'auth-expiring') this.settleAfterAuth();
      return;
    }
    const remaining = expiresAt - this.now();
    if (remaining > this.expiryWarningMs) {
      // The token rotated (a 401 retried inside one provider call shows
      // here only as a success tap): the old countdown is over.
      if (this.state.kind === 'auth-expiring') this.settleAfterAuth();
      return;
    }
    if (remaining <= 0) {
      if (this.state.kind !== 'ok' && this.state.kind !== 'auth-expiring') return;
      this.transition({
        kind: 'auth-expired',
        message: `${this.source.provider} credential expired ${new Date(expiresAt).toISOString()} — the next call will be rejected`,
        rotatable: this.source.canRefresh(),
        expiresAt,
        actions: this.authActions(),
      });
      return;
    }
    if (this.state.kind !== 'ok' && this.state.kind !== 'auth-expiring') return;
    const minutes = Math.max(1, Math.round(remaining / 60_000));
    this.transition({
      kind: 'auth-expiring',
      message: `${this.source.provider} credential expires in ~${minutes} min (${new Date(expiresAt).toISOString()})`,
      rotatable: this.source.canRefresh(),
      until: expiresAt,
      expiresAt,
      actions: this.authActions(),
    });
  }

  private armExpiryTimer(): void {
    if (this.expiryTimer) clearTimeout(this.expiryTimer);
    this.expiryTimer = null;
    if (this.disposed) return;
    const expiresAt = this.expiry();
    if (expiresAt === undefined) return;
    const warnAt = expiresAt - this.expiryWarningMs;
    const delay = Math.max(1_000, Math.min(warnAt - this.now(), EXPIRING_RECHECK_MS * 60));
    const wait = warnAt <= this.now() ? EXPIRING_RECHECK_MS : delay;
    this.expiryTimer = setTimeout(() => this.checkExpiry(), wait);
    this.expiryTimer.unref?.();
  }

  runAction(id: CredentialActionId, params: { token?: string } = {}): Promise<CredentialState> {
    let queued: { token?: string; restart?: boolean } = params;
    if (id === 'login' && this.loginInFlight) {
      if (this.source.cancelLogin) {
        void this.source.cancelLogin().catch(() => false);
        queued = { ...params, restart: true };
      } else {
        const message = 'a login is already in progress — enter the code shown, or wait for it to expire';
        this.state = { ...this.state, lastAction: { id, at: this.now(), ok: false, message, said: message } };
        return Promise.resolve(this.snapshot());
      }
    }
    const run = this.actionChain.then(() => this.performAction(id, queued));
    const settled = run.then(() => undefined, () => undefined);
    this.actionChain = settled;
    this.actionsRunning++;
    void settled.then(() => { this.actionsRunning--; });
    return run;
  }

  /** Whether an action asked for here, from any entry, hasn't settled yet. */
  actionInFlight(): boolean {
    return this.actionsRunning > 0;
  }

  private async performAction(id: CredentialActionId, params: { token?: string; restart?: boolean }): Promise<CredentialState> {
    const at = this.now();
    const done = (ok: boolean, message: string, said = message): CredentialState => {
      this.state = { ...this.state, lastAction: { id, at, ok, message, said } };
      return this.snapshot();
    };
    try {
      switch (id) {
        case 'refresh': {
          if (!this.source.refresh || !this.source.canRefresh()) {
            return done(false, this.source.refreshDisabledReason ?? `${this.source.provider} credential cannot be refreshed by the host — paste a new token instead`);
          }
          await this.source.refresh();
          return done(...(await this.settle('refreshed', id)));
        }
        case 'login': {
          if (!this.source.login) return done(false, this.source.loginDisabledReason ?? `${this.source.provider} has no interactive login`);
          if (params.restart && !this.state.kind.startsWith('auth-')) return done(true, 'login no longer needed — the credential is accepted');
          this.loginInFlight = true;
          try {
            await this.source.login();
          } finally {
            this.loginInFlight = false;
          }
          return done(...(await this.settle('login completed', id)));
        }
        case 'set-token': {
          if (!this.source.setToken) return done(false, `${this.source.provider} credential cannot be replaced at runtime`);
          const token = typeof params.token === 'string' ? params.token.trim() : '';
          if (!token) return done(false, 'set-token needs a non-empty token');
          await this.source.setToken(token);
          return done(...(await this.settle('token replaced', id)));
        }
        case 'recheck': {
          if (this.unsaved !== undefined) this.source.writeBack?.();
          await this.meter?.refresh();
          return done(...(await this.settle('re-checked', id)));
        }
        default:
          return done(false, `unknown credential action: ${String(id)}`);
      }
    } catch (err) {
      const reason = err instanceof Error ? err.message : String(err);
      const disabledLogin = isAuthFailure(err) && reason === this.source.loginDisabledReason;
      if (disabledLogin) this.observeError(err);
      const message = `${id} failed: ${disabledLogin ? reason : trim(reason)}`;
      return done(false, message, disabledLogin ? message : `${id} failed`);
    }
  }

  private async settle(what: string, id: CredentialActionId): Promise<[boolean, string, string?]> {
    this.armExpiryTimer();
    if (this.state.kind === 'account-refused' && (id === 'recheck' || id === 'refresh')) {
      // The usage probe can't see a refusal of the account: a 2xx says nothing about it, and a 401/403 from
      // the usage path names no reason. The next model call is the check, and it isn't made here: it costs,
      // and may count against the very limit. A pasted token or a new login is another credential, and is
      // probed as any pasted token is: a 401 is its own verdict, a 2xx clears the old account's refusal.
      return [true, `${what}; the usage endpoint can't see a refusal of the account — the next model call will tell`];
    }
    if (!this.source.probe) {
      if (id === 'recheck') {
        return [true, `${what}; nothing to verify for ${this.source.provider} (no probe) — state unchanged`];
      }
      if (this.state.kind.startsWith('auth-')) this.settleAfterAuth();
      return [true, `${what}; not verified (no probe for ${this.source.provider}) — the next call will tell`];
    }
    try {
      await this.source.probe();
      if (this.state.kind.startsWith('auth-') || this.state.kind === 'account-refused') this.settleAfterAuth();
      return [true, `${what}; credential verified`];
    } catch (err) {
      if (isAuthFailure(err)) {
        const reason = err instanceof Error ? err.message : String(err);
        this.transition({
          kind: 'auth-rejected',
          message: `${this.source.provider} still rejects the credential after ${what} (${trim(reason)})`,
          rotatable: this.source.canRefresh(),
          actions: this.authActions(),
        });
        return [false, `${what}, but the provider still rejects the credential`];
      }
      const reason = err instanceof Error ? err.message : String(err);
      return [true, `${what}; verification inconclusive (${trim(reason)})`, `${what}; verification inconclusive`];
    }
  }

  private okState(): CredentialState {
    const expiresAt = this.expiry();
    return {
      kind: 'ok',
      provider: this.source.provider,
      message: 'credential ok',
      since: this.now(),
      rotatable: this.source.canRefresh(),
      ...(expiresAt !== undefined ? { expiresAt } : {}),
      actions: [],
    };
  }

  private authActions(): CredentialAction[] {
    const actions: CredentialAction[] = [];
    if (this.source.canRefresh() && this.source.refresh) {
      actions.push({ id: 'refresh', label: 'Refresh token', hint: 'Rotates the credential with its refresh token.' });
    }
    if (this.source.login) actions.push({ id: 'login', label: 'Log in again' });
    if (this.source.setToken) {
      actions.push({ id: 'set-token', label: 'Paste new token', hint: 'Replaces the credential in memory for this process.' });
    }
    actions.push({ id: 'recheck', label: 'Re-check' });
    return actions;
  }

  private expiry(): number | undefined {
    try {
      return this.source.expiresAt?.();
    } catch {
      return undefined;
    }
  }

  private transition(next: PendingState): void {
    const prev = this.state;
    const state: CredentialState = {
      ...next,
      provider: next.provider ?? this.source.provider,
      since: next.kind === prev.kind ? prev.since : (next.since ?? this.now()),
      ...(prev.lastAction ? { lastAction: prev.lastAction } : {}),
    };
    const same = prev.kind === state.kind && prev.message === state.message;
    this.state = state;
    // The settle at the provider's time belongs to account-refused alone; leaving the state drops it.
    if (state.kind !== 'account-refused') this.clearUntilTimer();
    if (same) return;
    const data = this.alertData(state);
    if (prev.kind !== 'ok' && prev.kind !== state.kind) {
      this.emit(`${prev.kind}-clear`, state.kind === 'ok' ? `${this.source.provider} credential ok` : `superseded by ${state.kind}`, data);
    }
    if (state.kind !== 'ok') this.emit(state.kind, state.message, data);
  }

  private emit(kind: string, message: string, data: Record<string, unknown>): void {
    try {
      this.alert(kind, message, data);
    } catch (err) {
      console.error(`[credential-monitor] alert sink threw for ${kind}:`, err instanceof Error ? err.message : err);
    }
  }

  private alertData(state: CredentialState): Record<string, unknown> {
    const { message: _m, lastAction: _l, ...rest } = state;
    return { ...rest };
  }
}

type PendingState = Omit<CredentialState, 'provider' | 'since'> & { provider?: string; since?: number };

function trim(text: string, max = 200): string {
  const oneLine = text.replace(/\s+/g, ' ').trim();
  return oneLine.length > max ? `${oneLine.slice(0, max - 1)}…` : oneLine;
}
