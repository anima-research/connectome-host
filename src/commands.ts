/**
 * Commands:
 *   /undo          — Take the agent's last turn out of its window (the record keeps it)
 *   /redo          — Put the turn /undo took out back in the agent's window
 *   /nudge [agent] — Run inference on current context (no new events)
 *   /checkpoint N  — Save the record's position (its last row, an undone one included) as named checkpoint
 *   /restore N     — Roll the record back to a checkpoint on a new branch, or switch to its branch's head
 *   /branches      — List all Chronicle branches
 *   /checkout N    — Switch to named branch
 *   /branchto M    — Roll the record back to a message, on a new branch
 *   /history [n]   — Show the last n messages (20 by default, at most 500; /find for older)
 *   /lessons       — Show current lesson library
 *   /status        — Show agent/module status
 *   /clear         — Clear conversation display
 *   /mcp list|add|remove|env — Manage MCPL server config
 *   /tools [agent] — Each tool's effective class (MCPL RFC-008) and its source
 *   /budget [N]    — Show/set stream token budget (e.g. /budget 1m)
 *   /fast [on|off|status] — Toggle Codex subscription Fast mode
 *   /session       — Session management (list, new, switch, rename, delete)
 *   /recipe        — Show current recipe info
 *   /newtopic      — Reset head window (auto-summarize or with user context)
 *   /export        — Export lessons to ./output/ (JSON + markdown)
 *   /usage         — Show session token usage and costs
 *   /bug <text>    — Assemble a bug report to file on GitHub (nothing is sent)
 *   /update        — Update, Restart and Go back
 *   /release-provider-wait [agent] [model|*] — Lift a provider's stated retry-after wait (console and full Web UI only)
 *   /help          — List commands
 */

import { writeFileSync, mkdirSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { asOwnRow, OperatorActionError, type Agent, type AgentFramework, type OperatorRequester } from '@animalabs/agent-framework';
import type { JsStore } from '@animalabs/chronicle';
import { type ContextManager, type MessageMetadata } from '@animalabs/context-manager';
import type { Recipe } from './recipe.js';
import type { CredentialActionId, CredentialState } from './credential-state.js';
import { readMcplServersFile, saveMcplServers, DEFAULT_CONFIG_PATH, DEFAULT_AGENT_OVERLAY_PATH } from './mcpl-config.js';
import { buildBugReport, composedServerConfigs, gatherBugReportFacts, runtimeMode, type LiveSetup } from './bug-report.js';
import { parseCommand } from './command-name.js';
import type { Line } from './output-line.js';
import { fmtTokens } from './tui.js';
import { leavesOutChangedThinking } from './logging-adapter.js';
import { formatToolClassRows, readToolClasses } from './tool-lifecycle-config.js';
import { type FleetModule, formatChildRow } from './modules/fleet-module.js';
import { EXACT_VERSION } from './update/install.js';
import {
  HOST_STOPPING, refusedForAnotherSession, refusedWhileSwitchQuiesced, refusedWhileSwitching, sessionChangesRunning,
  trackOperatorWork,
} from './session-switch.js';
import { noStoreRefusal } from './session-manager.js';
import { hostUpdate, type UpdateAnswer } from './update/update.js';
import {
  COMMAND_WAYS, PAGE_WAYS, cliWays, goBackLines, goBackUnread, statusLines, type UpdateWays,
} from './web/update-text.js';
import { HISTORY_PAGE_MAX } from './web/protocol.js';
import { agentActivity, type AgentBudgetHold, type AgentRetrying } from './web/agent-activity.js';
import { CREDENTIAL_STRINGS, keepNamedStrings } from './modules/web-ui-observers.js';

interface AppContext {
  framework: AgentFramework;
  agentName?: string;
  /** The session the framework has open (a Web UI release names the one it
   *  was chosen in, and is refused in another). */
  frameworkSessionId?: string;
  sessionManager: import('./session-manager.js').SessionManager;
  recipe: Recipe;
  branchState: BranchState;
  codexAdapter?: {
    isFastMode(): boolean;
    setFastMode(enabled: boolean): void;
  };
  credentials?: {
    snapshot(): CredentialState;
    runAction(id: CredentialActionId, params?: { token?: string }): Promise<CredentialState>;
  } | null;
  stopping?: boolean;
  switching?: boolean;
  thinkingRefusalIn?(store: string | JsStore | null): string | null;
  switchSession(id: string): Promise<unknown>;
}

export type { Line };

export interface StatePoint {
  branchName: string;
  messageId?: string;
}

/**
 * /undo and /redo keep no stacks here: since agent-framework #291 they are
 * the framework's undo and redo on the agent's window, which keep their own.
 */
export interface BranchState {
  checkpoints: Map<string, StatePoint>;
}

export function createBranchState(): BranchState {
  return {
    checkpoints: new Map(),
  };
}

/** Called as the session or the branch is switched: the checkpoints go. */
export function resetBranchState(bs: BranchState): void {
  bs.checkpoints.clear();
}

export interface CommandResult {
  lines: Line[];
  quit?: boolean;
  switchToSessionId?: string;
  branchChanged?: boolean;
  asyncWork?: Promise<CommandResult>;
  refused?: boolean;
  switchToFleetPeek?: string;
  switchToFleetView?: boolean;
  /** The branch the answer says the `_config` mount wasn't written from:
   *  a move whose mount write failed (switchStore), a failed rollback that
   *  left the store on its new branch (rollbackFailed). A client that
   *  writes the mount after a move, the Web UI, says what that write did. */
  mountNotWrittenFrom?: string;
}

function getAgentCM(framework: AgentFramework, agentName?: string): ContextManager | null {
  if (agentName) {
    const agent = framework.getAgent(agentName);
    if (agent) return agent.getContextManager() ?? null;
  }
  const all = framework.getAllAgents();
  return all[0]?.getContextManager() ?? null;
}

/**
 * The agent a command acts for: the one the host resolved (app.agentName),
 * else the framework's primary, else the first registered.
 */
function commandAgent(app: AppContext): Agent | undefined {
  const framework = app.framework;
  const named = app.agentName ? framework.getAgent(app.agentName) : null;
  if (named) return named;
  const primary = typeof framework.getPrimaryAgentName === 'function' ? framework.getPrimaryAgentName() : null;
  return (primary ? framework.getAgent(primary) : null) ?? framework.getAllAgents()[0];
}

/** Who asked, in the framework's operator log, for a command given at the
 *  host's own console (the TUI, and the readline and piped modes). */
const HOST_COMMAND: OperatorRequester = { via: 'host-console' };

/** The requester as one string: agent-framework's nudgeAgent logs it as who
 *  queued the nudge, and releaseProviderWait as who released the wait. */
const nudgedBy = (requester: OperatorRequester): string =>
  requester.name ? `${requester.name} (${requester.via})` : requester.via;

/** A thrown error's message. */
const messageOf = (error: unknown): string => (error instanceof Error ? error.message : String(error));

/**
 * agent-framework writes a turn's reply onto whatever branch is current when
 * it lands, and a branch switch moves the branch of every agent sharing the
 * store, so the head moves only between turns: stop the generation, then
 * move the head.
 *
 * This checks the agent the command acts for, so the refusal comes at once
 * and offers to stop its turn, the one an operator can stop. The framework,
 * which each of these commands goes through, refuses a branch move or a
 * rollback while any agent sharing the store, the subconscious included, is
 * busy or has a turn alive, naming each, and writes the refusal to the
 * operator log; and an undo or a redo while the agent's own turn is alive,
 * not another agent's, since neither moves a branch.
 */
function inFlightGuard(app: AppContext, cmd: string): CommandResult | null {
  const agent = commandAgent(app);
  const status = (agent as { state?: { status?: string } } | undefined)?.state?.status;
  if (status === undefined || status === 'idle') return null;
  // /undo, /redo and /newtopic change the agent's window and move no branch.
  const why = WINDOW_COMMANDS.has(cmd)
    ? ["  The agent's window changes only between its turns.", '  Wait for the turn to end, or stop it, then retry.']
    : ['  Moving the head mid-generation would attach the streaming reply to the wrong', '  branch/request. Wait for the turn to end, or stop it, then retry.'];
  return {
    lines: [
      { text: `/${cmd} refused: a turn is in flight (${(agent as { name?: string }).name ?? 'agent'}: ${status}).`, style: 'system' },
      ...why.map((text) => ({ text, style: 'system' as const })),
    ],
  };
}

/** The commands inFlightGuard guards that act on the agent's window, not the store's branch. */
const WINDOW_COMMANDS = new Set(['undo', 'redo', 'newtopic']);

/**
 * The last line of a branch move or a rollback that didn't happen (#264):
 * this command moved nothing, and, when the store was busy, to try again
 * once what the framework's refusal names (an agent's turn, a fork being
 * created, a surgery or a switch) has finished. The framework's own words
 * say only "quiesce the host first".
 */
function movedNothing(err: unknown): Line {
  return {
    text: err instanceof OperatorActionError && err.code === 'agent-busy'
      ? '  This command moved nothing. Try again once what it names has finished.'
      : '  This command moved nothing.',
    style: 'system',
  };
}

/**
 * Move the store to an existing branch through the framework's switch
 * (/checkout, and /restore to a checkpoint's branch head; chronicle is
 * name-keyed, so it takes the name). The branch moves under every agent
 * sharing the store, so it is refused unless every one of them is idle;
 * each agent's context follows it (its strategy initialized again on the
 * branch, its window written down there if the branch predates it), and so
 * does the `_config` mount. The operator log records it as a checkout.
 *
 * What the framework answers decides what this says (#264). A refusal
 * (OperatorActionError) comes before anything moves, so it is never taken
 * for a move, whatever branch the store is on by then. Another rejection
 * with the store on the target is the one the framework documents after
 * the move, the `_config` mount failing: that is the move it was, so it is
 * answered as one, saying the gate's files may still be the previous
 * branch's and that `/checkout <branch>` runs the refresh again (a switch
 * to the branch the store is on re-initializes every agent's context and
 * re-materializes the mount).
 *
 * A branch where the recipe's agent.thinking would have every turn refused
 * (thinkingRefusalIn) is refused, unless the branch the store is on is one
 * too: nothing is lost by leaving that. A rollback's branch is known only
 * once made, so after one the settings module alerts instead.
 */
function switchStore(
  app: AppContext,
  target: string,
  note: string,
  words: { done: string; failed: string },
  requester: OperatorRequester,
): Promise<CommandResult> {
  const framework = app.framework;
  const from = framework.getStore().currentBranch().name;
  return Promise.resolve()
    .then(() => {
      const refusal = thinkingRefusalOn(app, target);
      if (refusal !== null) throw new Error(refusal);
      return framework.switchBranch(target, { requester, note });
    })
    .then(
      (): CommandResult => ({ lines: [{ text: words.done, style: 'system' }], branchChanged: true }),
      (err: unknown): CommandResult => {
        const message = messageOf(err);
        if (!(err instanceof OperatorActionError) && from !== target && framework.getStore().currentBranch().name === target) {
          return {
            lines: [
              { text: `${words.done} Refreshing the _config mount from it failed: ${message}`, style: 'system' },
              { text: `  The gate's files may still be the previous branch's. /checkout ${target} runs the refresh again.`, style: 'system' },
            ],
            branchChanged: true,
            mountNotWrittenFrom: target,
          };
        }
        return { lines: [{ text: `${words.failed}: ${message}`, style: 'system' }, movedNothing(err)] };
      },
    );
}

function thinkingRefusalOn(app: AppContext, target: string): string | null {
  const store = app.framework.getStore();
  if (!app.thinkingRefusalIn || app.thinkingRefusalIn(store) !== null) return null;
  const refusal = app.thinkingRefusalIn(store.view(target));
  return refusal && `branch ${target}'s saved reasoning_enabled setting is off, so every turn there would be refused, and so would the next ` +
    `start. ${refusal} After that and a restart, /checkout ${target} goes there.`;
}

/**
 * The answer to a rollback (/restore to a checkpoint's message, /branchto)
 * that the framework rejected. rollbackToMessage refuses an unknown agent
 * or message, an invalid branch name and a busy store before it makes the
 * branch, so then this command moved nothing and made no branch to remove.
 * Its 'failed' comes once the branch was made and the switch to it failed:
 * its words say where it put the store back, and it keeps the branch for
 * diagnosis. When putting the store back failed too, the store is still on
 * the new branch (`from` is the branch it was on before the rollback): the
 * answer then says the branch changed, so the TUI and the Web UI show the
 * branch the store is on, and that the gate's files may still be the
 * previous branch's, since agent-framework writes the `_config` mount only
 * for a rollback that landed (and the TUI's redraw after a move writes it
 * for none).
 */
function rollbackFailed(app: AppContext, from: string, failed: string, err: unknown): CommandResult {
  const lines: Line[] = [{ text: `${failed}: ${messageOf(err)}`, style: 'system' }];
  // A refusal comes before anything moves, whatever branch the store is on by then.
  const refused = err instanceof OperatorActionError && err.code !== 'failed';
  const on = app.framework.getStore().currentBranch().name;
  if (!refused && on !== from) {
    lines.push({ text: `  The _config mount wasn't written from ${on}: the gate's files may still be the previous branch's. /checkout ${on} writes them.`, style: 'system' });
    return { lines, branchChanged: true, mountNotWrittenFrom: on };
  }
  if (!(err instanceof OperatorActionError && err.code === 'failed')) lines.push(movedNothing(err));
  return { lines };
}

const CHANGES_THE_SESSION = new Set(['undo', 'redo', 'checkout', 'branchto', 'newtopic', 'nudge', 'puppet']);
const CHANGES_THE_SESSION_GIVEN_A_VALUE = new Set(['checkpoint', 'restore', 'budget']);
const SUBCOMMANDS_THAT_CHANGE_THE_SESSION = new Map([
  ['session', new Set(['rename', 'delete', 'rm', 'new', 'create', 'switch', 'sw'])],
  ['fleet', new Set(['stop', 'kill', 'restart'])],
]);

function sessionChangeNamed(cmd: string, args: string[]): string | null {
  if (CHANGES_THE_SESSION.has(cmd)) return `/${cmd}`;
  if (CHANGES_THE_SESSION_GIVEN_A_VALUE.has(cmd) && args.length > 0) return `/${cmd}`;
  if (SUBCOMMANDS_THAT_CHANGE_THE_SESSION.get(cmd)?.has(args[0] ?? '')) return `/${cmd} ${args[0]}`;
  return null;
}

function stillRunning(app: AppContext): CommandResult | null {
  const names = sessionChangesRunning(app);
  if (names.length === 0) return null;
  const one = names.length === 1;
  return {
    lines: [{
      text: `${names.join(', ')} ${one ? 'is' : 'are'} still running, so the switch isn't started; try again once ${one ? 'it has' : 'they have'} finished.`,
      style: 'system',
    }],
  };
}

/** How the command was given. `lineByLine`: by a mode that reads each line
 *  as its own input (the readline and piped modes), so an answer that
 *  gives a command back gives it on one line. `requester`: who gave it, as
 *  the framework's operator log records a branch move, a rollback, an undo,
 *  a redo or a nudge the command makes: the Web UI's user, a headless
 *  host's socket or a fleet parent; the host's console when not given. */
export interface CommandInput {
  lineByLine?: boolean;
  requester?: OperatorRequester;
  typed?: string;
  page?: boolean;
}

export function handleCommand(command: string, app: AppContext, input: CommandInput = {}): CommandResult {
  const cmd = parseCommand(command).name;
  const change = sessionChangeNamed(cmd, command.slice(1).trim().split(/\s+/).slice(1));
  const result = dispatchCommand(command, cmd, change, app, input);
  if (result.asyncWork) result.asyncWork = trackOperatorWork(app, change, result.asyncWork);
  return result;
}

function dispatchCommand(command: string, cmd: string, change: string | null, app: AppContext, input: CommandInput): CommandResult {
  const parts = command.slice(1).trim().split(/\s+/);
  const args = parts.slice(1);
  const refused = change ? refusedWhileSwitching(app, change) ?? refusedWhileSwitchQuiesced(app, change) : null;
  if (refused) return { lines: [{ text: refused, style: 'system' }] };
  const framework = app.framework;
  const requester = input.requester ?? HOST_COMMAND;

  switch (cmd) {
    case 'quit':
    case 'q': {
      const hasLessons = framework.getAllModules().some(m => m.name === 'lessons');
      if (!hasLessons) {
        return { lines: [{ text: 'Goodbye.', style: 'system' }], quit: true };
      }
      const exportResult = handleExport(app);
      return { lines: exportResult.lines, quit: true };
    }

    case 'help':
      if (app.recipe?.modules?.setup === true) {
        return {
          lines: [
            { text: '--- In setup ---', style: 'system' },
            { text: '  /quit                  Leave setup. Setup then says how to go on where it stopped.', style: 'system' },
            { text: '  /session new           Start a new conversation with setup\'s agent. What setup has done stays on disk.', style: 'system' },
            { text: '  /help                  This list', style: 'system' },
          ],
        };
      }
      return {
        lines: [
          { text: '--- Commands ---', style: 'system' },
          { text: '  /quit, /q              Exit the app', style: 'system' },
          { text: '  /status                Show agent status', style: 'system' },
          { text: '  /clear                 Clear this client\'s display (history/context are kept)', style: 'system' },
          { text: '  /lessons               Show lesson library', style: 'system' },
          { text: '  /export                Export lessons to ./output/ (JSON + markdown)', style: 'system' },
          { text: '  /undo                  Take the agent\'s last turn out of its window (the record keeps it)', style: 'system' },
          { text: '  /redo                  Put the turn /undo took out back in its window', style: 'system' },
          { text: '  /nudge [agent]         Run inference on current context (no new events)', style: 'system' },
          { text: '  /puppet <tool> [json]  Admin: execute a tool AS the agent, store the pair', style: 'system' },
          { text: '  /checkpoint [name]     Save the record\'s position (its last row, an undone one included; no name: list checkpoints)', style: 'system' },
          { text: '  /restore [name]        Roll back to a checkpoint on a new branch, or to its branch head (no name: list checkpoints)', style: 'system' },
          { text: '  /branches              List Chronicle branches and checkpoints', style: 'system' },
          { text: '  /checkout <name>       Switch to branch', style: 'system' },
          { text: '  /history [n]           Show the last n messages (20 by default, at most 500; /find for older)', style: 'system' },
          { text: '  /find <text>           Search messages for text', style: 'system' },
          { text: '  /branchto <msgId>      Roll back to a message, on a new branch', style: 'system' },
          { text: '  /mcp list              List MCPL servers', style: 'system' },
          { text: '  /mcp add <id> <cmd>    Add/overwrite server', style: 'system' },
          { text: '  /mcp remove <id>       Remove a server', style: 'system' },
          { text: '  /mcp env <id> K=V ...  Set env vars on server', style: 'system' },
          { text: '  /tools [agent]         Each tool\'s effective class and where it came from', style: 'system' },
          { text: '  /budget [tokens]       Show/set stream token budget', style: 'system' },
          { text: '  /fast [on|off|status]  Toggle Codex subscription Fast mode', style: 'system' },
          { text: '  /auth [status|refresh|login|recheck|token <tok>]  Subscription credential state + actions', style: 'system' },
          { text: '  /session               Show current session', style: 'system' },
          { text: '  /session list          List all sessions', style: 'system' },
          { text: '  /session new [name]    Create new session', style: 'system' },
          { text: '  /session switch <name or id> Switch to session', style: 'system' },
          { text: '  /session rename <name> Rename current session', style: 'system' },
          { text: '  /session delete <name or id> --confirm  Delete a session (irreversible)', style: 'system' },
          { text: '  /recipe                Show current recipe info', style: 'system' },
          { text: '  /newtopic [context]    Reset head window (auto-summarize if empty)', style: 'system' },
          { text: '  /usage                 Show session token usage and costs', style: 'system' },
          { text: '  /bug <text>            Assemble a bug report to file on GitHub: shown first, nothing sent', style: 'system' },
          { text: '  /fleet                 Show / peek / stop / restart cross-process children', style: 'system' },
          { text: '                         (subcommands: list | status [name] | view | peek <name> | stop <name> | restart <name>)', style: 'system' },
          { text: '  /release-provider-wait [agent] [model|*]  Admin: lift a provider\'s stated retry-after wait (this console or a full Web UI)', style: 'system' },
          { text: '  /update                Whether a newer release is out, and this install\'s update state', style: 'system' },
          { text: '                         (subcommands: check | install | restart [wait | now | resume | <version>] | back [(keep | restore) [<version>]])', style: 'system' },
        ],
      };

    case 'clear':
      return { lines: [{ text: '(display cleared on clients; history and context are kept)', style: 'system' }] };

    case 'status':
      return handleStatus(framework);

    case 'lessons':
      return handleLessons(framework);

    case 'export':
      return handleExport(app);

    case 'undo':
      return inFlightGuard(app, cmd) ?? handleUndo(app, requester);

    case 'nudge':
      return handleNudge(app, args[0], requester);

    case 'puppet':
      return handlePuppet(app, args);

    case 'redo':
      return inFlightGuard(app, cmd) ?? handleRedo(app, requester);

    // Name-taking commands take the rest of the line, so a name may contain
    // spaces (/checkpoint my test point).
    case 'checkpoint':
      return handleCheckpoint(app, args.join(' ') || undefined);

    case 'restore':
      return inFlightGuard(app, cmd) ?? handleRestore(app, args.join(' ') || undefined, requester);

    case 'branches':
      return handleBranches(app);

    case 'checkout':
      return inFlightGuard(app, cmd) ?? handleCheckout(app, args.join(' ') || undefined, requester);

    case 'history':
      return handleHistory(app, args[0]);

    case 'branchto':
      return inFlightGuard(app, cmd) ?? handleBranchTo(app, args[0], requester);

    case 'find':
      return handleFind(app, args.join(' '));

    case 'mcp':
      return handleMcp(args);

    case 'tools':
      return handleTools(framework, args.join(' ') || undefined);

    // The whole rest of the line: a count split on whitespace (200 000, 150 k)
    // would otherwise be read from its first word alone (#668).
    case 'budget':
      return handleBudget(framework, args.join(' ') || undefined);

    case 'fast':
      return handleFast(app, args[0]);

    case 'auth':
      return handleAuth(app, args, requester);

    case 'session':
      return handleSession(app, args);

    case 'recipe':
      return handleRecipe(app);

    case 'newtopic':
      return inFlightGuard(app, cmd) ?? handleNewTopic(app, parseCommand(command).rest, input);

    case 'bug':
      return handleBug(command, app);

    case 'usage':
      return handleUsage(app);

    case 'fleet':
      return handleFleet(app, args);

    case 'release-provider-wait':
      return handleReleaseProviderWait(app, args, requester);

    case 'update':
      return handleUpdate(args, input.page ? PAGE_WAYS : input.typed === undefined ? COMMAND_WAYS : cliWays(input.typed));

    default:
      return {
        lines: [{ text: `Unknown command: /${cmd}. Type /help.`, style: 'system' }],
      };
  }
}

/** The surfaces whose commands carry an operator's authority: the host's own
 *  console (the TUI, and the readline and piped modes) and a full-authority
 *  Web UI client (an observer's `webui-observer` can't send commands at
 *  all). Only a `via` the host sets for the surface itself, never from what
 *  a frame says, may go here. The headless socket's `headless` and `fleet`
 *  are not such: the socket picks between them from the frame's own `from`
 *  field (headless.ts), so any socket client can claim `fleet`. Both are
 *  refused, and neither may be added here. */
const OPERATOR_SURFACES: ReadonlySet<string> = new Set(['host-console', 'webui']);

/** What a release names: the agent (the host's resolved agent when
 *  omitted) and the model, exactly as recorded (every model's when omitted
 *  or `*`). The Web UI's Release button sends these as they are, so a model
 *  the typed command can't spell (one with a space in it) is still
 *  released. It also sends `sessionId`, the session its row was read in: a
 *  release chosen in one session is refused once another is open, never
 *  applied to the same-named agent there. */
export interface ProviderWaitReleaseRequest {
  agent?: string;
  model?: string;
  sessionId?: string;
}

/** agent-framework's own test for a release's model (isReleaseModel, which
 *  its package doesn't export): omitted, `*`, or a nonempty name with no
 *  control character. Anything else is refused, never widened to every
 *  model. */
const CONTROL_CHARACTER = /[\u0000-\u001f\u007f-\u009f\u2028\u2029]/;
const isReleaseModel = (model: unknown): model is string | undefined =>
  model === undefined || (typeof model === 'string' && model !== '' && !CONTROL_CHARACTER.test(model));

/** A model as the answer shows it: quoted when it has whitespace in it, so
 *  "alpha " and "alpha" read as the two models they are. */
const modelText = (model: string): string => (/^\S+$/.test(model) ? model : JSON.stringify(model));

/** The part of an agent's context strategy that agent-framework's release
 *  offers itself to: the compression lane's pause (context-manager 0.17+). */
interface CompressionLane {
  releaseCompressionPause?: (model?: string) => boolean;
}

/**
 * Listen for the lane's answer to the release agent-framework offers it, by
 * wrapping the strategy's releaseCompressionPause for the length of the
 * call. `heard()` is true once the lane said it released a wait, `threw()`
 * once its method threw (it may have lifted its pause first: the wrapper
 * notes the throw and passes it on, for agent-framework to log); `restore()`
 * puts the method back as it was. Null when there's no lane method to hear
 * (agent-framework then offers nothing either). `unheard` when the method
 * couldn't be read or wrapped (a read-only one, a getter that throws): the
 * release still goes ahead, and the answer says the lane's part is unknown.
 */
function listenToLane(app: AppContext, agentName: string):
  { heard(): boolean; threw(): boolean; restore(): void } | 'unheard' | null {
  try {
    const lane = app.framework.getAgent(agentName)?.getContextManager().getStrategy() as CompressionLane | undefined;
    const laneRelease = lane?.releaseCompressionPause;
    if (!lane || typeof laneRelease !== 'function') return null;
    const own = Object.prototype.hasOwnProperty.call(lane, 'releaseCompressionPause');
    let released = false;
    let threw = false;
    const wrapped = (m?: string): boolean => {
      let answer: boolean;
      try {
        answer = laneRelease.call(lane, m);
      } catch (err) {
        threw = true;
        throw err;
      }
      if (answer === true) released = true;
      return answer;
    };
    lane.releaseCompressionPause = wrapped;
    if (lane.releaseCompressionPause !== wrapped) return 'unheard';
    return {
      heard: () => released,
      threw: () => threw,
      restore: () => {
        try {
          if (own) lane.releaseCompressionPause = laneRelease;
          else delete lane.releaseCompressionPause;
        } catch {
          // The wrapper only passes the call on: left in place, it changes nothing.
        }
      },
    };
  } catch {
    return 'unheard';
  }
}

/**
 * Release a provider wait (a provider's stated retry-after, which
 * agent-framework keeps across restarts) as an operator override the
 * framework records. This is the host's operator surfaces' way in, for
 * the typed /release-provider-wait and the Web UI's Release button. Like
 * agent-framework's own `host.releaseProviderWait` (its API) and its
 * `release-provider-wait` host command (MCPL), it calls
 * `framework.releaseProviderWait`, so there is one release, not a second.
 * The host's own checks come first: only the host's console and a full Web
 * UI client may release, no release goes ahead while a session switch is
 * under way or the host is quiesced for a release switch, and a release
 * chosen in another session than the one open now is refused.
 *
 * The answer is what the release returns, each wait with how far its
 * release reaches. agent-framework also offers the release to the agent's
 * compression lane, but its receipt lists only the framework's waits. The
 * lane's pause is most often its cached copy of the framework's own wait
 * (context-manager's `statedBy: 'admission'`), so a lifted pause is never
 * counted as a wait of its own: beside the receipt it is a line saying the
 * pause was lifted too, and alone it keeps the answer from reading
 * "nothing was released". When the lane's answer can't be heard, or its
 * method threw, the release still goes ahead and the answer says the lane's
 * part is unknown.
 */
export function releaseProviderWaitFor(
  app: AppContext,
  request: ProviderWaitReleaseRequest,
  requester: OperatorRequester = HOST_COMMAND,
): CommandResult {
  const say = (text: string, refused = false): CommandResult =>
    ({ lines: [{ text, style: 'system' }], ...(refused ? { refused: true } : {}) });
  if (!OPERATOR_SURFACES.has(requester.via)) {
    return say(`/release-provider-wait is refused here (${requester.via}): only the host's console or a full ` +
      'Web UI client can lift a provider wait.', true);
  }
  // While a session switch is under way, no session is sure: a release then
  // could lift the old session's wait. While the host is quiesced for a
  // release switch, that switch's stop can cut the release off, as it can any
  // other change to the session. Either way every release is refused,
  // stamped or not.
  const what = '/release-provider-wait';
  const switching = refusedWhileSwitching(app, what) ?? refusedWhileSwitchQuiesced(app, what);
  if (switching) return say(switching, true);
  if (request.sessionId !== undefined) {
    const refusal = app.frameworkSessionId === undefined
      ? `${what} refused: it was chosen in session ${request.sessionId}, and this host can't say which session is open. Nothing changed.`
      : refusedForAnotherSession(app.frameworkSessionId, app.sessionManager, request.sessionId, what);
    if (refusal) return say(refusal, true);
  }
  const agentName = request.agent ?? commandAgent(app)?.name;
  if (typeof agentName !== 'string' || agentName === '') return say('No agent to release a provider wait for.', true);
  const { model } = request;
  if (!isReleaseModel(model)) {
    return say("/release-provider-wait: the model must be a model name, or '*' (or omitted) for every model.", true);
  }

  const lane = listenToLane(app, agentName);
  let released: ReturnType<AgentFramework['releaseProviderWait']>;
  try {
    released = app.framework.releaseProviderWait(agentName, model, nudgedBy(requester));
  } catch (err) {
    return say(`/release-provider-wait: ${messageOf(err)}`, true);
  } finally {
    if (lane !== null && lane !== 'unheard') lane.restore();
  }

  const scope = model === undefined || model === '*' ? '' : ` on ${modelText(model)}`;
  const heard = lane !== null && lane !== 'unheard' ? lane : null;
  const laneLifted = heard !== null && heard.heard() && !heard.threw();
  const unknownBecause = lane === 'unheard'
    ? "its release method couldn't be read or wrapped here"
    : heard?.threw() ? 'its release method threw' : null;
  const laneLines = [
    ...(laneLifted
      ? [{ text: `  compression lane${scope} — its pause was lifted${released.length > 0 ? ' too' : ''} (its own backoff may still pace it)`,
        style: 'system' as const }]
      : []),
    ...(unknownBecause !== null
      ? [{ text: `  compression lane${scope} — ${unknownBecause}, so whether it held a wait, and whether that wait was ` +
          'released, is unknown', style: 'system' as const }]
      : []),
  ];
  if (released.length === 0) {
    if (laneLines.length === 0) return say(`No provider wait held ${agentName}${scope}; nothing was released.`);
    return { lines: [{ text: `No recorded provider wait held ${agentName}${scope}.`, style: 'system' }, ...laneLines] };
  }
  return {
    lines: [
      { text: `Released ${released.length} provider wait(s) for ${agentName}:`, style: 'system' },
      ...released.map((r) => ({
        text: `  ${modelText(r.model)} — held ${r.until === null ? 'with no end stated' : `until ${r.until}`} (${r.release})`,
        style: 'system' as const,
      })),
      ...laneLines,
    ],
  };
}

/** /release-provider-wait [agent] [model|*]: the typed form of
 *  releaseProviderWaitFor. No model, or `*`, lifts every model's; a lone
 *  `*` is every model of the host's agent. A model
 *  with whitespace in it can't be typed: the Web UI's Release button
 *  sends it as it is. */
function handleReleaseProviderWait(app: AppContext, args: string[], requester: OperatorRequester): CommandResult {
  // A surface that may not release hears that, not how to spell the command.
  if (args.length > 2 && OPERATOR_SURFACES.has(requester.via)) {
    return { lines: [{ text: 'Usage: /release-provider-wait [agent] [model|*]', style: 'system' }], refused: true };
  }
  // A lone `*` is the model selector, every model of the host's agent, as
  // in the usage line; it is never read as an agent named `*`.
  const [agent, model] = args.length === 1 && args[0] === '*' ? [undefined, '*'] : args;
  return releaseProviderWaitFor(app, { agent, model }, requester);
}

/** /update: the state, and Update, Restart and Go back. Each answer's
 *  lines come back as the command's follow-up. Restart and Go back's two
 *  ways take the release they're for, as the Web UI sends them, so the
 *  host refuses rather than act on another one. */
function handleUpdate(args: string[], ways: UpdateWays): CommandResult {
  const say = (lines: string[]): CommandResult => ({ lines: lines.map((text) => ({ text, style: 'system' as const })) });
  const after = (first: string, work: Promise<UpdateAnswer>): CommandResult =>
    ({ ...say([first]), asyncWork: work.then((answer) => ({ ...say(answer.lines), ...(answer.done ? {} : { refused: true }) })) });
  const [sub, choice, release, extra] = args;
  const usage = { ...say(['Usage: /update [check | install | restart [wait | now | resume | <version>] | back [(keep | restore) [<version>]]]']), refused: true };
  if (extra !== undefined) return usage;
  const version = (word: string | undefined): word is string => word !== undefined && EXACT_VERSION.test(word);
  if (sub === undefined || (sub === 'check' && choice === undefined)) {
    return after('Reading the registry…',
      hostUpdate.readRegistry().then(() => {
        const status = hostUpdate.status();
        return { done: status.check?.ok !== false, lines: statusLines(status, ways) };
      }));
  }
  if (sub === 'install' && choice === undefined) return after('Reading the registry, then installing…', hostUpdate.install(ways));
  if (sub === 'restart' && release === undefined) {
    const quiescing = 'Asking the host to restart. If it goes ahead, new turns are held, and turns in progress get up ' +
      'to 2 min to end…';
    if (choice === undefined) return after(quiescing, hostUpdate.restartToInstalled(undefined, ways));
    if (choice === 'wait') return after('Waiting up to 10 min more for turns to end…', hostUpdate.waitLonger(ways));
    if (choice === 'now') return after('Stopping now…', hostUpdate.stopNow(ways));
    if (choice === 'resume') return after('Calling the restart off…', hostUpdate.resume(ways));
    if (version(choice)) return after(quiescing, hostUpdate.restartToInstalled(choice, ways));
  }
  if (sub === 'back') {
    if (choice === undefined) {
      const status = hostUpdate.status();
      return { ...say(goBackLines(status, ways)), ...(status.install && goBackUnread(status) === undefined ? {} : { refused: true }) };
    }
    if ((choice === 'keep' || choice === 'restore') && (release === undefined || version(release))) {
      return after('Asking the host to go back. If it goes ahead, new turns are held, and turns in progress get up to ' +
        '2 min to end…', hostUpdate.goBack(choice === 'keep', release, ways));
    }
  }
  return usage;
}

function credentialLines(state: CredentialState): Line[] {
  const lines: Line[] = [
    { text: `Credential (${state.provider}): ${state.kind}${state.kind === 'ok' || !state.message ? '' : ` — ${state.message}`}`, style: 'system' },
  ];
  if (state.expiresAt !== undefined) {
    lines.push({ text: `  expires ${new Date(state.expiresAt).toISOString()}${state.rotatable ? ' (host can refresh)' : ' (no refresh token — paste a new one when it expires)'}`, style: 'system' });
  } else {
    lines.push({ text: `  expiry unknown; ${state.rotatable ? 'host can refresh' : 'not host-rotatable'}`, style: 'system' });
  }
  if (state.unsaved !== undefined) {
    lines.push({ text: `  WARNING: ${state.unsaved}. /auth recheck writes it again.`, style: 'system' });
  }
  if (state.until !== undefined && state.kind === 'quota-spent') {
    lines.push({ text: `  resets ${new Date(state.until).toISOString()}`, style: 'system' });
  }
  if (state.login) {
    lines.push({ text: `  login: open ${state.login.verificationUrl} and enter code ${state.login.userCode}`, style: 'system' });
  }
  if (state.actions.length > 0) {
    lines.push({ text: `  actions: ${state.actions.map((a) => `/auth ${a.id === 'set-token' ? 'token <tok>' : a.id}`).join(', ')}`, style: 'system' });
  }
  if (state.lastAction) {
    const outcome = state.lastAction.message || state.lastAction.said;
    lines.push({ text: `  last action: ${state.lastAction.id} ${state.lastAction.ok ? 'ok' : 'FAILED'}${outcome ? ` — ${outcome}` : ''}`, style: 'system' });
  }
  return lines;
}

function handleAuth(app: AppContext, args: string[], requester: OperatorRequester): CommandResult {
  const monitor = app.credentials;
  if (!monitor) {
    return {
      lines: [{
        text: '/auth is available only on a subscription credential (ANTHROPIC_AUTH_TOKEN, ANTHROPIC_OAUTH_CREDENTIALS_FILE or provider "openai-codex").',
        style: 'system',
      }],
    };
  }
  const shown = (state: CredentialState): CredentialState => requester.via === 'fleet'
    ? keepNamedStrings(state, { ...CREDENTIAL_STRINGS, lastAction: { ...CREDENTIAL_STRINGS.lastAction, said: true }, unsaved: true }) as CredentialState
    : state;
  const sub = (args[0] ?? 'status').toLowerCase();
  if (sub === 'status') return { lines: credentialLines(shown(monitor.snapshot())) };
  const usage: CommandResult = { lines: [{ text: 'Usage: /auth [status|refresh|login|recheck|token <tok>]', style: 'system' }] };
  let id: CredentialActionId;
  let params: { token?: string } = {};
  switch (sub) {
    case 'refresh':
    case 'login':
    case 'recheck':
      id = sub;
      break;
    case 'token': {
      const token = args.slice(1).join(' ').trim();
      if (!token) return usage;
      id = 'set-token';
      params = { token };
      break;
    }
    default:
      return usage;
  }
  return {
    lines: [{ text: `/auth ${id}: running…`, style: 'system' }],
    asyncWork: monitor.runAction(id, params).then(shown).then((state) => ({
      lines: [
        { text: `/auth ${id}: ${state.lastAction?.ok ? 'done' : 'FAILED'} — ${state.lastAction ? state.lastAction.message || state.lastAction.said : 'no outcome recorded'}`, style: 'system' },
        ...credentialLines(state),
      ],
    })),
  };
}

function handleFast(app: AppContext, mode?: string): CommandResult {
  const adapter = app.codexAdapter;
  if (!adapter) {
    return {
      lines: [{
        text: '/fast is available only when agent.provider is "openai-codex".',
        style: 'system',
      }],
    };
  }

  const normalized = mode?.toLowerCase();
  if (normalized === undefined || normalized === 'status') {
    return {
      lines: [{
        text: `Codex Fast mode request is ${adapter.isFastMode() ? 'ON' : 'OFF'}.`,
        style: 'system',
      }],
    };
  }
  if (normalized !== 'on' && normalized !== 'off') {
    return { lines: [{ text: 'Usage: /fast [on|off|status]', style: 'system' }] };
  }

  const enabled = normalized === 'on';
  adapter.setFastMode(enabled);
  return {
    lines: [{
      text: enabled
        ? 'Codex Fast mode requested (higher subscription credit consumption when applied).'
        : 'Codex Fast mode request disabled.',
      style: 'system',
    }],
  };
}

function handleSession(app: AppContext, args: string[]): CommandResult {
  const sub = args[0];
  switch (sub) {
    case undefined:
      return handleSessionInfo(app);
    case 'list':
    case 'ls':
      return handleSessionList(app);
    case 'new':
    case 'create':
      return handleSessionNew(app, args.slice(1).join(' ') || undefined);
    case 'switch':
    case 'sw':
      return handleSessionSwitch(app, args.slice(1).join(' ') || undefined);
    case 'rename':
      return handleSessionRename(app, args.slice(1).join(' ') || undefined);
    case 'delete':
    case 'rm':
      return handleSessionDelete(app, args.slice(1));
    default:
      return { lines: [{ text: `Unknown /session subcommand: ${sub}. Try /session list.`, style: 'system' }] };
  }
}

function handleSessionInfo(app: AppContext): CommandResult {
  const session = app.sessionManager.getActiveSession();
  if (!session) {
    return { lines: [{ text: 'No active session.', style: 'system' }] };
  }

  const lines: Line[] = [
    { text: '--- Current Session ---', style: 'system' },
    { text: `  Name: ${session.name}${session.manuallyNamed ? '' : ' (auto)'}`, style: 'system' },
    { text: `  ID: ${session.id}`, style: 'system' },
    { text: `  Created: ${session.createdAt}`, style: 'system' },
    { text: `  Last accessed: ${session.lastAccessedAt}`, style: 'system' },
  ];

  if (session.messageCount !== undefined) {
    lines.push({ text: `  Messages: ${session.messageCount}`, style: 'system' });
  }

  return { lines };
}

function handleSessionList(app: AppContext): CommandResult {
  const sessions = app.sessionManager.listSessions();
  const active = app.sessionManager.getActiveSession();

  if (sessions.length === 0) {
    return { lines: [{ text: 'No sessions.', style: 'system' }] };
  }

  const lines: Line[] = [{ text: `--- Sessions (${sessions.length}) ---`, style: 'system' }];
  for (const s of sessions) {
    const marker = s.id === active?.id ? ' *' : '';
    const msgs = s.messageCount !== undefined ? ` (${s.messageCount} msgs)` : '';
    const naming = s.manuallyNamed ? '' : ' (auto)';
    lines.push({
      text: `  ${s.name}${naming} [${s.id}]${msgs}${marker}`,
      style: 'system',
    });
  }

  return { lines };
}

const hostStopping: CommandResult = {
  lines: [{ text: `${HOST_STOPPING[0]!.toUpperCase()}${HOST_STOPPING.slice(1)}.`, style: 'system' }],
};

/** The refusal of a session where every turn, and the next start, would be refused for the recipe's agent.thinking. */
function sessionThinkingRefusal(app: AppContext, store: string | null): CommandResult | null {
  let text: string;
  try {
    const refusal = app.thinkingRefusalIn?.(store) ?? null;
    if (refusal === null) return null;
    text = store === null
      ? `A new session starts with reasoning_enabled off, so this recipe can't open one: ${refusal}`
      : `${refusal} With this recipe the host opens only a session whose saved reasoning_enabled setting is on.`;
  } catch (error) {
    text = `Its store couldn't be read: ${error instanceof Error ? error.message : String(error)}`;
  }
  return { lines: [{ text: `Not switched, and the session that runs goes on. ${text}`, style: 'system' }], refused: true };
}

function handleSessionNew(app: AppContext, name?: string): CommandResult {
  if (app.stopping) return hostStopping;
  const running = stillRunning(app);
  if (running) return running;
  const refused = sessionThinkingRefusal(app, null);
  if (refused) return refused;
  const session = app.sessionManager.createSession(name);
  resetBranchState(app.branchState);

  return {
    lines: [{ text: `Switching to new session: ${session.name} [${session.id}]...`, style: 'system' }],
    switchToSessionId: session.id,
  };
}

function handleSessionSwitch(app: AppContext, nameOrId?: string): CommandResult {
  if (app.stopping) return hostStopping;
  if (!nameOrId) {
    return { lines: [{ text: 'Usage: /session switch <name or id>', style: 'system' }] };
  }

  const session = app.sessionManager.findSession(nameOrId);
  if (!session) {
    return { lines: [{ text: `Session "${nameOrId}" not found. Use /session list.`, style: 'system' }] };
  }

  const active = app.sessionManager.getActiveSession();
  if (active && session.id === active.id) {
    return { lines: [{ text: `Already on session "${session.name}".`, style: 'system' }] };
  }

  const running = stillRunning(app);
  if (running) return running;
  const noStore = noStoreRefusal(app.sessionManager.getStorePath(session.id), { kind: 'switch', session });
  if (noStore !== null) return { lines: [{ text: noStore, style: 'system' }], refused: true };
  const refused = sessionThinkingRefusal(app, app.sessionManager.getStorePath(session.id));
  if (refused) return refused;
  resetBranchState(app.branchState);

  return {
    lines: [{ text: `Switching to session: ${session.name} [${session.id}]...`, style: 'system' }],
    switchToSessionId: session.id,
  };
}

function handleSessionRename(app: AppContext, name?: string): CommandResult {
  if (!name) {
    return { lines: [{ text: 'Usage: /session rename <name>', style: 'system' }] };
  }

  const session = app.sessionManager.getActiveSession();
  if (!session) {
    return { lines: [{ text: 'No active session.', style: 'system' }] };
  }

  app.sessionManager.renameSession(session.id, name);
  return { lines: [{ text: `Session renamed to "${name}".`, style: 'system' }] };
}

function handleSessionDelete(app: AppContext, args: string[]): CommandResult {
  // Deletion is irreversible, so it takes an explicit second step: the bare
  // command shows exactly what matched (name + id + message count) and asks
  // for --confirm.
  const confirmed = args[args.length - 1] === '--confirm';
  const nameOrId = (confirmed ? args.slice(0, -1) : args).join(' ') || undefined;

  if (!nameOrId) {
    return { lines: [{ text: 'Usage: /session delete <name or id> [--confirm]', style: 'system' }] };
  }

  const session = app.sessionManager.findSession(nameOrId);
  if (!session) {
    return { lines: [{ text: `Session "${nameOrId}" not found.`, style: 'system' }] };
  }

  if (!confirmed) {
    const msgs = session.messageCount !== undefined ? `, ${session.messageCount} msgs` : '';
    return {
      lines: [
        { text: `Will delete session "${session.name}" [${session.id}]${msgs} — irreversible.`, style: 'system' },
        { text: `To proceed: /session delete ${session.id} --confirm`, style: 'system' },
      ],
    };
  }

  try {
    app.sessionManager.deleteSession(session.id);
    return { lines: [{ text: `Deleted session "${session.name}" [${session.id}].`, style: 'system' }] };
  } catch (err) {
    return { lines: [{ text: `Delete failed: ${err instanceof Error ? err.message : err}`, style: 'system' }] };
  }
}

function handleRecipe(app: AppContext): CommandResult {
  const r = app.recipe;
  const lines: Line[] = [
    { text: '--- Recipe ---', style: 'system' },
    { text: `  Name: ${r.name}`, style: 'system' },
  ];
  if (r.description) {
    lines.push({ text: `  Description: ${r.description}`, style: 'system' });
  }
  if (r.version) {
    lines.push({ text: `  Version: ${r.version}`, style: 'system' });
  }
  lines.push({ text: `  Agent: ${r.agent.name || 'agent'} (${r.agent.model || 'default'})`, style: 'system' });

  const mods = r.modules ?? {};
  const enabled = Object.entries(mods)
    .filter(([, v]) => v !== false)
    .map(([k]) => k);
  lines.push({ text: `  Modules: ${enabled.join(', ') || 'none'}`, style: 'system' });

  const mcpCount = r.mcpServers ? Object.keys(r.mcpServers).length : 0;
  lines.push({ text: `  MCP servers (recipe): ${mcpCount}`, style: 'system' });

  return { lines };
}

/**
 * `/bug <text>`: assemble a report for connectome-host's public issues, show
 * it, save it under DATA_DIR where it can, and give the link that opens
 * GitHub's new-issue form with it filled in, cut to fit the link where it's
 * long, saying what it leaves out. Nothing is sent: the reporter reads it in
 * the form and submits it themselves.
 */
function handleBug(command: string, app: AppContext): CommandResult {
  const text = parseCommand(command).rest.trim();
  if (text === '') {
    return {
      lines: [
        { text: 'Usage: /bug <what happened, in your own words>', style: 'system' },
        { text: '  Assembles a report for connectome-host\'s public issues: your words, the versions, the setup', style: 'system' },
        { text: '  as structure, and errors as kinds and code locations. It shows you the report and a link', style: 'system' },
        { text: '  that opens it on GitHub; nothing is sent until you submit it there.', style: 'system' },
      ],
    };
  }
  const dataDir = resolve(process.env.DATA_DIR || './data');
  const servers = composedServerConfigs(app.recipe.mcpServers, DEFAULT_CONFIG_PATH, DEFAULT_AGENT_OVERLAY_PATH);
  const framework = app.framework;
  const agent = (app.agentName ? framework.getAgent(app.agentName) : undefined) ?? framework.getAllAgents()[0];
  const facts = gatherBugReportFacts({
    mode: runtimeMode(),
    dataDir,
    recipe: app.recipe,
    liveServers: framework.listMcplServers(),
    serverConfig: servers.configFor,
    configNotes: servers.notes,
    live: {
      agent: agent as unknown as NonNullable<LiveSetup['agent']> | undefined,
      modules: framework.getAllModules().map((module) => module.name),
      wake: (app.recipe.modules as { wake?: unknown } | undefined)?.wake !== false,
      beacon: app.recipe.modules?.beacon !== undefined,
    },
  });
  const { full, url, cut } = buildBugReport(text, facts);
  const path = join(dataDir, `bug-report-${facts.now.toISOString().replace(/[:.]/g, '-')}.txt`);
  let saved: string | null = null;
  let saveError = '';
  try {
    mkdirSync(dataDir, { recursive: true });
    writeFileSync(path, `${full.title}\n\nWhat happened:\n${full.what}\n\nReport:\n${full.report}\n\nFile it here:\n${url}\n`);
    saved = path;
  } catch (err) {
    saveError = err instanceof Error ? err.message : String(err);
  }
  const lines: Line[] = [
    { text: '--- Bug report: nothing has been sent ---', style: 'system' },
    { text: `Title: ${full.title}`, style: 'system' },
    { text: 'What happened (your words):', style: 'system' },
    ...full.what.split('\n').map((line) => ({ text: `  ${line}`, style: 'system' as const })),
    { text: '', style: 'system' },
    ...full.report.split('\n').map((line) => ({ text: line, style: 'system' as const })),
    { text: '', style: 'system' },
  ];
  if (cut.length > 0) {
    lines.push({
      text: saved
        ? `To fit the link, it leaves out ${cut.join(' and ')}. The saved file holds the full report.`
        : `To fit the link, it leaves out ${cut.join(' and ')}. The file couldn't be saved, so copy the full report above into the issue.`,
      style: 'system',
    });
  }
  lines.push({
    text: saved ? `Saved to ${saved}` : `Couldn't save it to a file (${saveError}).${cut.length > 0 ? '' : ' The link below holds the whole report.'}`,
    style: 'system',
  });
  lines.push({ text: 'To file it, open this link, read the report there, and submit it on GitHub:', style: 'system' });
  lines.push({ text: url, style: 'system' });
  return { lines };
}

function handleUsage(app: AppContext): CommandResult {
  const snapshot = app.framework.getSessionUsage();
  const lines: Line[] = [];
  const fmt = fmtTokens;

  const fmtCost = (cost?: { total: number; currency: string }) => {
    if (!cost) return '';
    return `  $${cost.total.toFixed(4)}`;
  };

  const { totals } = snapshot;
  lines.push({ text: '--- Session Usage ---', style: 'system' });
  lines.push({
    text: `  Total: ${fmt(totals.inputTokens)} in  ${fmt(totals.outputTokens)} out  ${fmt(totals.cacheReadTokens)} cache read  ${fmt(totals.cacheCreationTokens)} cache write${fmtCost(totals.estimatedCost)}`,
    style: 'system',
  });
  lines.push({ text: `  Inferences: ${snapshot.inferenceCount}`, style: 'system' });

  if (snapshot.byAgent.length > 0) {
    lines.push({ text: '', style: 'system' });
    lines.push({ text: '--- Per Agent ---', style: 'system' });
    for (const agent of snapshot.byAgent) {
      const u = agent.usage;
      lines.push({
        text: `  ${agent.agentName}  ${fmt(u.inputTokens)} in  ${fmt(u.outputTokens)} out  ${fmt(u.cacheReadTokens)} cache read  ${fmt(u.cacheCreationTokens)} cache write${fmtCost(u.estimatedCost)}  (${agent.inferenceCount} inf)`,
        style: 'system',
      });
    }
  }

  return { lines };
}

type AgentHealth = { name: string; status?: string; turnAlive?: boolean; retrying?: AgentRetrying | null; budgetHold?: AgentBudgetHold | null };

function handleStatus(framework: AgentFramework): CommandResult {
  const agents = framework.getAllAgents();
  const lines: Line[] = [{ text: '--- Status ---', style: 'system' }];
  const snapshot = framework as unknown as { healthSnapshot?: () => { at?: string; agents?: AgentHealth[] } };
  const health = typeof snapshot.healthSnapshot === 'function' ? snapshot.healthSnapshot() : undefined;

  for (const agent of agents) {
    const entry = health?.agents?.find((a) => a.name === agent.name);
    const { word, detail } = agentActivity(entry ?? { status: agent.state.status }, health?.at);
    lines.push({ text: `  ${agent.name}: ${detail ? `${word} · ${detail}` : word} (${agent.model})`, style: 'system' });
  }

  const cm = getAgentCM(framework);
  if (cm) {
    const branch = cm.currentBranch();
    lines.push({ text: `  Branch: ${branch.name} (head: ${branch.head})`, style: 'system' });
  }

  lines.push({ text: `  Queue depth: ${framework.getQueueDepth()}`, style: 'system' });

  return { lines };
}

/** For an agent that leaves out thinking whose earlier conversation changed
 *  and whose window is set, agent-framework doesn't break the stream at
 *  maxStreamTokens mid-turn, only before a request the window can't hold
 *  (anima-research/context-manager#155). */
function windowInsteadOfBudget(agent: { model: string; physicalWindowTokens?: number }): number | undefined {
  return agent.physicalWindowTokens !== undefined && leavesOutChangedThinking(agent.model) ? agent.physicalWindowTokens : undefined;
}

/**
 * A token count as an operator types it: digits, an optional decimal part, an
 * optional leading `+`, and an optional `k` or `m` suffix (`200000`, `150k`,
 * `1.5m`, `.5k`, `5.k`, `200000.0`), that comes to a whole number above 0 and
 * at most Number.MAX_SAFE_INTEGER (the value is applied exactly, so a larger
 * one is refused). Exponents (`1e5`), signs other than `+`, separators
 * (`200,000`, `200 000`, `200_000`) and trailing words are refused, the whole
 * argument with them: `parseInt` read `1e5` as 1, `200,000` as 200 and
 * `150abc` as 150, and `/budget` set that for every agent, confirming it as
 * a success. `/history` reads the same grammar short of the suffix with a
 * check of its own, since past its cap every count means the cap and a count
 * over 2^53 is read as that rather than refused.
 */
export function parseTokenCount(arg: string): number | undefined {
  const match = /^\+?(\d*)(?:\.(\d*))?([km])?$/i.exec(arg.trim());
  if (!match) return undefined;
  const [, whole, rawFraction = '', suffix] = match;
  if (whole === '' && rawFraction === '') return undefined;
  // Trailing zeros are not precision: 1.5000k is 1500 as 1.5k is.
  const fraction = rawFraction.replace(/0+$/, '');
  // Scale by digits, not by float arithmetic: 1.001 * 1000 is 1000.9999999999999.
  const exponent = (suffix?.toLowerCase() === 'm' ? 6 : suffix ? 3 : 0) - fraction.length;
  if (exponent < 0) return undefined;
  const tokens = Number((whole || '0') + fraction) * 10 ** exponent;
  return Number.isSafeInteger(tokens) && tokens > 0 ? tokens : undefined;
}

/** A token count as fmtTokens rounds it, with the exact count beside it where
 *  rounding hid it: 1,001 reads as "1.0k (1,001)", 200,000 as "200.0k". A
 *  fractional budget a recipe wrote is shown whole, not to three decimals. */
export function exactTokens(n: number): string {
  const rounded = fmtTokens(n);
  // Under 1,000 fmtTokens prints the number itself, fraction and all.
  const exact = rounded === String(n) || parseTokenCount(rounded) === n;
  return exact ? rounded : `${rounded} (${n.toLocaleString('en-US', { maximumFractionDigits: 20 })})`;
}

function handleBudget(framework: AgentFramework, arg?: string): CommandResult {
  const agents = framework.getAllAgents();
  if (agents.length === 0) {
    return { lines: [{ text: 'No agents.', style: 'system' }] };
  }

  if (!arg) {
    const lines: Line[] = [{ text: '--- Stream Token Budgets ---', style: 'system' }];
    for (const agent of agents) {
      const budget = agent.maxStreamTokens;
      const last = agent.lastStreamInputTokens;
      const pct = budget > 0 ? ((last / budget) * 100).toFixed(0) : '—';
      const window = windowInsteadOfBudget(agent);
      lines.push({
        text: `  ${agent.name}: ${exactTokens(budget)} (last: ${fmtTokens(last)}, ${pct}%)` +
          (window !== undefined
            ? `; its stream doesn't break at this budget mid-turn: for its size, only before a request its ${fmtTokens(window)} window can't hold`
            : ''),
        style: 'system',
      });
    }
    return { lines };
  }

  const tokens = parseTokenCount(arg);
  if (tokens === undefined) {
    return { lines: [{ text: `Invalid token count: "${arg}". Examples: 150k, 1m, 200000`, style: 'system' }] };
  }

  for (const agent of agents) {
    agent.maxStreamTokens = tokens;
  }

  const windowed = agents.filter((agent) => windowInsteadOfBudget(agent) !== undefined).map((agent) => agent.name);
  return {
    lines: [
      // The exact count beside the rounded one where rounding hid it: 1,001 reads
      // as "1.0k", while "200.0k" is 200,000 and says so on its own.
      { text: `Stream budget set to ${exactTokens(tokens)} tokens for all agents.`, style: 'system' },
      ...(windowed.length > 0
        ? [{
          text: `It's kept, but doesn't break the stream mid-turn for ${windowed.join(', ')}, whose thinking binds and ` +
            "whose window is set: for their size, their streams break only before a request the window can't hold.",
          style: 'system' as const,
        }]
        : []),
    ],
  };
}

function handleLessons(framework: AgentFramework): CommandResult {
  const modules = framework.getAllModules();
  const lessonsModule = modules.find(m => m.name === 'lessons') as
    { getLessons(): Array<{ id: string; content: string; confidence: number; tags: string[]; deprecated: boolean }> } | undefined;

  if (!lessonsModule) {
    return { lines: [{ text: 'Lessons module not loaded.', style: 'system' }] };
  }

  const lessons = lessonsModule.getLessons();
  const active = lessons.filter(l => !l.deprecated);

  if (active.length === 0) {
    return { lines: [{ text: 'No lessons yet. The agent will create them during analysis.', style: 'system' }] };
  }

  const lines: Line[] = [{ text: `--- Lessons (${active.length}) ---`, style: 'system' }];
  for (const l of active.sort((a, b) => b.confidence - a.confidence)) {
    const conf = (l.confidence * 100).toFixed(0);
    lines.push({
      text: `  [${conf}%] ${l.id}: ${l.content.slice(0, 80)}${l.content.length > 80 ? '...' : ''} (${l.tags.join(', ')})`,
      style: 'system',
    });
  }

  return { lines };
}

/** Export lessons to ./output/ as JSON and markdown. Called by /export and on quit. */
export function handleExport(app: AppContext): CommandResult {
  const modules = app.framework.getAllModules();
  type Readable = { id: string; content: string; confidence: number; tags: string[]; evidence: string[]; created: number; updated: number; deprecated: boolean; deprecationReason?: string };
  const lessonsModule = modules.find(m => m.name === 'lessons') as
    { getLessonRecords(): Array<{ stored: unknown; lesson: Readable; needsFix?: string }> } | undefined;

  if (!lessonsModule) {
    return { lines: [{ text: 'Lessons module not loaded — nothing to export.', style: 'system' }] };
  }

  const records = lessonsModule.getLessonRecords();
  if (records.length === 0) {
    return { lines: [{ text: 'No lessons to export.', style: 'system' }] };
  }

  const storedLessons = records.map(r => r.stored);
  const active = records.filter(r => !r.lesson.deprecated);
  const outDir = resolve('./output');
  mkdirSync(outDir, { recursive: true });

  const exportData = {
    exportedAt: new Date().toISOString(),
    sessionName: app.sessionManager.getActiveSession()?.name ?? 'unknown',
    recipeName: app.recipe.name,
    lessonCount: storedLessons.length,
    activeCount: active.length,
    lessons: storedLessons,
  };
  const jsonPath = resolve(outDir, 'lessons-export.json');
  writeFileSync(jsonPath, JSON.stringify(exportData, null, 2));

  const tagMap = new Map<string, typeof active>();
  for (const r of active) {
    for (const tag of r.lesson.tags.length ? r.lesson.tags : ['untagged']) {
      if (!tagMap.has(tag)) tagMap.set(tag, []);
      tagMap.get(tag)!.push(r);
    }
  }

  let md = `# Lessons Export\n\n`;
  md += `**Exported:** ${new Date().toISOString()}  \n`;
  md += `**Recipe:** ${app.recipe.name}  \n`;
  md += `**Active lessons:** ${active.length} (${storedLessons.length - active.length} deprecated)  \n\n`;

  for (const [tag, tagLessons] of [...tagMap.entries()].sort((a, b) => a[0].localeCompare(b[0]))) {
    md += `## ${tag}\n\n`;
    for (const { lesson: l, needsFix } of tagLessons.sort((a, b) => b.lesson.confidence - a.lesson.confidence)) {
      const conf = (l.confidence * 100).toFixed(0);
      md += `- **[${conf}%]** ${l.content}`;
      if (l.evidence.length) md += `  \n  _Sources: ${l.evidence.join(', ')}_`;
      if (needsFix) md += `  \n  _${needsFix}_`;
      md += '\n';
    }
    md += '\n';
  }

  const mdPath = resolve(outDir, 'lessons-export.md');
  writeFileSync(mdPath, md);

  return {
    lines: [
      { text: `Exported ${active.length} lessons (${storedLessons.length - active.length} deprecated) to:`, style: 'system' },
      { text: `  ${jsonPath}`, style: 'system' },
      { text: `  ${mdPath}`, style: 'system' },
    ],
  };
}

/**
 * /puppet <toolName> [json-input]: execute one tool as the main agent, for
 * real, and store the tool_use and tool_result pair in its window, as a call
 * the model made. Refused unless the agent is idle and the tool is on its
 * surface. Doesn't wake the agent.
 */
function handlePuppet(app: AppContext, args: string[]): CommandResult {
  const toolName = args[0];
  if (!toolName) {
    return {
      lines: [
        { text: 'Usage: /puppet <toolName> [json-input]', style: 'system' },
        { text: '  Executes the tool AS the agent (for real) and stores the', style: 'system' },
        { text: '  tool_use + tool_result pair in its window. Requires idle.', style: 'system' },
      ],
    };
  }
  const rawInput = args.slice(1).join(' ').trim();
  let input: Record<string, unknown> = {};
  if (rawInput) {
    try {
      const parsed = JSON.parse(rawInput);
      if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
        return { lines: [{ text: 'puppet: input must be a JSON object', style: 'system' }] };
      }
      input = parsed;
    } catch (e) {
      return { lines: [{ text: `puppet: bad JSON input: ${e instanceof Error ? e.message : e}`, style: 'system' }] };
    }
  }
  const agentName = app.agentName ?? app.framework.getAllAgents()[0]?.name;
  if (!agentName) {
    return { lines: [{ text: 'puppet: no registered agent', style: 'system' }] };
  }
  const asyncWork = (async (): Promise<CommandResult> => {
    try {
      const { toolUseId, result } = await app.framework.puppetToolCall(agentName, toolName, input);
      const preview = result.isError
        ? `ERROR: ${result.error ?? 'unknown'}`
        : String(typeof result.data === 'string' ? result.data : JSON.stringify(result.data) ?? '').slice(0, 300);
      return {
        lines: [
          { text: `puppet ${agentName}: ${toolName} → ${result.isError ? 'error' : 'ok'} (${toolUseId})`, style: 'system' },
          { text: `  stored tool_use + tool_result in ${agentName}'s window (no wake).`, style: 'system' },
          { text: `  result: ${preview.replace(/\n/g, ' ')}`, style: 'system' },
        ],
      };
    } catch (e) {
      return { lines: [{ text: `puppet failed: ${e instanceof Error ? e.message : e}`, style: 'system' }] };
    }
  })();
  return {
    lines: [{ text: `puppet: executing ${toolName} as ${agentName}...`, style: 'system' }],
    asyncWork,
  };
}

/**
 * /nudge [agent]: queue an inference turn on the agent's current context
 * without adding any message or event. After an /undo, the agent takes
 * another turn at exactly what it then sees.
 */
function handleNudge(app: AppContext, agentName: string | undefined, requester: OperatorRequester): CommandResult {
  const r = app.framework.nudgeAgent(agentName, nudgedBy(requester));
  if (!r.ok) {
    return { lines: [{ text: `Nudge failed: ${r.error}`, style: 'system' }] };
  }
  const when = r.agentStatus === 'idle'
    ? 'running now'
    : `queued — runs when current turn settles (agent is ${r.agentStatus})`;
  return {
    lines: [{
      text: `Nudged ${r.agentName}: inference on current context, no new events (${when}).`,
      style: 'system',
    }],
  };
}

/**
 * /undo: the framework's undo on the agent's window (agent-framework #291,
 * decision 4). The agent's last turn leaves its window, its own rows as
 * undone and the others' to be shown again at its next turn, and nothing
 * else changes: the record keeps the turn, no branch moves, and the
 * workspace and `_config` mounts, MCPL checkpoints and the inference log
 * stay as they are. Another agent's turn, newer or not, is left alone.
 * /branchto reverts the record.
 */
function handleUndo(app: AppContext, requester: OperatorRequester): CommandResult {
  const agent = commandAgent(app);
  if (!agent) return { lines: [{ text: 'No agent.', style: 'system' }] };
  let undone: ReturnType<AgentFramework['undoLastTurn']>;
  try {
    undone = app.framework.undoLastTurn(agent.name, requester);
  } catch (err) {
    return { lines: [{ text: `Undo failed: ${messageOf(err)}`, style: 'system' }] };
  }
  if (!undone.undone) return { lines: [{ text: 'Nothing to undo.', style: 'system' }] };
  const rows = undone.window?.retracted ?? 0;
  return {
    lines: [
      { text: `Undone: ${agent.name}'s last turn left its window (${rows} row${rows === 1 ? '' : 's'} from its start: the turn's own, and any other, which its next turn shows again).`, style: 'system' },
      { text: `  The record keeps it, and no branch moved: /redo can put it back until ${agent.name}'s next turn, a branch move or a restart (agent-framework keeps the redo in memory only), and /branchto <msgId> reverts the record.`, style: 'system' },
    ],
  };
}

/** /redo: the framework's redo of the agent's last undo, on its window: the undone turn's rows enter it again. */
function handleRedo(app: AppContext, requester: OperatorRequester): CommandResult {
  const agent = commandAgent(app);
  if (!agent) return { lines: [{ text: 'No agent.', style: 'system' }] };
  let redone: ReturnType<AgentFramework['redo']>;
  try {
    redone = app.framework.redo(agent.name, requester);
  } catch (err) {
    return { lines: [{ text: `Redo failed: ${messageOf(err)}`, style: 'system' }] };
  }
  if (!redone.redone) return { lines: [{ text: 'Nothing to redo.', style: 'system' }] };
  const rows = redone.window?.represented ?? 0;
  return {
    lines: [{ text: `Redone: ${agent.name}'s undone turn is back in its window (${rows} row${rows === 1 ? '' : 's'}).`, style: 'system' }],
  };
}

function handleCheckpoint(app: AppContext, name?: string): CommandResult {
  if (!name) {
    const names = [...app.branchState.checkpoints.keys()];
    return {
      lines: [
        { text: 'Usage: /checkpoint <name>', style: 'system' },
        ...(names.length > 0
          ? [{ text: `Saved checkpoints: ${names.join(', ')}`, style: 'system' as const }]
          : []),
      ],
    };
  }

  const agent = commandAgent(app);
  const cm = agent?.getContextManager();
  if (!agent || !cm) return { lines: [{ text: 'No agent context manager.', style: 'system' }] };

  // The record's position: its last row, which an /undo leaves in the
  // record, out of the agent's window.
  const branch = cm.currentBranch();
  const { messages } = cm.queryMessages({});
  const messageId = messages.length > 0 ? messages[messages.length - 1]!.id : undefined;
  app.branchState.checkpoints.set(name, { branchName: branch.name, messageId });

  const lines: Line[] = [{ text: `Checkpoint "${name}" saved at branch ${branch.name} (head: ${branch.head}).`, style: 'system' }];
  if (messageId !== undefined && undoneRow(cm, messageId)) {
    const redo = redoKept(app.framework, agent.name) ? `${redoPutsBack(agent.name)}, and ` : '';
    lines.push({
      text: `  Its last row [${messageId}] is out of ${agent.name}'s window as undone: ${redo}a /restore to "${name}" puts it back once rows are stored after it.`,
      style: 'system',
    });
  }
  return { lines };
}

/** Whether the row is out of the agent's window as undone: an undo's, or a shed's. */
function undoneRow(cm: ContextManager, id: string): boolean {
  return typeof cm.windowStatusOf === 'function' && cm.windowStatusOf(id) === 'undone';
}

/** Whether the agent's /redo has an undo to put back now (a shed keeps none). */
function redoKept(framework: AgentFramework, agentName: string): boolean {
  return typeof framework.getUndoRedoState === 'function' && framework.getUndoRedoState(agentName).canRedo;
}

/** What a kept /redo puts back, for an undone row: the latest undo's rows,
 *  which hold the row only if that undo took it out, not a shed or an
 *  earlier undo. */
function redoPutsBack(agentName: string): string {
  return `/redo puts back what ${agentName}'s latest undo took out, this row if that undo took it`;
}

function handleRestore(app: AppContext, name: string | undefined, requester: OperatorRequester): CommandResult {
  if (!name) {
    const names = [...app.branchState.checkpoints.keys()];
    if (names.length === 0) {
      return { lines: [{ text: 'No checkpoints saved. Use /checkpoint <name> to create one.', style: 'system' }] };
    }
    return {
      lines: [
        { text: 'Available checkpoints:', style: 'system' },
        ...names.map(n => ({ text: `  ${n}`, style: 'system' as const })),
      ],
    };
  }

  const point = app.branchState.checkpoints.get(name);
  if (!point) {
    return { lines: [{ text: `Checkpoint "${name}" not found.`, style: 'system' }] };
  }

  const agent = commandAgent(app);
  const cm = agent?.getContextManager();
  if (!agent || !cm) return { lines: [{ text: 'No agent context manager.', style: 'system' }] };

  // Restore to the recorded *position*: the framework's rollback to the
  // checkpoint's message, on a new branch, which it moves the store to with
  // every agent sharing it idle (rollbackToMessage). Switching to the stored
  // branch name alone would land on its head, which by now may include
  // everything the user wanted to roll back. Checkpoints taken on an empty
  // branch fall back to the head. At the checkpoint's position, its last row
  // the record's, nothing moves, though an /undo has taken that row out of
  // the agent's window: the answer says so.
  if (point.messageId) {
    const { messages } = cm.queryMessages({});
    const atCheckpoint = messages.length > 0
      && messages[messages.length - 1]!.id === point.messageId;
    if (atCheckpoint) {
      const text = undoneRow(cm, point.messageId)
        ? `Already at checkpoint "${name}". Its last row is out of ${agent.name}'s window as undone${redoKept(app.framework, agent.name) ? `: ${redoPutsBack(agent.name)}` : ''}.`
        : `Already at checkpoint "${name}".`;
      return { lines: [{ text, style: 'system' }] };
    }
  }

  const toHead = (note: boolean): Promise<CommandResult> => switchStore(app, point.branchName, `/restore ${name}`, {
    done: `Restored to checkpoint "${name}" (branch: ${point.branchName}).`,
    failed: 'Restore failed',
  }, requester).then((result) => (result.branchChanged && note
    ? { ...result, lines: [...result.lines, { text: '  (note: exact checkpoint position unreachable from the current branch — restored to the branch head instead)', style: 'system' as const }] }
    : result));
  // The checkpoint moves to the branch the store is on once the rollback has
  // landed, or failed with the store left on its branch (rollbackFailed's
  // branchChanged), and only if it is still the one this restore read
  // (#264): saved again, or cleared by a session reset, while the rollback
  // waited, it is left as it is now.
  const moveCheckpoint = (branchName: string): void => {
    if (app.branchState.checkpoints.get(name) === point) {
      app.branchState.checkpoints.set(name, { branchName, messageId: point.messageId });
    }
  };
  const from = app.framework.getStore().currentBranch().name;
  const asyncWork = point.messageId
    ? app.framework.rollbackToMessage(agent.name, {
        messageId: point.messageId,
        requester,
        branchName: `restore-${name}-${Date.now()}`,
        note: `/restore ${name}`,
      }).then((rolled): CommandResult => {
        moveCheckpoint(rolled.targetBranch);
        return {
          lines: [
            { text: `Restored to checkpoint "${name}" (branch: ${rolled.targetBranch}).`, style: 'system' },
            ...rollbackKeptLines(rolled, agent.name),
          ],
          branchChanged: true,
        };
      }, (err: unknown) => {
        // The rollback finds the message on the current branch and refuses
        // with 'unknown-message' when it isn't there, as after a /branchto:
        // the restore then goes to the checkpoint's branch head.
        if ((err as { code?: unknown } | null)?.code === 'unknown-message') return toHead(true);
        const failed = rollbackFailed(app, from, 'Restore failed', err);
        if (failed.branchChanged) moveCheckpoint(app.framework.getStore().currentBranch().name);
        return failed;
      }).catch((err: unknown) => ({
        lines: [{ text: `Restore failed: ${messageOf(err)}`, style: 'system' as const }],
      }))
    : toHead(false);

  return {
    lines: [{ text: `Restoring to checkpoint "${name}"...`, style: 'system' }],
    asyncWork,
  };
}

function handleBranches(app: AppContext): CommandResult {
  const cm = commandAgent(app)?.getContextManager();
  if (!cm) return { lines: [{ text: 'No agent context manager.', style: 'system' }] };

  const branches = cm.listBranches();
  const current = cm.currentBranch();

  const lines: Line[] = [{ text: `--- Branches (${branches.length}) ---`, style: 'system' }];
  for (const b of branches) {
    const marker = b.id === current.id ? ' *' : '';
    lines.push({
      text: `  ${b.name} (head: ${b.head})${marker}`,
      style: 'system',
    });
  }

  const cps = [...app.branchState.checkpoints.entries()];
  if (cps.length > 0) {
    lines.push({ text: `--- Checkpoints (${cps.length}, this session) ---`, style: 'system' });
    for (const [name, point] of cps) {
      const at = point.messageId ? ` @ [${point.messageId}]` : '';
      lines.push({ text: `  ${name} → ${point.branchName}${at}`, style: 'system' });
    }
  }

  return { lines };
}

function handleCheckout(app: AppContext, name: string | undefined, requester: OperatorRequester): CommandResult {
  if (!name) {
    return { lines: [{ text: 'Usage: /checkout <branch-name>', style: 'system' }] };
  }

  const cm = commandAgent(app)?.getContextManager();
  if (!cm) return { lines: [{ text: 'No agent context manager.', style: 'system' }] };

  const branches = cm.listBranches();
  const target = branches.find(b => b.name === name || b.id === name);
  if (!target) {
    return { lines: [{ text: `Branch "${name}" not found. Use /branches to list.`, style: 'system' }] };
  }

  // The framework's switch, every agent's context and the `_config` mount
  // following it (switchStore).
  const asyncWork = switchStore(app, target.name, `/checkout ${name}`, {
    done: `Switched to branch ${target.name}.`,
    failed: 'Checkout failed',
  }, requester);

  return {
    lines: [{ text: `Switching → branch ${target.name}...`, style: 'system' }],
    asyncWork,
  };
}

/** /find, in the command agent's context, as /branchto looks its ids up. */
function handleFind(app: AppContext, needle: string): CommandResult {
  const cm = commandAgent(app)?.getContextManager();
  if (!cm) return { lines: [{ text: 'No agent context manager.', style: 'system' }] };
  if (!needle) return { lines: [{ text: 'Usage: /find <text>', style: 'system' }] };
  const { messages } = cm.queryMessages({});
  const lines: Line[] = [{ text: `--- Find "${needle}" in ${messages.length} msgs ---`, style: 'system' }];
  const needleLc = needle.toLowerCase();
  for (const msg of messages) {
    const full = msg.content
      .map((b) => b.type === 'text' ? b.text : JSON.stringify(b))
      .join(' ');
    const at = full.toLowerCase().indexOf(needleLc);
    if (at >= 0) {
      const snip = full.slice(Math.max(0, at - 30), at + needle.length + 45).replace(/\s+/g, ' ');
      lines.push({ text: `  [${msg.id}] ${msg.participant}: ...${snip}...`, style: 'system' });
    }
  }
  if (lines.length === 1) lines.push({ text: '  (no matches)', style: 'system' });
  return { lines };
}

/**
 * What a rollback kept of the rows after its target, on a presented window
 * (agent-framework #291, decided answer 5 and DQ-1): the lines an operator
 * reads after `/branchto` or `/restore`, none when it kept nothing. The cut
 * is at the write that presented the target, so
 * - rows stored before that write and shown after it (`returnedToArrivals`)
 *   stay in the record: they wait out of the agent's window until its next
 *   turn starts, which presents them after what the window holds then, or
 *   until a restart of the host before then, whose pass over every agent at
 *   rest presents them;
 * - rows that one write presented with the target
 *   (`keptInWindowAfterTarget`) stay in the window after it, since a branch
 *   cut can't separate them, until a suppression or a hide takes them out.
 */
function rollbackKeptLines(
  rolled: { tailMessageId: string; returnedToArrivals?: number; keptInWindowAfterTarget?: number },
  agentName: string,
): Line[] {
  const at = `[${rolled.tailMessageId}]`;
  const lines: Line[] = [];
  const returned = rolled.returnedToArrivals ?? 0;
  if (returned > 0) {
    lines.push({
      text: returned === 1
        ? `  1 row after ${at} stays in the record: stored before ${agentName} was shown ${at}, it is out of its window until its next turn starts, or the host restarts before then, and enters it then.`
        : `  ${returned} rows after ${at} stay in the record: stored before ${agentName} was shown ${at}, they are out of its window until its next turn starts, or the host restarts before then, and enter it then.`,
      style: 'system',
    });
  }
  const kept = rolled.keptInWindowAfterTarget ?? 0;
  if (kept > 0) {
    const remedy = "The Web UI's suppress, or a hide by Discord message id,";
    lines.push({
      text: kept === 1
        ? `  1 row after ${at} stays in ${agentName}'s window: one write showed it with ${at}, and a branch cut can't separate them. ${remedy} takes it out.`
        : `  ${kept} rows after ${at} stay in ${agentName}'s window: one write showed them with ${at}, and a branch cut can't separate them. ${remedy} takes them out.`,
      style: 'system',
    });
  }
  return lines;
}

/**
 * /branchto: the framework's rollback to a message (rollbackToMessage): a
 * new branch cut where the agent was shown the message, which on a
 * presented window is the write that presented it, and the store moved to
 * it with every agent sharing it idle; the old branch keeps everything.
 * Rows after the message that the cut keeps stay on the new branch: rows
 * that write showed with it, rows stored before it and shown after it,
 * and another resident's rows stored before it. The answer says which of
 * the agent's (rollbackKeptLines), and counts the rows the cut took. Logged
 * as an operator's rollback.
 */
function handleBranchTo(app: AppContext, messageId: string | undefined, requester: OperatorRequester): CommandResult {
  const agent = commandAgent(app);
  const cm = agent?.getContextManager();
  if (!agent || !cm) return { lines: [{ text: 'No agent context manager.', style: 'system' }] };
  if (!messageId) return { lines: [{ text: 'Usage: /branchto <messageId>', style: 'system' }] };
  const { messages } = cm.queryMessages({});
  const target = messages.find(m => String(m.id) === String(messageId));
  if (!target) return { lines: [{ text: `No message with id ${messageId} on current branch.`, style: 'system' }] };
  const newBranchName = `rollback-at-${messageId}-${Date.now()}`;
  const from = app.framework.getStore().currentBranch().name;
  const asyncWork = app.framework.rollbackToMessage(agent.name, {
    messageId: String(messageId),
    requester,
    branchName: newBranchName,
    note: `/branchto ${messageId}`,
  })
    .then((rolled) => {
      const kept = rollbackKeptLines(rolled, agent.name);
      // Everything after the target went when its tail is the new branch's
      // last row: on a presented window the cut keeps the rows stored before
      // the write that presented the target, a co-resident's among them,
      // which the command agent's counts (rollbackKeptLines) leave out. The
      // rollback has landed by now, so a read that fails leaves the counted
      // words, not a failure.
      let last: { id: unknown } | undefined;
      try {
        last = cm.queryMessages({}).messages.at(-1);
      } catch {
        last = undefined;
      }
      const everything = kept.length === 0 && last !== undefined && String(last.id) === String(rolled.tailMessageId);
      const after = everything
        ? `Everything after [${rolled.tailMessageId}] is dropped on this branch`
        : `${rolled.messagesRemoved} message${rolled.messagesRemoved === 1 ? '' : 's'} after [${rolled.tailMessageId}] ${rolled.messagesRemoved === 1 ? 'is' : 'are'} dropped on this branch`;
      return {
        lines: [
          { text: `Branched at [${rolled.tailMessageId}] -> "${rolled.targetBranch}" and switched. ${after}; old branch preserved.`, style: 'system' as const },
          ...kept,
        ],
        branchChanged: true,
      };
    }, (err: unknown) => rollbackFailed(app, from, 'branchto failed', err));
  return { lines: [{ text: `Branching at [${messageId}] -> "${newBranchName}"...`, style: 'system' }], asyncWork };
}

/** /history: the command agent's context, which /branchto looks its ids up in. */
function handleHistory(app: AppContext, countArg?: string): CommandResult {
  const cm = commandAgent(app)?.getContextManager();
  if (!cm) return { lines: [{ text: 'No agent context manager.', style: 'system' }] };

  // A count that isn't written as a whole number above 0 in decimal digits is
  // refused, naming it: "1e309" read as Infinity and slice(-Infinity) printed the whole store,
  // one line per message, in the command's result, and "abc", "0" or "-5"
  // fell back to 20 without a word. The grammar is digits with an optional
  // leading + and a decimal part of zeros ("20", "+20", "20.0"), which main
  // read too; exponents, other signs, 0x, separators and words are refused.
  // #669's parseTokenCount reads the same grammar (plus a k/m suffix) below
  // 2^53 and refuses larger counts, where this reads them as the cap (past
  // the cap every count means the cap), so the two keep separate checks.
  let count = 20;
  if (countArg !== undefined) {
    const match = /^\+?(\d*)(?:\.(\d*))?$/.exec(countArg);
    const whole = match?.[1] ?? '';
    const fraction = (match?.[2] ?? '').replace(/0+$/, '');
    if (!match || whole === '' || fraction !== '' || !/[1-9]/.test(whole)) {
      return { lines: [{ text: `Invalid message count: "${countArg}". Examples: 20, 200`, style: 'system' }] };
    }
    // Past the cap every count means the cap, so a long digit string needs no exactness.
    count = Math.min(Number(whole), HISTORY_PAGE_MAX);
  }

  const { messages } = cm.queryMessages({});
  const lines: Line[] = [{ text: `--- History (${messages.length} messages) ---`, style: 'system' }];

  const recent = messages.slice(-count);
  for (const msg of recent) {
    const text = msg.content
      .filter((b): b is { type: 'text'; text: string } => b.type === 'text')
      .map(b => b.text)
      .join(' ')
      .slice(0, 60);
    const suffix = text.length >= 60 ? '...' : '';
    lines.push({
      text: `  [${msg.id}] ${msg.participant}: ${text}${suffix}`,
      style: 'system',
    });
  }

  // The result is capped where the Web UI's history paging is: /history 5000
  // on a 4,590-message store printed 4,590 lines, 151 KB (#666). The line
  // about the cap comes last, after the rows, and only where the cap held
  // rows back: through fleet--command the output is one event a line in a
  // 500-entry buffer, so a line put first is evicted.
  if (count === HISTORY_PAGE_MAX && messages.length > HISTORY_PAGE_MAX) {
    lines.push({ text: `Showing the last ${HISTORY_PAGE_MAX} of ${messages.length}; /find <text> searches them all.`, style: 'system' });
  }
  return { lines };
}

/**
 * /newtopic stores a [Topic Transition] row and starts the agent's head
 * window there (#291, J-H3), only while the agent is idle with no turn alive
 * (idleWithNoTurn): stored inside a turn, the row would enter the agent's
 * window between rounds its requests were sent without, past the framework's
 * turn gate. inFlightGuard reads the agent's status alone, and an idle
 * agent's turn is still alive while a continuation or a retry of it is on
 * its way, so this refuses then. The row is the agent's own (asOwnRow):
 * stamped for it alone, so no other resident sharing the slot is shown it,
 * and presented as context-manager stores it, so the head window starts at
 * a row the agent's window holds.
 *
 * Given its text, the row is stored before anything awaits. A bare
 * /newtopic writes the strategy's summary of the head window first
 * (bareTransition).
 */
function handleNewTopic(app: AppContext, text: string, input: CommandInput): CommandResult {
  const agent = commandAgent(app);
  const cm = agent?.getContextManager();
  if (!agent || !cm) return { lines: [{ text: 'No context manager.', style: 'system' }] };
  if (!idleWithNoTurn(app.framework, agent.name)) {
    return {
      lines: [
        { text: `/newtopic refused: a turn of ${agent.name}'s is alive (a continuation or a retry of it on its way).`, style: 'system' },
        { text: '  Nothing was stored. Run /newtopic again once the turn has ended.', style: 'system' },
      ],
    };
  }

  // The text as given, but for the white space at its two ends, its line
  // breaks included, as the TUI and the Web UI send a multi-line one: the
  // summary a bare /newtopic gives back there is to be passed as it.
  const userContext = text.trim() || undefined;
  const metadata = asOwnRow(undefined, agent.name);
  const reset = userContext !== undefined
    ? storeTransition(cm, userContext, metadata)
    : bareTransition(app, agent.name, cm, metadata, input);
  const asyncWork = reset.then(summary => ({
    lines: [
      { text: 'Topic reset. Transition summary:', style: 'system' as const },
      { text: summary.slice(0, 300) + (summary.length > 300 ? '...' : ''), style: 'system' as const },
    ],
  })).catch(err => {
    const said = err instanceof Error ? err.message : String(err);
    // A bare /newtopic's refusal for the stop (bareTransition) names it
    // already.
    const text = !app.stopping ? `Topic reset failed: ${said}`
      : said.startsWith('the host is stopping') ? `Topic reset stopped: ${said}`
      : `Topic reset stopped: the host is stopping. What the reset said: ${said}`;
    return { lines: [{ text, style: 'system' as const }] };
  });

  return {
    lines: [{ text: userContext
      ? 'Resetting topic with provided context...'
      : 'Generating transition summary...', style: 'system' }],
    asyncWork,
  };
}

/** Whether the agent is idle with no turn alive: no turn token, and no
 *  continuation or retry of its turn on its way (getHostModeStatus's
 *  activeTurnAgents, which the framework's own refusals read). */
function idleWithNoTurn(framework: AgentFramework, agentName: string): boolean {
  const agent = framework.getAgent(agentName) as { state?: { status?: string } } | null | undefined;
  if (agent?.state?.status !== undefined && agent.state.status !== 'idle') return false;
  const status = typeof framework.getHostModeStatus === 'function' ? framework.getHostModeStatus() : undefined;
  return !status?.activeTurnAgents.includes(agentName);
}

/** Store `transition` as the agent's [Topic Transition] row and start its
 *  head window there. Given its text, resetHeadWindow stores and presents
 *  the row before it first awaits, so a caller that has just found the
 *  agent idle with no turn alive stores it so. */
function storeTransition(cm: ContextManager, transition: string, metadata: MessageMetadata): Promise<string> {
  return cm.resetHeadWindow(transition, { metadata });
}

/**
 * A bare /newtopic's transition (#291, J-H3): the strategy's summary of the
 * head window, an LLM call during which a turn of the agent can start, or
 * start and end, another /newtopic can store its transition, the branch or
 * the strategy can change, or the session can end. When the branch moves or
 * the strategy changes (the manager is re-initialized) while the summary is
 * written, context-manager's generateTransitionSummary() refuses it, so
 * there is no summary: nothing is stored, and the answer says why. Once a
 * summary is written, it is stored if no turn of the agent is alive, no row
 * entered the agent's window or left it (windowMark: a whole turn, or
 * another /newtopic's transition, enters rows, and an undo or a shed takes
 * them out), the session wasn't switched, the
 * host isn't stopping and the agent is still registered with this context;
 * otherwise nothing is stored, and the answer gives the summary back as a
 * /newtopic <text> to store it with, as written, or on one line where each
 * line is read as its own input (oneLine). The check of the branch and the
 * strategy here is a backstop for a move after context-manager's own check,
 * and gives the summary back too.
 *
 * The summary is the one resetHeadWindow writes for itself: context-manager's
 * generateTransitionSummary() (0.25.0), which writes it from the manager's own
 * strategy context and stores nothing.
 */
async function bareTransition(app: AppContext, agentName: string, cm: ContextManager, metadata: MessageMetadata, input: CommandInput): Promise<string> {
  const framework = app.framework;
  const strategy = cm.getStrategy();
  const branch = cm.currentBranch().id;
  const window = windowMark(cm);
  let summary: string;
  try {
    summary = await cm.generateTransitionSummary();
  } catch (err) {
    if (input.requester?.via === 'fleet') {
      process.stderr.write(`[${new Date().toISOString()}] [host] /newtopic's transition summary couldn't be written: ${messageOf(err).replace(/\s*[\r\n]+\s*/g, ' ')}\n`);
      throw new Error("the transition summary couldn't be written; nothing was stored");
    }
    throw new Error(`the transition summary couldn't be written (${messageOf(err)}); nothing was stored`);
  }
  // No await from these checks to the store: no turn starts, and nothing
  // moves, between them.
  const moved = app.stopping ? 'the host is stopping'
    : app.switching || app.framework !== framework ? 'the session was switched'
    : framework.getAgent(agentName)?.getContextManager() !== cm ? `${agentName} is no longer registered with this context`
    : cm.getStrategy() !== strategy || cm.currentBranch().id !== branch ? 'the branch or the strategy changed'
    : !idleWithNoTurn(framework, agentName) ? `a turn of ${agentName}'s started`
    : windowMoved(cm, window, agentName);
  if (moved !== undefined) {
    // A summary given back as the host stops is printed where the operator
    // can store it once the host is started again.
    const when = app.stopping ? ' after the restart' : '';
    throw new Error(
      `${moved} while the transition summary was written; nothing was stored. ` +
        (input.lineByLine
          ? `To store it${when}, run this one-line command:\n/newtopic ${oneLine(summary)}`
          : `To store it${when}, run /newtopic with it as the text:\n${summary}`),
    );
  }
  return storeTransition(cm, summary, metadata);
}

/** The summary on one line, its line breaks folded to spaces, for the
 *  readline and piped modes: they dispatch each line they read as its own
 *  input, so a `/newtopic` given back with its line breaks would store its
 *  first line alone there, and send the rest as messages or commands. */
function oneLine(summary: string): string {
  return summary.split(/\r\n|\r|\n/).map((line) => line.trim()).filter(Boolean).join(' ');
}

/** Where the agent's window stands (`at`): how many items its index has
 *  written (indexLength), which a row entering the window moves, and a row
 *  leaving it too (an undo's or a shed's tombstone is an item), and in
 *  legacy mode, where the window is the record, how many rows the record
 *  holds; with the rows the window holds (`ids`, getPresentedMessages),
 *  which tell rows that left it from rows that entered it. */
function windowMark(cm: ContextManager): { at: string; ids: Set<string> } {
  return {
    at: cm.windowMode() === 'legacy' ? `legacy ${cm.getMessageCount()}` : `presented ${cm.indexLength()}`,
    ids: new Set(cm.getPresentedMessages().map((m) => String(m.id))),
  };
}

/** What moved the agent's window since `before` (windowMark), if anything:
 *  rows that entered it, rows that left it, both, or, when it holds what it
 *  held, rows that entered it and left it (a turn and its undo) or left it
 *  and entered it again (an undo and its redo), which its two ends don't
 *  tell apart. */
function windowMoved(cm: ContextManager, before: { at: string; ids: Set<string> }, agentName: string): string | undefined {
  const now = windowMark(cm);
  if (now.at === before.at) return undefined;
  const entered = [...now.ids].some((id) => !before.ids.has(id));
  const left = [...before.ids].some((id) => !now.ids.has(id));
  const window = `${agentName}'s window`;
  return entered && left ? `rows entered ${window} and rows left it`
    : entered ? `rows entered ${window}`
    : left ? `rows left ${window}`
    : `rows entered ${window} and left it, or left it and entered it again`;
}

/**
 * Every tool with its effective class and the source that decided it.
 * Without an agent: every tool the framework offers to anyone; with one:
 * exactly that agent's surface.
 */
function handleTools(framework: AgentFramework, agentName?: string): CommandResult {
  let rows: ReturnType<typeof readToolClasses>;
  try {
    rows = readToolClasses(framework, agentName);
  } catch (err) {
    return { lines: [{ text: err instanceof Error ? err.message : String(err), style: 'system' }] };
  }
  if (rows === null) {
    return { lines: [{ text: 'This agent-framework build does not report tool classes.', style: 'system' }] };
  }
  const scope = agentName === undefined ? 'all agents' : agentName;
  if (rows.length === 0) {
    return { lines: [{ text: `No tools offered (${scope}).`, style: 'system' }] };
  }
  const [summary, ...table] = formatToolClassRows(rows);
  const lines: Line[] = [
    { text: `--- Tool classes: ${rows.length} tool${rows.length === 1 ? '' : 's'} (${scope}) ---`, style: 'system' },
    { text: `  ${summary}`, style: 'system' },
    ...table.map((text): Line => ({ text: `  ${text}`, style: 'system' })),
  ];
  if (rows.some((r) => r.source === 'none')) {
    lines.push({
      text: '  Unclassed tools get the most restrictive handling (observers never see their arguments); ' +
        'class them with the recipe\'s toolClassOverrides.',
      style: 'system',
    });
  }
  return { lines };
}

function handleMcp(args: string[]): CommandResult {
  const sub = args[0];
  switch (sub) {
    case 'list':
    case undefined:
      return handleMcpList();
    case 'add':
      return handleMcpAdd(args.slice(1));
    case 'remove':
      return handleMcpRemove(args[1]);
    case 'env':
      return handleMcpEnv(args[1], args.slice(2));
    default:
      return { lines: [{ text: `Unknown /mcp subcommand: ${sub}. Try /mcp list.`, style: 'system' }] };
  }
}

function handleMcpList(): CommandResult {
  const servers = readMcplServersFile(DEFAULT_CONFIG_PATH);
  const entries = Object.entries(servers);

  if (entries.length === 0) {
    return { lines: [{ text: 'No MCPL servers configured. Use /mcp add <id> <command> [args...].', style: 'system' }] };
  }

  const lines: Line[] = [{ text: `--- MCPL Servers (${entries.length}) ---`, style: 'system' }];
  for (const [id, entry] of entries) {
    const cmdLine = [entry.command, ...(entry.args ?? [])].join(' ');
    lines.push({ text: `  ${id}: ${cmdLine}`, style: 'system' });
    if (entry.env && Object.keys(entry.env).length > 0) {
      const envStr = Object.entries(entry.env).map(([k, v]) => `${k}=${v}`).join(' ');
      lines.push({ text: `    env: ${envStr}`, style: 'system' });
    }
    if (entry.toolPrefix) {
      lines.push({ text: `    toolPrefix: ${entry.toolPrefix}`, style: 'system' });
    }
  }
  return { lines };
}

function handleMcpAdd(args: string[]): CommandResult {
  if (args.length < 2) {
    return { lines: [{ text: 'Usage: /mcp add <id> <command> [args...]', style: 'system' }] };
  }

  const [id, command, ...cmdArgs] = args;
  const servers = readMcplServersFile(DEFAULT_CONFIG_PATH);
  const prev = servers[id!];
  // Over an existing id, /mcp add replaces the command line (command and
  // args, which travel as one unit) and keeps its env and other settings: env
  // is edited with /mcp env and the panel editor.
  servers[id!] = {
    ...prev,
    command: command!,
    ...(cmdArgs.length > 0 ? { args: cmdArgs } : {}),
  };
  if (cmdArgs.length === 0) delete servers[id!]!.args;
  saveMcplServers(DEFAULT_CONFIG_PATH, servers);

  const keptEnv = prev?.env ? Object.keys(prev.env) : [];
  return {
    lines: [
      { text: `${prev ? 'Updated' : 'Added'} server "${id}". Restart to apply.`, style: 'system' },
      ...(keptEnv.length > 0
        ? [{ text: `  (kept env: ${keptEnv.join(', ')})`, style: 'system' as const }]
        : []),
    ],
  };
}

function handleMcpRemove(id?: string): CommandResult {
  if (!id) {
    return { lines: [{ text: 'Usage: /mcp remove <id>', style: 'system' }] };
  }

  const servers = readMcplServersFile(DEFAULT_CONFIG_PATH);
  if (!(id in servers)) {
    return { lines: [{ text: `Server "${id}" not found.`, style: 'system' }] };
  }

  delete servers[id];
  saveMcplServers(DEFAULT_CONFIG_PATH, servers);
  return { lines: [{ text: `Removed server "${id}". Restart to apply.`, style: 'system' }] };
}

function handleMcpEnv(id: string | undefined, pairs: string[]): CommandResult {
  if (!id || pairs.length === 0) {
    return { lines: [{ text: 'Usage: /mcp env <id> KEY=VALUE [KEY=VALUE ...]', style: 'system' }] };
  }

  const servers = readMcplServersFile(DEFAULT_CONFIG_PATH);
  if (!(id in servers)) {
    return { lines: [{ text: `Server "${id}" not found.`, style: 'system' }] };
  }

  const entry = servers[id]!;
  if (!entry.env) entry.env = {};

  const set: string[] = [];
  for (const pair of pairs) {
    const eqIdx = pair.indexOf('=');
    if (eqIdx < 1) {
      return { lines: [{ text: `Invalid env pair: "${pair}". Expected KEY=VALUE.`, style: 'system' }] };
    }
    const key = pair.slice(0, eqIdx);
    const value = pair.slice(eqIdx + 1);
    entry.env[key] = value;
    set.push(key);
  }

  saveMcplServers(DEFAULT_CONFIG_PATH, servers);
  return { lines: [{ text: `Set ${set.join(', ')} on "${id}". Restart to apply.`, style: 'system' }] };
}

function getFleet(app: AppContext): FleetModule | null {
  const mod = app.framework.getAllModules().find((m) => m.name === 'fleet');
  return (mod as FleetModule | undefined) ?? null;
}

function handleFleet(app: AppContext, args: string[]): CommandResult {
  const fleet = getFleet(app);
  if (!fleet) {
    return {
      lines: [
        { text: 'Fleet module is not enabled in this recipe.', style: 'system' },
        { text: 'Add `"modules": { "fleet": true }` to your recipe JSON to enable.', style: 'system' },
      ],
    };
  }

  const sub = args[0];
  switch (sub) {
    case undefined:
    case 'list':
    case 'ls':
      return handleFleetList(fleet);
    case 'status':
      return handleFleetStatus(fleet, args[1]);
    case 'view':
      return { lines: [{ text: 'Opening fleet view. Press Tab to return.', style: 'system' }], switchToFleetView: true };
    case 'peek':
      if (!args[1]) return { lines: [{ text: 'Usage: /fleet peek <name>', style: 'system' }] };
      return handleFleetPeek(fleet, args[1]);
    case 'stop':
    case 'kill':
      if (!args[1]) return { lines: [{ text: 'Usage: /fleet stop <name>', style: 'system' }] };
      return handleFleetKill(fleet, args[1]);
    case 'restart':
      if (!args[1]) return { lines: [{ text: 'Usage: /fleet restart <name>', style: 'system' }] };
      return handleFleetRestart(fleet, args[1]);
    default:
      return {
        lines: [{ text: `Unknown /fleet subcommand: ${sub}. Try /fleet list.`, style: 'system' }],
      };
  }
}

function handleFleetList(fleet: FleetModule): CommandResult {
  const children = [...fleet.getChildren().values()];
  if (children.length === 0) {
    return { lines: [{ text: '(no children spawned)', style: 'system' }] };
  }
  const lines: Line[] = [{ text: '--- Fleet ---', style: 'system' }];
  for (const c of children) {
    lines.push({ text: `  ${formatChildRow(c)}`, style: 'system' });
  }
  return { lines };
}

function handleFleetStatus(fleet: FleetModule, name: string | undefined): CommandResult {
  if (!name) return handleFleetList(fleet);
  const c = fleet.getChildren().get(name);
  if (!c) return { lines: [{ text: `Unknown child: ${name}`, style: 'system' }] };
  const lines: Line[] = [
    { text: `--- ${c.name} ---`, style: 'system' },
    { text: `  recipe:     ${c.recipePath}`, style: 'system' },
    { text: `  dataDir:    ${c.dataDir}`, style: 'system' },
    { text: `  socket:     ${c.socketPath}`, style: 'system' },
    { text: `  pid:        ${c.pid ?? '-'}`, style: 'system' },
    { text: `  status:     ${c.status}`, style: 'system' },
    { text: `  startedAt:  ${new Date(c.startedAt).toISOString()}`, style: 'system' },
    { text: `  lastEvent:  ${c.lastEventAt ? new Date(c.lastEventAt).toISOString() : '-'}`, style: 'system' },
    { text: `  events:     ${c.events.length}`, style: 'system' },
    { text: `  subscribe:  ${c.subscription.join(', ') || '-'}`, style: 'system' },
  ];
  if (c.exitedAt) {
    lines.push({ text: `  exitedAt:   ${new Date(c.exitedAt).toISOString()}`, style: 'system' });
    lines.push({ text: `  exitCode:   ${c.exitCode ?? '-'} (${c.exitReason ?? '-'})`, style: 'system' });
  }
  return { lines };
}

function handleFleetPeek(fleet: FleetModule, name: string): CommandResult {
  const c = fleet.getChildren().get(name);
  if (!c) return { lines: [{ text: `Unknown child: ${name}`, style: 'system' }] };
  return {
    lines: [{ text: `Peeking ${name}. Press Esc to return.`, style: 'system' }],
    switchToFleetPeek: name,
  };
}

function handleFleetKill(fleet: FleetModule, name: string): CommandResult {
  const asyncWork = (async (): Promise<CommandResult> => {
    const res = await fleet.handleToolCall({ id: `slash-kill-${Date.now()}`, name: 'kill', input: { name } });
    if (!res.success) {
      return { lines: [{ text: `kill ${name} failed: ${res.error ?? 'unknown'}`, style: 'system' }] };
    }
    const data = res.data as { status?: string; exitCode?: number | null } | undefined;
    return {
      lines: [{ text: `kill ${name}: ${data?.status ?? 'done'} (exit ${data?.exitCode ?? '?'})`, style: 'system' }],
    };
  })();
  return {
    lines: [{ text: `Stopping ${name}...`, style: 'system' }],
    asyncWork,
  };
}

function handleFleetRestart(fleet: FleetModule, name: string): CommandResult {
  const asyncWork = (async (): Promise<CommandResult> => {
    const res = await fleet.handleToolCall({ id: `slash-restart-${Date.now()}`, name: 'restart', input: { name } });
    if (!res.success) {
      return { lines: [{ text: `restart ${name} failed: ${res.error ?? 'unknown'}`, style: 'system' }] };
    }
    return { lines: [{ text: `${name} restarted.`, style: 'system' }] };
  })();
  return {
    lines: [{ text: `Restarting ${name}...`, style: 'system' }],
    asyncWork,
  };
}
