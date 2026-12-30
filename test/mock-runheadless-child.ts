import { readFileSync } from 'node:fs';
import { runHeadless } from '../src/headless.ts';
import type { AppContext } from '../src/index.ts';

const recipe = JSON.parse(readFileSync(process.argv[2]!, 'utf-8')) as { name: string; agent: { name: string } };

const listeners = new Set<(event: unknown) => void>();

await runHeadless({
  recipe,
  framework: {
    getAllAgents: () => [{ name: recipe.agent.name, state: { status: 'idle' } }],
    getAllModules: () => [],
    getHostModeStatus: () => ({ drained: true, activeTurnAgents: [], parkedAdmissions: 0, gatedRequests: 0, backgroundScripts: 0 }),
    getQueueDepth: () => 0,
    onTrace: (listener: (event: unknown) => void) => {
      listeners.add(listener);
      return () => { listeners.delete(listener); };
    },
    /** A text sent to this child raises an ops alert, then ends a tool call. */
    pushEvent: () => {
      const agentName = recipe.agent.name;
      for (const event of [
        { type: 'ops:alert', kind: 'compression-quarantine', agentName, message: '3 chunk(s) held' },
        { type: 'tool:completed', agentName, tool: 'after-alert' },
      ]) for (const listener of listeners) listener(event);
    },
    async stop() {},
  },
} as unknown as AppContext, process.argv.slice(2));
