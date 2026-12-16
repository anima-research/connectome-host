import type { AgentFramework } from '@animalabs/agent-framework';
import { FleetModule } from './modules/fleet-module.js';
import type { ExtensionRegistry } from './extensions.js';
import { stopAfterFailedSetup } from './stop-after-failed-setup.js';
import { auditBeforeCommit } from './update/audit-stores.js';
import { commitRelease, currentForStart, type ReleaseHere } from './update/host.js';
import { resumeIfSwitch, resumeLeftChildren } from './update/quiesce.js';

export async function startFramework(
  framework: Pick<AgentFramework, 'start' | 'stop' | 'getStore' | 'getModule' | 'listMcplServers' | 'notifyOps' | 'quiesce' | 'resume' | 'getHostModeStatus'>,
  here: ReleaseHere | null,
  trial?: { dataDir: string; activeStore: string; places: () => string[] | null; extensions?: ExtensionRegistry },
): Promise<void> {
  if (here !== null) {
    let moved: { from: string } | undefined;
    try {
      const current = currentForStart(here.root);
      const onTrial = current !== null && current !== here.release;
      // A framework that starts before its slow servers have connected lists them as `connecting`,
      // and the commit would take one for a server that failed. Each connect has its own time limit.
      while (onTrial && framework.listMcplServers().some((server) => (server as { connecting?: boolean }).connecting)) await Bun.sleep(100);
      if (trial !== undefined && onTrial) {
        await auditBeforeCommit(trial.dataDir, trial.activeStore, current, trial.places, framework.notifyOps.bind(framework), trial.extensions);
      }
      moved = commitRelease(here, {
        unconnectedServers: () => framework.listMcplServers().filter((server) => !server.connected && !server.closedTab).map((server) => server.id),
      });
    } catch (error) {
      await stopAfterFailedSetup(framework);
      throw error;
    }
    if (moved !== undefined) {
      console.log(`[update] ${here.release} is now the release the install at ${here.root} runs on (it was ${moved.from}).`);
    }
  }
  framework.start();
  const resumed = await resumeIfSwitch(framework);
  if (resumed.refused) framework.notifyOps('update-quiesce-stays', 'host', `This host's switch quiesce didn't end: ${resumed.why}`);
  const fleet = framework.getModule('fleet');
  if (fleet instanceof FleetModule) {
    void resumeLeftChildren(fleet, fleet.runningChildren());
    fleet.launchAutoStart();
  }
}
