import type { AgentFramework } from '@animalabs/agent-framework';
import { givenUp, stopFramework, type StoppableFramework } from './stop-framework.js';

export const CLEANUP_STOP_BUDGET_MS = 5_000;

export type FailedSetupFramework = StoppableFramework & {
  getStore(): Pick<ReturnType<AgentFramework['getStore']>, 'isClosed' | 'close'>;
};

export async function stopAfterFailedSetup(
  framework: FailedSetupFramework,
  onFailed?: () => void,
  context = 'setup failed',
): Promise<{ error: unknown } | undefined> {
  try {
    await stopFramework(framework, CLEANUP_STOP_BUDGET_MS);
  } catch (stopError) {
    onFailed?.();
    console.error(`[framework] stopping the framework after ${context}:`, stopError);
    // As in releaseFailedCreate, nobody can retry this stop. Release the store.
    const store = framework.getStore();
    if (!store.isClosed()) {
      try {
        store.close();
      } catch (closeError) {
        console.error('[framework] closing its store failed too:', closeError);
      }
    }
    const failed = { error: stopError };
    givenUp.set(framework, failed);
    return failed;
  }
}
