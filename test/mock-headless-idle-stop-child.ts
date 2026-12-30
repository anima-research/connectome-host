import { runHeadless } from '../src/headless.ts';
import type { AppContext } from '../src/index.ts';
import { NoticesModule } from '../src/modules/notices-module.ts';
import type { QuotaMeter } from '../src/quota-meter.ts';
import { TtsRelayModule } from '../src/modules/tts-relay-module.ts';
import { WebUiModule, __getSharedServerPortForTests } from '../src/modules/web-ui-module.ts';
import { newExtensionWork } from '../src/extensions.ts';
import { selfRestart } from '../src/self-restart.ts';
import { trackOperatorWork } from '../src/session-switch.ts';
import { hostUpdate } from '../src/update/update.ts';
import { sendMessageSchema } from './idle-stop-send-message.mjs';
import { HOME_SERVER, homeNotices } from './idle-stop-notice-home.ts';
import { appendFileSync, existsSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const dataDir = process.env.DATA_DIR!;
const STOPS = ['ok', 'throws', 'store-open', 'lost-alert', 'reentrant', 'slow'] as const;
const stopMode = (process.env.FIXTURE_STOP ?? 'ok') as typeof STOPS[number];
if (!STOPS.includes(stopMode)) throw new Error(`Unknown FIXTURE_STOP ${stopMode}`);
const config = process.env.FIXTURE_CONFIG ?? 'plain';
const at = (name: string): string => join(dataDir, name);
const held = (kind: string): boolean => existsSync(at(`hold-${kind}`));
const mark = (name: string, text = ''): void => writeFileSync(at(name), text);

let listeners: Array<(event: unknown) => void> = [];
const trace = (event: unknown): void => { for (const listener of [...listeners]) listener(event); };

hostUpdate.installOrSwitchUnderWayOrArmed = () => held('update');

const whenWritten = (name: string, then: () => void): void => {
  const watching = setInterval(() => {
    if (!existsSync(at(name))) return;
    clearInterval(watching);
    then();
  }, 10);
};
const whileWritten = (name: string, each: () => void): void => {
  setInterval(() => { if (existsSync(at(name))) each(); }, 50);
};

whileWritten('keep-working', () => {
  trace({ type: 'inference:started', agentName: 'fixture' });
  trace({ type: 'inference:completed', agentName: 'fixture' });
});
whenWritten('arm-restart', () => {
  selfRestart.arm(dataDir, { requestedAt: new Date().toISOString(), reason: 'fixture', requestedBy: 'fixture' });
  mark('restart-armed');
});
whenWritten('start-operator-work', () => {
  void trackOperatorWork(app, null, new Promise<void>((done) => whenWritten('end-operator-work', done)))
    .then(() => mark('operator-work-ended'));
  mark('operator-work-started');
});

const channelMessage = { type: 'mcpl:channel-incoming', channelId: 'fixture:1' };
whenWritten('receive-event', () => {
  trace({ type: 'process:received', processEvent: { type: 'tool-result', callId: 'c1' } });
  trace({ type: 'process:received', processEvent: channelMessage });
  mark('event-received');
});
whenWritten('complete-event', () => {
  trace({ type: 'process:completed', processEvent: channelMessage });
  mark('event-completed');
});

const BAD_COUNTS: Record<string, () => unknown> = {
  threw: () => { throw new Error('the save failed'); },
  nan: () => NaN, infinite: () => Infinity, negative: () => -1, fraction: () => 0.5,
  nothing: () => undefined, null: () => null, text: () => '0', false: () => false, bigint: () => 0n,
  promise: async () => 0, 'rejected-promise': async () => { throw new Error('an async reporter failed'); },
};
const extensionWork = newExtensionWork();
if (config === 'extension-work') {
  extensionWork.loaded.push(
    { extensionName: 'worker', reporters: [() => { mark('extension-asked'); return held('first-count') ? 1 : 0; }, () => (held('second-count') ? 2 : 0)] },
    { extensionName: 'other', reporters: [() => {
      const kind = Object.keys(BAD_COUNTS).find((each) => held(`count-${each}`));
      return kind === undefined ? 0 : BAD_COUNTS[kind]!();
    }] },
  );
  if (existsSync(at('silent-extension'))) extensionWork.loaded.push({ extensionName: 'silent', reporters: [] });
}

let storeClosed = false;
const pushEvent = (event: { content?: string }): void => {
  appendFileSync(at('pushes'), `${event.content}\n`);
  trace({ type: 'process:received', processEvent: event });
  if (event.content === 'slow') {
    whenWritten('release-text', () => {
      trace({ type: 'process:completed', processEvent: event });
    });
    return;
  }
  trace({ type: 'process:completed', processEvent: event });
};

const whileHeld = async (kind: string): Promise<void> => {
  mark(`reached-${kind}`);
  while (held(kind)) await Bun.sleep(10);
};
const home = config === 'notices-home' ? homeNotices(dataDir) : null;
const alert = (kind: string): void => trace({ type: 'ops:alert', kind, agentName: 'fixture', message: 'fixture', timestamp: Date.now() });
whenWritten('raise-alert', () => { alert('hard-down'); mark('alert-raised'); });
const quotaMeter = {
  provider: 'fixture',
  refresh: async () => { await whileHeld('quota'); return null; },
  blockedUntil: () => undefined,
} as unknown as QuotaMeter;
const webUi = config === 'webui' ? new WebUiModule({ port: 0, host: '127.0.0.1', quotaMeter, staticDir: at('static') }) : null;
const workspace = {
  name: 'workspace',
  handleToolCall: async () => { await whileHeld('read'); return { success: true, data: { mounts: [], entries: [] } }; },
  readFileFromDisk: async () => { await whileHeld('file'); return { bytes: new Uint8Array(), realPath: 'x.txt' }; },
};
const contextManager = {
  getAllMessages: () => [],
  currentBranch: () => ({ id: 'b1', name: 'main' }),
  compile: async () => { await whileHeld('compile'); throw new Error('no context in this fixture'); },
};
const subagents = {
  name: 'subagent',
  getConcurrencyStatus: () => ({ active: 0, queued: 0 }),
  isSubagentAgent: () => false,
  onPeekStream: () => () => {},
  peek: async () => { await whileHeld('peek'); return []; },
};
const resident = { name: 'fixture', model: 'mock', state: { status: 'idle' as string }, getContextManager: () => contextManager };
const modules: Record<string, unknown> = {
  fleet: config === 'fleet' || existsSync(at('with-fleet')) ? { name: 'fleet' } : null,
  webui: webUi,
  workspace: webUi ? workspace : null,
  notices: home !== null ? home : config === 'busy-modules'
      ? Object.create(NoticesModule.prototype, {
        homeState: { value: () => null }, postsUnderWay: { value: () => (held('notices-post') ? 1 : 0) },
      })
      : null,
  'tts-relay': config === 'busy-modules'
    ? Object.create(TtsRelayModule.prototype, { interruptionsUnderWay: { value: () => (held('tts-interruption') ? 1 : 0) } })
    : null,
};

type Wake = { at?: number; kind: string; certain: boolean };
const wakesHeld = (kinds: readonly string[]): Wake[] => kinds.filter((kind) => held(`wake-${kind}`))
  .map((kind) => ({ at: Date.now() + 60_002, kind, certain: kind !== 'judge-batch' }));
const gateWakes = (names: string[]): Wake[] => {
  if (held('gate-wakes-throw')) throw new Error('injected unreadable gate wakes');
  return names.includes('fixture') ? wakesHeld(['debounce', 'judge-batch', 'self-wake', 'sleep-end', 'not-known-yet']) : [];
};
const upcomingWakes = (): Wake[] => {
  const due = Date.now() + 60_000;
  const reminders = Array.from({ length: held('reminders-eight') ? 8 : 1 }, (_, i) => ({ at: due + i / 10, kind: 'reminder', certain: true }));
  return [{ at: due, kind: 'heartbeat', certain: true }, ...reminders, ...wakesHeld(['queued', 'provider-hold']), ...gateWakes(['fixture'])].slice(0, 8);
};

const framework = {
  eventGate: {
    ...(held('gate-wakes-missing') ? {} : { upcomingWakes: gateWakes }),
    policiesInForce: () => [
      { name: 'quiet', match: {}, behavior: { debounce: 1000 } },
      ...(held('judge-rule') ? [{ name: 'judged', match: {}, behavior: { judge: { debounceMs: 1000 } } }] : []),
    ],
  },
  getAllAgents: () => {
    if (held('no-resident')) return [];
    resident.state.status = held('status') ? 'inferring' : 'idle';
    return [resident];
  },
  onTrace: (cb: (event: unknown) => void) => {
    listeners.push(cb);
    return () => { listeners = listeners.filter((each) => each !== cb); };
  },
  getHostModeStatus: () => ({
    quiesced: held('quiesced'),
    drained: !held('active-turn'),
    activeTurns: held('active-turn') ? 1 : 0,
    activeTurnAgents: held('active-turn') ? ['fixture'] : [],
    parkedAdmissions: held('parked') ? 1 : 0,
    gatedRequests: held('gated') ? 1 : 0,
    backgroundScripts: held('script') ? 1 : 0,
    deferredWrites: held('deferred') ? 1 : 0,
  }),
  getQueueDepth: () => (held('queue') ? 1 : 0),
  healthSnapshot: () => {
    if (held('unreadable')) throw new Error('injected unreadable health');
    return {
      gate: { inferring: held('gate') ? ['fixture'] : [], bufferedEvents: 0, judgeHeldEvents: 0 },
      pendingRequests: held('pending') ? 1 : 0,
      activeStreams: held('stream') ? ['fixture'] : [],
      agents: [{
        name: 'fixture',
        status: 'idle',
        turnAlive: false,
        retrying: held('retry') ? { attempt: 1 } : null,
        budgetHold: held('budget') ? { since: 0 } : null,
        providerAdmission: {
          primaryActive: false, primaryPending: false, auxiliaryInFlight: held('provider') ? 1 : 0, auxiliaryDeferred: 0,
          heldRequests: 0,
        },
        ...(held('heartbeat-server') ? {} : { upcomingWakes: upcomingWakes() }),
      }],
    };
  },
  getContextMaintenanceSnapshot: () => ({
    intervalMs: 1000, ticksPerPass: 1, history: [],
    current: held('maintenance') ? { startedAt: 0 } : null,
    agents: [{ agentName: 'fixture', ready: !held('not-ready') }],
  }),
  pushEvent,
  getAgent: () => resident,
  listMcplServers: () => [{
    id: HOME_SERVER, connected: true, toolPrefix: `mcpl--${HOME_SERVER}`,
    toolClasses: [{ tool: `mcpl--${HOME_SERVER}--send_message`, serverTool: 'send_message' }],
  }],
  getAllTools: () => [{ name: `mcpl--${HOME_SERVER}--send_message`, description: 'fixture', inputSchema: sendMessageSchema }],
  getSessionUsage: () => { throw new Error('no usage in this fixture'); },
  previewActivation: async () => { await whileHeld('preview'); return {}; },
  getAllModules: () => webUi ? [workspace, subagents] : held('subagent')
    ? [{ name: 'subagent', getConcurrencyStatus: () => ({ active: 1, queued: 0 }), isSubagentAgent: () => false }]
    : [],
  getModule: (name: string) => modules[name] ?? null,
  getStore: () => ({ isClosed: () => storeClosed }),
  stop(): Promise<void> {
    appendFileSync(at('stop-calls'), 'stop\n');
    void webUi?.stop();
    mark('stop-entered', String(extensionWork.stopClaimed));
    if (stopMode === 'reentrant') {
      trace({ type: 'inference:started', agentName: 'fixture' });
      process.emit('SIGTERM');
    }
    const finish = (): void => {
      if (stopMode === 'lost-alert') trace({ type: 'ops:alert', kind: 'store-held-lost', agentName: 'fixture' });
      if (stopMode !== 'store-open') storeClosed = true;
    };
    if (home !== null) {
      alert('quota-spent');
      mark('home-queued-in-stop', String(home.homeState()?.queued));
      return home.stop().then(finish);
    }
    if (stopMode === 'throws') return Promise.reject(new Error('injected framework stop failure'));
    if (stopMode === 'reentrant') return new Promise((done) => setTimeout(() => { finish(); done(); }, 300));
    if (stopMode === 'slow') {
      return new Promise((done) => whenWritten('release-stop', () => { finish(); done(); }));
    }
    finish();
    return Promise.resolve();
  },
};

const app = {
  recipe: { name: 'Idle stop test', agent: { name: 'fixture' }, ...(config === 'extensions' ? { extensions: { x: {} } } : {}),
    ...(config === 'extension-work' ? { extensions: { worker: {}, other: {} } } : {}),
    ...(config === 'conversations' ? { conversations: {} } : {}) },
  agentName: 'fixture',
  framework,
  extensionWork,
  credentials: null,
  frameworkSessionId: 'session-1',
  sessionManager: {
    getActiveSession: () => ({ id: 'session-1', name: 'first' }),
    findSession: () => null,
    createSession: () => ({ id: 'session-2', name: 'second' }),
    checkWritable: () => {},
    unsavedWarning: () => null,
  },
  branchState: { checkpoints: new Map(), undoStack: [], redoStack: [] },
  switchSession: () => whileHeld('session'),
  get switching(): boolean { return held('switching'); },
  set switching(_value: boolean) {},
};

if (home !== null) {
  let sent = 0;
  await home.start({
    callTool: async () => {
      await whileHeld('send');
      if (held('send-refused')) return { success: false, error: 'injected send failure' };
      return { success: true, data: [{ type: 'text', text: JSON.stringify({ result: 'success', id: ++sent }) }] };
    },
  } as never);
  home.setFramework(framework as never);
}
if (webUi) {
  await webUi.start({} as never);
  webUi.setApp(app as never);
  mark('web-port', String(__getSharedServerPortForTests()));
}
await runHeadless(app as unknown as AppContext, [
  ...(process.env.FIXTURE_EXIT_WHEN_IDLE === '1' ? ['--exit-when-idle'] : []),
  ...(process.env.FIXTURE_SOCKET_PATH ? ['--socket-path', process.env.FIXTURE_SOCKET_PATH] : []),
], { idleStopReadLimitMs: 300 });
