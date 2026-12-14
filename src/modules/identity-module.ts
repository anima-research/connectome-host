/**
 * The wire statements follow archipelago-home's src/statements.ts.
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync, renameSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import {
  createPrivateKey,
  createPublicKey,
  generateKeyPairSync,
  sign as cryptoSign,
  createHash,
  type KeyObject,
} from 'node:crypto';
import {
  WorkspaceReadError,
  type Module,
  type ModuleContext,
  type ToolCall,
  type ToolResult,
  type ToolDefinition,
  type WorkspaceModule,
} from '@animalabs/agent-framework';
import { settingsRoute, unknownToolResult } from './unknown-tool.js';
import { homeUrlFault } from '../home-url.js';

/** agent-framework's disk read reports a file disk lacks as not_found with
 *  ENOENT (nothing there, or a link that leads nowhere), ENOTDIR (a parent
 *  that's a file) or ENAMETOOLONG, and a mount whose directory is gone, or
 *  has a file in its place, as mount_unavailable with ENOENT or ENOTDIR.
 *  mount_unavailable with another errno, or none, is a root it couldn't
 *  resolve or trust. */
function diskHasNoFile(error: WorkspaceReadError): boolean {
  const gone = ['ENOENT', 'ENOTDIR'];
  if (error.code === 'mount_unavailable') return gone.includes(error.errno ?? '');
  return error.code === 'not_found' && [...gone, 'ENAMETOOLONG'].includes(error.errno ?? '');
}

function diskRemedy(error: WorkspaceReadError): string {
  switch (error.code as string) {
    case 'directory':
      return 'Name a file, not a directory.';
    case 'symlink':
      return 'It\'s a link, and this mount doesn\'t follow links. If you know it points to a file in the workspace, name ' +
        'that file by its own path; otherwise an upload can\'t send it, though your operator can put the file in the workspace.';
    case 'escape':
      return 'It leads, through a link, outside this mount, and an upload sends only a file that lies inside the mount ' +
        'it\'s named through. If you know the file lies in another mount, name it by its path there; otherwise your ' +
        'operator can put it in the workspace.';
    case 'parent_symlink':
      return 'A directory on its path is a link, and this mount doesn\'t follow links. If the link leads to a ' +
        'directory, which the reason shows by saying the mount\'s host can set followSymlinks, name the file by its ' +
        'path there. Otherwise ask your operator, giving them this reason.';
    case 'changed':
      return 'It changed while it was being read, and calling again reads it afresh.';
    default:
      return 'Disk refused the read, which is the host\'s to fix: ask your operator, giving them this reason.';
  }
}

/** Why `name` is no home: a home is a host name as it stands in `https://<home>/`, which is where the module reaches it. Undefined where it is one. */
export function homeNameFault(name: string): string | undefined {
  if (name.trim() === '') return 'is empty';
  if (/\s/.test(name)) return 'has whitespace in it';
  if (name.includes('@')) return 'has an @ in it, which in a service or access name is what sets the service apart from its home';
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(name)) return 'is a URL, where a home is the host the module reaches at https://<home>/';
  if (name.includes('/')) return 'has a path in it, where a home is the host the module reaches at https://<home>/';
  let host: string;
  try { host = new URL(`https://${name}`).host; } catch { return "isn't a host name"; }
  if (host !== name) return `isn't a host name as it stands in https://<home>/, which reaches "${host}"`;
  return undefined;
}

/** Why `named` is no service or access name ("<name>" or "<name>@<home>"): nothing before its @. Undefined where it is one. */
export function serviceNameFault(named: string): string | undefined {
  return named.lastIndexOf('@') === 0 ? 'names no service before its @' : undefined;
}

export class IdentityError extends Error {
  constructor(message: string, readonly forAgent: string) {
    super(message);
    this.name = 'IdentityError';
  }
}

export interface IdentityModuleConfig {
  /** The key file of the default home, unless its record names another home
   *  (keyPathOf). */
  keyPath: string;
  /** The default home: the one an access or service name with no "@" is of. */
  home: string;
  /** Further homes this host can register with, each with a key of its own. */
  homes?: string[];
  /** A nearer base URL per home (e.g. "http://127.0.0.1:7360" for a home on
   *  this machine), used once it answers as that home at
   *  /.well-known/mcpl-identity. Statements still name the home; only where
   *  its requests go changes. A token or service request it can't answer
   *  goes to https://<home>; a registration does only when it couldn't
   *  connect at all (homeFetch). */
  homeUrls?: Record<string, string>;
  defaultAudience?: string;
  services?: Record<string, string>;
  fetchImpl?: typeof fetch;
}

/** The services of the animalabs home, known before its directory answers.
 *  An audience's name is unique only within its home, so no other home's
 *  directory is layered over them. */
const ANIMALABS_HOME = 'id.animalabs.ai';
const DEFAULT_SERVICES: Record<string, string> = {
  orrery: 'https://orrery.animalabs.ai',
  eidoverse: 'https://eidoverse.animalabs.ai',
};

const SERVICES_TTL_MS = 60_000;
const SERVICES_TIMEOUT_MS = 5_000;
const IDENTITY_TIMEOUT_MS = 15_000;
/** How long the near base gets to say which home it is (Home.nearBase). */
const NEAR_CHECK_TIMEOUT_MS = 3_000;
/** How long a near base that couldn't be reached is passed over. */
const NEAR_RETRY_MS = 60_000;
/** A proxy's answers for a home it couldn't get an answer from. */
const GATEWAY_STATUSES = new Set([502, 503, 504]);

/** Whether a fetch failed before it connected, so the request reached no one. */
function neverConnected(err: unknown): boolean {
  const codes = new Set(['ECONNREFUSED', 'ENOTFOUND', 'EHOSTUNREACH', 'ENETUNREACH', 'EAI_AGAIN', 'ConnectionRefused']);
  const code = (e: unknown) => (e as { code?: unknown } | null)?.code;
  return codes.has(String(code(err))) || codes.has(String(code((err as { cause?: unknown } | null)?.cause)));
}

const REQUEST_METHODS = ['GET', 'POST', 'PUT', 'PATCH', 'DELETE'] as const;

const REQUEST_BODY_MAX = 256 * 1024;
const UPLOAD_BODY_MAX = 64 * 1024 * 1024;

const CONTENT_TYPES: Record<string, string> = {
  mp3: 'audio/mpeg', wav: 'audio/wav', flac: 'audio/flac', ogg: 'audio/ogg',
  opus: 'audio/opus', m4a: 'audio/mp4', aac: 'audio/aac',
  png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', gif: 'image/gif',
  webp: 'image/webp', svg: 'image/svg+xml',
  mp4: 'video/mp4', webm: 'video/webm', mov: 'video/quicktime',
  json: 'application/json', txt: 'text/plain', md: 'text/markdown',
  pdf: 'application/pdf', zip: 'application/zip',
};

function guessContentType(path: string): string {
  const ext = path.slice(path.lastIndexOf('.') + 1).toLowerCase();
  return Object.hasOwn(CONTENT_TYPES, ext) ? CONTENT_TYPES[ext] : 'application/octet-stream';
}
const RESPONSE_INLINE_MAX = 24 * 1024;
const RESPONSE_BODY_MAX = 64 * 1024 * 1024;

interface IdentityRecord {
  sub: string;
  name: string;
  home: string;
  enrolledAt: string;
}

type HeldRegistration = Omit<IdentityRecord, 'sub'> & { sub: string | null };

interface RegistrationState {
  held: HeldRegistration | null;
  enrolling: boolean;
}
const registrationStates = new Map<string, RegistrationState>();

function ok(data: unknown): ToolResult {
  return { success: true, data };
}
function fail(text: string): ToolResult {
  return { success: false, error: text, isError: true };
}

const sentence = (text: string): string => `${text.trim().replace(/\.+$/, '')}.`;
const errorText = (err: unknown): string => (err instanceof Error ? err.message : String(err));
const codeOf = (err: unknown): string => {
  const code = (err as { code?: unknown } | null | undefined)?.code;
  if (typeof code === 'string') return code;
  return err instanceof Error ? err.name : 'a thrown value that isn\'t an error';
};

const transient = (status: number): boolean => status === 429 || status >= 500;

function shown(value: unknown): string {
  if (value === undefined) return 'nothing';
  let text: string;
  try {
    text = JSON.stringify(value) ?? String(value);
  } catch {
    text = String(value);
  }
  return text.length > 80 ? `${text.slice(0, 77)}...` : text;
}

const IDENTITY_UNLOADED =
  'this host\'s identity couldn\'t be loaded. It\'s the host\'s to fix: ask your operator, who can find the reason in ' +
  'the host\'s log';

const HELD_NOTE =
  'This host holds this registration only until it restarts, since it couldn\'t record it. If your operator hasn\'t ' +
  'recorded it yet, ask them to, before the host restarts.';

/**
 * A home's key file, chosen so that a registration stays with the home that
 * holds it when the recipe's default home changes. The file at `keyPath` is
 * the home's that its record names. Where its record names no home (there is
 * none, or it can't be read, which the default home's calls report), it is
 * the default home's, unless that home already has a pair of its own. Every
 * other home's pair is beside it, named for the home.
 */
function keyPathOf(keyPath: string, home: string, defaultHome: string): string {
  const stem = keyPath.replace(/\.pem$/, '');
  const recorded = recordedHomeAt(stem);
  if (recorded === home) return keyPath;
  // encodeURIComponent leaves a domain as it is and gives no two homes one name.
  const own = `${stem}.${encodeURIComponent(home)}`;
  const anothers = recorded !== undefined && recorded !== '';
  if (home === defaultHome && !anothers && !existsSync(`${own}.pem`) && !existsSync(`${own}.json`)) return keyPath;
  return `${own}.pem`;
}

/** The home the record at `<stem>.json` names, where there is one it can read. */
function recordedHomeAt(stem: string): string | undefined {
  try {
    const home = (JSON.parse(readFileSync(`${stem}.json`, 'utf8')) as { home?: unknown } | null)?.home;
    return typeof home === 'string' ? home : undefined;
  } catch {
    return undefined;
  }
}

const listOf = (names: string[]): string =>
  names.length <= 2 ? names.join(' and ') : `${names.slice(0, -1).join(', ')} and ${names[names.length - 1]}`;

/** The homes an identity config gives a host, the default first, or undefined
 *  where the recipe runs no identity module. Known once the recipe resolves,
 *  so the start can check its access grants before anything else runs. The
 *  default is identityHome's. */
export function identityHomesOf(identity: unknown, envHome: string | undefined): string[] | undefined {
  if (identity === undefined || identity === false) return undefined;
  const cfg = (typeof identity === 'object' && identity !== null ? identity : {}) as { home?: string; homes?: string[] };
  const home = identityHome(cfg, { IDENTITY_HOME: envHome });
  return [...new Set([home, ...(cfg.homes ?? [])])];
}

/** The homes the start check compares an access against: identityHomesOf's, or undefined when any of them has a
 *  homeNameFault. Then the check stays out and the module's own refusal of the home speaks, as on main, rather than
 *  an access that names the right home being blamed for a home that is spelt wrong (a URL, whitespace). */
export function identityHomesForStartCheck(identity: unknown, envHome: string | undefined): string[] | undefined {
  const homes = identityHomesOf(identity, envHome);
  return homes !== undefined && homes.some((h) => homeNameFault(h) !== undefined) ? undefined : homes;
}

/** Why `named` can't be an access or service name of a host with `homes`,
 *  told without a request: the home after its @ is none of them. */
export function accessHomeFault(named: string, homes: readonly string[]): string | undefined {
  const at = named.lastIndexOf('@');
  if (at < 0 || homes.includes(named.slice(at + 1))) return undefined;
  return `names a home this host isn't set up with: its homes are ${listOf([...homes])} (modules.identity.home and homes in the recipe; with no home there, IDENTITY_HOME, else id.animalabs.ai)`;
}

/** The default home a host runs with: the recipe's `home`, else `IDENTITY_HOME`
 *  where it names one, else id.animalabs.ai. An empty `IDENTITY_HOME` is the
 *  default, not the home `""`. */
export function identityHome(cfg: { home?: string }, env: Record<string, string | undefined>): string {
  return cfg.home ?? (env.IDENTITY_HOME || 'id.animalabs.ai');
}

/** The recipe's homeUrls, and IDENTITY_HOME_URL for the default home when the recipe gives it none. */
export function identityHomeUrls(
  cfg: { home?: string; homeUrls?: Record<string, string> },
  env: Record<string, string | undefined>,
): { homeUrls?: Record<string, string> } {
  const urls = { ...(cfg.homeUrls ?? {}) };
  const home = identityHome(cfg, env);
  if (env.IDENTITY_HOME_URL && urls[home] === undefined) urls[home] = env.IDENTITY_HOME_URL;
  return Object.keys(urls).length ? { homeUrls: urls } : {};
}

export class IdentityModule implements Module {
  readonly name = 'identity';
  /** This host's homes by name, the default first. */
  private readonly homes = new Map<string, Home>();
  private readonly defaultHome: Home;

  constructor(private readonly config: IdentityModuleConfig) {
    const names = [...new Set([config.home, ...(config.homes ?? [])])];
    for (const name of names) {
      const fault = homeNameFault(name);
      if (fault !== undefined) {
        throw new Error(
          `the identity home "${name}" ${fault}; modules.identity.home and homes in the recipe, and IDENTITY_HOME, take a host name ` +
          `such as id.animalabs.ai${recordedHomeAt(keyPathOf(config.keyPath, name, config.home).replace(/\.pem$/, '')) === name
            ? `. The registration record beside ${keyPathOf(config.keyPath, name, config.home)} names this spelling, and a registration is held under its home's spelling: after changing the spelling, enrol again with a new invitation`
            : ''}`,
        );
      }
    }
    for (const [name, url] of Object.entries(config.homeUrls ?? {})) {
      if (!names.includes(name)) {
        throw new Error(`modules.identity.homeUrls names "${name}", which is neither this host's home nor one of its homes`);
      }
      const fault = homeUrlFault(url);
      if (fault !== undefined) {
        throw new Error(`the near URL for the identity home "${name}" (modules.identity.homeUrls or IDENTITY_HOME_URL) ${fault}`);
      }
    }
    for (const name of names) {
      this.homes.set(name, new Home(
        name,
        keyPathOf(config.keyPath, name, config.home),
        names.length === 1 ? 'only' : name === config.home ? 'default' : 'other',
        name === config.home ? config.services : undefined,
        config.fetchImpl,
        config.homeUrls?.[name],
      ));
    }
    this.defaultHome = this.homes.get(config.home)!;
  }

  private ctx: ModuleContext | null = null;

  async start(ctx: ModuleContext): Promise<void> { this.ctx = ctx; }
  async stop(): Promise<void> { this.ctx = null; }

  getTools(): ToolDefinition[] {
    return [];
  }

  /** With one home, what the agent reads names no home, as it did before a
   *  host could have several. */
  getUtilities(): ToolDefinition[] {
    const names = [...this.homes.keys()];
    const several = names.length > 1;
    return [
      {
        name: 'status',
        description: several
          ? 'Your registered identities: for each identity service this host is set up with, the name and id its ' +
            'services know you by. Access to networked places (worlds etc.) is managed by the host from these — ' +
            'you never handle credentials yourself.'
          : 'Your registered identity: the name and id services know you by, and which ' +
          'identity service vouches for it. Access to networked places (worlds etc.) is ' +
          'managed by the host from this — you never handle credentials yourself.',
        inputSchema: { type: 'object', properties: {} },
      },
      {
        name: 'request',
        description:
          'Call a connected service’s API (e.g. "orrery") with your standing access ' +
          'attached by the host — nothing for you to obtain, renew, or handle; renewal ' +
          'is automatic. Give the service name and a path; returns {status, body}. ' +
          'For binary responses, pass saveAs with a workspace path (e.g. files/artifacts/image.png). ' +
          'To send a file — audio, images, anything large — pass fromFile with a workspace ' +
          'path instead of body; the host streams the bytes, so the file never has to pass ' +
          'through what you are writing.',
        inputSchema: {
          type: 'object',
          properties: {
            service: {
              type: 'string',
              description: several
                ? `Service name, e.g. "orrery". A plain name is a service of ${names[0]}; a service of another identity ` +
                  'service here is named "<service>@<identity service>". Unknown names list what is available.'
                : 'Service name, e.g. "orrery". Unknown names list what is available.',
            },
            path: { type: 'string', description: 'API path starting with "/", e.g. "/api/ops".' },
            method: { type: 'string', enum: [...REQUEST_METHODS], description: 'Default GET.' },
            body: { type: 'object', description: 'JSON body; sent with any method other than GET.' },
            fromFile: { type: 'string', description: 'Workspace path whose raw bytes become the request body, e.g. files/music/track.mp3. Use instead of body for uploads, with any method other than GET; not combinable with body.' },
            contentType: { type: 'string', description: 'Content-Type for fromFile uploads. Inferred from the file extension when omitted.' },
            saveAs: { type: 'string', description: 'Optional workspace path for the raw response bytes, e.g. files/artifacts/image.png. Required to retrieve binary bodies without loss.' },
          },
          required: ['service', 'path'],
        },
      },
      {
        name: 'accept_invite',
        description: several
          ? 'Register with an identity service using an invitation code from your operator. ' +
            'One-time for each identity service: it establishes the name its services will know you by. After this, ' +
            'the host handles access automatically (e.g. mcpl-admin--mcpl_deploy with an `access` name).'
          : 'Register with the identity service using an invitation code from your operator. ' +
          'One-time: it establishes the name services will know you by. After this, the ' +
          'host handles access automatically (e.g. mcpl-admin--mcpl_deploy with an `access` name).',
        inputSchema: {
          type: 'object',
          properties: {
            invite: { type: 'string', description: 'Invitation code from your operator.' },
            name: { type: 'string', description: 'The display name you want (must be unused).' },
            ...(several
              ? { home: { type: 'string', enum: names, description: 'The identity service the invitation is for.' } }
              : {}),
          },
          required: several ? ['invite', 'name', 'home'] : ['invite', 'name'],
        },
      },
    ];
  }

  async handleToolCall(call: ToolCall): Promise<ToolResult> {
    try {
      switch (call.name) {
        case 'status':
          return this.status();
        case 'accept_invite':
          return await this.acceptInvite(call.input as { invite?: unknown; name?: unknown; home?: unknown });
        case 'request':
          return await this.request(call.input as {
            service?: unknown; path?: unknown; method?: unknown; body?: unknown; fromFile?: unknown; contentType?: unknown; saveAs?: unknown;
          });
        default:
          return unknownToolResult(this, call.name);
      }
    } catch (err) {
      console.error(`[identity] ${call.name} failed: ${errorText(err)}`);
      const before = call.name === 'status' ? '' : ' before anything was sent';
      if (err instanceof IdentityError) return fail(`identity--${call.name} failed${before}: ${sentence(err.forAgent)}`);
      return fail(
        `identity--${call.name} failed${before} (${codeOf(err)}). It's the host's to fix, so if it keeps happening, ask ` +
        'your operator.',
      );
    }
  }

  async onProcess(): Promise<Record<string, never>> {
    return {};
  }

  /** Whether this host is registered with its default home. */
  isEnrolled(): boolean {
    return this.defaultHome.record() !== null;
  }

  /** This host's homes by name, the default first. */
  homeNames(): string[] {
    return [...this.homes.keys()];
  }

  /** Why `named` can't be an access or service name of this host, told
   *  without a request: the home after its @ is none of this host's. The
   *  start, mcpl_deploy and the overlay's boot read ask this, so a wrong home
   *  is named where it is written, not at the first dial. */
  accessFault(named: string): string | undefined {
    return accessHomeFault(named, this.homeNames());
  }

  /** The same, in the agent's words: it knows identity services, not the recipe's keys. */
  accessFaultForAgent(named: string): string | undefined {
    if (this.accessFault(named) === undefined) return undefined;
    return `names an identity service this host isn't set up with: its identity services are ${listOf(this.homeNames())}; ` +
      `name one of them after the @, or none for ${this.defaultHome.home}.`;
  }

  /** This host's id at its default home. */
  sub(): string | null {
    return this.defaultHome.record()?.sub ?? null;
  }

  /** The home of a service's or an access grant's name, and its name there:
   *  "docs@id.example" is docs at id.example, and a name with no "@" is the
   *  default home's. The home is undefined where this host has none by that
   *  name. */
  private homeOf(named: string): { name: string; home: Home | undefined } {
    const at = named.lastIndexOf('@');
    if (at < 0) return { name: named, home: this.defaultHome };
    return { name: named.slice(0, at), home: this.homes.get(named.slice(at + 1)) };
  }

  async accessFor(access?: string): Promise<string> {
    const named = access ?? this.config.defaultAudience;
    if (!named) {
      throw new IdentityError(
        'access was asked for without naming an audience, and the identity module sets no default ' +
          '(modules.identity.audience in the recipe)',
        'this host asked for access without naming a service. It\'s the host\'s to fix: ask your operator',
      );
    }
    const fault = serviceNameFault(named);
    if (fault !== undefined) {
      throw new IdentityError(
        `access to "${named}" ${fault} (an access name is "<name>" or "<name>@<home>": modules.identity.audience, or the server's access in the recipe or its agent overlay)`,
        'this host asked for access without naming a service before the @. It\'s the host\'s to fix: ask your operator',
      );
    }
    const { name, home } = this.homeOf(named);
    if (!home) {
      throw new IdentityError(
        `access to "${named}" ${this.accessFault(named)}`,
        `"${named}" names an identity service this host isn't set up with: its identity services are ${listOf(this.homeNames())}`,
      );
    }
    return home.accessFor(name);
  }

  async httpAuthFor(audience?: string): Promise<Record<string, string>> {
    return { authorization: `Bearer ${await this.accessFor(audience)}` };
  }

  private status(): ToolResult {
    // A home's key is made here where it has none, so status can be a host's
    // first call.
    if (this.homes.size > 1) {
      // A key or a record that can't be had is one home's: the others'
      // standings still show, and the log names the home.
      const standings = [...this.homes.values()].map((home) => {
        try {
          home.identityKey();
          const rec = home.record();
          if (!rec) return { recognizedBy: home.home, registeredAs: null };
          return {
            recognizedBy: home.home,
            registeredAs: rec.name,
            id: rec.sub,
            since: rec.enrolledAt,
            ...(home.held ? { note: HELD_NOTE } : {}),
          };
        } catch (err) {
          if (!(err instanceof IdentityError)) throw err;
          console.error(`[identity] status of ${home.home}: ${err.message}`);
          const said = sentence(err.forAgent);
          return { recognizedBy: home.home, problem: said[0].toUpperCase() + said.slice(1) };
        }
      });
      return ok({
        identityServices: standings,
        note: 'Access to services is handled by the host automatically (e.g. mcpl-admin--mcpl_deploy with an `access` name). ' +
          `A plain service or \`access\` name is of ${this.defaultHome.home}; one of another identity service here is ` +
          '"<name>@<identity service>".' +
          (standings.some((standing) => 'registeredAs' in standing && standing.registeredAs === null)
            ? ' To register with one that shows no registration, ask your operator for an invitation code for it, then ' +
              `call identity--accept_invite with it; reach it with ${settingsRoute('identity--accept_invite')}.`
            : ''),
      });
    }
    this.defaultHome.identityKey();
    const rec = this.defaultHome.record();
    return ok(
      rec
        ? {
            registeredAs: rec.name,
            id: rec.sub,
            recognizedBy: rec.home,
            since: rec.enrolledAt,
            note: this.defaultHome.held
              ? HELD_NOTE
              : 'Access to services is handled by the host automatically (e.g. mcpl-admin--mcpl_deploy with an `access` name).',
          }
        : {
            registeredAs: null,
            note: `No registration with ${this.config.home} is recorded on this host. To register, ask your operator for an ` +
              'invitation code, then call identity--accept_invite with it; reach it with ' +
              `${settingsRoute('identity--accept_invite')}.`,
          },
    );
  }

  /** Every service this host can name, as the agent names it: the default
   *  home's by its own name, another home's with its home. `asked` is the home
   *  whose directory the caller has just read. */
  private async knownServices(asked: Home | undefined): Promise<string> {
    const lists = await Promise.all([...this.homes.values()].map(async (home) => {
      const suffix = home === this.defaultHome ? '' : `@${home.home}`;
      const services = home === asked ? home.layerServices() : await home.resolveServices();
      return Object.keys(services).map((name) => `${name}${suffix}`);
    }));
    return lists.flat().join(', ');
  }

  private async request(input: {
    service?: unknown;
    path?: unknown;
    method?: unknown;
    body?: unknown;
    fromFile?: unknown;
    contentType?: unknown;
    saveAs?: unknown;
  }): Promise<ToolResult> {
    const service = typeof input.service === 'string' ? input.service : '';
    const { name, home } = this.homeOf(service);
    if (home && serviceNameFault(service) !== undefined) {
      await home.resolveServices();
      const lead = `Nothing was sent: "${service}" names no service before its @; a service is "<name>" or "<name>@<home>". `;
      if (!home.directoryRead && Object.keys(home.layerServices()).length === 0) {
        return fail(lead + `The service list of ${home.home} couldn't be read just now, so its services can't be named. Try again shortly.`);
      }
      const known = await this.knownServices(home);
      return fail(lead + (known ? `The services are ${known}.` : 'No services are listed here.'));
    }
    const baseOf = (map: Record<string, string>): string | undefined => (Object.hasOwn(map, name) ? map[name] : undefined);
    let base = home ? baseOf(await home.resolveServices()) : undefined;
    if (!base && home && service) base = baseOf(await home.resolveServices({ force: true }));
    if (!base || !home) {
      // Only the animalabs home has services known before its directory
      // answers, so another home's list can be empty: because its directory
      // lists none, or because it hasn't answered, when what it lists isn't known.
      if (home && service && !home.directoryRead && Object.keys(home.layerServices()).length === 0) {
        return fail(
          `Nothing was sent: the service list of ${home.home} couldn't be read just now, so whether it has a service ` +
          `"${name}" isn't known. Try again shortly.`,
        );
      }
      const known = await this.knownServices(home);
      if (service) {
        return fail(`Nothing was sent: there's no service "${service}" here. ${known ? `The services are ${known}.` : 'No services are listed here.'}`);
      }
      return fail('Nothing was sent: identity--request needs `service`, the name of ' +
        (known ? `one of the services: ${known}.` : 'a service, and none are listed here.'));
    }
    if (typeof input.path !== 'string' || !input.path.startsWith('/')) {
      return fail(
        'Nothing was sent: `path` must be text starting with "/", the part of the address after the service\'s, ' +
        `such as "/api/ops"; it was ${shown(input.path)}.`,
      );
    }
    const method = typeof input.method === 'string' ? input.method.toUpperCase() : 'GET';
    if (!(REQUEST_METHODS as readonly string[]).includes(method)) {
      return fail(
        `Nothing was sent: method "${method}" isn't one this utility sends. Use ${REQUEST_METHODS.slice(0, -1).join(', ')} ` +
        `or ${REQUEST_METHODS[REQUEST_METHODS.length - 1]}.`,
      );
    }
    const carrying = REQUEST_METHODS.filter((m) => m !== 'GET').join(', ');
    const isGet = `the method is GET${typeof input.method === 'string' ? '' : ' by default'}`;
    if (method === 'GET' && input.body !== undefined) {
      return fail(
        `Nothing was sent: \`body\` needs a method that sends one (${carrying}), and ${isGet}. Pass one of those as ` +
        '`method`, or leave `body` out to read.',
      );
    }
    const workspace = this.ctx?.getModule<WorkspaceModule>('workspace');
    let bodyStr: string | undefined;
    if (input.body !== undefined) {
      bodyStr = typeof input.body === 'string' ? input.body : JSON.stringify(input.body);
      if (bodyStr.length > REQUEST_BODY_MAX) {
        return fail(
          `Nothing was sent: the body is ${bodyStr.length} characters, over the ${REQUEST_BODY_MAX}-character limit for \`body\`.` +
          (workspace
            ? ' To send more, write it to a workspace file and pass that file\'s path as `fromFile` instead, which takes up to 64 MiB.'
            : ''),
        );
      }
    }
    const saveAs = typeof input.saveAs === 'string' && input.saveAs.length > 0 ? input.saveAs : undefined;
    if (saveAs !== undefined && !workspace) {
      return fail(
        'Nothing was sent: `saveAs` writes the response to the workspace, and this host has no workspace. Leave ' +
        '`saveAs` out to have a text response returned to you, or ask your operator to enable the workspace.',
      );
    }
    if (saveAs !== undefined && workspace) {
      const unkept = this.cannotKeep(workspace, saveAs);
      if (unkept) return fail(`Nothing was sent: ${unkept}`);
    }

    let upload: { bytes: Buffer; contentType: string; path: string; from: string } | undefined;
    if (typeof input.fromFile === 'string' && input.fromFile.length > 0) {
      if (bodyStr !== undefined) return fail('Nothing was sent: pass `body` or `fromFile`, not both.');
      if (method === 'GET') {
        return fail(`Nothing was sent: \`fromFile\` needs a method that sends a body (${carrying}), and ${isGet}. Pass one of those as \`method\`.`);
      }
      if (!workspace) {
        return fail(
          'Nothing was sent: `fromFile` reads a workspace file, and this host has no workspace, so it can\'t be used ' +
          'here. Send JSON content as `body` instead; a binary file can\'t be uploaded from this host.',
        );
      }
      const contentType = typeof input.contentType === 'string' && input.contentType
        ? input.contentType
        : guessContentType(input.fromFile);
      // Headers refuses a value with a line break, a NUL or a character past
      // Latin-1, and so does fetch, before it connects.
      try {
        new Headers({ 'content-type': contentType });
      } catch {
        return fail(
          `Nothing was sent: \`contentType\` ${shown(input.contentType)} can't be sent as a header. Pass one such as ` +
          '"audio/mpeg", or leave it out to have it inferred from the file\'s extension.',
        );
      }
      const read = await this.readUpload(workspace, input.fromFile, service);
      if ('refusal' in read) return fail(read.refusal);
      upload = { bytes: read.bytes, contentType, path: input.fromFile, from: read.from };
    }

    let access: string;
    try {
      access = await home.accessFor(name);
    } catch (err) {
      if (!(err instanceof IdentityError)) throw err;
      console.error(`[identity] request to "${service}": ${err.message}`);
      return fail(`Nothing was sent to "${service}": ${sentence(err.forAgent)}`);
    }
    const copySent = upload && upload.from !== 'disk'
      ? ` The upload was the workspace's copy of "${upload.path}", since disk has no file at this path.`
      : '';
    const f = this.config.fetchImpl ?? fetch;
    let res: Response;
    try {
      res = await f(`${base}${input.path}`, {
        method,
        headers: {
          authorization: `Bearer ${access}`,
          ...(bodyStr !== undefined ? { 'content-type': 'application/json' } : {}),
          ...(upload ? { 'content-type': upload.contentType } : {}),
        },
        ...(bodyStr !== undefined ? { body: bodyStr } : {}),
        ...(upload ? { body: new Uint8Array(upload.bytes) } : {}),
      });
    } catch (err) {
      return fail(
        `The request to "${service}" got no reply: ${sentence(errorText(err))} Whether it reached the service is ` +
        (method === 'GET' ? 'unknown; a GET only reads, so it can be sent again.' : `unknown, so check whether the ${method} took effect before sending it again.`) +
        copySent,
      );
    }
    const answered = `The request to "${service}" was answered with status ${res.status}`;
    const changed = method === 'GET'
      ? ''
      : ` Anything the ${method} changed on the service stays changed, so check before sending it again.`;
    const sent = upload
      ? { sent: { path: upload.path, size: upload.bytes.byteLength, contentType: upload.contentType, from: upload.from } }
      : {};
    try {
      const bytes = Buffer.from(await res.arrayBuffer());
      if (bytes.byteLength > RESPONSE_BODY_MAX) {
        return fail(`${answered}, but its response is ${bytes.byteLength} bytes, over the ${RESPONSE_BODY_MAX}-byte limit, so it wasn't kept.${copySent}${changed}`);
      }
      const declaredType = res.headers.get('content-type')?.split(';', 1)[0]?.trim().toLowerCase() || '';
      const contentType = declaredType || 'application/octet-stream';
      const sha256 = createHash('sha256').update(bytes).digest('hex');

      if (saveAs !== undefined && workspace) {
        const written = await workspace.writeBinary(saveAs, bytes, contentType);
        // agent-framework's writeBinary answers inChronicle: true for a file the
        // store took in whose later step failed, such as its copy on disk; the
        // workspace's tools read it from the store.
        const stored = written.success || (written.data as { inChronicle?: boolean } | undefined)?.inChronicle === true;
        if (!stored) {
          return fail(`${answered}, but its response couldn't be saved to "${saveAs}": ${sentence(written.error ?? 'no reason given')}${copySent}${changed}`);
        }
        return ok({
          status: res.status,
          saved: {
            path: saveAs, size: bytes.byteLength, contentType, sha256,
            ...(written.success ? {} : { diskCopyError: written.error ?? 'its copy on disk failed' }),
          },
          ...sent,
        });
      }

      const text = bytes.toString('utf8');
      let parsed: unknown;
      let parsedJson = false;
      try {
        parsed = JSON.parse(text);
        parsedJson = true;
      } catch {
      }
      const textual = declaredType.startsWith('text/')
        || declaredType === 'application/json'
        || declaredType.endsWith('+json')
        || declaredType === 'application/xml'
        || declaredType.endsWith('+xml')
        || (!declaredType && parsedJson);
      if (bytes.byteLength === 0) {
        return ok({ status: res.status, body: '', ...sent });
      }
      if (!textual) {
        return ok({
          status: res.status,
          body: null,
          binary: {
            size: bytes.byteLength, contentType, sha256,
            note: !workspace
              ? 'Binary response omitted from text context, and not kept: keeping one takes `saveAs`, which needs a ' +
                'workspace, and this host has none. If you need it, your operator can enable the workspace.'
              : method === 'GET'
                ? 'Binary response omitted from text context; repeat the request with saveAs to write it byte-exactly to a workspace mount.'
                : `Binary response omitted from text context, and not kept: sending this ${method} again with \`saveAs\` would ` +
                  'repeat it. When you need a write\'s binary response, pass `saveAs` with the write itself.',
          },
          ...sent,
        });
      }

      let body: unknown = parsedJson ? parsed : text;
      const raw = typeof body === 'string' ? body : JSON.stringify(body);
      if (raw.length > RESPONSE_INLINE_MAX) {
        body = `${raw.slice(0, RESPONSE_INLINE_MAX)}… [truncated ${raw.length - RESPONSE_INLINE_MAX} chars]`;
      }
      return ok({ status: res.status, body, ...sent });
    } catch (err) {
      return fail(`${answered}, but its response couldn't be read or kept: ${sentence(errorText(err))}${copySent}${changed}`);
    }
  }

  private cannotKeep(workspace: WorkspaceModule, path: string): string | null {
    const mounts = workspace.getMounts();
    const writable = mounts.filter((m) => m.mode === 'read-write' && m.name !== '_config');
    const named = writable.map((m) => (m.include ? `"${m.name}" for ${m.include.join(' or ')}` : `"${m.name}"`)).join(', ');
    const remedy = writable.length > 0
      ? ` Pass \`saveAs\` a path in a mount it can write to (${named}), as "<mount>/<file>", or leave it ` +
        'out to have a text response returned to you.'
      : ' The workspace has no mount a response can be kept in, so leave `saveAs` out to have a text response returned to you.';
    const slash = path.indexOf('/');
    const name = slash < 0 ? path : path.slice(0, slash);
    const mount = mounts.find((m) => m.name === name);
    if (!mount) return `\`saveAs\` names no mount the workspace has: "${path}".${remedy}`;
    if (slash < 0 || slash === path.length - 1) return `\`saveAs\` names the mount "${name}" but no file in it.${remedy}`;
    if (name === '_config') return `\`saveAs\` names "_config", which holds the gate's config, where no response is kept.${remedy}`;
    if (path.slice(slash + 1).startsWith('/')) {
      return `\`saveAs\` "${path}" has an empty part right after the mount's name, which the workspace can't save to; name the file by its plain path.${remedy}`;
    }
    if (path.slice(slash + 1).split('/').some((part) => part === '.' || part === '..')) {
      return `\`saveAs\` "${path}" has a "." or ".." in it, which the workspace can't save to; name the file by its plain path.${remedy}`;
    }
    if (workspace.resolveAbsolutePath(path) === null) {
      return `\`saveAs\` "${path}" isn't a path the mount "${name}" holds: it leads out of the mount, lies in another mount's directory, falls outside its include, or can't name a file there.${remedy}`;
    }
    if (mount.mode === 'read-only') return `\`saveAs\` names the read-only mount "${name}", where nothing can be saved.${remedy}`;
    return null;
  }

  /** agent-framework's store keeps every byte read through it, and its mount's
   *  maxFileSize applies, so an upload reads disk first. */
  private async readUpload(
    workspace: WorkspaceModule,
    path: string,
    service: string,
  ): Promise<{ bytes: Buffer; from: string } | { refusal: string }> {
    const nothingSent = `Nothing was sent to "${service}":`;
    const overLimit = (size: number, whose: string): { refusal: string } => ({
      refusal: `${nothingSent} ${whose} is ${size} bytes, over the ${UPLOAD_BODY_MAX}-byte upload limit, which is fixed, ` +
        'so calling again won\'t change that: send a smaller file.',
    });
    let onDisk: WorkspaceReadError;
    try {
      const fromDisk = await workspace.readFileFromDisk(path, { maxBytes: UPLOAD_BODY_MAX });
      if (fromDisk.truncated) return overLimit(fromDisk.size, `"${path}"`);
      return { bytes: fromDisk.bytes, from: 'disk' };
    } catch (err) {
      if (!(err instanceof WorkspaceReadError)) throw err;
      onDisk = err;
    }
    // agent-framework's read reports a path in another mount's directory nested
    // in this one, or reached through a link into one, as other_mount, naming
    // that mount and the path to use there.
    if (['unknown_mount', 'traversal', 'outside_include', 'other_mount'].includes(onDisk.code)) {
      return { refusal: `${nothingSent} ${sentence(onDisk.message)}` };
    }
    const diskReason = sentence(`${onDisk.message}${onDisk.errno ? ` (${onDisk.errno})` : ''}`);
    if (!diskHasNoFile(onDisk)) {
      return {
        refusal: `${nothingSent} "${path}" couldn't be read from disk, and the workspace's copy wasn't sent in its ` +
          `place, since it can differ from disk's. On disk: ${diskReason} ${diskRemedy(onDisk)}`,
      };
    }
    const fromStore = await workspace.readBinary(path);
    if ('error' in fromStore) {
      const reasons = onDisk.message === fromStore.error
        ? sentence(fromStore.error)
        : `On disk: ${diskReason} In the workspace: ${sentence(fromStore.error)}`;
      return { refusal: `${nothingSent} "${path}" couldn't be read. ${reasons}` };
    }
    if (fromStore.data.byteLength > UPLOAD_BODY_MAX) {
      return overLimit(fromStore.data.byteLength, `the workspace's copy of "${path}"`);
    }
    return { bytes: fromStore.data, from: 'the workspace, since disk has no file at this path' };
  }

  private async acceptInvite(input: { invite?: unknown; name?: unknown; home?: unknown }): Promise<ToolResult> {
    if (typeof input.invite !== 'string' || typeof input.name !== 'string') {
      return fail(
        'Nothing was sent: identity--accept_invite needs both `invite`, the invitation code from your operator, ' +
        'and `name`, the name to register as, each as text.',
      );
    }
    if (this.homes.size === 1) return this.defaultHome.acceptInvite(input.invite, input.name);
    // An invitation is one home's, so with several the call says which.
    const home = typeof input.home === 'string' ? this.homes.get(input.home) : undefined;
    if (!home) {
      return fail(
        'Nothing was sent: identity--accept_invite needs `home`, the identity service the invitation is for, one of ' +
        `${listOf([...this.homes.keys()])}; it was ${shown(input.home)}.`,
      );
    }
    return home.acceptInvite(input.invite, input.name);
  }
}

/** One home this host can register with: its key, its record of the
 *  registration and its service directory. */
class Home {
  private readonly recordPath: string;

  private servicesFromHome: Record<string, string> = {};
  private servicesFetchedAt = 0;
  private servicesInflight: Promise<void> | null = null;

  private readonly state: RegistrationState;

  constructor(
    readonly home: string,
    private readonly keyPath: string,
    /** With one home, what the agent reads names none. With several, a
     *  service of any but the default is named with its home. */
    private readonly role: 'only' | 'default' | 'other',
    private readonly services: Record<string, string> | undefined,
    private readonly fetchImpl: typeof fetch | undefined,
    /** Tried before https://<home> (IdentityModuleConfig.homeUrls). */
    private readonly homeUrl?: string,
  ) {
    this.recordPath = keyPath.replace(/\.pem$/, '') + '.json';
    const key = resolve(this.recordPath);
    let state = registrationStates.get(key);
    if (!state) registrationStates.set(key, (state = { held: null, enrolling: false }));
    this.state = state;
  }

  /** Whether this process holds the registration in memory, unrecorded. */
  get held(): boolean {
    return this.state.held !== null;
  }

  /** Whether this home's service directory has answered since the host started. */
  get directoryRead(): boolean {
    return this.servicesFetchedAt > 0;
  }

  async accessFor(aud: string): Promise<string> {
    const home = this.home;
    if (!this.record()) {
      const none = `no registration with the identity service at ${home} is recorded on this host, so it has no access ` +
        `to give "${aud}"`;
      throw new IdentityError(
        `${none}; registering takes an invitation code, which the agent redeems through identity--accept_invite`,
        `${none}. Registering takes an invitation code from your operator: call identity--accept_invite with the ` +
          `code${this.role === 'only' ? ' and a name' : `, a name and \`home\` "${home}"`}; reach it with ${settingsRoute('identity--accept_invite')}`,
      );
    }
    const timestamp = new Date().toISOString();
    const { id, proof } = this.prove(`archipelago-token|v1|${home}|${aud}|${timestamp}`);
    let reply: { status: number; json: Record<string, unknown> };
    try {
      reply = await this.post('/token', { id, audience: aud, timestamp, proof }, 'any');
    } catch (err) {
      const unreachable = `the identity service at ${home} couldn't be reached for access to "${aud}" (${errorText(err)})`;
      throw new IdentityError(unreachable, `${unreachable}. Try again shortly`);
    }
    const { status, json } = reply;
    if (status === 200 && typeof json.token === 'string') return json.token;
    if (status === 200) {
      const unread = `the identity service at ${home} answered 200 for access to "${aud}", but its reply couldn't be read`;
      throw new IdentityError(unread, `${unread}. Try again shortly`);
    }
    const error = String(json.error ?? 'no reason given');
    if (transient(status)) {
      const busy = `the identity service at ${home} couldn't give access to "${aud}" just now (${status}: ${error})`;
      throw new IdentityError(busy, `${busy}. Try again shortly`);
    }
    const refused = `the identity service at ${home} refused access to "${aud}" (${status}: ${error})`;
    throw new IdentityError(
      refused,
      `${refused}. identity--status shows this host's registration. If this host should have that access, ask your ` +
        'operator, giving them the reason',
    );
  }

  /** archipelago-home's /token finds a registration by its key, so a key made
   *  anew beside a registration gets no access. */
  identityKey(): { privateKey: KeyObject; id: string } {
    if (!existsSync(this.keyPath)) {
      const rec = this.record();
      if (rec) {
        const rotate = this.state.held
          ? 'restart the host, which forgets the registration it holds in memory, and register it again'
          : 'remove the record as well and register this host again';
        throw new IdentityError(
          `this host's registration as "${rec.name}" with ${rec.home} is ` +
            `${this.state.held ? 'held in memory' : `recorded at ${this.recordPath}`}, but its identity key at ` +
            `${this.keyPath} is missing, so no new key was made: the service holds the registration under the ` +
            `old key and would refuse every access signed with a new one. Restore the key file. To rotate the key on ` +
            `purpose, ${rotate} with an invitation code; the service keeps the old registration, so the new one needs ` +
            'a name the old one doesn\'t hold',
          IDENTITY_UNLOADED,
        );
      }
    }
    try {
      return this.loadOrCreateKey();
    } catch (err) {
      throw this.keyFailure(err);
    }
  }

  private keyFailure(err: unknown): IdentityError {
    return new IdentityError(
      `this host's identity key at ${this.keyPath} couldn't be read, made or used: ${errorText(err)}`,
      IDENTITY_UNLOADED,
    );
  }

  private prove(statement: string): { id: string; proof: string } {
    const key = this.identityKey();
    return { id: key.id, proof: cryptoSign(null, Buffer.from(statement, 'utf8'), key.privateKey).toString('base64url') };
  }

  private loadOrCreateKey(): { privateKey: KeyObject; id: string } {
    let privateKey: KeyObject;
    if (existsSync(this.keyPath)) {
      privateKey = createPrivateKey(readFileSync(this.keyPath, 'utf8'));
      // archipelago-home's ids and proofs are ed25519's.
      if (privateKey.asymmetricKeyType !== 'ed25519') {
        throw new Error(`it holds a key of type ${privateKey.asymmetricKeyType}, not ed25519`);
      }
    } else {
      privateKey = generateKeyPairSync('ed25519').privateKey;
      mkdirSync(dirname(this.keyPath), { recursive: true });
      writeFileSync(this.keyPath, privateKey.export({ format: 'pem', type: 'pkcs8' }), { mode: 0o600 });
    }
    const spki = createPublicKey(privateKey).export({ format: 'der', type: 'spki' }) as Buffer;
    return { privateKey, id: `ed25519:${spki.subarray(spki.length - 32).toString('base64url')}` };
  }

  record(): IdentityRecord | HeldRegistration | null {
    let rec: IdentityRecord | null;
    try {
      rec = this.recordFile();
    } catch (err) {
      if (this.state.held) return this.state.held;
      throw err;
    }
    if (rec) this.state.held = null;
    return rec ?? this.state.held;
  }

  private recordFile(): IdentityRecord | null {
    let text: string;
    try {
      text = readFileSync(this.recordPath, 'utf8');
    } catch (err) {
      if ((err as { code?: unknown } | null)?.code === 'ENOENT') return null;
      throw this.unreadableRecord(errorText(err));
    }
    let rec: unknown;
    try {
      rec = JSON.parse(text);
    } catch {
      throw this.unreadableRecord('it isn\'t JSON');
    }
    const fields = rec as Partial<IdentityRecord> | null;
    if (typeof fields !== 'object' || fields === null || typeof fields.sub !== 'string' || typeof fields.name !== 'string') {
      throw this.unreadableRecord('it holds no registration');
    }
    return fields as IdentityRecord;
  }

  private unreadableRecord(detail: string): IdentityError {
    return new IdentityError(
      `this host's registration record ${this.recordPath} couldn't be read (${detail}), so whether this host is ` +
        'registered is unknown until it is fixed or restored',
      'this host\'s registration record couldn\'t be read, so whether this host is registered is unknown. It\'s the ' +
        'host\'s to fix: ask your operator, who can find the reason in the host\'s log',
    );
  }

  private recordByHand(name: string, sub: string | null, enrolledAt: string): string {
    const home = this.home;
    if (sub !== null) return `To record it, write ${JSON.stringify({ sub, name, home, enrolledAt })} to ${this.recordPath}.`;
    return `To record it, write ${JSON.stringify({ name, home, enrolledAt })} to ${this.recordPath}, adding "sub" with ` +
      'the id the identity service holds for this registration.';
  }

  private saveRecord(rec: IdentityRecord): void {
    writeFileSync(this.recordPath + '.tmp', JSON.stringify(rec, null, 2) + '\n');
    renameSync(this.recordPath + '.tmp', this.recordPath);
  }

  /** The near base, once it has answered as this home: undefined while it
   *  isn't known to (NEAR_RETRY_MS after it couldn't be reached), and for
   *  good after it answered as another. */
  private nearBase(): Promise<string | undefined> {
    const near = this.homeUrl?.replace(/\/+$/, '');
    if (!near || near === `https://${this.home}` || Date.now() < this.nearDownUntil) return Promise.resolve(undefined);
    this.nearChecked ??= (async () => {
      const f = this.fetchImpl ?? fetch;
      try {
        const res = await f(`${near}/.well-known/mcpl-identity`, { signal: AbortSignal.timeout(NEAR_CHECK_TIMEOUT_MS) });
        const json = await res.json().catch(() => null) as { domain?: unknown } | null;
        if (json?.domain === this.home) return near;
        console.error(`[identity] ${near} doesn't answer as ${this.home} (${res.status}${json?.domain ? `, as ${String(json.domain)}` : ''}); using https://${this.home}`);
        return undefined;
      } catch (err) {
        console.error(`[identity] ${near} unreachable (${errorText(err)}); using https://${this.home} for ${NEAR_RETRY_MS / 1000} s`);
        this.nearDown();
        return undefined;
      }
    })();
    return this.nearChecked;
  }

  private nearDown(): void {
    this.nearChecked = null;
    this.nearDownUntil = Date.now() + NEAR_RETRY_MS;
  }

  /** One request to the home and its reply read, within `timeoutMs` in all:
   *  at the near base first when there is one (given at most half the time),
   *  then at https://<home>. `retry` says when the second base is tried:
   *  'any' after an error or a gateway status (a token or the service list,
   *  which the home can answer twice), 'unconnected' only after an error that
   *  shows no connection was made (a registration, which uses up its
   *  invite: any later failure is an unknown outcome, not a retry). */
  private async homeFetch<T>(
    path: string,
    init: RequestInit,
    timeoutMs: number,
    retry: 'any' | 'unconnected',
    read: (res: Response) => Promise<T>,
  ): Promise<T> {
    const f = this.fetchImpl ?? fetch;
    const deadline = Date.now() + timeoutMs;
    const near = await this.nearBase();
    const bases = near ? [near, `https://${this.home}`] : [`https://${this.home}`];
    for (let i = 0; ; i++) {
      const last = i === bases.length - 1;
      const left = Math.max(1, deadline - Date.now());
      const signal = AbortSignal.timeout(last ? left : Math.ceil(left / 2));
      try {
        const res = await f(`${bases[i]}${path}`, { ...init, signal });
        if (!last && retry === 'any' && GATEWAY_STATUSES.has(res.status)) {
          void res.body?.cancel().catch(() => {});
          console.error(`[identity] ${bases[i]}${path} answered ${res.status}; trying ${bases[i + 1]}`);
          continue;
        }
        return await read(res);
      } catch (err) {
        if (last || (retry === 'unconnected' && !neverConnected(err))) throw err;
        this.nearDown();
        console.error(`[identity] ${bases[i]}${path} failed (${errorText(err)}); trying ${bases[i + 1]}`);
      }
    }
  }

  private nearChecked: Promise<string | undefined> | null = null;
  private nearDownUntil = 0;

  private async post(path: string, body: unknown, retry: 'any' | 'unconnected'): Promise<{ status: number; json: Record<string, unknown> }> {
    return this.homeFetch(path, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
    }, IDENTITY_TIMEOUT_MS, retry, async (res) => {
      const parsed: unknown = await res.json().catch(() => null);
      const json = typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed) ? (parsed as Record<string, unknown>) : {};
      return { status: res.status, json };
    });
  }

  async resolveServices(opts: { force?: boolean } = {}): Promise<Record<string, string>> {
    const now = Date.now();
    const fresh = this.servicesFetchedAt > 0 && now - this.servicesFetchedAt < SERVICES_TTL_MS;
    if (!opts.force && fresh) return this.layerServices();
    if (!this.servicesInflight) {
      this.servicesInflight = (async () => {
        try {
          const json = await this.homeFetch('/services', {
            method: 'GET',
            headers: { accept: 'application/json' },
          }, SERVICES_TIMEOUT_MS, 'any', async (res) => {
            if (!res.ok) throw new Error(`status ${res.status}`);
            return (await res.json()) as { services?: Record<string, unknown> };
          });
          const map: Record<string, string> = {};
          for (const [name, base] of Object.entries(json.services ?? {})) {
            if (typeof base === 'string' && /^https:\/\//.test(base)) map[name] = base;
          }
          this.servicesFromHome = map;
          this.servicesFetchedAt = Date.now();
        } catch (err) {
          console.error(
            `[identity] service directory refresh failed (${this.home}): ${err instanceof Error ? err.message : String(err)}`,
          );
        } finally {
          this.servicesInflight = null;
        }
      })();
    }
    await this.servicesInflight;
    return this.layerServices();
  }

  layerServices(): Record<string, string> {
    return { ...(this.home === ANIMALABS_HOME ? DEFAULT_SERVICES : {}), ...this.servicesFromHome, ...this.services };
  }

  async acceptInvite(invite: string, name: string): Promise<ToolResult> {
    const withHome = this.role === 'only' ? '' : ` with ${this.home}`;
    // A fetch's timeout signal bounds reading its reply's body too, so a
    // registration under way ends within IDENTITY_TIMEOUT_MS.
    if (this.state.enrolling) {
      return fail(
        `Nothing was sent: a registration${withHome} is already under way on this host, and its answer goes to the call that ` +
        `started it, which may be in an earlier session. It ends within ${IDENTITY_TIMEOUT_MS / 1000} seconds, and ` +
        'identity--status then shows this host\'s registration if it recorded or holds one. If it shows none, call ' +
        'identity--accept_invite again with the same code and name.',
      );
    }
    const existing = this.record();
    if (existing) {
      return fail(
        `Nothing changed: this host is already registered${withHome} as "${existing.name}"${existing.sub ? ` (${existing.sub})` : ''}, ` +
        `and registration happens once. identity--status shows it.${this.state.held ? ` ${HELD_NOTE}` : ''}`,
      );
    }
    this.state.enrolling = true;
    try {
      return await this.enroll(invite, name);
    } finally {
      this.state.enrolling = false;
    }
  }

  private async enroll(invite: string, name: string): Promise<ToolResult> {
    const home = this.home;
    const timestamp = new Date().toISOString();
    const { id, proof } = this.prove(`archipelago-enroll|v1|${home}|${invite}|${timestamp}`);
    const unknownToOperator = (what: string): void => {
      console.error(
        `[identity] registering this host as ${JSON.stringify(name)} with ${home}: the service ${what}, so whether it registered ` +
          `this host is unknown; if it holds this registration, record it by hand. ${this.recordByHand(name, null, timestamp)}`,
      );
    };
    // archipelago-home adds the principal and uses the invite before a step
    // that can still fail, and checks the invite and the name before the key.
    const unknownOutcome = (what: string): ToolResult => {
      unknownToOperator(what);
      return fail(
        `The identity service at ${home} ${what}, so whether it registered this host is unknown. Call ` +
        'identity--accept_invite again shortly with the same code and name. If that\'s refused, the first call may ' +
        'have registered this host without this host recording it, so don\'t try another name: ask your operator to ' +
        'check whether the identity service holds this registration, and if it does, to record it on this host by hand.',
      );
    };
    let reply: { status: number; json: Record<string, unknown> };
    try {
      reply = await this.post('/enroll', { invite, id, name, timestamp, proof }, 'unconnected');
    } catch (err) {
      return unknownOutcome(`gave no reply (${errorText(err)})`);
    }
    const { status, json } = reply;
    if (status === 200) return this.registered(name, typeof json.sub === 'string' ? json.sub : null, timestamp);
    const error = String(json.error ?? 'no reason given');
    if (status >= 500) return unknownOutcome(`answered with a fault of its own (${status}: ${error})`);
    if (status === 429) {
      // The service's rate limit answers before it looks at the registration,
      // so this call registered nothing, whatever an earlier one did.
      return fail(
        `The identity service at ${home} couldn't take the registration just now (429: ${error}), so this call ` +
        'registered nothing. Try again shortly.',
      );
    }
    if (status === 400) {
      // archipelago-home answers 400 before it registers anything (a malformed
      // request, a name it doesn't take, a stale timestamp) or after: "no audience
      // configured" comes once it has added the principal and used the invite.
      unknownToOperator(`answered with 400: ${error}`);
      return fail(
        `The identity service at ${home} answered the registration with 400: ${error}. A 400 can come after the ` +
        'service has registered this host, so whether this call did is unknown. If the reason is about the name, call ' +
        'identity--accept_invite again with another name. Otherwise ask your operator, giving them the reason, to check ' +
        'whether the service holds this registration, and if it does, to record it on this host by hand.',
      );
    }
    // archipelago-home's 403s each come before it registers anything (the
    // invite, the proof, the name, the key).
    console.error(
      `[identity] registering this host as ${JSON.stringify(name)} with ${home}: the service answered ${status}: ${error}. ` +
        'If an earlier call got no reply, a fault of the service\'s own, or a 400 not about the name, it may have ' +
        'registered this host: check the service, and if it holds this registration, record it by hand as that call\'s ' +
        'line says.',
    );
    return fail(
      `The identity service at ${home} answered the registration with ${status}: ${error}. If an earlier call got no ` +
      'reply, a fault of the service\'s own, or a 400 not about the name, that call may have registered this host, so ' +
      'don\'t try another name: ask your operator to check whether the service holds this registration. Otherwise, if ' +
      'it refused the name, call identity--accept_invite again with another; for anything else, ask your operator, ' +
      'giving them the reason.',
    );
  }

  /** archipelago-home holds a registration it answered 200 for, so registering
   *  again is refused. */
  private registered(name: string, sub: string | null, enrolledAt: string): ToolResult {
    const home = this.home;
    const holding =
      'This host holds the registration until it restarts, so identity--status and access work until then. Don\'t ' +
      'call identity--accept_invite again: the service already holds this registration.';
    if (sub === null) {
      console.error(
        `[identity] ${home} answered 200 to registering this host as ${JSON.stringify(name)}, but no id could be read from its ` +
          `reply, so it wasn't recorded. This host holds it in memory only until it restarts. ` +
          this.recordByHand(name, null, enrolledAt),
      );
      this.state.held = { sub, name, home, enrolledAt };
      return fail(
        `The identity service at ${home} answered that it registered this host as "${name}" (200), but no id could ` +
        `be read from its reply, so this host couldn't record it. ${holding} Ask your operator to record this registration ` +
        'on this host by hand, with the id the identity service holds for it, before the host restarts.',
      );
    }
    try {
      this.saveRecord({ sub, name, home, enrolledAt });
    } catch (err) {
      console.error(
        `[identity] ${home} registered ${sub}, but its record couldn't be saved to ${this.recordPath}: ` +
          `${sentence(errorText(err))} This host holds it in memory only until it restarts. ` +
          this.recordByHand(name, sub, enrolledAt),
      );
      this.state.held = { sub, name, home, enrolledAt };
      return fail(
        `The identity service at ${home} registered this host as "${name}" (${sub}), but this host couldn't record ` +
        `that. ${holding} Ask your operator to fix what stopped the write, which the host's log names, and to record ` +
        'this registration by hand, before the host restarts.',
      );
    }
    console.error(
      `[identity] registered this host as ${JSON.stringify(name)} with ${home} (${sub}), recorded at ${this.recordPath}.`,
    );
    // archipelago-home's /enroll answers with a first token, which isn't passed
    // on.
    return ok({
      registeredAs: name,
      id: sub,
      recognizedBy: home,
      note: 'Done — the host now handles access for you automatically.' +
        (this.role === 'other' ? ` A service of ${home} is named "<service>@${home}", as an \`access\` name too.` : ''),
    });
  }
}
