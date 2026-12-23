/**
 * `codex app-server` owns ChatGPT OAuth, refresh-token rotation and the
 * device-code login. The access token and account id are read from
 * CODEX_HOME/auth.json.
 */

import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { readFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { createInterface, type Interface as ReadLineInterface } from 'node:readline';
import { MembraneError, OpenAIResponsesAPIAdapter, type CredentialResolver } from '@animalabs/membrane';
import type { CredentialSource } from './credential-state.js';

type JsonObject = Record<string, unknown>;

interface RpcResponse {
  id?: number;
  method?: string;
  params?: JsonObject;
  result?: JsonObject;
  error?: { code?: number; message?: string; data?: unknown };
}

interface PendingRequest {
  resolve(value: JsonObject): void;
  reject(error: Error): void;
  timer: ReturnType<typeof setTimeout>;
}

interface NotificationWaiter {
  method: string;
  predicate?: (params: JsonObject) => boolean;
  resolve(params: JsonObject): void;
  reject(error: Error): void;
  timer: ReturnType<typeof setTimeout>;
}

export interface CodexAuthProvider {
  /** Custom providers own login policy inside this callback. */
  getAccessToken(forceRefresh?: boolean): Promise<string>;
  getAccountId?(): string | undefined;
  readRateLimits?(): Promise<unknown>;
  logout?(): Promise<void>;
  cancelLogin?(): Promise<boolean>;
  gateway?: { baseURL: string };
  dispose?(): void;
}

export interface CodexAppServerAuthConfig {
  codexBinary?: string;
  codexHome?: string;
  loginTimeoutMs?: number;
  /** Require an existing ChatGPT login; never start a device-code login (default: false). */
  requireExistingLogin?: boolean;
  onLoginRequired?: (details: { verificationUrl: string; userCode: string }) => void;
}

/**
 * Forces file credential storage, because the inference adapter needs to
 * read the refreshed access token; permissions on auth.json remain Codex's.
 */
export class CodexAppServerAuth implements CodexAuthProvider {
  private readonly codexBinary: string;
  private readonly codexHome: string;
  private readonly loginTimeoutMs: number;
  private requireExistingLogin: boolean;
  private refreshAvailable: boolean | undefined;
  private activeAuthChanges = 0;
  private readonly onLoginRequired: (details: { verificationUrl: string; userCode: string }) => void;
  private child: ChildProcessWithoutNullStreams | null = null;
  private lines: ReadLineInterface | null = null;
  private nextId = 1;
  private pending = new Map<number, PendingRequest>();
  private waiters = new Set<NotificationWaiter>();
  private startPromise: Promise<void> | null = null;
  private authPromise: Promise<string> | null = null;
  private authIsRefresh = false;
  private stderrTail = '';
  private accountId: string | undefined;
  private pendingLogin: { loginId: string; abort: (error: Error) => void } | null = null;

  constructor(config: CodexAppServerAuthConfig = {}) {
    this.codexBinary = config.codexBinary ?? process.env.CODEX_BINARY ?? 'codex';
    this.codexHome = resolveCodexHome(config.codexHome);
    this.loginTimeoutMs = config.loginTimeoutMs ?? 10 * 60_000;
    this.requireExistingLogin = config.requireExistingLogin ?? false;
    this.onLoginRequired = config.onLoginRequired ?? (({ verificationUrl, userCode }) => {
      console.error('\nOpenAI Codex subscription login required.');
      console.error(`Open ${verificationUrl} and enter code: ${userCode}\n`);
    });
  }

  async getAccessToken(forceRefresh = false): Promise<string> {
    if (this.authPromise) {
      if (!forceRefresh || this.authIsRefresh) return this.authPromise;
      await this.authPromise.catch(() => {});
      return this.getAccessToken(true);
    }
    this.authIsRefresh = forceRefresh;
    this.authPromise = this.authenticate(forceRefresh).finally(() => {
      this.authPromise = null;
    });
    return this.authPromise;
  }

  getAccountId(): string | undefined {
    return this.accountId;
  }

  /** Tighten a supplied app-server's policy before the adapter acquires tokens. */
  enforceExistingLogin(): void {
    if (!this.requireExistingLogin && (this.authPromise || this.activeAuthChanges > 0)) {
      throw new Error('Codex authentication is in progress. Wait for the existing operation to finish, then retry configuring existing-login-only auth.');
    }
    this.requireExistingLogin = true;
  }

  get existingLoginRequired(): boolean {
    return this.requireExistingLogin;
  }

  canRefresh(): boolean {
    return this.refreshAvailable !== false;
  }

  existingLoginMessage(): string {
    return 'OpenAI Codex requires an existing ChatGPT login. Host login actions are disabled. ' +
      this.externalLoginMessage();
  }

  refreshDisabledReason(): string {
    return 'OpenAI Codex has no usable refresh token. ' + this.externalLoginMessage();
  }

  private externalLoginMessage(): string {
    return `Sign in with ChatGPT using CODEX_HOME=${shellQuote(this.codexHome)} ` +
      `${shellQuote(this.codexBinary)} -c 'cli_auth_credentials_store="file"' login, ` +
      'then restart the host process (or its service) and retry. ' +
      `The host reads ${join(this.codexHome, 'auth.json')}; a keyring-only login is insufficient.`;
  }

  async readRateLimits(): Promise<JsonObject> {
    await this.ensureStarted();
    return this.request('account/rateLimits/read', {});
  }

  async logout(): Promise<void> {
    this.activeAuthChanges++;
    try {
      await this.ensureStarted();
      await this.request('account/logout', {});
      this.refreshAvailable = false;
      this.accountId = undefined;
    } finally {
      this.activeAuthChanges--;
    }
  }

  /** Keep the owned re-login policy stable through logout and subsequent authentication. */
  async login(): Promise<void> {
    if (this.requireExistingLogin) throw new Error(this.existingLoginMessage());
    this.activeAuthChanges++;
    try {
      try {
        await this.logout();
      } catch (err) {
        console.error('[openai-codex] logout before re-login failed; continuing:', err instanceof Error ? err.message : err);
      }
      await this.getAccessToken(true);
    } finally {
      this.activeAuthChanges--;
    }
  }

  async cancelLogin(): Promise<boolean> {
    const pending = this.pendingLogin;
    if (!pending) return false;
    this.pendingLogin = null;
    try {
      await this.request('account/login/cancel', { loginId: pending.loginId });
    } catch (err) {
      console.error('[openai-codex] account/login/cancel failed; abandoning the wait anyway:', err instanceof Error ? err.message : err);
    }
    pending.abort(new Error('OpenAI Codex login cancelled by the operator (restart requested)'));
    return true;
  }

  dispose(): void {
    this.lines?.close();
    this.lines = null;
    this.child?.kill();
    this.child = null;
    const error = new Error('Codex app-server stopped');
    for (const request of this.pending.values()) {
      clearTimeout(request.timer);
      request.reject(error);
    }
    this.pending.clear();
    for (const waiter of this.waiters) {
      clearTimeout(waiter.timer);
      waiter.reject(error);
    }
    this.waiters.clear();
  }

  private async authenticate(forceRefresh: boolean): Promise<string> {
    await this.ensureStarted();
    let account = await this.readAccount(forceRefresh);

    if (account?.type !== 'chatgpt') {
      this.refreshAvailable = false;
      this.accountId = undefined;
      if (this.requireExistingLogin) {
        throw new MembraneError({
          type: 'auth',
          retryable: false,
          message: this.existingLoginMessage(),
          rawError: undefined,
        });
      }
      const login = await this.request('account/login/start', { type: 'chatgptDeviceCode' });
      const loginId = asString(login.loginId);
      const verificationUrl = asString(login.verificationUrl);
      const userCode = asString(login.userCode);
      if (!loginId || !verificationUrl || !userCode) {
        throw new Error('Codex app-server returned an incomplete device-code login response');
      }

      this.onLoginRequired({ verificationUrl, userCode });
      const wait = this.makeWaiter('account/login/completed', (params) => params.loginId === loginId, this.loginTimeoutMs);
      this.pendingLogin = { loginId, abort: wait.reject };
      let completed: JsonObject;
      try {
        completed = await wait.promise;
      } finally {
        if (this.pendingLogin?.loginId === loginId) this.pendingLogin = null;
      }
      if (completed.success !== true) {
        throw new Error(`OpenAI Codex login failed: ${asString(completed.error) || 'unknown error'}`);
      }
      account = await this.readAccount(true);
    }

    if (account?.type !== 'chatgpt') {
      throw new Error('OpenAI Codex subscription login did not produce a ChatGPT account');
    }
    return this.readAccessToken();
  }

  private async readAccount(refreshToken: boolean): Promise<JsonObject | null> {
    const result = await this.request('account/read', { refreshToken });
    const account = result.account;
    return account && typeof account === 'object' && !Array.isArray(account)
      ? account as JsonObject
      : null;
  }

  private async readAccessToken(): Promise<string> {
    const path = join(this.codexHome, 'auth.json');
    let text: string;
    try {
      text = await readFile(path, 'utf8');
    } catch (error) {
      throw this.credentialFileError(
        `Codex login succeeded but ${path} could not be read. ` +
        `Ensure cli_auth_credentials_store is set to \"file\".`,
        error,
      );
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(text);
    } catch {
      // The parser's message can quote the file's text, so it isn't passed
      // on, as a cause either: a cause is printed with its error.
      throw this.credentialFileError(`Codex login succeeded but ${path} isn't valid JSON.`);
    }
    const root = parsed as { tokens?: { access_token?: unknown; account_id?: unknown; refresh_token?: unknown } };
    const token = root?.tokens?.access_token;
    if (typeof token !== 'string' || token.length === 0) {
      throw this.credentialFileError(`Codex credential file ${path} does not contain tokens.access_token`);
    }
    this.accountId = typeof root.tokens?.account_id === 'string'
      ? root.tokens.account_id
      : undefined;
    this.refreshAvailable = typeof root.tokens?.refresh_token === 'string' && root.tokens.refresh_token.length > 0;
    return token;
  }

  private credentialFileError(message: string, cause?: unknown): Error {
    this.refreshAvailable = false;
    this.accountId = undefined;
    if (this.requireExistingLogin) {
      return new MembraneError({
        type: 'auth', retryable: false, message: this.existingLoginMessage(), rawError: undefined,
      });
    }
    return new Error(message, cause === undefined ? undefined : { cause });
  }

  private async ensureStarted(): Promise<void> {
    if (this.child && !this.child.killed) return;
    if (this.startPromise) return this.startPromise;
    this.startPromise = this.start().finally(() => {
      this.startPromise = null;
    });
    return this.startPromise;
  }

  private async start(): Promise<void> {
    const child = spawn(this.codexBinary, [
      'app-server',
      '--listen',
      'stdio://',
      '-c',
      'cli_auth_credentials_store="file"',
    ], {
      env: { ...process.env, CODEX_HOME: this.codexHome },
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    this.child = child;
    this.stderrTail = '';
    child.stderr.setEncoding('utf8');
    child.stderr.on('data', (chunk: string) => {
      this.stderrTail = (this.stderrTail + chunk).slice(-4000);
    });
    child.once('error', (error) => this.failAll(error));
    child.once('exit', (code, signal) => {
      const suffix = this.stderrTail.trim() ? `: ${this.stderrTail.trim()}` : '';
      this.failAll(new Error(`Codex app-server exited (${signal ?? code ?? 'unknown'})${suffix}`));
    });

    this.lines = createInterface({ input: child.stdout });
    this.lines.on('line', (line) => this.handleLine(line));

    await this.request('initialize', {
      clientInfo: {
        name: 'connectome_host',
        title: 'Connectome Host',
        version: '0.3.7',
      },
    });
    this.notify('initialized', {});
  }

  private request(method: string, params: JsonObject, timeoutMs = 30_000): Promise<JsonObject> {
    if (!this.child?.stdin.writable) {
      return Promise.reject(new Error('Codex app-server stdin is unavailable'));
    }
    const id = this.nextId++;
    return new Promise<JsonObject>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`Codex app-server request timed out: ${method}`));
      }, timeoutMs);
      this.pending.set(id, { resolve, reject, timer });
      this.child!.stdin.write(`${JSON.stringify({ method, id, params })}\n`);
    });
  }

  private notify(method: string, params: JsonObject): void {
    this.child?.stdin.write(`${JSON.stringify({ method, params })}\n`);
  }

  private waitForNotification(
    method: string,
    predicate?: (params: JsonObject) => boolean,
    timeoutMs = 30_000,
  ): Promise<JsonObject> {
    return this.makeWaiter(method, predicate, timeoutMs).promise;
  }

  private makeWaiter(
    method: string,
    predicate: ((params: JsonObject) => boolean) | undefined,
    timeoutMs: number,
  ): { promise: Promise<JsonObject>; reject: (error: Error) => void } {
    let waiterRef!: NotificationWaiter;
    const promise = new Promise<JsonObject>((resolve, reject) => {
      const waiter: NotificationWaiter = {
        method,
        predicate,
        resolve: (params) => {
          clearTimeout(waiter.timer);
          this.waiters.delete(waiter);
          resolve(params);
        },
        reject: (error) => {
          clearTimeout(waiter.timer);
          this.waiters.delete(waiter);
          reject(error);
        },
        timer: setTimeout(() => {
          this.waiters.delete(waiter);
          reject(new Error(`Timed out waiting for Codex app-server notification: ${method}`));
        }, timeoutMs),
      };
      waiterRef = waiter;
      this.waiters.add(waiter);
    });
    return { promise, reject: (error) => waiterRef.reject(error) };
  }

  get waiterCount(): number {
    return this.waiters.size;
  }

  private handleLine(line: string): void {
    let message: RpcResponse;
    try {
      message = JSON.parse(line) as RpcResponse;
    } catch {
      return;
    }

    if (typeof message.id === 'number') {
      const pending = this.pending.get(message.id);
      if (!pending) return;
      this.pending.delete(message.id);
      clearTimeout(pending.timer);
      if (message.error) {
        pending.reject(new Error(
          `Codex app-server error ${message.error.code ?? ''}: ${message.error.message ?? 'unknown error'}`,
        ));
      } else {
        pending.resolve(message.result ?? {});
      }
      return;
    }

    if (!message.method) return;
    const params = message.params ?? {};
    for (const waiter of [...this.waiters]) {
      if (waiter.method === message.method && (!waiter.predicate || waiter.predicate(params))) {
        waiter.resolve(params);
      }
    }
  }

  private failAll(error: Error): void {
    this.child = null;
    this.lines?.close();
    this.lines = null;
    for (const request of this.pending.values()) {
      clearTimeout(request.timer);
      request.reject(error);
    }
    this.pending.clear();
    for (const waiter of this.waiters) waiter.reject(error);
    this.waiters.clear();
  }
}

/**
 * `CODEX_GATE_TOKEN`: the ChatGPT logins live in an inference gate (the
 * gate's `/codex` leg holds, refreshes and picks them), so this host runs
 * no Codex CLI and holds no login — it authenticates to the gate with a
 * static gate token. `CODEX_BASE_URL` must name that gate: a gate token
 * must never travel to the ChatGPT backend.
 */
export function codexGateAuth(env: NodeJS.ProcessEnv = process.env): CodexAuthProvider | undefined {
  const token = env.CODEX_GATE_TOKEN?.trim();
  if (!token) return undefined;
  if (!env.CODEX_BASE_URL?.trim()) {
    throw new Error(
      'CODEX_GATE_TOKEN is set but CODEX_BASE_URL is not: refusing to send a gate token to the ChatGPT backend. ' +
      'Point CODEX_BASE_URL at the gate\'s codex leg (e.g. https://gate.animalabs.ai/codex).',
    );
  }
  return { getAccessToken: async () => token, gateway: { baseURL: env.CODEX_BASE_URL.trim() } };
}

export interface CodexSubscriptionAdapterConfig extends CodexAppServerAuthConfig {
  /** Supplied CodexAppServerAuth inherits the restriction. Other providers own
   *  their getAccessToken policy; the adapter only disables host login actions. */
  authProvider?: CodexAuthProvider;
  baseURL?: string;
  fastMode?: boolean;
}

export class CodexSubscriptionAdapter extends OpenAIResponsesAPIAdapter {
  override readonly name = 'openai-codex';
  private readonly auth: CodexAuthProvider;
  private readonly requestedExistingLogin: boolean;

  constructor(config: CodexSubscriptionAdapterConfig = {}) {
    const auth = config.authProvider ?? new CodexAppServerAuth(config);
    if (config.requireExistingLogin && auth instanceof CodexAppServerAuth) auth.enforceExistingLogin();
    const credentials: CredentialResolver = async ({ forceRefresh }) => {
      const token = await auth.getAccessToken(forceRefresh);
      const accountId = auth.getAccountId?.();
      return { token, headers: accountId ? { 'ChatGPT-Account-Id': accountId } : undefined };
    };
    super({
      mode: 'subscription',
      credentials,
      baseURL: config.baseURL ?? process.env.CODEX_BASE_URL,
      fastMode: config.fastMode,
      onFastModeFallback: (tier) => console.warn(
        `[openai-codex] Fast mode requested, but the service returned tier "${tier}". ` +
        'The current account or backend did not apply Fast mode.',
      ),
    });
    this.auth = auth;
    this.requestedExistingLogin = config.requireExistingLogin ?? false;
  }

  async readRateLimits(): Promise<unknown> {
    return this.auth.readRateLimits ? this.auth.readRateLimits() : null;
  }

  async refreshCredentials(): Promise<void> {
    await this.auth.getAccessToken(true);
  }

  async login(): Promise<void> {
    if (this.requireExistingLogin) {
      throw new Error(this.loginDisabledReason());
    }
    if (this.auth instanceof CodexAppServerAuth) return this.auth.login();
    if (this.auth.logout) {
      try {
        await this.auth.logout();
      } catch (err) {
        console.error('[openai-codex] logout before re-login failed; continuing:', err instanceof Error ? err.message : err);
      }
    }
    await this.auth.getAccessToken(true);
  }

  credentialSource(): CredentialSource {
    if (this.auth.gateway) {
      return {
        provider: `${this.name} via ${this.auth.gateway.baseURL}`,
        canRefresh: () => false,
      };
    }
    const adapter = this;
    return {
      provider: this.name,
      canRefresh: () => this.auth instanceof CodexAppServerAuth ? this.auth.canRefresh() : true,
      refresh: () => this.refreshCredentials(),
      get refreshDisabledReason() {
        return adapter.auth instanceof CodexAppServerAuth ? adapter.auth.refreshDisabledReason() : undefined;
      },
      get login() { return adapter.requireExistingLogin ? undefined : () => adapter.login(); },
      get loginDisabledReason() { return adapter.requireExistingLogin ? adapter.loginDisabledReason() : undefined; },
      ...(this.auth.cancelLogin ? { cancelLogin: () => this.auth.cancelLogin!() } : {}),
    };
  }

  dispose(): void {
    this.auth.dispose?.();
  }

  private get requireExistingLogin(): boolean {
    return this.requestedExistingLogin || (this.auth instanceof CodexAppServerAuth && this.auth.existingLoginRequired);
  }

  private loginDisabledReason(): string {
    return this.auth instanceof CodexAppServerAuth
      ? this.auth.existingLoginMessage()
      : 'OpenAI Codex requires an existing ChatGPT login; host login actions are disabled. ' +
        'Provision an existing credential through the configured auth provider, then retry.';
  }
}

/** Preserve the opt-in values; warn about other non-empty values without echoing them. */
export function parseCodexRequireExistingLogin(
  value: string | undefined,
  warn: (message: string) => void = message => console.warn(message),
): boolean {
  const normalized = (value ?? '').trim().toLowerCase();
  if (normalized === '1' || normalized === 'true') return true;
  if (normalized !== '' && normalized !== '0' && normalized !== 'false') {
    warn('CODEX_REQUIRE_EXISTING_LOGIN is unrecognized; restriction is off. Use 1/true to enable or 0/false to disable.');
  }
  return false;
}

function shellQuote(value: string): string {
  return "'" + value.replace(/'/g, "'\\''") + "'";
}

function asString(value: unknown): string {
  return typeof value === 'string' ? value : '';
}

export function resolveCodexHome(configured?: string): string {
  const path = configured ?? process.env.CODEX_HOME ?? join(homedir(), '.codex');
  if (path === '~') return homedir();
  return path.startsWith('~/') ? join(homedir(), path.slice(2)) : path;
}
