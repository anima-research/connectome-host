import { existsSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { PassthroughStrategy } from '@animalabs/context-manager';
import type { ExtensionApi } from '../../src/extensions.ts';
import { selfRestart } from '../../src/self-restart.ts';

let loads = 0;

export function register(api: ExtensionApi, config: Record<string, unknown>): void {
  const at = (name: string): string => join(String(config.dir), name);
  const mark = (name: string, text = ''): void => writeFileSync(at(name), text);
  const load = ++loads;
  let atWork = 0;
  if (config.reports === 'counter') api.reportWork(() => atWork);
  if (config.reports === 'rejects') {
    api.reportWork((async () => { throw new Error('an async reporter failed'); }) as unknown as () => number);
  }

  const work = async (name: string): Promise<void> => {
    if (api.stopClaimed) {
      mark(`${name}-turned-away`);
      return;
    }
    atWork++;
    mark(`${name}-started`);
    try {
      while (!existsSync(at(`release-${name}`))) await Bun.sleep(5);
      mark(`${name}-saved`);
    } finally {
      atWork--;
    }
  };

  let strategies = 0;
  let due: string | null = null;
  class ReportingStrategy extends PassthroughStrategy {
    readonly review = `review-${load}-${++strategies}`;
    readonly timer = setInterval(() => {
      if (due !== null) {
        void work(due);
        due = null;
      }
      if (existsSync(at('arm-restart')) && !selfRestart.isArmed()) {
        selfRestart.arm(String(config.dir), { requestedAt: new Date().toISOString(), reason: 'fixture restart' });
      }
      if (existsSync(at('ask-held')) && !existsSync(at('held-by'))) {
        mark('held-by.tmp', JSON.stringify(selfRestart.heldBy()));
        renameSync(at('held-by.tmp'), at('held-by'));
      }
      if (existsSync(at(`start-${this.review}`)) && !existsSync(at(`${this.review}-started`))) void work(this.review);
    }, 5);
  }
  api.registerStrategy('reporting', () => new ReportingStrategy());
  api.registerModule(({ strategyFactory }) => ({
    name: 'reporting',
    getTools: () => [],
    async start() { strategyFactory(); mark(`load-${load}`); },
    async handleToolCall() { return { success: false, error: 'no tools' }; },
    async onProcess() { return {}; },
    async stop() {
      mark(`stop-${load}`, String(api.stopClaimed));
      due = `late-${load}`;
      await Bun.sleep(50);
    },
  }));
}
