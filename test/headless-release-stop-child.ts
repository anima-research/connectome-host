/** A headless host on a real framework whose resident's quarantine release never answers. */
import { runHeadless } from '../src/headless.ts';
import type { AppContext } from '../src/index.ts';
import { quarantinedFramework } from './quarantine-fixture.ts';

const fx = await quarantinedFramework();
// As if queued on its compression-state lock for good.
fx.strategy.releaseCompressionRefusalQuarantine = () => new Promise(() => {});
await runHeadless({
  recipe: { name: 'Release Stop', agent: { name: 'resident' } },
  agentName: 'resident',
  framework: fx.framework,
} as unknown as AppContext, [], { releaseStopWaitMs: Number(process.env.RELEASE_STOP_WAIT_MS) });
