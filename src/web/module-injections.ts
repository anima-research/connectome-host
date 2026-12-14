/**
 * The system-position injections the host's modules gave each agent at their
 * latest gather, for the Context page's makeup.
 *
 * agent-framework appends a module's `system` injections (the dreams block,
 * the future block, …) to the system prompt after context-manager's compile,
 * so the compile's render stats (head, summaries, tail) never count them.
 * The host wraps each of its modules' gatherContext (wrapGatherContext) and
 * keeps, per agent and module, what the latest gather answered; a gather
 * made for a preview (`/debug/context?injections=1`, whilePreviewing) isn't
 * kept, so what is kept is what the latest turn's gather gave. Each kept
 * block is priced as context-manager's store prices a text block
 * (defaultTokenEstimator times the strategy's calibration multiplier, each
 * block rounded), the units the compile's segments are in.
 */
import { defaultTokenEstimator } from '@animalabs/context-manager';

export interface KeptInjection {
  module: string;
  namespace: string;
  /** The injection's text blocks, joined as the system prompt joins them (a line break). */
  text: string;
  /** Text blocks, each priced on its own. */
  blocks: string[];
  /** When the gather that gave it answered (ms). */
  at: number;
}

/** A segment of the makeup: one module's system injection. */
export interface InjectionSegment {
  module: string;
  namespace: string;
  /** Its name in the Web UI ("Dreams", "Future", or the namespace). */
  label: string;
  chars: number;
  tokens: number;
  gatheredAt: string;
}

/** The names the Web UI gives the namespaces it knows. */
export const INJECTION_LABELS: Readonly<Record<string, string>> = {
  dreams: 'Dreams',
  future: 'Future',
};

type Gather = (agentName: string) => Promise<unknown>;

export class InjectionLedger {
  /** agent → module → the injections its latest kept gather gave. */
  private readonly kept = new Map<string, Map<string, KeptInjection[]>>();
  private previews = 0;

  /**
   * Wraps a module's gatherContext so that each answer is kept. A module
   * without one is left as it is; one already wrapped isn't wrapped again.
   */
  wrap(module: { name: string; gatherContext?: Gather }): void {
    const gather = module.gatherContext;
    if (typeof gather !== 'function' || (gather as { [WRAPPED]?: true })[WRAPPED]) return;
    const ledger = this;
    const wrapped: Gather = async function (this: unknown, agentName: string) {
      const preview = ledger.previews > 0;
      const answer = await gather.call(this ?? module, agentName);
      if (!preview) ledger.record(agentName, module.name, answer);
      return answer;
    };
    (wrapped as { [WRAPPED]?: true })[WRAPPED] = true;
    module.gatherContext = wrapped;
  }

  /** Keeps a module's answer for an agent: its system injections, or none. */
  record(agentName: string, moduleName: string, answer: unknown, at = Date.now()): void {
    const system: KeptInjection[] = [];
    if (Array.isArray(answer)) {
      for (const entry of answer) {
        const e = entry as { namespace?: unknown; position?: unknown; content?: unknown };
        if (e?.position !== 'system' || !Array.isArray(e.content)) continue;
        const blocks = e.content
          .filter((b): b is { type: 'text'; text: string } => (b as { type?: unknown })?.type === 'text' && typeof (b as { text?: unknown }).text === 'string')
          .map((b) => b.text);
        if (blocks.length === 0) continue;
        system.push({
          module: moduleName,
          namespace: typeof e.namespace === 'string' && e.namespace ? e.namespace : moduleName,
          text: blocks.join('\n'),
          blocks,
          at,
        });
      }
    }
    let byModule = this.kept.get(agentName);
    if (!byModule) this.kept.set(agentName, (byModule = new Map()));
    if (system.length) byModule.set(moduleName, system);
    else byModule.delete(moduleName);
  }

  /** What the agent's latest kept gathers gave, in the order the modules were first kept. */
  injectionsFor(agentName: string): KeptInjection[] {
    return [...(this.kept.get(agentName)?.values() ?? [])].flat();
  }

  /** Runs a preview: gathers that start while it runs aren't kept. */
  async whilePreviewing<T>(run: () => Promise<T>): Promise<T> {
    this.previews++;
    try {
      return await run();
    } finally {
      this.previews--;
    }
  }
}

const WRAPPED = Symbol.for('connectome-host:injection-ledger-wrapped');
const LEDGER = Symbol.for('connectome-host:injection-ledger');

export function attachInjectionLedger(framework: object, ledger: InjectionLedger): void {
  (framework as Record<symbol, InjectionLedger>)[LEDGER] = ledger;
}

export function injectionLedgerOf(framework: unknown): InjectionLedger | null {
  if (!framework || typeof framework !== 'object') return null;
  return (framework as Record<symbol, InjectionLedger | undefined>)[LEDGER] ?? null;
}

/** A text block's price as context-manager's store gives it at this calibration. */
export function priceTextBlocks(blocks: readonly string[], multiplier = 1): number {
  const m = Number.isFinite(multiplier) && multiplier > 0 ? multiplier : 1;
  let tokens = 0;
  for (const text of blocks) tokens += Math.round(defaultTokenEstimator(text) * m);
  return tokens;
}

/** The makeup's segments for these injections, priced at the compile's calibration. */
export function injectionSegments(kept: readonly KeptInjection[], multiplier = 1): InjectionSegment[] {
  return kept.map((k) => ({
    module: k.module,
    namespace: k.namespace,
    label: INJECTION_LABELS[k.namespace] ?? k.namespace,
    chars: k.text.length,
    tokens: priceTextBlocks(k.blocks, multiplier),
    gatheredAt: new Date(k.at).toISOString(),
  }));
}
