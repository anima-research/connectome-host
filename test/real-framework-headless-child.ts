import { existsSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { AgentFramework } from '@animalabs/agent-framework';
import { Membrane, MockAdapter, NativeFormatter } from '@animalabs/membrane';
import { holdBootTraces } from '../src/boot-traces.ts';
import { HOME_SERVER, homeNotices } from './idle-stop-notice-home.ts';
import { runHeadless } from '../src/headless.ts';
import type { AppContext } from '../src/index.ts';
import { TuiModule } from '../src/modules/tui-module.ts';
import { WebUiModule, __getSharedServerPortForTests } from '../src/modules/web-ui-module.ts';

const dataDir = process.env.DATA_DIR!;
const heldProcessing = {
  name: 'held-processing',
  async start() {},
  async stop() {},
  getTools: () => [],
  async handleToolCall() { return { success: false, error: 'no tools' }; },
  async onProcess(event: { type: string }) {
    if (event.type === 'boot-work') {
      writeFileSync(join(dataDir, 'boot-work-started'), '');
      await Bun.sleep(3_000);
      writeFileSync(join(dataDir, 'boot-work-done'), '');
      return { requestInference: true, addMessages: [{ participant: 'user', content: [{ type: 'text', text: 'work' }] }] };
    }
    if (event.type !== 'external-message') return {};
    await Bun.sleep(900);
    writeFileSync(join(dataDir, 'processed-at'), String(Date.now()));
    return {};
  },
};
const gathering = {
  name: 'gathering',
  async start() {},
  async stop() {
    writeFileSync(join(dataDir, 'module-stopping'), '');
    while (existsSync(join(dataDir, 'hold-module-stop'))) await Bun.sleep(10);
  },
  getTools: () => [],
  async handleToolCall() { return { success: false, error: 'no tools' }; },
  async onProcess() { return {}; },
  async gatherContext() {
    writeFileSync(join(dataDir, 'gathering'), '');
    while (!existsSync(join(dataDir, 'release-gather'))) await Bun.sleep(10);
    return [];
  },
};
const webUi = process.env.FIXTURE_WEB_UI ? new WebUiModule({ port: 0, host: '127.0.0.1' }) : null;
const gated = process.env.FIXTURE_GATE;
const rule = gated === 'debounce' ? { debounce: 60_000 } : gated === 'judge' ? { judge: { debounceMs: 60_000 } } : gated === 'self-wake' || gated === 'open' ? 'always' : null;
const heartbeatServer = process.env.FIXTURE_HEARTBEAT_SERVER;
const homeServer = process.env.FIXTURE_HOME_SERVER;
const home = homeServer ? homeNotices(dataDir) : null;
const mcplServers = [
  ...(heartbeatServer ? [{ id: 'heartbeat', command: process.execPath, args: [heartbeatServer, '--stdio'] }] : []),
  ...(homeServer ? [{ id: HOME_SERVER, command: process.execPath, args: [homeServer] }] : []),
];
const framework = await AgentFramework.create({
  storePath: join(dataDir, 'store'),
  membrane: new Membrane(new MockAdapter({ defaultResponse: 'heard' }), { formatter: new NativeFormatter() }),
  agents: [{ name: 'resident', model: 'mock', systemPrompt: 'test', maxTokens: 64 }],
  modules: [heldProcessing as never, ...(webUi ? [webUi, gathering as never] : []), ...(home ? [home] : []), ...(rule !== null ? [new TuiModule()] : [])],
  ...(mcplServers.length > 0 ? { mcplServers } : {}),
  ...(rule !== null ? { gate: { config: { policies: [{ name: 'held', match: { scope: ['external-message'] }, behavior: rule }] } } } : {}),
});
const boot = process.env.FIXTURE_BOOT;
const bootTraces = boot ? holdBootTraces(framework) : undefined;
if (boot === 'throws' || boot === 'throws-then-later') {
  const inner = framework as unknown as { handleProcessEvent(event: { type: string }): Promise<void> };
  const handle = inner.handleProcessEvent.bind(framework);
  inner.handleProcessEvent = async (event) => {
    if (event.type === 'boot-throws') {
      writeFileSync(join(dataDir, 'boot-threw'), '');
      throw new Error('the store refused the event');
    }
    return handle(event);
  };
}
framework.start();
home?.setFramework(framework);
if (home) {
  const raising = setInterval(() => {
    if (!existsSync(join(dataDir, 'raise-alert'))) return;
    clearInterval(raising);
    for (const kind of ['hard-down', 'quota-spent']) framework.notifyOps(kind, 'fixture', 'fixture');
  }, 10);
}
let completed = 0;
framework.onTrace((event) => {
  if ((event as { type?: string }).type === 'inference:started') writeFileSync(join(dataDir, 'turn-started'), '');
  if ((event as { type?: string }).type === 'process:completed') completed++;
});
if (boot === 'throws' || boot === 'throws-then-later') {
  framework.pushEvent({ type: 'boot-throws' } as never);
  while (!existsSync(join(dataDir, 'boot-threw'))) await Bun.sleep(5);
  if (boot === 'throws-then-later') {
    framework.pushEvent({ type: 'boot-noop' } as never);
    while (completed < 1) await Bun.sleep(5);
  }
} else if (boot) {
  const before = boot === 'overflow' ? 510 : 0;
  for (let i = 0; i < before; i++) framework.pushEvent({ type: 'boot-noop' } as never);
  while (completed < before) await Bun.sleep(5);
  framework.pushEvent({ type: 'boot-work' } as never);
  while (!existsSync(join(dataDir, 'boot-work-started'))) await Bun.sleep(5);
}
if (gated === 'self-wake') {
  (framework as unknown as { eventGate: { armSelfWake(agent: string, seconds: number): unknown } }).eventGate.armSelfWake('resident', 120);
}
if (heartbeatServer) {
  const [agent] = (framework.healthSnapshot() as { agents: Array<{ upcomingWakes?: unknown }> }).agents;
  writeFileSync(join(dataDir, 'health-wakes'), agent!.upcomingWakes === undefined ? 'left out' : 'listed');
}
const app = {
  recipe: { name: 'Real framework test', agent: { name: 'resident' } },
  agentName: 'resident',
  framework,
  bootTraces,
  frameworkSessionId: 'session-1',
  sessionManager: { getActiveSession: () => null, findSession: () => null },
  branchState: { checkpoints: new Map(), undoStack: [], redoStack: [] },
} as unknown as AppContext;
if (webUi) {
  webUi.setApp(app);
  writeFileSync(join(dataDir, 'web-port'), String(__getSharedServerPortForTests()));
}
await runHeadless(app);
