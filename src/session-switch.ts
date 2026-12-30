import type { PanelOp } from './web/panel-data.js';
import { isSwitchQuiesce } from './update/contract.js';
import { stopAfterFailedSetup, type FailedSetupFramework } from './stop-after-failed-setup.js';

export const SWITCH_UNDER_WAY = 'a session switch is under way, so this one isn\'t started; try again once it has finished';
export const HOST_STOPPING = 'the host is stopping, so it starts no session switch';

const reasonOf = (error: unknown): string => error instanceof Error ? error.message : String(error);

/** Resolves true once it has installed the switched-to session's framework, and false when the host began to
 *  stop first, having installed none. When that framework can't be made or started, it marks the earlier session
 *  (`back`) active, opens it again and rejects, saying what failed and which session is open. `app.noSession` is
 *  true from the earlier framework's stop until a session is open. A stop of the host that begins meanwhile still
 *  wins. While it runs, `app.switchSettled` resolves when it settles, either way, to whether stopping a framework
 *  it had made failed. */
export async function switchSessionSteps<F extends FailedSetupFramework>(
  app: {
    stopping?: boolean; switching?: boolean; noSession?: boolean; switchSettled?: Promise<{ madeStopFailed: boolean }>;
  },
  steps: {
    stopOld(): Promise<void>;
    /** `session` is the earlier session's id when the switch goes back to it, and left out otherwise. */
    make(onCleanupStopFailed: () => void, session?: string): Promise<F>;
    install(next: F, session?: string): Promise<void> | void;
    stopServer(): Promise<void>;
    /** The session the switch leaves, none when that is the one switched to. With `reopen` false it is only
     *  marked active, for a host that ends at a failed switch. */
    back?: { id: string; name: string; reopen: boolean; markActive(): void };
  },
  log: (line: string) => void = (line) => console.error(line),
): Promise<boolean> {
  if (app.stopping) throw new Error(HOST_STOPPING);
  if (app.switching) throw new Error(SWITCH_UNDER_WAY);
  app.switching = true;
  let madeStopFailed = false;
  let settled!: (outcome: { madeStopFailed: boolean }) => void;
  app.switchSettled = new Promise((resolve) => { settled = resolve; });
  const stopFailed = (): void => { madeStopFailed = true; };

  const abandonForStop = async (made: F): Promise<void> => {
    try {
      const failed = await stopAfterFailedSetup(made, undefined, 'an abandoned session switch');
      if (failed) throw failed.error;
    } catch (error) {
      madeStopFailed = true;
      log(`[framework] the host began to stop during a session switch, and stopping the framework the switch had made failed: ${reasonOf(error)}`);
      throw error;
    } finally {
      await steps.stopServer();
    }
  };

  const install = async (made: F, session?: string): Promise<void> => {
    try {
      await steps.install(made, session);
    } catch (error) {
      await stopAfterFailedSetup(made, stopFailed, 'a session switch failed to start it');
      throw error;
    }
    app.noSession = false;
  };

  const markEarlier = (): void => {
    try {
      steps.back?.markActive();
    } catch (error) {
      log(`[framework] marking the earlier session active again failed, so the next start may open another: ${reasonOf(error)}`);
    }
  };

  /** Opens the earlier session again, unless the host is stopping, and gives the error the switch rejects with. */
  const goBack = async (failure: unknown, step: 'making' | 'starting'): Promise<unknown> => {
    markEarlier();
    if (app.stopping) {
      log(`[framework] the host began to stop during a session switch, and ${step} the switched-to session's framework failed: ${reasonOf(failure)}`);
      await steps.stopServer();
      return failure;
    }
    const { back } = steps;
    if (!back?.reopen) return failure;
    const named = `session ${back.name} [${back.id}]`;
    const why = reasonOf(failure).replace(/\.$/, '');
    try {
      const again = await steps.make(stopFailed, back.id);
      if (app.stopping) {
        await abandonForStop(again).catch(() => { /* logged, and in madeStopFailed */ });
        return failure;
      }
      await install(again, back.id);
      return new Error(`${why}. The host went back to ${named}.`, { cause: failure });
    } catch (error) {
      const second = `going back to ${named} failed too: ${reasonOf(error).replace(/\.$/, '')}`;
      if (app.stopping) {
        log(`[framework] the host began to stop during a session switch that had failed, and ${second}`);
        await steps.stopServer();
        return failure;
      }
      return new Error(`${why}, and ${second}. No session is open: switch to either one, or restart the host.`, { cause: failure });
    }
  };

  try {
    try {
      await steps.stopOld();
    } catch (error) {
      // The earlier session still runs, though /session new had marked the new one active.
      markEarlier();
      throw error;
    }
    if (app.stopping) return false;
    app.noSession = true;
    let next: F;
    let step: 'making' | 'starting' = 'making';
    try {
      next = await steps.make(stopFailed);
      if (!app.stopping) {
        step = 'starting';
        await install(next);
        return true;
      }
    } catch (error) {
      throw await goBack(error, step);
    }
    await abandonForStop(next);
    return false;
  } finally {
    app.switching = false;
    settled({ madeStopFailed });
  }
}

/** What a caller says of a switch the host's stop left unfinished: which session the next start opens. */
export function switchLeftForStop(active: { name: string; id: string } | null | undefined): string {
  return 'The host began to stop during the session switch, so the switch didn\'t finish; the next start opens ' +
    (active ? `session ${active.name} [${active.id}].` : 'a new session.');
}

/** The pin and settings panel ops that change the session they act on. */
export const PANEL_OPS_THAT_CHANGE_THE_SESSION: ReadonlySet<string> = new Set<PanelOp>([
  'settings-update',
  'settings-reset',
  'settings-cancel-transition',
  'pin-add',
  'pin-remove',
]);

/** The refusal every entry gives an action that would change the session
 *  while a switch is under way, or null when no switch is. */
export function refusedWhileSwitching(app: { switching?: boolean }, what: string): string | null {
  return app.switching
    ? `${what} refused: a session switch is under way. Nothing changed; try again once the switch has finished.`
    : null;
}

export function refusedWhileSwitchQuiesced(
  app: { framework: { getHostModeStatus(): { quiesced: boolean; reason?: string } } }, what: string,
): string | null {
  const status = app.framework.getHostModeStatus();
  return status.quiesced && isSwitchQuiesce(status.reason)
    ? `${what} refused: this host is quiesced for a release switch. If that switch goes ahead, its stop can cut off a ` +
      'change to the session. Nothing changed; try again once that quiesce has ended. Where a switch that has ended ' +
      'left it behind, `/update restart resume` ends it.'
    : null;
}

type NamedSession = { id: string; name: string };

export function refusedForAnotherSession(
  open: string,
  sessions: { findSession(nameOrId: string): NamedSession | null | undefined },
  chosenIn: string,
  what: string,
): string | null {
  if (chosenIn === open) return null;
  const label = (id: string): string => {
    try {
      const session = sessions.findSession(id);
      if (session?.id === id) return `session "${session.name}" [${id}]`;
    } catch { }
    return `session ${id}`;
  };
  return `${what} refused: it was chosen in ${label(chosenIn)}, and ${label(open)} is open now. Nothing changed; choose again in ${label(open)}.`;
}

const running = new WeakMap<object, Map<symbol, string | null>>();

/** Counts `work`, an operator's command or action, as running on `app` until it settles. A headless host's quiet
 *  waits for all such work; a session switch is held off only while work `changesSession` names runs. */
export function trackOperatorWork<T>(app: object, changesSession: string | null, work: Promise<T>): Promise<T> {
  const entries = running.get(app) ?? new Map<symbol, string | null>();
  running.set(app, entries);
  const token = Symbol(changesSession ?? 'operator work');
  entries.set(token, changesSession);
  return work.finally(() => entries.delete(token));
}

/** The names of the session-changing work still running on `app`, each once. */
export function sessionChangesRunning(app: object): string[] {
  return [...new Set([...running.get(app)?.values() ?? []].filter((name): name is string => name !== null))];
}

/** Whether any operator work is still running on `app`. */
export function operatorWorkRunning(app: object): boolean {
  return (running.get(app)?.size ?? 0) > 0;
}
