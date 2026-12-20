import { existsSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { AgentFramework } from '@animalabs/agent-framework';
import { Membrane, MockAdapter, NativeFormatter } from '@animalabs/membrane';
import { holdBootTraces } from '../src/boot-traces.ts';
import { runHeadless } from '../src/headless.ts';
import type { AppContext } from '../src/index.ts';
import { TuiModule } from '../src/modules/tui-module.ts';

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
const gated = process.env.FIXTURE_GATE;
const rule = gated === 'debounce' ? { debounce: 60_000 } : gated === 'judge' ? { judge: { debounceMs: 60_000 } } : gated === 'self-wake' ? 'always' : null;
const framework = await AgentFramework.create({
  storePath: join(dataDir, 'store'),
  membrane: new Membrane(new MockAdapter({ defaultResponse: 'heard' }), { formatter: new NativeFormatter() }),
  agents: [{ name: 'resident', model: 'mock', systemPrompt: 'test', maxTokens: 64 }],
  modules: [heldProcessing as never, ...(rule !== null ? [new TuiModule()] : [])],
  ...(rule !== null ? { gate: { config: { policies: [{ name: 'held', match: { scope: ['external-message'] }, behavior: rule }] } } } : {}),
});
const boot = process.env.FIXTURE_BOOT;
const bootTraces = boot ? holdBootTraces(framework) : undefined;
framework.start();
let completed = 0;
framework.onTrace((event) => {
  if ((event as { type?: string }).type === 'inference:started') writeFileSync(join(dataDir, 'turn-started'), '');
  if ((event as { type?: string }).type === 'process:completed') completed++;
});
if (boot) {
  const before = boot === 'overflow' ? 510 : 0;
  for (let i = 0; i < before; i++) framework.pushEvent({ type: 'boot-noop' } as never);
  while (completed < before) await Bun.sleep(5);
  framework.pushEvent({ type: 'boot-work' } as never);
  while (!existsSync(join(dataDir, 'boot-work-started'))) await Bun.sleep(5);
}
if (gated === 'self-wake') {
  (framework as unknown as { eventGate: { armSelfWake(agent: string, seconds: number): unknown } }).eventGate.armSelfWake('resident', 120);
}
await runHeadless({
  recipe: { name: 'Real framework test', agent: { name: 'resident' } },
  agentName: 'resident',
  framework,
  bootTraces,
} as unknown as AppContext);
