import { DEFAULT_HOME_SEND_TIMEOUT_MS } from './modules/notice-home.js';
import { NoticesModule } from './modules/notices-module.js';

export type StoppableFramework = { stop(budgetMs?: number): Promise<void>; getModule(name: string): unknown };

/** Frameworks whose failed cleanup closed the store under a stop that hadn't finished, with that stop's failure. */
export const givenUp = new WeakMap<StoppableFramework, { error: unknown }>();

const DRAIN_TIMEOUT_MS = DEFAULT_HOME_SEND_TIMEOUT_MS + 1000; // Allow a little time for journal I/O.

/** AF stops modules and closes MCP connections in parallel. Give the home a
 * bounded head start while its connector is still open. */
export async function stopFramework(framework: StoppableFramework, budgetMs?: number): Promise<void> {
  // Its stop would wait again, now without a limit, for what the cleanup gave up on.
  const failed = givenUp.get(framework);
  if (failed) throw failed.error;
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const notices = framework.getModule?.('notices');
    if (notices instanceof NoticesModule) {
      const drained = await Promise.race([
        notices.drainHome().then(() => true),
        new Promise<boolean>(resolve => { timer = setTimeout(() => resolve(false), DRAIN_TIMEOUT_MS); }),
      ]);
      if (!drained) console.error(`[notices:home] drain before stop timed out after ${DRAIN_TIMEOUT_MS} ms; framework teardown proceeds. A pending write or send is not cancelled by the timeout and may complete or be lost.`);
    }
  } catch (error) {
    console.error(`[notices:home] drain before stop failed: ${error instanceof Error ? error.message : String(error)}; stopping anyway.`);
  } finally {
    clearTimeout(timer);
  }
  // Installed frameworks stop without a budget so pending journal I/O finishes.
  // Failed-setup cleanup supplies a budget for the framework's own teardown.
  await framework.stop(budgetMs);
}
