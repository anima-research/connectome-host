import { existsSync } from 'node:fs';
import { JsStore } from '@animalabs/chronicle';
import type {
  AgentFramework,
  Module,
  ModuleContext,
  ProcessEvent,
  ProcessState,
  EventResponse,
  ToolDefinition,
  ToolCall,
  ToolResult,
} from '@animalabs/agent-framework';
import { settingsRoute, unknownToolResult } from './unknown-tool.js';
import { shown } from './shown.js';
import { hostNoteMetadata } from '../speaker.js';

/** What the host's start gives the module about the resident's own settings (own-settings.ts). */
export interface OwnSettingsHook {
  /** The host note for the resident at the start, given at the module's first start in the process. */
  readonly note: string | undefined;
  /** The recipe's agent, whose settings these are: the note is for it, and the utility answers it alone. */
  readonly resident: () => string;
  /** The answer of the utility `own`, where the recipe has ownSettings. */
  readonly answer: (() => string) | null;
}

const OWN_TOOL_DESCRIPTION =
  'Your own settings, as your operator\'s recipe lets you read and change them: each one\'s value in force and where it ' +
  'comes from, what it takes, how to change it in your settings file, and what your file changes at the host\'s next ' +
  'start. It changes nothing.';

export interface ReasoningSettings {
  enabled: boolean;
  budgetTokens: number;
  /**
   * How thinking content comes back from the API: 'summarized' returns a
   * readable reasoning summary in the `thinking` field; 'omitted' returns an
   * empty `thinking` field with only the encrypted signature. The default is
   * 'summarized'. On a model that returns its notes as thinking blocks, a
   * streamed call sends 'omitted' as 'updates', so the notes between tool calls
   * come back as text while reasoning stays hidden.
   */
  display: 'summarized' | 'omitted';
  /**
   * Reasoning effort for the agent's own turns, sent as Anthropic
   * `output_config.effort`. 'default' sends nothing, leaving the model's
   * server-side default in force. Independent of `enabled`.
   */
  effort: ReasoningEffort;
}

export const REASONING_EFFORTS = ['default', 'low', 'medium', 'high', 'xhigh', 'max'] as const;
export type ReasoningEffort = (typeof REASONING_EFFORTS)[number];

export interface SettingsState {
  reasoning: ReasoningSettings;
}

const DEFAULTS: SettingsState = {
  reasoning: { enabled: false, budgetTokens: 8192, display: 'summarized', effort: 'default' },
};

export class SettingsModule implements Module {
  readonly name = 'settings';

  private ctx: ModuleContext | null = null;
  private readonly warned = new Set<string>();
  private ownNote: string | undefined;
  private offAlerted = false;

  /** `offRefusal`: why every turn is refused while reasoning_enabled is off, where the recipe's own thinking is one
   *  the model refuses (budgetThinkingRefusal). The agent then can't turn it off: it would have no turn left to undo that with. */
  constructor(
    private readonly initialEffort: ReasoningEffort = 'default',
    private readonly own: OwnSettingsHook = { note: undefined, resident: () => '', answer: null },
    private readonly offRefusal?: string,
  ) {
    this.ownNote = own.note;
  }

  async start(ctx: ModuleContext): Promise<void> {
    this.ctx = ctx;
    if (this.ownNote !== undefined) {
      ctx.addMessage('user', [{ type: 'text', text: this.ownNote }], hostNoteMetadata('own-settings'), { forAgent: this.own.resident() });
      this.ownNote = undefined;
    }
    if (this.offRefusal !== undefined) {
      // Every route to a branch where the setting can differ ends in one of these: a command, the Web UI's rollback, a chat's undo by messages.
      ctx.onTrace((event) => {
        if (event.type === 'operator:action' && (event.kind === 'checkout' || event.kind === 'rollback')) this.alertOnChange();
      });
    }
  }

  /** Says once that the branch the store is on has reasoning_enabled off where that refuses every turn, and once that it has ended. */
  private alertOnChange(): void {
    const off = !this.getReasoning().enabled;
    if (off === this.offAlerted) return;
    this.offAlerted = off;
    const message = off
      ? 'The store is now on a branch whose saved reasoning_enabled setting is off, so every turn is refused, and so is the next start. ' +
        'To go on, /checkout a branch where it is on or, if the recipe lets the agent use agent_settings, turn it on here with ' +
        `/puppet agent_settings {"action":"update","reasoning_enabled":true}. ${this.offRefusal}`
      : 'reasoning_enabled is on again, so turns go ahead';
    console.error(`[settings] ${message}`);
    this.ctx?.notifyOps?.(off ? 'reasoning-off' : 'reasoning-off-clear', this.own.resident(), message);
  }

  /**
   * The current branch's reasoning settings, and the effort the agent chose
   * there, read from module state at each call: a rollback or a checkout
   * moves to another branch without restarting modules. An undo moves no
   * branch (agent-framework #291), so it leaves the settings as they are.
   */
  private current(): { reasoning: ReasoningSettings; effortOverride: ReasoningEffort | undefined } {
    const saved = this.ctx?.getState<{ reasoning?: unknown }>()?.reasoning;
    const baseline = { ...DEFAULTS.reasoning, effort: this.initialEffort };
    return { reasoning: restoreReasoning(saved, baseline, this.warned), effortOverride: savedEffortOverride(saved) };
  }

  async stop(): Promise<void> {
    this.ctx = null;
  }

  /** Ends the alert once another session is the active one, which the host makes only one where the setting is on.
   *  A stop ends nothing: unless the recipe is changed, the next start is refused. `left` is the framework of the session
   *  switched from. The notices module has stopped by then, so the status channels don't hear of it. */
  sessionSwitched(left: Pick<AgentFramework, 'notifyOps'>): void {
    if (!this.offAlerted) return;
    this.offAlerted = false;
    left.notifyOps('reasoning-off-clear', this.own.resident(), 'the host has left the session where reasoning_enabled was off');
  }

  getReasoning(): ReasoningSettings {
    return this.current().reasoning;
  }

  /**
   * Tell an agent, in its context, that an operator changed its settings
   * (the panel's opt-in notice, notifyAgentOfSettingsChange). The row is
   * written through this module's context for that agent (`forAgent`), so
   * it is stamped for it alone and enters its window as any row for it does
   * (agent-framework #291): at once while no turn of it is alive, and
   * otherwise at a point of its turn that can carry it, never between rounds
   * a request didn't carry. No inference is requested. False when the module
   * isn't started, as between a session's stop and the next start.
   */
  noteForAgent(agentName: string, text: string): boolean {
    if (!this.ctx) return false;
    this.ctx.addMessage('Context Manager', [{ type: 'text', text }], { system: true }, { forAgent: agentName });
    return true;
  }

  getTools(): ToolDefinition[] {
    return [];
  }

  getUtilities(): ToolDefinition[] {
    return this.own.answer
      ? [{ name: 'own', description: OWN_TOOL_DESCRIPTION, inputSchema: { type: 'object', properties: {} } }]
      : [];
  }

  async handleToolCall(call: ToolCall): Promise<ToolResult> {
    if (call.name === 'own' && this.own.answer) {
      const resident = this.own.resident();
      if (call.callerAgentName !== resident) {
        return {
          success: false,
          isError: true,
          error: call.callerAgentName === undefined
            ? `settings--own shows ${resident}'s own settings, and answers a call that names ${resident} as its caller, and this call ` +
              `names no caller, so nothing ran. Make the call as ${resident}.`
            : `settings--own shows ${resident}'s own settings, and answers ${resident} alone, so nothing ran. A call again gives the same; ` +
              `ask ${resident} for what you need from them.`,
        };
      }
      return { success: true, data: this.own.answer() };
    }
    return unknownToolResult(
      this,
      call.name,
      'Reasoning is set through agent_settings, in its fields reasoning_enabled, reasoning_budget_tokens, ' +
      `reasoning_display and reasoning_effort; reach agent_settings with ${settingsRoute('agent_settings')}.`,
    );
  }

  getAgentSettingsExtension(): {
    properties: Record<string, unknown>;
    keys: string[];
    get(agentName: string): Record<string, unknown>;
    update(agentName: string, patch: Record<string, unknown>): Record<string, unknown>;
    reset(agentName: string, keys?: string[]): Record<string, unknown>;
  } {
    return {
      properties: {
        reasoning_enabled: {
          type: 'boolean',
          description:
            'Extended thinking (reasoning) on subsequent inference calls.' +
            (this.offRefusal === undefined ? '' : ' It has to stay on under the current recipe, whose own thinking config the model ' +
              'refuses: an update to false is refused, and a reset leaves it as it is.'),
        },
        reasoning_budget_tokens: {
          type: 'number',
          description: 'Token budget for thinking blocks (min 1024).',
        },
        reasoning_display: {
          type: 'string',
          enum: ['summarized', 'omitted'],
          description:
            "How your thinking is returned: 'summarized' (a readable summary of your reasoning " +
            "is recorded alongside the signature) or 'omitted' (signature only, slightly faster " +
            'first token; no readable summary is recorded). Either way, when a thinking block is ' +
            'sent back to you, you get your full reasoning, not the summary: this changes only what ' +
            'is recorded as readable text. On a model the host knows returns the notes you write ' +
            "between tool calls as thinking blocks, 'omitted' is sent as 'updates' through " +
            "Anthropic's API: your reasoning stays unrecorded, and those notes are kept as text.",
        },
        reasoning_effort: {
          type: 'string',
          enum: [...REASONING_EFFORTS],
          description:
            "How much effort you put into your own turns (thinking depth and overall token spend): " +
            "'low', 'medium', 'high', 'xhigh', 'max', or 'default' (the model's own default). " +
            'Takes effect on your next inference call and persists across restarts; reset restores the recipe effort. Changing it ' +
            'makes the next call re-read your whole context uncached (one-time cost). Levels your ' +
            'model does not support are not sent. Memory compression is unaffected.',
        },
      },
      keys: ['reasoning_enabled', 'reasoning_budget_tokens', 'reasoning_display', 'reasoning_effort'],
      get: () => reasoningSettingsView(this.current().reasoning),
      update: (_agentName, patch) => {
        const { reasoning, effortOverride } = this.current();
        const next = { ...reasoning };
        const problems: string[] = [];
        if (patch.reasoning_enabled !== undefined) {
          if (typeof patch.reasoning_enabled !== 'boolean') {
            problems.push(`reasoning_enabled must be true or false, not ${shown(patch.reasoning_enabled)}`);
          } else if (!patch.reasoning_enabled && this.offRefusal !== undefined) {
            problems.push('reasoning_enabled has to stay on until your operator changes the recipe, since what the recipe sends without it ' +
              `is refused: ${this.offRefusal.replace(/\.$/, '')}`);
          } else {
            next.enabled = patch.reasoning_enabled;
          }
        }
        if (patch.reasoning_budget_tokens !== undefined) {
          const budget = patch.reasoning_budget_tokens;
          if (typeof budget !== 'number' || !Number.isFinite(budget)) {
            problems.push(
              `reasoning_budget_tokens must be a number of tokens, not ${shown(budget)} ` +
              '(the least it takes is 1024, and a smaller number counts as 1024)',
            );
          } else {
            next.budgetTokens = Math.max(1024, Math.round(budget));
          }
        }
        if (patch.reasoning_display !== undefined) {
          if (patch.reasoning_display !== 'summarized' && patch.reasoning_display !== 'omitted') {
            problems.push(`reasoning_display must be "summarized" or "omitted", not ${shown(patch.reasoning_display)}`);
          } else {
            next.display = patch.reasoning_display;
          }
        }
        if (patch.reasoning_effort !== undefined) {
          if (!REASONING_EFFORTS.includes(patch.reasoning_effort as ReasoningEffort)) {
            problems.push(
              `reasoning_effort must be one of ${REASONING_EFFORTS.map((e) => `"${e}"`).join(', ')}, ` +
              `not ${shown(patch.reasoning_effort)}`,
            );
          } else {
            next.effort = patch.reasoning_effort as ReasoningEffort;
          }
        }
        if (problems.length > 0) {
          throw new Error(`The reasoning settings weren't changed: ${problems.join('; ')}.`);
        }
        this.persist(next, patch.reasoning_effort !== undefined ? next.effort : effortOverride);
        if (this.offAlerted) this.alertOnChange();
        return reasoningSettingsView(next);
      },
      reset: (_agentName, keys) => {
        const { reasoning, effortOverride } = this.current();
        const next = { ...reasoning };
        let override = effortOverride;
        const all = !keys || keys.length === 0;
        const resetsEnabled = all || keys?.includes('reasoning_enabled');
        if (resetsEnabled && this.offRefusal === undefined) next.enabled = DEFAULTS.reasoning.enabled;
        if (all || keys?.includes('reasoning_budget_tokens')) next.budgetTokens = DEFAULTS.reasoning.budgetTokens;
        if (all || keys?.includes('reasoning_display')) next.display = DEFAULTS.reasoning.display;
        if (all || keys?.includes('reasoning_effort')) {
          next.effort = this.initialEffort;
          override = undefined;
        }
        this.persist(next, override);
        return {
          ...reasoningSettingsView(next),
          ...(resetsEnabled && this.offRefusal !== undefined
            ? { reasoningEnabledResetNote: `reasoning_enabled wasn't reset: with it off, every turn would be refused. ${this.offRefusal}` }
            : {}),
        };
      },
    };
  }

  private persist(settings: ReasoningSettings, effortOverride: ReasoningEffort | undefined): void {
    const { effort: _effort, ...reasoning } = settings;
    this.ctx?.setState({
      reasoning: {
        ...reasoning,
        ...(effortOverride === undefined ? {} : { effort: effortOverride, effortExplicit: true }),
      },
    });
  }

  async onProcess(_event: ProcessEvent, _state: ProcessState): Promise<EventResponse> {
    return {};
  }

}

/** The reasoning_enabled that getReasoning() would give on the branch `store`
 *  is on. A path is a store no framework has open yet. Reading it costs one
 *  more open and close of the store, which holds the event loop for longer the
 *  longer its log is, and can write recovery and checkpoint files. So ask only
 *  where the answer decides something. */
export function savedReasoningEnabled(store: string | JsStore): boolean {
  if (typeof store !== 'string') {
    const saved = store.getStateJson('modules/settings/state') as { reasoning?: unknown } | null;
    return restoreReasoning(saved?.reasoning).enabled;
  }
  if (!existsSync(store)) return DEFAULTS.reasoning.enabled;
  const opened = JsStore.open({ path: store });
  try {
    return savedReasoningEnabled(opened);
  } finally {
    opened.close();
  }
}

function reasoningSettingsView(r: ReasoningSettings): Record<string, unknown> {
  return {
    reasoning_enabled: r.enabled,
    reasoning_budget_tokens: r.budgetTokens,
    reasoning_display: r.display,
    reasoning_effort: r.effort,
  };
}

function restoreReasoning(saved: unknown, baseline = DEFAULTS.reasoning, warned?: Set<string>): ReasoningSettings {
  const restored = clone(baseline);
  if (!saved || typeof saved !== 'object') return restored;
  const s = saved as Record<string, unknown>;
  const ignore = (field: keyof ReasoningSettings, value: unknown) => {
    const line = `[settings] ignoring saved reasoning.${field}=${JSON.stringify(value)}: not a valid value; using ${JSON.stringify(restored[field])}`;
    if (warned?.has(line)) return;
    warned?.add(line);
    console.error(line);
  };
  if (s.enabled !== undefined) {
    if (typeof s.enabled === 'boolean') restored.enabled = s.enabled;
    else ignore('enabled', s.enabled);
  }
  if (s.budgetTokens !== undefined) {
    if (typeof s.budgetTokens === 'number' && Number.isFinite(s.budgetTokens)) restored.budgetTokens = s.budgetTokens;
    else ignore('budgetTokens', s.budgetTokens);
  }
  if (s.display !== undefined) {
    if (s.display === 'summarized' || s.display === 'omitted') restored.display = s.display;
    else ignore('display', s.display);
  }
  if (s.effort !== undefined) {
    if (REASONING_EFFORTS.includes(s.effort as ReasoningEffort)) {
      restored.effort = savedEffortOverride(s) ?? baseline.effort;
    } else ignore('effort', s.effort);
  }
  return restored;
}

/** A saved effort from before `effortExplicit` is the agent's choice unless
 *  it's 'default'. */
function savedEffortOverride(saved: unknown): ReasoningEffort | undefined {
  if (!saved || typeof saved !== 'object') return undefined;
  const s = saved as Record<string, unknown>;
  if (!REASONING_EFFORTS.includes(s.effort as ReasoningEffort)) return undefined;
  return s.effort !== 'default' || s.effortExplicit === true ? s.effort as ReasoningEffort : undefined;
}

function clone<T>(x: T): T {
  return JSON.parse(JSON.stringify(x)) as T;
}
