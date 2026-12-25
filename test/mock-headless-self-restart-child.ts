import { runHeadless } from '../src/headless.ts';
import type { AppContext } from '../src/index.ts';
import { selfRestart } from '../src/self-restart.ts';
import { CredentialMonitor } from '../src/credential-state.ts';
import { hostUpdate } from '../src/update/update.ts';
import { newExtensionWork } from '../src/extensions.ts';
import { appendFileSync, existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const MODES = ['self-restart', 'sigterm-first', 'exit-when-idle', 'held', 'cancel-in-wait', 'arm-after-idle', 'arm-step-back', 'late-arm-gap', 'unseen-turn',
  'quiet-exit', 'quiet-idle', 'text-exit'];
const HOLDS = ['turn', 'gated', 'parked', 'script', 'late-script', 'script-until-released', 'queue', 'subagent-active', 'subagent-queued', 'subagent-streaming', 'wake-gap',
  'command', 'credential', 'extension', 'extensions-in-turn', 'extension-unreadable', 'extension-silent'];
const HOLD_NOTHING = ['extension-unreadable', 'extension-silent'];
const TURN_WORK = ['turn', 'gated', 'parked', 'queue', 'wake-gap'];
const mode = process.argv[2];
if (!MODES.includes(mode)) throw new Error('Unknown self-restart fixture mode');
const quiet = mode === 'quiet-exit' || mode === 'quiet-idle' || mode === 'text-exit';
const blip = quiet && process.argv[3] === 'blip';
const textQueued = quiet && process.argv[3] === 'text-queued';
const textSlow = quiet && process.argv[3] === 'text-slow';
// late-queue: once the test writes queue-go, an event sits on the queue until it writes release-queue.
const lateQueue = quiet && process.argv[3] === 'late-queue';
// With FIXTURE_HOLD_UNTIL_RELEASED=1, the hold lasts from the turn's end until the test writes release-hold.
const untilReleased = process.env.FIXTURE_HOLD_UNTIL_RELEASED === '1';
const hold = mode === 'cancel-in-wait' ? 'turn' : quiet && (process.argv[3] === 'none' || blip || textQueued || textSlow || lateQueue || mode === 'text-exit')
  ? undefined : process.argv[3];
if ((mode === 'held' || (quiet && hold !== undefined)) && !HOLDS.includes(hold!)) throw new Error('Unknown self-restart fixture hold');
const dataDir = process.env.DATA_DIR!;
const holdEntered = (): void => {
  if (!existsSync(join(dataDir, 'hold-entered'))) writeFileSync(join(dataDir, 'hold-entered'), String(Date.now()));
};
const operatorWorkSettles = async (): Promise<void> => {
  if (!untilReleased) {
    await Bun.sleep(Math.max(0, heldUntil - Date.now()));
    return;
  }
  holdEntered();
  while (!existsSync(join(dataDir, 'release-hold'))) await Bun.sleep(10);
  quietAt(Date.now());
};
const commands = hold === 'command' ? await import('../src/commands.ts') : null;
if (hold === 'command') {
  hostUpdate.configure({
    here: null, running: '0.0.0', env: { CONNECTOME_UPDATE_CHECK: '0' },
    host: { framework: () => ({ getHostModeStatus: () => ({ quiesced: false }) }) as never, fleet: () => null },
    fetchManifest: (async () => {
      await operatorWorkSettles();
      return new Response('{}', { status: 404 });
    }) as unknown as typeof fetch,
  });
}

const agent = { name: 'fixture', state: { status: 'idle' as string } };
let listeners: Array<(event: unknown) => void> = [];
let generation = 0;
const trace = (event: unknown) => { for (const listener of listeners) listener(event); };
let heldFrom = 0;
let heldUntil = 0;
let quietFrom = Infinity;
const quietAt = (at: number) => {
  quietFrom = at;
  writeFileSync(join(dataDir, 'quiet-from'), String(at));
};
const turnWorkAt = (at: number) => writeFileSync(join(dataDir, 'turn-work-from'), String(at));
const scout = { name: 'spawn-scout', state: { status: 'streaming' } };
let textHeld = false;
let scoutStarted = false;
const lateQueued = (): boolean => {
  if (!lateQueue || !existsSync(join(dataDir, 'queue-go'))) return false;
  if (existsSync(join(dataDir, 'release-queue'))) {
    if (!existsSync(join(dataDir, 'queue-released'))) writeFileSync(join(dataDir, 'queue-released'), String(Date.now()));
    return false;
  }
  if (!existsSync(join(dataDir, 'queue-seen'))) writeFileSync(join(dataDir, 'queue-seen'), String(Date.now()));
  return true;
};
const holding = (kind: string): boolean => {
  if (kind === 'queue' && (textHeld || lateQueued())) return true;
  const t = Date.now() - heldFrom;
  if (hold === 'wake-gap') return kind === 'subagent-active' ? t < 1000 : kind === 'turn' && t >= 1150 && t < 1800;
  if (mode === 'late-arm-gap') return heldFrom > 0 && kind === 'turn' && t >= 150 && t < 800;
  if (hold === 'late-script') return kind === 'script' && heldFrom > 0 && t >= 200 && t < 1200;
  if (hold === 'script-until-released') return kind === 'script' && heldFrom > 0 && !existsSync(join(dataDir, 'release-script'));
  if (untilReleased) {
    if (hold !== kind || heldFrom === 0) return false;
    if (!existsSync(join(dataDir, 'release-hold'))) {
      holdEntered();
      writeFileSync(join(dataDir, 'hold-looked'), String(Date.now() - Number(readFileSync(join(dataDir, 'hold-entered'), 'utf8'))));
      return true;
    }
    // The host's first look after the release, so quiet-from is never later than the host's own reading.
    if (quietFrom === Infinity) {
      quietAt(Date.now());
      if (TURN_WORK.includes(hold)) turnWorkAt(Date.now());
    }
    return false;
  }
  return hold === kind && Date.now() < heldUntil;
};

const extensionWork = newExtensionWork();
if (hold === 'extension') extensionWork.loaded.push({ extensionName: 'memory', reporters: [() => 0, () => (holding('extension') ? 2 : 0)] });
if (hold === 'extensions-in-turn') {
  for (const [turn, extensionName] of ['memory', 'reviews'].entries()) {
    extensionWork.loaded.push({
      extensionName, reporters: [() => (holding('extensions-in-turn') && Math.floor(Date.now() / 150) % 2 === turn ? 1 : 0)],
    });
  }
}
let asked = 0;
if (hold === 'extension-unreadable') {
  extensionWork.loaded.push({ extensionName: 'memory', reporters: [() => { throw new Error(`the save failed, look ${++asked}`); }] });
}
if (hold === 'extension-silent') extensionWork.loaded.push({ extensionName: 'memory', reporters: [] });

const arm = () => {
  selfRestart.arm(dataDir, { requestedAt: new Date().toISOString(), reason: 'fixture restart', requestedBy: 'fixture' });
  writeFileSync(join(dataDir, 'armed'), 'yes');
};

const whenWritten = (name: string, then: () => void) => {
  const watching = setInterval(() => {
    if (!existsSync(join(dataDir, name))) return;
    clearInterval(watching);
    then();
  }, 10);
};

let stepAfterArmedPoll = false;
let stepped = false;
const stepClockBack = () => { const real = Date.now; Date.now = () => real() - 3_600_000; };

const startTurn = () => {
  agent.state.status = 'inferring';
  if (mode !== 'unseen-turn') trace({ type: 'inference:started', agentName: 'fixture' });
  if (mode !== 'arm-after-idle' && mode !== 'arm-step-back' && mode !== 'late-arm-gap' && !quiet) arm();
  if (mode === 'sigterm-first') return;
  setTimeout(() => {
    agent.state.status = 'idle';
    if (quiet) writeFileSync(join(dataDir, 'turn-ended'), String(Date.now()));
    if (hold && !HOLD_NOTHING.includes(hold)) {
      heldFrom = Date.now();
      heldUntil = heldFrom + (hold === 'wake-gap' ? 1800 : hold === 'late-script' ? 1200 : 1000);
    }
    if (hold === 'command') void commands!.handleCommand('/update check', app as never).asyncWork;
    if (hold === 'credential') void app.credentials!.runAction('refresh');
    if (quiet && untilReleased) {
      if (!TURN_WORK.includes(hold!)) turnWorkAt(Date.now());
    } else if (quiet) {
      quietAt(hold ? heldUntil : Date.now());
      turnWorkAt(hold && TURN_WORK.includes(hold) ? heldUntil : Date.now());
    }
    if (hold === 'subagent-streaming') {
      whenWritten('scout-go', () => {
        scoutStarted = true;
        trace({ type: 'inference:started', agentName: scout.name });
      });
    }
    if (blip) {
      setTimeout(() => {
        trace({ type: 'inference:started', agentName: 'fixture' });
        quietAt(Date.now());
        turnWorkAt(Date.now());
      }, 100);
    }
    if (mode === 'cancel-in-wait') setTimeout(() => selfRestart.cancel(), 800);
    if (mode === 'arm-after-idle') setTimeout(arm, 1500);
    if (mode === 'arm-step-back') {
      // Armed after idle, as above; then the wall clock steps back an hour, after the first armed poll
      // (the getAllAgents stub steps it), so a stalled child can't let the step land before any armed poll ran.
      setTimeout(() => { arm(); stepAfterArmedPoll = true; }, 1500);
    }
    if (mode === 'late-arm-gap') setTimeout(() => { heldFrom = Date.now(); heldUntil = heldFrom + 800; arm(); }, 1500);
  }, 300);
};
const pushEvent = (event: { content?: string }) => {
  writeFileSync(join(dataDir, 'texts-taken'), '');
  appendFileSync(join(dataDir, 'pushes'), `${generation} ${event.content}\n`);
  if (event.content === 'throws' && generation === 0) throw new Error('Queue is closed');
  if (event.content?.startsWith('stuck') && generation === 0) return;
  if (event.content === 'switch') {
    trace({ type: 'process:completed', processEvent: event });
    replaceFramework();
    quietAt(Date.now());
    return;
  }
  if (event.content === 'switch to a successor') {
    trace({ type: 'inference:tool_calls_yielded', agentName: 'fixture', calls: [{ id: 'call-before-the-switch', name: 'look' }] });
    trace({ type: 'process:completed', processEvent: event });
    replaceFramework([{ name: 'successor', state: { status: 'idle' } }]);
    quietAt(Date.now());
    return;
  }
  if (event.content === 'switch, then the old framework traces') {
    trace({ type: 'process:completed', processEvent: event });
    const replaced = listeners;
    replaceFramework();
    for (const listener of [...replaced]) listener({ type: 'replaced-framework-trace' });
    trace({ type: 'new-framework-trace' });
    quietAt(Date.now());
    return;
  }
  if (textSlow || event.content === 'slow' || event.content === 'throws' || event.content?.startsWith('stuck')) {
    setTimeout(() => {
      trace({ type: 'process:completed', processEvent: event });
      quietAt(Date.now());
      writeFileSync(join(dataDir, 'processed-at'), String(Date.now()));
    }, 900);
    return;
  }
  if (!textQueued) {
    trace({ type: 'process:completed', processEvent: event });
    quietAt(Date.now());
    return;
  }
  textHeld = true;
  const releasing = setInterval(() => {
    if (!existsSync(join(dataDir, 'release-queue'))) return;
    clearInterval(releasing);
    textHeld = false;
    quietAt(Date.now() + 300);
    trace({ type: 'process:completed', processEvent: event });
    agent.state.status = 'inferring';
    trace({ type: 'inference:started', agentName: 'fixture' });
    setTimeout(() => { agent.state.status = 'idle'; }, 300);
  }, 20);
};
if (mode === 'quiet-idle') {
  const going = setInterval(() => {
    if (!existsSync(join(dataDir, 'go'))) return;
    clearInterval(going);
    startTurn();
  }, 20);
  const switchFlag = setInterval(() => {
    if (!existsSync(join(dataDir, 'switch-begun'))) return;
    app.switching = true;
    writeFileSync(join(dataDir, 'switching'), '');
    if (!existsSync(join(dataDir, 'switch-ended'))) return;
    clearInterval(switchFlag);
    app.switching = false;
  }, 20);
  const switching = setInterval(() => {
    if (!existsSync(join(dataDir, 'switch-busy'))) return;
    clearInterval(switching);
    replaceFramework();
    agent.state.status = 'inferring';
    trace({ type: 'inference:started', agentName: 'fixture' });
    setTimeout(() => {
      agent.state.status = 'idle';
      trace({ type: 'inference:completed', agentName: 'fixture' });
    }, 300);
  }, 20);
} else if (mode !== 'text-exit') {
  setTimeout(startTurn, 200);
}

const framework = (agents: Array<{ name: string; state: { status: string } }> = [agent]) => {
  const own: Array<(event: unknown) => void> = [];
  listeners = own;
  return {
    getAllAgents: () => {
      // arm-step-back: the poll asks this first, so the step lands right after an armed poll has stamped exitSince.
      if (stepAfterArmedPoll && !stepped) { stepped = true; queueMicrotask(stepClockBack); }
      return holding('subagent-streaming') ? [...agents, scout] : agents;
    },
    onTrace: (cb: (event: unknown) => void) => {
      own.push(cb);
      return () => { if (own.includes(cb)) own.splice(own.indexOf(cb), 1); };
    },
    getHostModeStatus: () => {
      // The host's poll reads this: scout-polled says it has polled since the scout's start.
      if (scoutStarted && !existsSync(join(dataDir, 'scout-polled'))) writeFileSync(join(dataDir, 'scout-polled'), '');
      return {
        drained: !holding('turn') && !holding('subagent-streaming') && !holding('parked'),
        activeTurns: holding('turn') || holding('subagent-streaming') ? 1 : 0,
        activeTurnAgents: holding('turn') ? ['fixture'] : holding('subagent-streaming') ? [scout.name] : [],
        parkedAdmissions: holding('parked') ? 1 : 0,
        gatedRequests: holding('gated') ? 1 : 0,
        backgroundScripts: holding('script') ? 1 : 0,
      };
    },
    getQueueDepth: () => (holding('queue') ? 1 : 0),
    pushEvent,
    getAllModules: () => hold?.startsWith('subagent') || hold === 'wake-gap'
      ? [{
          name: 'subagent',
          getConcurrencyStatus: () => ({
            active: holding('subagent-active') || holding('subagent-streaming') ? 1 : 0,
            queued: holding('subagent-queued') ? 1 : 0,
          }),
          isSubagentAgent: (name: string) => name === scout.name,
        }]
      : [],
    async stop() {
      const early = quiet ? Date.now() < quietFrom + 540 : heldUntil > 0 && Date.now() < heldUntil + 540;
      writeFileSync(join(dataDir, 'claimed'), String(extensionWork.stopClaimed));
      writeFileSync(join(dataDir, 'stopped'), `${agent.state.status}${early ? ' in-flight' : ''}`);
    },
  };
};
const unnamed = process.env.FIXTURE_UNNAMED_AGENT === '1';
const app: {
  recipe: unknown; agentName: string; framework: ReturnType<typeof framework>; onFrameworkReplaced?: () => void; switching?: boolean;
  credentials?: CredentialMonitor; extensionWork: typeof extensionWork;
} = {
  recipe: { name: 'Self-restart test', agent: unnamed ? {} : { name: 'fixture' } },
  agentName: unnamed ? 'imported-name' : 'fixture',
  framework: framework(),
  extensionWork,
  ...(hold === 'credential' ? {
    credentials: new CredentialMonitor({
      source: { provider: 'fixture', canRefresh: () => true, refresh: operatorWorkSettles },
      alert: () => {},
    }),
  } : {}),
};
if (mode === 'quiet-idle') {
  whenWritten('speak', () => {
    trace({ type: 'inference:started', agentName: app.agentName });
    trace({ type: 'inference:tokens', agentName: app.agentName, content: 'Spoken.', blockType: 'text', blockIndex: 0 });
    trace({ type: 'inference:completed', agentName: app.agentName });
  });
}
function replaceFramework(agents?: Array<{ name: string; state: { status: string } }>): void {
  generation += 1;
  app.framework = framework(agents);
  app.onFrameworkReplaced?.();
}
await runHeadless(app as unknown as AppContext, ['exit-when-idle', 'cancel-in-wait', 'quiet-exit', 'text-exit'].includes(mode) ? ['--exit-when-idle'] : [],
  process.env.FIXTURE_WAIT_REPEAT_MS !== undefined ? { extensionWaitRepeatMs: Number(process.env.FIXTURE_WAIT_REPEAT_MS) } : {});
