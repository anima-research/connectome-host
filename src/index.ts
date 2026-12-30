/**
 * connectome-host — General-purpose agent TUI host with recipe-based configuration.
 *
 * Usage:
 *   bun src/index.ts                           # Start with saved/default recipe
 *   bun src/index.ts <recipe-url-or-path>      # Load recipe from URL or file
 *   bun src/index.ts --no-recipe               # Start fresh with default recipe
 *   bun src/index.ts --no-tui                  # Readline mode on a terminal
 *   echo "hi" | bun src/index.ts <recipe>      # Batch mode (any non-TTY stdin): run lines, stop at EOF
 *   bun src/index.ts --headless                # Daemon mode: JSONL over Unix socket at $DATA_DIR/ipc.sock
 *   bun src/index.ts --headless --exit-when-idle   # One-shot: exit when, after the first inference or text, agents are idle with nothing in flight
 *
 * Environment variables:
 *   ANTHROPIC_API_KEY   - Recipe provider "anthropic" needs this or one of
 *                         the next two
 *   ANTHROPIC_AUTH_TOKEN - Subscription (OAuth) bearer instead of the API key
 *   ANTHROPIC_OAUTH_CREDENTIALS_FILE - JSON credentials file (accessToken +
 *                         refreshToken + expiresAt, Claude Code's shape or flat);
 *                         a refresh token makes the credential host-rotatable.
 *                         Point it at a COPY, never at ~/.claude/.credentials.json.
 *   ANTHROPIC_OAUTH_AUTO_REFRESH - 1/true: rotate on a 401 without asking
 *                         (default: alert + operator action)
 *   MODEL               - Override model (default: from recipe, else
 *                         claude-opus-4-6, or gpt-5.4 for openai-codex)
 *   DATA_DIR            - Data directory for sessions (default: ./data)
 */

// First, so its warning about an old Bun prints before the modules below run.
import './bun-floor-check.js';
import { lockData } from './backup/guard.js';
import { SafetyError } from './backup/files.js';
import { expireLayout, recordLayout } from './backup/layout.js';
import { hostMembraneRetry } from './membrane-retry.js';
import { captureBootConsole } from './headless-boot-console.js';
import { frameworkErrorPolicy } from './framework-error-policy.js';
import {
  BedrockAdapter,
  Membrane,
  MockAdapter,
  OpenAIResponsesAPIAdapter,
  OpenAICompatibleAdapter,
  OpenRouterAdapter,
} from '@animalabs/membrane';
import { LoggingAnthropicAdapter, createOffPathRefusalCallback } from './logging-adapter.js';
import { recipeFormatter } from './recipe-formatter.js';
import { gateOptionsFor } from './gate-options.js';
import { heartbeatOptionsFor, withoutHeartbeatMcpl } from './heartbeat-options.js';
import { CredentialMonitor } from './credential-state.js';
import { AnthropicOAuthCredentials } from './anthropic-credentials.js';
import { LoggingProviderAdapter } from './logging-provider-wrapper.js';
import { mockAdapterConfig } from './mock-provider.js';
import { gateTelemetryHeaders, stampedTrigger, type TurnTrigger } from './gate-telemetry.js';
import { LoggingBedrockAdapter } from './logging-bedrock-adapter.js';
import { CodexSubscriptionAdapter, codexGateAuth, parseCodexRequireExistingLogin, resolveCodexHome } from './codex-subscription-adapter.js';
import { CallLedger } from './call-ledger.js';
import { SettingsModule } from './modules/settings-module.js';
import { AgentFramework, WorkspaceModule, resolveTimeZone, HistoryModule, type Module } from '@animalabs/agent-framework';
import { resolve, join, basename } from 'node:path';
import { appendFile, mkdir, stat, rename } from 'node:fs/promises';
import { readFileSync, existsSync, mkdirSync } from 'node:fs';
import { SubagentModule } from './modules/subagent-module.js';
import { historyModuleOptions, assertSemanticSearchRegistered } from './history-semantic.js';
import { LessonsModule } from './modules/lessons-module.js';
import { RetrievalModule } from './modules/retrieval-module.js';
import { retrievalModuleConfig } from './retrieval-config.js';
import { FetchModule, fetchModuleConfig } from './modules/fetch-module.js';
import { TuiModule } from './modules/tui-module.js';
import { TimeModule } from './modules/time-module.js';
import { AboutModule } from './modules/about-module.js';
import { FLEET_BEGIN_ENV, FLEET_CHILD_ENV, waitToBeListed } from './fleet-begin.js';
import { FleetModule, type FleetModuleConfig } from './modules/fleet-module.js';
import { ActivityModule } from './modules/activity-module.js';
import { NoticesModule } from './modules/notices-module.js';
import { beaconFor, beaconSessionStarted, detachBeacon, stopBeacon } from './beacon.js';
import { noticeHomeDirectory } from './modules/notice-home.js';
import { randomUUID } from 'node:crypto';
import { SubscriptionGcModule } from './modules/subscription-gc-module.js';
import { ChannelModeModule } from './modules/channel-mode-module.js';
import { WebUiModule, stopWebUiServer } from './modules/web-ui-module.js';
import { ObserversModule } from './modules/observers-module.js';
import { IdentityModule, identityHomesOf, identityHomesForStartCheck, accessHomeFault } from './modules/identity-module.js';
import { McplAdminModule } from './modules/mcpl-admin-module.js';
import { LifecycleModule } from './modules/lifecycle-module.js';
import { REFUSED_TURN, SETUP_MODULE, SetupModule, openingMessage, showsItself, type SecretAsker } from './modules/setup-module.js';
import { askHidden } from './setup/terminal-secret.js';
import { speakerOf } from './speaker.js';
import { TtsRelayModule } from './modules/tts-relay-module.js';
import { InstructionsModule } from './modules/instructions-module.js';
import { applyAgentOverlay, operatorServers, composeMcplChildEnv, overlayWarnings, accessHomeRefusal, DEFAULT_CONFIG_PATH, DEFAULT_AGENT_OVERLAY_PATH } from './mcpl-config.js';
import { toolClassConfig } from './tool-lifecycle-config.js';
import { batchModeStartNotice, batchTeardownNotice, batchWebUiNotice, batchEchoLine, BATCH_MCPL_LOG_NOTE } from './batch-mode.js';
import { createPipedTurns, switchFollowing, traceFollower } from './piped-turns.js';
import { openReadlineTerminal, type ReadlineTerminal, type ShownPrompt } from './readline-terminal.js';
import { opsAlertLine, opsAlertOf, type OpsAlertEntry } from './state/ops-alerts.js';
import { TURN_SETTLED_TRACES } from './state/turn-trace.js';
import { readHostVersions, setCallLogPath, type HostVersions } from './bug-report.js';
import { SessionManager, noStoreRefusal } from './session-manager.js';
import { startFramework } from './start-framework.js';
import { stopAfterFailedSetup } from './stop-after-failed-setup.js';
import { stopFramework } from './stop-framework.js';
import { StartRefusal, currentForStart, releaseHere, type ReleaseHere } from './update/host.js';
import { installCommandAt } from './update/install-command-name.js';
import { childrenFilePath, trialPlaces } from './update/contract.js';
import { hostUpdate, hostVersionOf } from './update/update.js';
import { armTrialLog } from './update/trial-log.js';
import { PRIVATE_DIR_MODE } from './update/data-swap.js';
import { HOST_PACKAGE_JSON } from './bun-floor-check.js';
import { switchLeftForStop, switchSessionSteps } from './session-switch.js';
import { resolveAgentName } from './agent-name.js';
import { generateSessionName, namingSummary } from './synesthete.js';
import {
  adaptiveThinkingRefusal,
  type Recipe,
  DEFAULT_RECIPE,
  envText,
  loadRecipeDetailed,
  saveRecipe,
  loadSavedRecipeDetailed,
  SavedRecipeDirectoryError,
  savedRecipeDirectory,
  savedRecipePath,
  clearSavedRecipe,
  parseRecipeArg,
  deprecatedConversationsNotices,
  deprecatedSurfaceNotices,
  resolveProvider,
  recipeModel,
  runningFit,
} from './recipe.js';
import { createBranchState, resetBranchState, handleExport, type BranchState } from './commands.js';
import { buildFrameworkAgentConfig, membraneCachingOverride, autoContinueSupportWarning, codeExecutionOption, subagentModuleConfig, warnServerBoundModules, warnTransportSettings, warnUnknownDeniedTools, withHeartbeatNames } from './framework-agent-config.js';
import { probeAccountBinding } from './thinking-binding-probe.js';
import { loadModelFacts, modelFacts, refreshModelFacts } from './model-facts.js';
import { buildFrameworkStrategy, buildConversationsConfig, dendriteCreateOptions } from './framework-strategy.js';
import { holdBootTraces, type BootTraceHold } from './boot-traces.js';
import { AUDIT_STORES_FLAG, auditStoresFromEntry, checkActiveStore, placesOnTrial } from './update/audit-stores.js';
import { ownSettingsMount, workspaceConfig } from './workspace-mounts.js';
import { ownSettingsAnswer, startOwnSettings, type OperatorRecipe } from './own-settings.js';
import { changesSettings } from './own-settings-table.js';
import { quarantineAlarm, type QuarantineStatus } from './web/quarantine-alert.js';
import { wireLoadRepairAlert } from './web/load-repair-alert.js';
import { logKeepaliveEvent } from './cache-keepalive-log.js';
import { freshStrategies, loadExtensions, newExtensionWork, type ExtensionRegistry, type ExtensionWork } from './extensions.js';
import { tokenCommandProvider } from './token-command.js';
import { QuotaMeter, AnthropicOAuthQuotaSource, CodexQuotaSource, quotaProviderHold } from './quota-meter.js';
import { stopForSessionSwitch } from './session-switch-stop.js';
import { failureHint } from './failure-hint.js';

export type { AppContext };

const headless = process.argv.includes('--headless');
const noTui = !headless && (process.argv.includes('--no-tui') || !process.stdin.isTTY);
const batch = noTui && !process.stdin.isTTY;

const config = {
  apiKey: process.env.ANTHROPIC_API_KEY,
  // OAuth/Bearer token (e.g. a Claude subscription token). When set, it takes
  // precedence over the API key so requests never carry both auth schemes.
  authToken: process.env.ANTHROPIC_AUTH_TOKEN,
  // Refreshable OAuth credential file (see header). Wins over the bare token.
  anthropicCredentialsFile: process.env.ANTHROPIC_OAUTH_CREDENTIALS_FILE,
  anthropicAutoRefresh: ['1', 'true'].includes((process.env.ANTHROPIC_OAUTH_AUTO_REFRESH ?? '').trim().toLowerCase()),
  openaiApiKey: process.env.OPENAI_API_KEY,
  openrouterApiKey: process.env.OPENROUTER_API_KEY,
  // The key for recipe provider "openai-compatible"; OPENAI_API_KEY is never
  // used in its place, since the recipe names the endpoint.
  openaiCompatibleApiKey: process.env.OPENAI_COMPATIBLE_API_KEY,
  codexBinary: process.env.CODEX_BINARY,
  codexHome: resolveCodexHome(),
  codexRequireExistingLogin: parseCodexRequireExistingLogin(process.env.CODEX_REQUIRE_EXISTING_LOGIN),
  model: process.env.MODEL,
  dataDir: process.env.DATA_DIR || './data',
};

interface AppContext {
  framework: AgentFramework;
  frameworkSessionId: string;
  membrane: Membrane;
  sessionManager: SessionManager;
  recipe: Recipe;
  agentName: string;
  branchState: BranchState;
  userMessageCount: number;
  codexAdapter?: CodexSubscriptionAdapter;
  callLedger: CallLedger | null;
  quotaMeter: QuotaMeter | null;
  credentials: CredentialMonitor | null;
  subscriptionUnmetered: boolean;
  /**
   * Headless only: the framework's traces from create() on, held until
   * runHeadless attaches the sink that feeds the agent tree, the socket and
   * the host's idle. create() replays its early traces (registry restore,
   * work a stop cut off, resumed tune-out epochs) only to a listener
   * attached before start(), and runHeadless runs after start(); this is
   * that listener (src/boot-traces.ts).
   */
  bootTraces?: BootTraceHold;
  stopping?: boolean;
  extensionWork?: ExtensionWork;
  switching?: boolean;
  noSession?: boolean;
  switchSettled?: Promise<{ madeStopFailed: boolean }>;
  onFrameworkReplaced?: () => void;

  switchSession(id: string): Promise<boolean>;
}

async function resolveRecipe(): Promise<OperatorRecipe> {
  const { source, noRecipe } = parseRecipeArg(process.argv);

  if (noRecipe) {
    try {
      clearSavedRecipe(config.dataDir);
    } catch (err) {
      stopAtSavedRecipe('clear the saved recipe', err);
    }
    console.log('Starting with default recipe.');
    return { recipe: DEFAULT_RECIPE, origin: { kind: 'literal' } };
  }

  if (source) {
    let loaded: Awaited<ReturnType<typeof loadRecipeDetailed>>;
    try {
      loaded = await loadRecipeDetailed(source);
    } catch (err) {
      console.error(`Failed to load recipe from ${source}:`, err instanceof Error ? err.message : err);
      process.exit(1);
    }
    try {
      saveRecipe(config.dataDir, loaded.persistable);
    } catch (err) {
      stopAtSavedRecipe('save the recipe to', err);
    }
    const { recipe } = loaded;
    console.log(`Loaded recipe: ${recipe.name}${recipe.description ? ` — ${recipe.description}` : ''}`);
    return { recipe, origin: { kind: 'authored', document: loaded.persistable } };
  }

  try {
    const saved = await loadSavedRecipeDetailed(config.dataDir);
    if (saved) {
      console.log(`Resuming recipe: ${saved.recipe.name}`);
      return saved;
    }
  } catch (err) {
    console.error(
      `Failed to resume the saved recipe ${savedRecipePath(config.dataDir)}:`,
      err instanceof Error ? err.message : err,
    );
    console.error(err instanceof SavedRecipeDirectoryError
      ? SAVED_RECIPE_DIRECTORY_LINE
      : 'Fix what it names (the file, a variable missing from the environment, a number the recipe sets, or MODEL in the environment), start with a recipe file to replace it, or start with --no-recipe to clear it.');
    process.exit(1);
  }

  return { recipe: DEFAULT_RECIPE, origin: { kind: 'literal' } };
}

const SAVED_RECIPE_DIRECTORY_LINE =
  'Move or remove it, then start again: the host saves its recipe there as a file, so the source of a bind mount there has to be a file that exists before the container starts.';

/** A save that a directory stops fails with EISDIR, and a clear with
 *  ERR_FS_EISDIR. */
function stopAtSavedRecipe(failedTo: string, err: unknown): never {
  const code = (err as NodeJS.ErrnoException | null)?.code;
  const directory = code === 'EISDIR' || code === 'ERR_FS_EISDIR' ? savedRecipeDirectory(config.dataDir) : null;
  console.error(`Failed to ${failedTo} ${savedRecipePath(config.dataDir)}:`, directory ?? (err instanceof Error ? err.message : err));
  if (directory !== null) console.error(SAVED_RECIPE_DIRECTORY_LINE);
  process.exit(1);
}

function resolveModel(recipe: Recipe): string {
  return recipeModel(recipe, config.model);
}

let noticesRef: NoticesModule | null = null;
// A process identity, not a fencing token. Single active host per journal in v1.
const noticesRuntimeInstance = randomUUID();
let instructionsRef: InstructionsModule | null = null;
let installHere: ReleaseHere | null = null;
let terminalAsker: SecretAsker | null = null;

let startedWith: HostVersions | null = null;

let serverBoundModulesWarned = false;

async function createFramework(
  membrane: Membrane,
  storePath: string,
  recipe: Recipe,
  agentName: string,
  settingsModule: SettingsModule,
  callLedger: CallLedger | null,
  quotaMeter: QuotaMeter | null,
  credentials: CredentialMonitor | null,
  subscriptionUnmetered: boolean,
  extensionRegistry: ExtensionRegistry,
  onCleanupStopFailed?: () => void,
): Promise<AgentFramework> {
  const model = resolveModel(recipe);
  const modules = recipe.modules ?? {};
  const timeZone = resolveTimeZone(recipe.agent.timezone);

  const aboutModule = new AboutModule(startedWith ??= readHostVersions());
  const moduleInstances: Module[] = [new TuiModule(), new TimeModule(timeZone), settingsModule, aboutModule];

  let subagentModule: SubagentModule | null = null;
  if (modules.subagents) {
    // The recipe's promptCaching and cacheTtl ride in it, for each
    // subagent's own config (#339).
    subagentModule = new SubagentModule(subagentModuleConfig(recipe, agentName, model, timeZone));
    moduleInstances.push(subagentModule);
  }

  let lessonsModule: LessonsModule | null = null;
  if (modules.lessons) {
    const globalLessonsPath = resolve(join(storePath, '..', '..', 'lessons.json'));
    lessonsModule = new LessonsModule({ globalPath: globalLessonsPath });
    moduleInstances.push(lessonsModule);
  }

  let fleetModule: FleetModule | null = null;
  if (modules.fleet === true || (modules.fleet && typeof modules.fleet === 'object')) {
    const fleetCfg = modules.fleet === true ? {} : modules.fleet;
    const fleetModuleConfig: FleetModuleConfig = {
      timeZone,
      childrenFile: installHere ? childrenFilePath(resolve(config.dataDir)) : undefined,
    };
    if (fleetCfg.children) {
      fleetModuleConfig.autoStart = fleetCfg.children.map((c) => {
        const entry: NonNullable<FleetModuleConfig['autoStart']>[number] = {
          name: c.name,
          recipe: c.recipe,
          autoStart: c.autoStart !== false,
        };
        if (c.dataDir !== undefined) entry.dataDir = c.dataDir;
        if (c.env !== undefined) entry.env = envText(c.env);
        if (c.subscription !== undefined) entry.subscription = c.subscription;
        if (c.autoRestart !== undefined) entry.autoRestart = c.autoRestart;
        if (c.noteDirectMessages !== undefined) entry.noteDirectMessages = c.noteDirectMessages;
        return entry;
      });
    }
    if (fleetCfg.allowedRecipes !== undefined) fleetModuleConfig.allowedRecipes = fleetCfg.allowedRecipes;
    if (fleetCfg.defaultSubscription !== undefined) fleetModuleConfig.defaultSubscription = fleetCfg.defaultSubscription;
    if (fleetCfg.socketWaitTimeoutMs !== undefined) fleetModuleConfig.socketWaitTimeoutMs = fleetCfg.socketWaitTimeoutMs;
    if (fleetCfg.readyTimeoutMs !== undefined) fleetModuleConfig.readyTimeoutMs = fleetCfg.readyTimeoutMs;
    if (fleetCfg.gracefulShutdownMs !== undefined) fleetModuleConfig.gracefulShutdownMs = fleetCfg.gracefulShutdownMs;
    if (fleetCfg.sigtermEscalationMs !== undefined) fleetModuleConfig.sigtermEscalationMs = fleetCfg.sigtermEscalationMs;
    fleetModule = new FleetModule(fleetModuleConfig);
    moduleInstances.push(fleetModule);
  }

  if (modules.retrieval && lessonsModule) {
    moduleInstances.push(new RetrievalModule(retrievalModuleConfig(membrane, recipe)));
  }

  let historyModule: HistoryModule | null = null;
  if (modules.history) {
    const sessionId = basename(storePath);
    const historyOpts = historyModuleOptions(modules.history, agentName, sessionId);
    historyModule = new HistoryModule(historyOpts);
    assertSemanticSearchRegistered(historyModule, historyOpts.semantic !== undefined);
    moduleInstances.push(historyModule);
  }

  // Gate config — core AF EventGate feature, with the reply judge
  // (gate-options.ts). Path is per-session: {storePath}/config/gate.json
  const gateOptions = gateOptionsFor(modules.wake, storePath);

  let workspaceModule: WorkspaceModule | null = null;
  const workspaceSettings = workspaceConfig(modules.workspace, storePath);
  if (workspaceSettings && changesSettings(recipe.ownSettings)) workspaceSettings.mounts.push(ownSettingsMount(config.dataDir));
  if (workspaceSettings) {
    workspaceModule = new WorkspaceModule(workspaceSettings);
    moduleInstances.push(workspaceModule);
  }

  if (modules.fetch) {
    moduleInstances.push(new FetchModule(fetchModuleConfig(membrane, modules.fetch)));
  }

  if (modules.instructions) {
    const instructionsConfig =
      typeof modules.instructions === 'object' ? modules.instructions : {};
    instructionsRef ??= new InstructionsModule({ ...instructionsConfig, agentName });
    if (workspaceModule) instructionsRef.setWorkspace(workspaceModule);
    moduleInstances.push(instructionsRef);
  }

  let activityModule: ActivityModule | null = null;
  if (modules.activity !== undefined && modules.activity !== false) {
    const activityConfig = typeof modules.activity === 'object' ? modules.activity : {};
    activityModule = new ActivityModule({
      initialChannels: activityConfig.channels,
    });
    moduleInstances.push(activityModule);
  }

  let noticesModule: NoticesModule | null = null;
  if (modules.notices !== undefined && modules.notices !== false) {
    if (!noticesRef) {
      const noticesConfig = typeof modules.notices === 'object' ? modules.notices : {};
      noticesRef = new NoticesModule({
        agentName,
        home: noticesConfig.home,
        homeRuntime: noticesConfig.home ? {
          directory: noticeHomeDirectory(resolve(config.dataDir), noticesConfig.home.logicalAgent),
          instanceId: noticesRuntimeInstance,
        } : undefined,
        statusChannels: noticesConfig.statusChannels,
        replyIn: noticesConfig.reply?.in,
        replyNot: noticesConfig.reply?.not,
        kinds: noticesConfig.kinds,
        quietMs: noticesConfig.quietMs,
        renotifyMs: noticesConfig.renotifyMs,
      });
    }
    noticesModule = noticesRef;
    moduleInstances.push(noticesModule);
  }

  let subscriptionGcModule: SubscriptionGcModule | null = null;
  if (modules.subscriptionGc !== false) {
    const gcConfig =
      typeof modules.subscriptionGc === 'object' ? modules.subscriptionGc : {};
    subscriptionGcModule = new SubscriptionGcModule({
      defaultLimitChars: gcConfig.defaultLimitChars,
      serverId: gcConfig.serverId,
      toolPrefix: gcConfig.toolPrefix,
    });
    moduleInstances.push(subscriptionGcModule);
  }

  let channelModeModule: ChannelModeModule | null = null;
  if (gateOptions && modules.channelMode !== false) {
    const cmConfig =
      typeof modules.channelMode === 'object' ? modules.channelMode : {};
    channelModeModule = new ChannelModeModule({
      serverId: cmConfig.serverId,
      toolPrefix: cmConfig.toolPrefix,
      gcModuleName: cmConfig.gcModuleName,
      defaultDebounceMs: cmConfig.defaultDebounceMs,
    });
    moduleInstances.push(channelModeModule);
  }

  let mcplAdminModule: McplAdminModule | null = null;
  if (modules.mcplAdmin === true || typeof modules.mcplAdmin === 'object') {
    mcplAdminModule = new McplAdminModule({ timeZone });
    moduleInstances.push(mcplAdminModule);
  }

  const selfRestartOn = modules.selfRestart !== undefined && modules.selfRestart !== false;
  if (selfRestartOn || modules.selfUpdate === true) {
    const srCfg = typeof modules.selfRestart === 'object' ? modules.selfRestart : {};
    moduleInstances.push(new LifecycleModule({
      dataDir: resolve(config.dataDir),
      timeZone,
      selfRestart: selfRestartOn,
      selfUpdate: modules.selfUpdate === true,
      headless,
      ...(installHere ? { installCommand: installCommandAt(installHere.root) } : {}),
      ...(srCfg.cooldownMinutes !== undefined ? { cooldownMinutes: srCfg.cooldownMinutes } : {}),
    }));
  }

  let identityModule: IdentityModule | null = null;
  if (modules.setup === true) {
    moduleInstances.push(new SetupModule({
      dir: process.env.CONNECTOME_SETUP_DIR || process.cwd(), env: process.env, asker: () => terminalAsker,
      show: (line) => console.log(line),
    }));
  }

  if (modules.identity !== undefined && modules.identity !== false) {
    const idCfg = typeof modules.identity === 'object' ? modules.identity : {};
    // The homes the start check read: worked out once (identityHomesOf, whose default is identityHome's).
    const [home, ...homes] = identityHomesOf(modules.identity, process.env.IDENTITY_HOME)!;
    try {
      identityModule = new IdentityModule({
        keyPath: process.env.IDENTITY_KEY_FILE || resolve(config.dataDir, 'identity-key.pem'),
        home,
        ...(homes.length > 0 ? { homes } : {}),
        ...(idCfg.audience ? { defaultAudience: idCfg.audience } : {}),
      });
    } catch (err) {
      // A home from IDENTITY_HOME is refused as a recipe's is: by its message, with no trace.
      throw new StartRefusal(err instanceof Error ? err.message : String(err));
    }
    moduleInstances.push(identityModule);
  }

  let webUiModule: WebUiModule | null = null;
  if (modules.webui !== undefined && modules.webui !== false) {
    const webuiConfig = typeof modules.webui === 'object' ? modules.webui : {};
    // The Web UI's observer grants: $DATA_DIR/observers.json unless
    // OBSERVERS_FILE names another; with no grant in it, no observer is
    // admitted.
    const observersPath = process.env.OBSERVERS_FILE || resolve(config.dataDir, 'observers.json');
    webUiModule = new WebUiModule({
      port: webuiConfig.port,
      host: webuiConfig.host,
      basicAuth: webuiConfig.basicAuth ?? undefined,
      allowedOrigins: webuiConfig.allowedOrigins ?? undefined,
      observersPath,
      ...(callLedger ? { callLedger } : {}),
      ...(quotaMeter ? { quotaMeter } : {}),
      ...(credentials ? { credentials } : {}),
      ...(subscriptionUnmetered ? { subscriptionUnmetered } : {}),
    });
    moduleInstances.push(webUiModule);
    moduleInstances.push(new ObserversModule({ path: observersPath }));
  }

  if (modules.ttsRelay) {
    moduleInstances.push(new TtsRelayModule(modules.ttsRelay));
  }

  const strategyFactory = freshStrategies(() => buildFrameworkStrategy(recipe, model, timeZone, extensionRegistry, agentName));
  const strategy = strategyFactory();
  const extensionModules: Module[] = [];
  for (const entry of extensionRegistry.modules) {
    const instance = entry.factory({ timeZone, storePath, model, agentName, strategyFactory, config: entry.config, denyTools: withHeartbeatNames(recipe.agent.denyTools ?? []) });
    extensionModules.push(instance);
    moduleInstances.push(instance);
  }

  const allServers = operatorServers(recipe);

  // The recipe's access grants were checked at main()'s start (accessHomeRefusal);
  // the agent overlay's are warned of here, since the agent can deploy them again.
  for (const line of overlayWarnings(allServers, DEFAULT_AGENT_OVERLAY_PATH, identityModule ? (named) => identityModule!.accessFault(named) : undefined)) console.warn(line);
  const finalServers = applyAgentOverlay(allServers, DEFAULT_AGENT_OVERLAY_PATH).map((server) => {
    const withEnv: { id: string; command?: string; url?: string; [k: string]: unknown } = {
      ...server,
      env: composeMcplChildEnv(server.env as Record<string, string> | undefined, timeZone),
    };
    if (Array.isArray(withEnv.tokenCommand)) {
      withEnv.accessProvider = tokenCommandProvider(withEnv as { id: string; tokenCommand: string[] });
      delete withEnv.tokenCommand;
    } else if (typeof withEnv.access === 'string' && withEnv.access) {
      if (identityModule) {
        const identity = identityModule;
        const audience = withEnv.access as string;
        withEnv.accessProvider = () => identity.accessFor(audience);
      } else {
        console.error(
          `[mcpl] server "${server.id}": access "${withEnv.access}" declared but the recipe has no identity module — connecting without credentials`,
        );
      }
    }
    return withEnv;
  });

  const agentConfig = buildFrameworkAgentConfig(recipe, agentName, model, strategy);

  for (const notice of deprecatedConversationsNotices(recipe.conversations)) console.warn(`[deprecated] ${notice}`);
  for (const notice of deprecatedSurfaceNotices(recipe.modules)) console.warn(`[deprecated] ${notice}`);
  const conversations = buildConversationsConfig(recipe, agentName, model, timeZone, extensionRegistry);

  // The framework's heartbeat (heartbeat-options.ts), with heartbeat-mcpl
  // left out beside it.
  const heartbeatOptions = heartbeatOptionsFor(modules.heartbeat, config.dataDir);
  const mcplServers = heartbeatOptions ? withoutHeartbeatMcpl(finalServers, (line) => console.warn(line)) : finalServers;
  if (!serverBoundModulesWarned) {
    serverBoundModulesWarned = true;
    warnServerBoundModules(recipe, mcplServers.map((server) => server.id));
  }

  const framework = await AgentFramework.create({
    storePath,
    membrane,
    ...frameworkErrorPolicy(recipe.agent.retry),
agents: [agentConfig],
    modules: moduleInstances,
    mcplServers,
    gate: gateOptions,
    // Passed by spread, so an agent-framework without it reads nothing it
    // doesn't know (and the line after create says so).
    ...(heartbeatOptions !== undefined ? { heartbeat: heartbeatOptions } : {}),
    timeZone,
    // A 429 while a subscription window is spent is a quota, not a throttle:
    // park until it resets instead of retrying into it.
    ...(quotaMeter ? { providerHold: quotaProviderHold(quotaMeter, () => model) } : {}),
    ...codeExecutionOption(recipe),
    ...(conversations ? { conversations } : {}),
    // Tune-out's reader (agent-framework#77, #232) and the Dendrite options
    // (`speech`, `tuneOut`, `dendrite`) — recipe opt-ins, typed against the
    // framework's own config (agent-framework#546); the reader mapping adds
    // the one field a recipe cannot state.
    ...dendriteCreateOptions(recipe, model, timeZone, extensionRegistry),
    ...(toolClassConfig(recipe) as object),
    maintenanceIntervalMs: recipe.maintenanceIntervalMs,
    inferenceBounds: recipe.inferenceBounds,
    toolResultInlineMaxChars: recipe.toolResultInlineMaxChars,
  });

  try {
    // An agent-framework without the heartbeat ignores modules.heartbeat: the
    // agent then has no heartbeat or reminders at all, which is said here.
    if (heartbeatOptions && !framework.getAllTools().some((tool) => tool.name.startsWith('heartbeat--'))) {
      console.warn('[heartbeat] modules.heartbeat is on, but this agent-framework has no heartbeat (it came after 0.27.0), so the '
        + 'agent has no heartbeat or reminders. Update agent-framework, or turn modules.heartbeat off and run heartbeat-mcpl '
        + 'under mcpServers.heartbeat.');
    }

    if (historyModule) {
      const cm = framework.getAgent(agentName)?.getContextManager();
      if (cm) {
        historyModule.bind(cm, framework.channels ?? undefined);
      }
    }

    const autoContinueWarning = autoContinueSupportWarning(recipe, framework.getAgent(agentName) ?? undefined);
    if (autoContinueWarning) console.warn(autoContinueWarning);
    warnUnknownDeniedTools(recipe, framework.listToolClasses().map((t) => t.tool));

    {
      const alarmCapable = strategy as unknown as {
        setQuarantineAlarmHandler?: (fn: (status: QuarantineStatus) => void) => void;
      };
      const notify = (framework as unknown as {
        notifyOps?: (kind: string, agent: string, message: string, data?: Record<string, unknown>) => void;
      }).notifyOps?.bind(framework);
      if (alarmCapable.setQuarantineAlarmHandler && notify) {
        alarmCapable.setQuarantineAlarmHandler((status) => {
          const alert = quarantineAlarm(status);
          notify(alert.kind, agentName, alert.message, alert.data);
        });
      }

      wireLoadRepairAlert(strategy, framework, agentName, storePath);
    }

    aboutModule.setFramework(framework);

    if (subagentModule) {
      subagentModule.setFramework(framework);
    }

    subscriptionGcModule?.setFramework(framework);
    if (noticesModule) {
      noticesModule.setKnownServers(finalServers.map((server) => server.id));
      noticesModule.setFramework(framework);
    }
    // One beacon per process: a session switch points it at the new framework, and it goes on reporting.
    const beacon = beaconFor(modules.beacon, (startedWith ??= readHostVersions()).host.version, {
      agentName,
      credential: () => {
        const kind = credentials?.snapshot().kind;
        return kind === undefined || kind === 'ok' ? null : kind;
      },
    });
    beacon?.setFramework(framework);
    beacon?.start();
    if (activityModule) {
      activityModule.setFramework(framework);
    }

    if (channelModeModule) {
      channelModeModule.setFramework(framework);
    }

    for (const instance of extensionModules) {
      const hooked = instance as unknown as { setFramework?: (f: AgentFramework) => void };
      hooked.setFramework?.(framework);
    }

    if (mcplAdminModule) {
      mcplAdminModule.setFramework(framework);
      mcplAdminModule.setOperatorServers(allServers);
      if (identityModule) mcplAdminModule.setIdentity(identityModule);
    }

    if (workspaceModule) {
      workspaceModule.initStore(framework.getStore());
    }

    if (fleetModule) {
      fleetModule.setStoreSync(() => framework.getStore().sync());
    }

    if (webUiModule) {
      (framework as unknown as Record<symbol, WebUiModule>)[webUiModuleSymbol] = webUiModule;
    }

    return framework;
  } catch (error) {
    detachBeacon();
    await stopAfterFailedSetup(framework, onCleanupStopFailed);
    throw error;
  }
}

const webUiModuleSymbol = Symbol.for('connectome-host:web-ui-module');

function getWebUiModule(framework: AgentFramework): WebUiModule | null {
  const sym = (framework as unknown as Record<symbol, WebUiModule | undefined>)[webUiModuleSymbol];
  return sym ?? null;
}

function setupSynesthete(app: AppContext): void {
  const agentName = app.agentName;
  const namingExamples = app.recipe.sessionNaming?.examples;

  app.framework.onTrace((event) => {
    if (event.type !== 'message:added') return;
    const e = event as unknown as { source: string };
    if (e.source !== 'external-message') return;

    app.userMessageCount++;
    if (app.userMessageCount !== 3) return;

    const session = app.sessionManager.getActiveSession();
    if (!session || session.manuallyNamed) return;

    const agent = app.framework.getAgent(agentName);
    const cm = agent?.getContextManager();
    if (!cm) return;

    const { messages } = cm.queryMessages({});
    const summary = namingSummary(messages);

    generateSessionName(app.membrane, summary, namingExamples).then(name => {
      if (name) {
        app.sessionManager.renameSession(session.id, name, false);
      }
    }).catch((error: unknown) => {
      console.error(`[host] the name of session ${session.id} wasn't saved: ${error instanceof Error ? error.message : String(error)}`);
    });
  });
}

const MCPL_STDERR_LOG_MAX_BYTES = 10 * 1024 * 1024;

function formatMcplLifecycleLine(event: { type: string } & Record<string, unknown>): string | null {
  switch (event.type) {
    case 'mcpl:server-stderr':
      return String(event.line);
    case 'mcpl:server-connect-failed':
      return `[host] connect failed (attempt ${event.attempt}, ${event.willRetry ? 'will retry' : 'NO RETRY — server unavailable until restart'}): ${event.error}`;
    case 'mcpl:server-reconnected':
      return `[host] reconnected after ${event.attempts} attempt(s)`;
    case 'mcpl:server-closed':
      return `[host] connection closed (code=${event.code}, signal=${event.signal}${event.willReconnect ? ', reconnect scheduled' : ''})`;
    case 'mcpl:server-error':
      return `[host] connection error: ${event.error}`;
    default:
      return null;
  }
}

function mcplStderrLogDir(storePath: string): string {
  return join(storePath, 'mcpl-stderr');
}

async function appendMcplLogLine(dir: string, serverId: string, timestamp: number, line: string): Promise<void> {
  const path = join(dir, `${basename(serverId)}.log`);
  const entry = `${new Date(timestamp).toISOString()} ${line}\n`;
  try {
    await rotateIfNeeded(path, entry.length);
    await appendFile(path, entry);
  } catch {
  }
}

function setupMcplStderrLog(app: AppContext, storePath: string): void {
  const dir = mcplStderrLogDir(storePath);
  void mkdir(dir, { recursive: true }).catch(() => {});

  app.framework.onTrace((event) => {
    const e = event as unknown as { type: string; serverId?: string; timestamp: number } & Record<string, unknown>;
    if (typeof e.serverId !== 'string') return;
    const line = formatMcplLifecycleLine(e);
    if (line === null) return;
    void appendMcplLogLine(dir, e.serverId, e.timestamp, line);
  });
}

async function rotateIfNeeded(path: string, incomingBytes: number): Promise<void> {
  try {
    const s = await stat(path);
    if (s.size + incomingBytes > MCPL_STDERR_LOG_MAX_BYTES) {
      await rename(path, `${path}.1`);
    }
  } catch {
  }
}

async function runPiped(app: AppContext) {
  const { createInterface } = await import('node:readline');
  const { handleCommand } = await import('./commands.js');

  let say = (line: string): void => { console.error(line); };
  let endIfFinished = (): void => {};
  let atPrompt = false;
  let onAlert: ((event: Record<string, unknown>) => void) | null = null;
  const setup = app.recipe.modules?.setup === true;
  const turns = createPipedTurns(app.agentName, {
    write: (text) => { atPrompt = false; process.stdout.write(text); },
    log: (line) => { atPrompt = false; console.log(line); },
    error: (line) => { say(line); },
  }, failureHint(app.recipe, process.env, app.credentials), setup ? showsItself : undefined);
  const refused = (): boolean =>
    app.framework.queryInferenceLogs({ agentName: app.agentName, limit: 1 }).entries[0]?.summary?.stopReason === 'refusal';
  const traces = traceFollower((event) => {
    const e = event as { type: string; [key: string]: unknown };
    turns.onTrace(e);
    if (e.type === 'ops:alert') onAlert?.(e);
    // agent-framework logs a turn's last inference, with its stop reason, after this trace in the same tick.
    if (setup && e.type === 'inference:completed' && e.agentName === app.agentName) {
      queueMicrotask(() => { if (refused()) say(REFUSED_TURN); });
    }
    if (setup && TURN_SETTLED_TRACES.has(e.type) && e.agentName === app.agentName) queueMicrotask(() => endIfFinished());
  });
  traces.follow(app.framework);
  let afterSwitch = async (): Promise<void> => {};

  async function processLine(line: string): Promise<boolean> {
    const trimmed = line.trim();
    if (!trimmed) return false;
    if (trimmed.startsWith('/')) {
      let result: ReturnType<typeof handleCommand>;
      try {
        result = handleCommand(trimmed, app, { lineByLine: true });
      } catch (error) {
        // Such as a session switch refused because the index can't be written: the session that runs goes on.
        if (batch) throw error;
        say(`${trimmed.split(/\s/)[0]} failed: ${error instanceof Error ? error.message : String(error)}`);
        return false;
      }
      if (result.quit) return true;
      for (const l of result.lines) console.log(l.text);
      if (result.asyncWork) {
        try {
          for (const l of (await result.asyncWork).lines) console.log(l.text);
        } catch (error) {
          say(`${trimmed.split(/\s/)[0]} failed: ${error instanceof Error ? error.message : String(error)}`);
        }
      }
      if (result.branchChanged) {
        const ws = app.framework.getModule('workspace');
        if (ws && 'materializeMount' in ws) {
          await (ws as any).materializeMount('_config');
        }
      }
      if (result.switchToSessionId) {
        const sessionId = result.switchToSessionId;
        turns.switched();
        let switched: boolean;
        try {
          switched = await switchFollowing(traces, () => app.switchSession(sessionId), () => app.framework);
        } catch (error) {
          // As a batch does, the host ends when no session is open: its next text would throw.
          if (batch || app.noSession) throw error;
          say(`Session switch failed: ${error instanceof Error ? error.message : String(error)}`);
          return false;
        }
        console.log(switched ? 'Session switched.' : switchLeftForStop(app.sessionManager.getActiveSession()));
        const unsaved = switched ? app.sessionManager.unsavedWarning() : null;
        if (unsaved && !batch) say(unsaved); // A batch has it on stderr, from switchSession.
        if (switched) await afterSwitch();
      }
    } else {
      app.framework.pushEvent({
        type: 'external-message', source: 'cli',
        content: trimmed, metadata: {}, triggerInference: true,
      });
      await turns.waitForTurn(setup && !batch ? null : undefined);
    }
    return false;
  }

  if (batch) {
    console.log(batchModeStartNotice());
    const lines: string[] = [];
    const rl = createInterface({ input: process.stdin });
    for await (const line of rl) lines.push(line);
    console.log(`Processing ${lines.length} commands...`);
    for (const line of lines) {
      console.log(`> ${batchEchoLine(line)}`);
      if (await processLine(line)) break;
    }
    app.stopping = true;
    console.log('Done.');
    const serverIds = app.framework.listMcplServers().map((s) => s.id);
    console.log(batchTeardownNotice(serverIds));
    const session = app.sessionManager.getActiveSession();
    if (session) {
      const dir = mcplStderrLogDir(app.sessionManager.getStorePath(session.id));
      const now = Date.now();
      await mkdir(dir, { recursive: true }).catch(() => {});
      await Promise.all(serverIds.map((id) => appendMcplLogLine(dir, id, now, BATCH_MCPL_LOG_NOTE)));
    }
    // The watcher is told while the framework stops: the report costs the stop no time.
    const told = stopBeacon();
    try { await stopFramework(app.framework); } finally { await told; }
    const webUiUrl = getWebUiModule(app.framework)?.listeningUrl();
    if (webUiUrl) console.log(batchWebUiNotice(webUiUrl));
    return;
  }

  const rl = createInterface({ input: process.stdin, output: process.stdout, prompt: '> ' });
  shownPrompt.showing = () => atPrompt;
  shownPrompt.redraw = () => { rl.prompt(true); };
  const terminal = earlyTerminal ?? openReadlineTerminal(config.dataDir, shownPrompt);
  try {
    say = terminal.say;
    hostUpdate.attachNotices(terminal.say);
    const alerts = new Map<string, OpsAlertEntry>();
    const showAlert = (alert: { kind: string; agent: string; message: string }): void => {
      const line = opsAlertLine(alerts, alert.kind, alert.agent, alert.message);
      if (line !== null) terminal.say(line.text);
    };
    onAlert = (event) => {
      const alert = opsAlertOf(event);
      if (setup && alert.kind === 'refusal' && alert.agent === app.agentName) return;
      showAlert(alert);
    };
    const opening = async (after: 'start' | 'switch'): Promise<void> => {
      const held = app.framework.getAgent(app.agentName)?.getContextManager()?.queryMessages({}).messages ?? [];
      const answered = turns.waitForTurn(null);
      app.framework.pushEvent({
        type: 'external-message', source: 'system', metadata: {}, triggerInference: true,
        content: openingMessage(held.some((message) => speakerOf(message.participant, message.metadata).kind !== 'host'), after),
      });
      await answered;
    };
    afterSwitch = async () => {
      alerts.clear();
      if (setup) await opening('switch');
    };
    let restarting = false;
    hostUpdate.attachStop({ supervised: false, stop: () => { restarting = true; setTimeout(() => { rl.close(); }, 0); } });
    console.log('connectome-host (readline mode). Type /help for commands.');
    if (terminal.logging()) terminal.say(`Error log: ${terminal.logPath}`);
    let closed = false;
    rl.on('close', () => { closed = true; atPrompt = false; terminalAsker = null; });
    if (setup) {
      terminalAsker = {
        ask: (name, purpose) => askHidden(rl, process.stdout, `${name} (${purpose}), typed hidden (Enter alone stores nothing)`),
      };
    }
    const finished = (): boolean => (app.framework.getModule(SETUP_MODULE) as SetupModule | undefined)?.finishRequested === true;
    endIfFinished = () => { if (!closed && finished()) rl.close(); };
    const promptOrEnd = (): void => {
      if (closed || finished()) return;
      rl.prompt();
      atPrompt = true;
    };
    rl.on('line', async (line: string) => {
      atPrompt = false;
      if (await processLine(line)) { rl.close(); return; }
      promptOrEnd();
    });
    if (setup) void opening('start').then(promptOrEnd);
    else promptOrEnd();
    await new Promise<void>(r => rl.on('close', r));
    app.stopping = true;
    console.log('\nShutting down...');
    const told = stopBeacon();
    try { await stopFramework(app.framework); } finally { await told; }
    if (restarting) {
      await stopWebUiServer().catch((error: unknown) => {
        terminal.say(`[webui] closing the Web UI's server for the restart failed: ${error instanceof Error ? error.message : String(error)}`);
      });
    }
  } finally {
    onAlert = null;
    terminal.end();
  }
}

function countLines(path: string): number {
  if (!existsSync(path)) return 0;
  try {
    const buf = readFileSync(path, 'utf8');
    if (buf.length === 0) return 0;
    let n = 0;
    for (let i = 0; i < buf.length; i++) if (buf.charCodeAt(i) === 10) n++;
    if (buf.charCodeAt(buf.length - 1) !== 10) n++;
    return n;
  } catch {
    return 0;
  }
}

let beforeFatalExit: (() => Promise<void>) | undefined;

let earlyTerminal: ReadlineTerminal | null = null;
const shownPrompt: ShownPrompt = { showing: () => false, redraw: () => {} };

async function main() {
  // It exits as soon as what it wrote has gone out, since an extension the
  // saved recipe names can keep the process alive, as a timer can.
  if (process.argv[2] === AUDIT_STORES_FLAG) {
    process.exit(await auditStoresFromEntry(process.argv.slice(3)));
  }
  startedWith = readHostVersions();
  const child = process.env[FLEET_CHILD_ENV] === '1' || process.env[FLEET_BEGIN_ENV] !== undefined;
  await waitToBeListed();
  installHere = releaseHere();
  if (installHere !== null) armTrialLog(installHere);
  const modelFactsFile = join(config.dataDir, 'model-facts.json');
  try {
    // mkdirSync's mode applies only to the directories it creates.
    mkdirSync(config.dataDir, { recursive: true, mode: PRIVATE_DIR_MODE });
  } catch (err) {
    console.error(`The host can't make its data directory ${resolve(config.dataDir)}, so it stops: ${err instanceof Error ? err.message : String(err)}`);
    console.error('Set DATA_DIR to a path where this user has or can make a directory, or fix what the error names.');
    process.exit(1);
  }
  try {
    lockData(config.dataDir);
  } catch (error) {
    throw new StartRefusal(`Cannot start with ${resolve(config.dataDir)}: ${error instanceof Error ? error.message : String(error)}`);
  }
  let backupLayout = null;
  if (process.platform === 'linux') {
    try {
      backupLayout = expireLayout(config.dataDir);
    } catch {
      throw new StartRefusal(`Cannot expire the backup layout in ${resolve(config.dataDir)}. Check .host-backup ownership, mode (0700) and free space before retrying.`);
    }
  }
  // From here to runHeadless, console.error and console.warn lines (an MCPL
  // server that fails to connect, an update audit) would reach the
  // supervisor's stderr alone; runHeadless writes them to headless.log, where
  // /bug reads a headless host's errors from.
  if (headless) captureBootConsole();
  // The recipe loads against the host's own tables alone. The facts come
  // after: what the last start kept, then what this start's read replaces,
  // and the fit is decided once on those, below, so a kept file can't refuse
  // a start that a read would have passed (and the read names what it did).
  const operator = await resolveRecipe();
  const own = startOwnSettings(operator, config.dataDir);
  for (const line of own.log) console.log(line);
  const recipe = own.check.recipe;
  // An access whose home this host has none of is refused here, as soon as
  // the recipe is known: before the model-facts read, the session migration,
  // extensions and the binding probe. A supervised restart then costs nothing
  // but this line. A home spelt wrong (a URL, whitespace) leaves this check out, so that
  // the module's own refusal of the home speaks, not a right access blamed for it.
  const identityHomes = identityHomesForStartCheck(recipe.modules?.identity, process.env.IDENTITY_HOME);
  if (identityHomes !== undefined) {
    const idCfg = (typeof recipe.modules?.identity === 'object' ? recipe.modules.identity : {}) as { audience?: string };
    const refusal = accessHomeRefusal(
      operatorServers(recipe),
      DEFAULT_AGENT_OVERLAY_PATH,
      (named) => accessHomeFault(named, identityHomes),
      idCfg.audience,
    );
    if (refusal !== undefined) throw new StartRefusal(refusal);
  }
  const provider = resolveProvider(recipe);
  let factsRead: string[] = [];
  if (provider === 'anthropic') {
    loadModelFacts(modelFactsFile);
    ({ read: factsRead } = await refreshModelFacts({
      models: [resolveModel(recipe), typeof recipe.modules?.subagents === 'object' ? recipe.modules.subagents.defaultModel : undefined,
        typeof recipe.modules?.retrieval === 'object' ? recipe.modules.retrieval.model : undefined],
      stateFile: modelFactsFile,
      baseURL: process.env.ANTHROPIC_BASE_URL || undefined,
      apiKey: config.apiKey || undefined,
      authToken: config.authToken || undefined,
    }));
  }
  /** Where a refusal rests on the kept model-facts file and not this start's read, say so, with the way out. */
  const keptFactsNote = (model: string): string => {
    const kept = modelFacts(model);
    return kept !== undefined && !factsRead.includes(model)
      ? ` This rests on what ${modelFactsFile} kept from a read at ${kept.readAt}, which this start's read didn't replace; MODEL_FACTS=off starts without that file.`
      : '';
  };
  const fit = runningFit(recipe, config.model);
  if (fit.checked && !fit.fits) {
    // Decided once, here, with the facts: a load-time refusal saw the tables
    // alone. Where the facts the refusal rests on are the kept file's and not
    // this start's read, say so, with the way out.
    console.error(fit.refusal + keptFactsNote(resolveModel(recipe)));
    process.exit(1);
  }
  if (!fit.checked) console.log(fit.line);
  const adaptiveRefusal = adaptiveThinkingRefusal(recipe, resolveModel(recipe));
  if (adaptiveRefusal !== undefined) {
    console.error(adaptiveRefusal + keptFactsNote(resolveModel(recipe)));
    process.exit(1);
  }
  // Once per process, before the runtimes own stderr, and into their logs:
  // a session switch builds the framework again, and the warning depends on
  // the recipe alone.
  warnTransportSettings(recipe);

  if (provider === 'openrouter' && !config.openrouterApiKey) {
    console.error('Missing OPENROUTER_API_KEY for recipe provider "openrouter".');
    process.exit(1);
  }
  if (provider === 'openai-responses' && !config.openaiApiKey) {
    console.error('Missing OPENAI_API_KEY for recipe provider "openai-responses".');
    process.exit(1);
  }
  if (provider === 'bedrock' && !(process.env.AWS_ACCESS_KEY_ID && process.env.AWS_SECRET_ACCESS_KEY)) {
    console.error('Missing AWS_ACCESS_KEY_ID/AWS_SECRET_ACCESS_KEY for recipe provider "bedrock".');
    process.exit(1);
  }
  if (provider === 'anthropic' && !config.apiKey && !config.authToken && !config.anthropicCredentialsFile) {
    console.error('Missing ANTHROPIC_API_KEY (or ANTHROPIC_AUTH_TOKEN / ANTHROPIC_OAUTH_CREDENTIALS_FILE). Set one in .env or environment.');
    process.exit(1);
  }

  const settingsModule = new SettingsModule(recipe.agent.thinking?.effort, {
    note: own.note,
    resident: () => agentName,
    answer: operator.recipe.ownSettings === undefined ? null : () => {
      const framework = appRefForDebt?.framework;
      const agent = framework?.getAgent(agentName);
      return ownSettingsAnswer({
        operator,
        start: own.check,
        dataDir: config.dataDir,
        running: {
          name: agentName,
          proseRouting: agent?.proseRouting,
          restartOffered: headless
            && (framework?.getAllTools().some((tool) => tool.name === 'lifecycle--restart') ?? false)
            && (agent?.canUseTool('lifecycle--restart') ?? false),
        },
      });
    },
  });

  // One JSONL call log per process lifetime.
  const llmLogPath = join(
    config.dataDir,
    `llm-calls.${new Date().toISOString().replace(/[:.]/g, '-')}.jsonl`,
  );
  setCallLogPath(llmLogPath);
  const callLedger = provider === 'anthropic'
    ? new CallLedger({
        dataDir: config.dataDir,
        defaultTtl: recipe.agent.cacheTtl ?? '5m',
      })
    : null;
  let credentialsRef: CredentialMonitor | null = null;
  // With CODEX_GATE_TOKEN and CODEX_BASE_URL set, an inference gate holds the
  // Codex logins and no Codex CLI runs.
  const codexGate = provider === 'openai-codex' ? codexGateAuth(process.env) : undefined;
  const codexAdapter = provider === 'openai-codex'
    ? new CodexSubscriptionAdapter({
        codexBinary: config.codexBinary,
        codexHome: config.codexHome,
        requireExistingLogin: config.codexRequireExistingLogin,
        fastMode: recipe.agent.codex?.fastMode ?? false,
        onLoginRequired: ({ verificationUrl, userCode }) => {
          console.error('\nOpenAI Codex subscription login required.');
          console.error(`Open ${verificationUrl} and enter code: ${userCode}\n`);
          credentialsRef?.loginRequired({ verificationUrl, userCode });
        },
        ...(codexGate ? { authProvider: codexGate } : {}),
      })
    : undefined;
  const anthropicCredentials = provider === 'anthropic' && (config.anthropicCredentialsFile || config.authToken)
    ? new AnthropicOAuthCredentials({
        ...(config.anthropicCredentialsFile
          ? { credentialsFile: config.anthropicCredentialsFile }
          : { token: config.authToken }),
        autoRefresh: config.anthropicAutoRefresh,
        baseURL: process.env.ANTHROPIC_BASE_URL || undefined,
        onWriteBack: (file, error) => credentialsRef?.observeWriteBack(file, error),
      })
    : null;
  // Subscription credentials draw down utilization windows instead of being
  // billed per token; the meter reads them out-of-band (no inference spend).
  const quotaMeter = anthropicCredentials
    ? new QuotaMeter(new AnthropicOAuthQuotaSource({
        authToken: () => anthropicCredentials.currentToken(),
        baseURL: process.env.ANTHROPIC_BASE_URL || undefined,
      }))
    : codexAdapter && !codexGate
      ? new QuotaMeter(new CodexQuotaSource(() => codexAdapter.readRateLimits()))
      : null;
  const openaiCompatibleAdapter = provider === 'openai-compatible'
    ? new OpenAICompatibleAdapter({
        baseURL: recipe.agent.baseUrl!,
        apiKey: config.openaiCompatibleApiKey || undefined,
        providerName: 'openai-compatible',
      })
    : undefined;
  const openrouterAdapter = provider === 'openrouter'
    ? new OpenRouterAdapter({
        apiKey: config.openrouterApiKey!,
        baseURL: process.env.OPENROUTER_BASE_URL || undefined,
        xTitle: recipe.agent.name ?? recipe.name,
      })
    : undefined;
  // The Bedrock adapter reads the AWS_* variables (AWS_REGION defaults to
  // us-west-2). BEDROCK_BASE_URL routes its bedrock-runtime calls through an
  // inference gateway.
  const bedrockAdapter = provider === 'bedrock'
    ? new LoggingBedrockAdapter(
        { baseURL: process.env.BEDROCK_BASE_URL || undefined },
        llmLogPath,
      )
    : undefined;
  const mockAdapter = provider === 'mock'
    ? new MockAdapter(mockAdapterConfig(recipe.agent.mock))
    : undefined;
  let appRefForDebt: AppContext | null = null;
  const primaryAgent = (): { name: string; agent: unknown } | null => {
    const fw = appRefForDebt?.framework;
    const agents = fw?.getAllAgents() ?? [];
    const name = fw?.getPrimaryAgentName()
      ?? (agents.length === 1 ? agents[0]!.name : undefined);
    if (!name) return null;
    const agent = agents.find((a) => a.name === name);
    return agent ? { name, agent } : null;
  };
  const pendingDebtChunks = (): number | null => {
    try {
      const p = primaryAgent();
      if (!p) return null;
      const strategy = (p.agent as unknown as {
        getContextManager?: () => { getStrategy?: () => { getCompressionDebt?: () => unknown } };
      }).getContextManager?.()?.getStrategy?.();
      const d = strategy?.getCompressionDebt?.() as { pendingChunks?: unknown } | undefined;
      const n = d?.pendingChunks;
      return typeof n === 'number' && Number.isFinite(n) && n >= 0 ? Math.round(n) : null;
    } catch {
      return null;
    }
  };

  const activeTurnTrigger = (): TurnTrigger | null => {
    try {
      const fw = appRefForDebt?.framework;
      if (!fw) return null;
      const agents = fw.getAllAgents();
      // membrane's dynamicHeaders callback is told only the request's lane, and
      // one adapter serves every agent in this process, so it can't tell whose
      // request it stamps: the primary's trigger is stamped only while no other
      // agent has a turn in flight.
      const t = stampedTrigger({
        agents: agents.map((a) => a.name),
        primary: primaryAgent()?.name,
        triggerOf: (name) => {
          const r = fw.getActiveTurnTrigger(name) as
            (ReturnType<typeof fw.getActiveTurnTrigger> & { wakeChannelId?: string }) | undefined;
          return r ? { reason: r.reason, source: r.source, channelId: r.channelId, wakeChannelId: r.wakeChannelId, counterparty: r.counterparty } : null;
        },
      });
      return t;
    } catch {
      return null;
    }
  };

  const gateTelemetryDynamicHeaders = gateTelemetryHeaders(process.env, pendingDebtChunks, activeTurnTrigger);

  const adapter = provider === 'openai-responses'
    ? new LoggingProviderAdapter(
        new OpenAIResponsesAPIAdapter({
          apiKey: config.openaiApiKey!,
          baseURL: process.env.OPENAI_BASE_URL || undefined,
        }),
        llmLogPath,
      )
    : bedrockAdapter
      ?? (mockAdapter ? new LoggingProviderAdapter(mockAdapter, llmLogPath) : undefined)
      ?? (openrouterAdapter ? new LoggingProviderAdapter(openrouterAdapter, llmLogPath) : undefined)
      ?? (openaiCompatibleAdapter ? new LoggingProviderAdapter(openaiCompatibleAdapter, llmLogPath) : undefined)
      ?? (codexAdapter ? new LoggingProviderAdapter(codexAdapter, llmLogPath) : undefined)
      ?? new LoggingAnthropicAdapter(
        {
          ...(anthropicCredentials
            ? {
                authToken: anthropicCredentials.tokenResolver(),
                defaultHeaders: {
                  'anthropic-beta': ['oauth-2025-04-20', ...(recipe.agent.anthropicBetas ?? [])].join(','),
                },
              }
            : {
                apiKey: config.apiKey!,
                ...(recipe.agent.anthropicBetas?.length
                  ? { defaultHeaders: { 'anthropic-beta': recipe.agent.anthropicBetas.join(',') } }
                  : {}),
              }),
          baseURL: process.env.ANTHROPIC_BASE_URL || undefined,
          // Only with GATE_TELEMETRY=1 and ANTHROPIC_BASE_URL set, so the stamp
          // goes only to a gateway the operator has named, never to the
          // vendor's default endpoint.
          ...(gateTelemetryDynamicHeaders ? { dynamicHeaders: gateTelemetryDynamicHeaders } : {}),
          // membrane refreshes the cached prefix once it has gone
          // refreshAfterMs (45 minutes by default) untouched, so a busy agent
          // costs nothing, and only on the primary lane.
          cacheKeepalive: {
            enabled: recipe.agent.cacheKeepalive?.enabled !== false,
            ...(recipe.agent.cacheKeepalive?.maxIdleHours !== undefined
              ? { maxIdleMs: recipe.agent.cacheKeepalive.maxIdleHours * 60 * 60_000 }
              : {}),
            ...(recipe.agent.cacheKeepalive?.refreshAfterMinutes !== undefined
              ? { refreshAfterMs: recipe.agent.cacheKeepalive.refreshAfterMinutes * 60_000 }
              : {}),
            onEvent: logKeepaliveEvent,
          },
        },
        llmLogPath,
        () => settingsModule.getReasoning(),
        (record) => callLedger!.record(record),
      );

  const sessionManager = new SessionManager(config.dataDir);
  sessionManager.migrateIfNeeded();

  let activeSession = sessionManager.getActiveSession();
  if (!activeSession) {
    activeSession = sessionManager.createSession();
  }

  const resolved = resolveAgentName({
    explicit: recipe.agent.name,
    sidecar: sessionManager.getImportSource(activeSession.id)?.agentName,
    default: 'agent',
  });
  if (resolved.mismatch) {
    console.warn(
      `[recipe vs sidecar] agent name disagreement: recipe says ` +
      `"${resolved.mismatch.explicit}", session ${activeSession.id}'s ` +
      `import sidecar says "${resolved.mismatch.sidecar}". Using the ` +
      `recipe value; warmup output under "${resolved.mismatch.sidecar}" ` +
      `will be orphaned at agents/${resolved.mismatch.sidecar}/...`,
    );
  }
  const agentName = resolved.name;

  const membrane = new Membrane(adapter, {
    retry: hostMembraneRetry(recipe.agent.retry),
    formatter: recipeFormatter(recipe, provider, resolveModel(recipe)),
    ...membraneCachingOverride(recipe, resolveModel(recipe)),
    // membrane sends this participant's messages as assistant turns for a
    // request that names no assistant participant ('Claude' otherwise), and the
    // API refuses a tool_use block in a user turn.
    assistantParticipant: agentName,
  });

  const storePath = sessionManager.getStorePath(activeSession.id);
  const noStore = noStoreRefusal(storePath, { kind: 'start', session: activeSession });
  if (noStore !== null) throw new StartRefusal(noStore);
  let placesForTrial: string[] | null = null;
  if (installHere !== null) {
    const install = installHere;
    const current = currentForStart(install.root);
    if (current !== null && current !== install.release) {
      placesForTrial = placesOnTrial(current, () => trialPlaces(install.root));
      checkActiveStore(storePath, current, placesForTrial);
    }
  }
  let appForAlerts: AppContext | null = null;
  const queuedAlerts: Array<[string, string, Record<string, unknown>]> = [];
  const credentialSource = anthropicCredentials ?? codexAdapter?.credentialSource() ?? null;
  const credentials = credentialSource
    ? new CredentialMonitor({
        source: credentialSource,
        quotaMeter,
        modelFor: () => resolveModel(recipe),
        alert: (kind, message, data) => {
          if (!appForAlerts) {
            queuedAlerts.push([kind, message, data]);
            return;
          }
          const fw = appForAlerts.framework as unknown as {
            notifyOpsAlert?: (kind: string, agent: string, msg: string, data?: Record<string, unknown>) => void;
          };
          if (typeof fw.notifyOpsAlert !== 'function') {
            console.error(`[credential] ${kind}: ${message}`);
            return;
          }
          fw.notifyOpsAlert(kind, appForAlerts.agentName, message, data);
        },
      })
    : null;
  credentialsRef = credentials;
  if (credentials && (adapter instanceof LoggingAnthropicAdapter || adapter instanceof LoggingProviderAdapter)) {
    adapter.onProviderError = (error: unknown) => credentials.observeError(error);
    adapter.onProviderSuccess = () => credentials.observeSuccess();
  }

  if (noTui && !batch && recipe.modules?.setup === true) earlyTerminal = openReadlineTerminal(config.dataDir, shownPrompt);
  const extensionWork = newExtensionWork();
  const extensions = await loadExtensions(recipe, extensionWork);
  // Before any agent config is built: what this account does with thinking
  // whose earlier conversation changed decides whether agents leave it out.
  await probeAccountBinding(membrane, {
    provider,
    formatter: recipe.agent.formatter,
    assistant: agentName,
    models: [resolveModel(recipe), typeof recipe.modules?.subagents === 'object' ? recipe.modules.subagents.defaultModel : undefined],
    stateFile: join(config.dataDir, 'thinking-binding.json'),
    route: `${provider} ${process.env.ANTHROPIC_BASE_URL ?? ''}`.trim(),
  });
  const framework = await createFramework(membrane, storePath, recipe, agentName, settingsModule, callLedger, quotaMeter, credentials, !!codexGate, extensions);
  sessionManager.storeOpened(activeSession.id, framework.getStore());

  let lastOpened = activeSession.id;
  const app: AppContext = {
    framework,
    frameworkSessionId: activeSession.id,
    membrane,
    sessionManager,
    recipe,
    agentName,
    branchState: createBranchState(),
    userMessageCount: 0,
    codexAdapter,
    callLedger,
    quotaMeter,
    credentials,
    subscriptionUnmetered: !!codexGate,
    extensionWork,

    async switchSession(id: string) {
      const target = sessionManager.findSession(id);
      if (target?.id !== id) throw new Error(`Session "${id}" not found`);
      // Not the framework it leaves: what the next one holds reaches these steps, so it would keep that one alive.
      let installed = false;
      const earlier = lastOpened;
      const earlierName = sessionManager.findSession(earlier)?.name ?? '';
      const opening = (session: string, goingBack: boolean) => ({
        make: async (onCleanupStopFailed: () => void) => {
          const store = sessionManager.getStorePath(session);
          const reloaded = await loadExtensions(recipe, extensionWork);
          // createFramework begins a new store where none is, and a session that was open had one. Nothing is
          // awaited between this check and the store's opening.
          if (goingBack) {
            if (!existsSync(store)) {
              throw new Error(`its store directory, ${store}, is gone. Put it back before switching to that session ` +
                'or restarting the host, or the session begins empty');
            }
            const noStore = noStoreRefusal(store, { kind: 'start', session: { id: session, name: earlierName } });
            if (noStore !== null) throw new Error(noStore);
          }
          const made = await createFramework(membrane, store, recipe, this.agentName, settingsModule, callLedger, quotaMeter,
            credentials, !!codexGate, reloaded, onCleanupStopFailed);
          sessionManager.storeOpened(session, made.getStore());
          return made;
        },
        install: async (next: AgentFramework) => {
          this.framework = next;
          installed = true;
          this.frameworkSessionId = session;
          this.onFrameworkReplaced?.();
          try {
            await startFramework(next, null);
          } catch (error) {
            detachBeacon();
            throw error;
          }
          beaconSessionStarted();
          this.userMessageCount = 0;
          resetBranchState(this.branchState);
          setupSynesthete(this);
          setupMcplStderrLog(this, sessionManager.getStorePath(session));
          getWebUiModule(next)?.setApp(this);
          // Last, so the index never names a session that didn't open; going back finds it unchanged.
          if (!goingBack) {
            const unsaved = sessionManager.activateOpened(target);
            if (unsaved !== null) console.error(`[framework] ${sessionManager.unsavedWarning()} The reason: ${unsaved}.`);
          }
          lastOpened = session;
        },
      });
      return switchSessionSteps(this, {
        stopOld: async () => {
          // With no session open there is nothing to export, and the framework's store may be closed.
          if (!this.noSession) handleExport(this);
          // Between the two sessions the beacon follows neither; a switch that leaves none open leaves it saying so.
          detachBeacon();
          await stopForSessionSwitch(this.framework, id);
        },
        ...opening(id, false),
        stopServer: stopWebUiServer,
        // A batch ends at a failed switch, so it opens nothing again.
        back: batch || earlier === id ? undefined : {
          session: `session ${earlierName} [${earlier}]`,
          stopFailed: async () => {
            if (!installed) return;
            detachBeacon();
            await stopForSessionSwitch(this.framework, earlier);
          },
          ...opening(earlier, true),
        },
      }, (line) => console.error(`${line} (switching to session ${id})`));
    },
  };

  appRefForDebt = app;
  appForAlerts = app;

  if (adapter instanceof LoggingAnthropicAdapter) {
    adapter.onRefusal = createOffPathRefusalCallback(() => app.framework);
  }

  // The headless sink attaches inside runHeadless, after start() has
  // dropped the traces create() replays; hold them from here (see
  // AppContext.bootTraces), before startFramework calls start().
  if (headless) app.bootTraces = holdBootTraces(framework);
  await startFramework(framework, installHere, {
    dataDir: config.dataDir,
    activeStore: storePath,
    extensions,
    places: () => placesForTrial ?? (installHere === null ? null : trialPlaces(installHere.root)),
  });
  beaconSessionStarted();
  if (backupLayout) {
    try {
      recordLayout({
        data: config.dataDir, root: installHere?.root ?? null, recipe, agent: agentName, store: storePath, child,
        codexHome: config.codexHome,
        source: parseRecipeArg(process.argv).source ?? undefined,
        socket: headless ? (await import('./headless.js')).parseHeadlessArgs(process.argv.slice(2)).socketPath : undefined,
      });
    } catch (error) {
      const reason = error instanceof SafetyError ? error.message : 'layout read or write failed';
      if (!backupLayout.retry) console.warn(`Offline backup unavailable: ${reason}. See docs/OFFLINE.md.`);
    }
  }
  const moved = own.moveFile();
  if (moved !== null) console.log(moved);
  setupSynesthete(app);
  setupMcplStderrLog(app, storePath);
  hostUpdate.configure({
    here: installHere,
    running: hostVersionOf(HOST_PACKAGE_JSON),
    headless,
    host: {
      framework: () => app.framework,
      fleet: () => {
        const fleet = app.framework.getModule('fleet');
        return fleet instanceof FleetModule ? fleet : null;
      },
    },
  });
  if (!batch) hostUpdate.startChecks();
  const serve = (): void => { getWebUiModule(app.framework)?.setApp(app); };
  if (batch) serve();
  else hostUpdate.whenStopAttached(serve);
  for (const [kind, message, data] of queuedAlerts.splice(0)) {
    (framework as unknown as { notifyOpsAlert?: (k: string, a: string, m: string, d?: Record<string, unknown>) => void })
      .notifyOpsAlert?.(kind, agentName, message, data);
  }

  try {
    if (headless) {
      const { runHeadless, endHeadlessLog } = await import('./headless.js');
      beforeFatalExit = endHeadlessLog;
      await runHeadless(app, process.argv.slice(2));
    } else if (noTui) {
      await runPiped(app);
    } else {
      const { runTui } = await import('./tui.js');
      try {
        await runTui(app);
      } finally {
        await stopWebUiServer().catch((error: unknown) => {
          console.error(`[webui] the TUI has ended, and closing the Web UI's server failed: ${error instanceof Error ? error.message : String(error)}`);
        });
      }
    }
  } finally {
    credentials?.dispose();
    codexAdapter?.dispose();
  }
}

main().catch(async (err) => {
  earlyTerminal?.end();
  if (err instanceof StartRefusal) console.error(err.message);
  else console.error('Fatal error:', err);
  // Headless, headless.log may still hold lines written just before the
  // failure, such as the server's error; exiting at once would drop them.
  await beforeFatalExit?.();
  process.exit(1);
});
