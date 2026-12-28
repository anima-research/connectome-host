import { readFileSync } from 'node:fs';
import type {
  Module,
  ModuleContext,
  ProcessEvent,
  ProcessState,
  EventResponse,
  ToolDefinition,
  ToolCall,
  ToolResult,
} from '@animalabs/agent-framework';
import { formatZonedDateTime, resolveTimeZone } from '@animalabs/agent-framework';
import { unknownToolResult } from './unknown-tool.js';
import { hostNoteMetadata } from '../speaker.js';
import { EXACT_VERSION } from '../update/install.js';
import { hostUpdate, type HostUpdate, type UpdateAnswer } from '../update/update.js';
import {
  TOOL_CANCEL, UNASKED_CHILD_TURN, armedName, statusLines, toolWays,
} from '../web/update-text.js';
import {
  SELF_RESTART_EXIT_CODE,
  selfRestart as processSelfRestart,
  type SelfRestartRecord,
  type SelfRestartRequest,
  type SelfRestartState,
} from '../self-restart.js';

export const DEFAULT_SELF_RESTART_COOLDOWN_MINUTES = 10;

export interface LifecycleModuleConfig {
  dataDir: string;
  cooldownMinutes?: number;
  timeZone?: string;
  state?: SelfRestartState;
  now?: () => Date;
  /** A clock a wall-clock step can't move, in ms; performance.now() unless set. */
  monotonic?: () => number;
  hostVersion?: string;
  selfRestart?: boolean;
  selfUpdate?: boolean;
  update?: HostUpdate;
  headless: boolean;
  installCommand?: string;
}

function readHostVersion(): string | undefined {
  try {
    const pkg = JSON.parse(readFileSync(new URL('../../package.json', import.meta.url), 'utf-8')) as { version?: unknown };
    return typeof pkg.version === 'string' ? pkg.version : undefined;
  } catch {
    return undefined;
  }
}

const TOOL_DESCRIPTION =
  'Restart your own host process. Use it to pick up something that only takes effect at start: ' +
  'an edited recipe or config, rebuilt host code, or to recover from a state you cannot get out of otherwise. ' +
  'For one MCPL server, mcpl-admin--mcpl_restart (if you have it, in the built-in "settings" toolset, or in your ' +
  'tool list if that lacks toolsets--open or toolsets--act) is the lighter option and keeps you running. ' +
  'The restart does not interrupt you: it happens once this turn has ended and nothing is in flight ' +
  '(no turn, subagent run or background script still going). ' +
  'The host then exits with code 75 for whatever supervises it (launchd, systemd, a fleet parent) to start it again, ' +
  'usually within seconds; if nothing does, it stays down until someone starts it. Messages that arrive ' +
  'while it is down are handled by whatever catch-up each channel does on reconnect. ' +
  'Your memory and workspace persist. With prompt caching on, a restart that picks up changed tools or a changed ' +
  'system prompt writes your prompt cache afresh on your first turn after it. ' +
  "After the restart, one line in the host's main conversation says who asked, when, why, and when the host came back. " +
  '`cancel: true` disarms a pending restart, whoever asked for it. There is a cooldown between restarts.';

const UPDATE_ACTIONS = ['check', 'notes', 'install', 'restart', 'cancel'] as const;

const UPDATE_DESCRIPTION =
  'Update your own host to a newer connectome-host release. ' +
  '`action`:\n' +
  '- check: what is out and its cost, what you run, and where an install, an armed switch and the last switch stand.\n' +
  '- notes: the release notes up to the one installed; with `version`, one release\'s.\n' +
  '- install: installs the newest release beside yours, which runs on.\n' +
  '- restart: arms a restart onto the newest release installed. It begins at the host\'s first quiet moment and asks ' +
  'nobody: your turn ends as it would, as does every other agent\'s on this host, and so does each turn going on a fleet ' +
  `child when the switch asks it. ${UNASKED_CHILD_TURN}\n` +
  '- cancel: disarms an armed restart before it begins, whoever armed it.\n' +
  'With restart, `version` is the release that you looked at. If the restart would go to another release by then, ' +
  'nothing is armed. Restart needs a headless host started with `CONNECTOME_SUPERVISED=1`. Elsewhere it refuses ' +
  'and says why. After a restart nothing tells you it happened: check says what you run now. ';

const personWord = (headless: boolean, command: string | null): string =>
  'The person who runs your host can\'t call this tool' + (
    !headless ? ': their own command is `/update`, typed in the host\'s terminal.'
      : command === null ? ', and this host has no command of theirs to update it.'
        : `: their own command is \`${command} update\`, typed in a shell.`);

function updateTool(headless: boolean, command: string | null): ToolDefinition {
  return {
    name: 'update',
    description: UPDATE_DESCRIPTION + personWord(headless, command),
    inputSchema: {
      type: 'object',
      properties: {
        action: { type: 'string', enum: [...UPDATE_ACTIONS] },
        version: {
          type: 'string',
          description: 'With restart: the exact release you looked at, such as 0.15.0. With notes: the release ' +
            'whose notes you want.',
        },
      },
      required: ['action'],
    },
  };
}

const updateCancel = (by: string | null): string =>
  `${TOOL_CANCEL} disarms it, for an agent given that tool${by !== null ? `, such as ${by}, who armed it` : ''}`;

export class LifecycleModule implements Module {
  readonly name = 'lifecycle';

  private readonly dataDir: string;
  private readonly cooldownMs: number;
  private readonly timeZone: string;
  private readonly state: SelfRestartState;
  private readonly now: () => Date;
  private readonly monotonic: () => number;
  private readonly hostVersion: string | undefined;
  private readonly selfRestart: boolean;
  private readonly selfUpdate: boolean;
  private readonly update: HostUpdate;
  private readonly headless: boolean;
  private readonly command: string;
  private readonly ownInstall: boolean;

  constructor(config: LifecycleModuleConfig) {
    this.dataDir = config.dataDir;
    this.cooldownMs = (config.cooldownMinutes ?? DEFAULT_SELF_RESTART_COOLDOWN_MINUTES) * 60_000;
    this.timeZone = resolveTimeZone(config.timeZone);
    this.state = config.state ?? processSelfRestart;
    this.now = config.now ?? (() => new Date());
    this.monotonic = config.monotonic ?? (() => performance.now());
    // The process's start, read once: a session switch builds a new module on the same state.
    this.state.startedMono ??= this.monotonic();
    this.hostVersion = 'hostVersion' in config ? config.hostVersion : readHostVersion();
    this.selfRestart = config.selfRestart ?? true;
    this.selfUpdate = config.selfUpdate ?? false;
    this.update = config.update ?? hostUpdate;
    this.headless = config.headless;
    this.command = config.installCommand ?? 'connectome';
    this.ownInstall = config.installCommand !== undefined;
  }

  async start(ctx: ModuleContext): Promise<void> {
    const record = this.state.takeCompleted(this.dataDir, this.now());
    // agent-framework puts a module's write in the primary's window, which
    // ordinary residents share.
    if (record) ctx.addMessage('user', [{ type: 'text', text: this.backNote(record) }], hostNoteMetadata('restart'));
  }

  async stop(): Promise<void> {}

  async onProcess(_event: ProcessEvent, _state: ProcessState): Promise<EventResponse> {
    return {};
  }

  getTools(): ToolDefinition[] {
    return [
      ...(this.selfRestart ? [this.restartTool()] : []),
      ...(this.selfUpdate ? [updateTool(this.headless, this.ownInstall ? this.command : null)] : []),
    ];
  }

  private restartTool(): ToolDefinition {
    return {
      name: 'restart',
      description: TOOL_DESCRIPTION,
      inputSchema: {
        type: 'object',
        properties: {
          reason: {
            type: 'string',
            description: 'Why you are restarting, in a sentence. The line after the restart shows it, and the host\'s data dir keeps it.',
          },
          cancel: {
            type: 'boolean',
            description: 'true disarms a pending restart instead of requesting one; it needs no reason.',
          },
        },
      },
    };
  }

  async handleToolCall(call: ToolCall): Promise<ToolResult> {
    if (call.name === 'update' && this.selfUpdate) return this.handleUpdate(call);
    if (call.name !== 'restart' || !this.selfRestart) return unknownToolResult(this, call.name);
    const input = (call.input ?? {}) as { reason?: unknown; cancel?: unknown };
    if (input.cancel !== undefined && typeof input.cancel !== 'boolean') {
      return { success: false, error: '`cancel` must be true or false.', isError: true };
    }

    const caller = call.callerAgentName;

    if (input.cancel === true) {
      const pending = this.state.armedRequest();
      let cancelled: boolean;
      try {
        cancelled = this.state.cancel();
      } catch (err) {
        return {
          success: false,
          isError: true,
          error: `The restart is still armed: its request in the data dir could not be removed (${err instanceof Error ? err.message : String(err)}).`,
        };
      }
      if (!cancelled) {
        const update = this.update.armedSwitch();
        return { success: true, data: update === null
          ? 'No restart was pending, so there was nothing to cancel.'
          : `No plain restart was pending. ${armedName(update)} is armed since ` +
            `${this.when(update.since)}: ${updateCancel(update.by)}.` };
      }
      return {
        success: true,
        data: `Cancelled the restart ${this.asker(pending!, caller)} asked for at ${this.when(pending!.requestedAt)}. The host won't restart for it.`,
      };
    }

    if (typeof input.reason !== 'string' || input.reason.trim() === '') {
      return { success: false, error: '`reason` is required: say in a sentence why you are restarting.', isError: true };
    }
    const reason = input.reason.trim();

    if (!this.state.isHeadless()) {
      return {
        success: false,
        isError: true,
        error:
          'Nothing was armed: this host is not running in headless mode, so nothing would start it again, ' +
          'and an exit would stop you until someone starts you by hand. Ask an operator to restart you.',
      };
    }

    const pending = this.state.armedRequest();
    if (pending) {
      return {
        success: true,
        data:
          `A restart is already pending, asked for by ${this.asker(pending, caller)} at ${this.when(pending.requestedAt)} ` +
          `(reason: ${pending.reason}). It happens once this turn ends and nothing is in flight. ` +
          '`cancel: true` disarms it.',
      };
    }

    const update = this.update.armedSwitch();
    if (update !== null) {
      return {
        success: false,
        isError: true,
        error: `Nothing was armed: ${armedName(update, false)} is armed since ${this.when(update.since)}, and it restarts ` +
          `the host at a quiet moment. If you'd rather restart without it, ${updateCancel(update.by)}.`,
      };
    }

    const now = this.now();
    const last = this.state.lastCompleted(this.dataDir);
    // The time since the last return is never less than the time since this
    // host built its first framework (after its startup probes): the return
    // happened at or before that. So a clock stepped back after the return (a
    // first NTP sync, a restored snapshot) can neither drop the cooldown nor
    // hold it past one cooldown from that reading.
    let fromStartNote: string | null = null;
    if (last && this.cooldownMs > 0) {
      const back = Date.parse(last.backAt);
      if (Number.isFinite(back)) {
        const wall = now.getTime() - back;
        const up = this.monotonic() - (this.state.startedMono ?? this.monotonic());
        const since = Math.max(wall, up);
        // Worded by which term decides. A host's own return is stamped in
        // start(), a little after the first module read the start, so on a
        // steady clock the floor leads the wall difference by that build time;
        // the floor's wording is for a lead of a minute or more, or a return
        // recorded after now.
        const fromStart = wall < 0 || up - wall >= 60_000;
        const came = fromStart
          ? `the last self-restart's return is recorded at ${this.when(last.backAt)}${wall < 0 ? ', after now' : ''}, so the cooldown counts from this host's start`
          : `the host's last self-restart came back at ${this.when(last.backAt)}`;
        if (since < this.cooldownMs) {
          const next = new Date(fromStart ? now.getTime() + (this.cooldownMs - since) : back + this.cooldownMs);
          return {
            success: false,
            isError: true,
            error:
              `Nothing was armed: ${came}, and restarts are ` +
              `at least ${this.cooldownMs / 60_000} minutes apart. The next one can be asked for from ${this.when(next.toISOString())}.`,
          };
        }
        if (fromStart && wall < this.cooldownMs) { // the note only where the wall alone would have refused
          fromStartNote = `The last self-restart's return is recorded at ${this.when(last.backAt)}${wall < 0 ? ', after now' : ''}, so the cooldown ` +
            'between restarts was counted from this host\'s start, and has passed. ';
        }
      }
    }

    let armed;
    try {
      armed = this.state.arm(this.dataDir, {
        requestedAt: now.toISOString(),
        reason,
        ...(caller ? { requestedBy: caller } : {}),
        ...(this.hostVersion ? { hostVersion: this.hostVersion } : {}),
      });
    } catch (err) {
      return {
        success: false,
        isError: true,
        error: `Nothing was armed: the request could not be written to the data dir (${err instanceof Error ? err.message : String(err)}).`,
      };
    }

    return {
      success: true,
      data:
        (fromStartNote ?? '') +
        `Restart armed at ${this.when(armed.requestedAt)}. It happens once this turn ends and nothing is in flight: ` +
        `the host exits with code ${SELF_RESTART_EXIT_CODE} for whatever supervises it to start it again, and if nothing does, ` +
        'it stays down until someone starts it. With prompt caching on, a restart that picks up changed tools or a ' +
        'changed system prompt writes your prompt cache afresh on your first turn after it. ' +
        'To disarm it before then, call this again with cancel: true.',
    };
  }

  private async handleUpdate(call: ToolCall): Promise<ToolResult> {
    const input = (call.input ?? {}) as { action?: unknown; version?: unknown };
    const refuse = (error: string): ToolResult => ({ success: false, isError: true, error });
    const unknown = Object.keys(input).filter((key) => !['action', 'version'].includes(key));
    if (unknown.length > 0) {
      return refuse(`This tool takes \`action\` and \`version\`, not ${unknown.map((key) => `\`${key}\``).join(', ')}, ` +
        'and nothing was done.');
    }
    const given = (value: unknown): string => (typeof value === 'string' ? `, not \`${value}\`` : '');
    if (typeof input.action !== 'string' || !(UPDATE_ACTIONS as readonly string[]).includes(input.action)) {
      return refuse(`\`action\` must be one of ${UPDATE_ACTIONS.join(', ')}${given(input.action)}, and nothing was done.`);
    }
    if (input.version !== undefined && (typeof input.version !== 'string' || !EXACT_VERSION.test(input.version))) {
      return refuse(`\`version\` must be an exact release, such as 0.15.0${given(input.version)}, and nothing was done.`);
    }
    if (input.version !== undefined && input.action !== 'restart' && input.action !== 'notes') {
      return refuse(`\`version\` goes with restart or notes, not ${input.action}, and nothing was done.`);
    }
    const version = input.version as string | undefined;
    const by = call.callerAgentName ?? null;
    const plainRestart = (pending: NonNullable<ReturnType<SelfRestartState['armedRequest']>>): string =>
      `a plain restart (lifecycle--restart) is pending, asked for by ${this.asker(pending, call.callerAgentName)} at ` +
      `${this.when(pending.requestedAt)}. It restarts the host once every agent is idle and nothing is in flight, and ` +
      (this.selfRestart ? 'lifecycle--restart with cancel: true disarms it, for an agent given that tool.'
        : 'it isn\'t yours to cancel, since ' +
        'lifecycle--restart isn\'t granted here.');
    const selfRestartPending = (): UpdateAnswer | null => {
      const pending = this.state.armedRequest();
      return pending === null ? null : { done: false, lines: [`Nothing was armed: ${plainRestart(pending)}`] };
    };
    const capital = (line: string) => line.charAt(0).toUpperCase() + line.slice(1);
    const ways = toolWays(this.headless, this.command);
    let answer: UpdateAnswer;
    switch (input.action as (typeof UPDATE_ACTIONS)[number]) {
      case 'check': {
        await this.update.readRegistry();
        const status = this.update.status();
        const pending = this.state.armedRequest();
        answer = { done: status.check?.ok !== false, lines: [
          ...statusLines(status, ways), ...(pending === null ? [] : [capital(plainRestart(pending))]),
          ...this.update.notesPointer(status.installed),
        ] };
        break;
      }
      case 'notes':
        answer = this.update.installedNotes(version, ways, call.resultMaxChars);
        break;
      case 'install':
        answer = await this.update.startInstall(ways);
        break;
      case 'restart':
        answer = selfRestartPending() ?? this.update.armRestart(by, version, ways);
        break;
      case 'cancel': {
        const armed = this.update.armedSwitch() !== null;
        answer = await this.update.cancelArmed(call.callerAgentName ?? null, ways);
        const pending = this.state.armedRequest();
        if (!armed && pending !== null) answer = { done: true, lines: [...answer.lines, capital(plainRestart(pending))] };
        break;
      }
    }
    const text = answer.lines.join('\n');
    return answer.done ? { success: true, data: text } : refuse(text);
  }

  private when(iso: string): string {
    const d = new Date(iso);
    return Number.isFinite(d.getTime()) ? formatZonedDateTime(d, this.timeZone) : iso;
  }

  private asker(request: SelfRestartRequest, caller?: string): string {
    if (request.requestedBy === undefined) return 'an agent';
    return request.requestedBy === caller ? 'you' : request.requestedBy;
  }

  private backNote(record: SelfRestartRecord): string {
    const who = record.requestedBy ?? 'An agent';
    const asked = `${who} asked for a host restart at ${this.when(record.requestedAt)} (reason: ${record.reason})`;
    const back = `back at ${this.when(record.backAt)}`;
    if (!record.cleanExit) {
      return `[self-restart] ${asked}. The host's exit wasn't recorded (it may have crashed or been killed first); ${back}.`;
    }
    const stopped = record.exitReason && record.exitReason !== 'self-restart'
      ? `the host stopped at ${this.when(record.exitedAt!)} for another reason first (${record.exitReason})`
      : `the host stopped at ${this.when(record.exitedAt!)}`;
    return `[self-restart] ${asked}; ${stopped}; ${back}.`;
  }
}
