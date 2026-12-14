/**
 * What `modules.dreams` asks of the memory strategy (framework-strategy.ts).
 *
 * With `placement: 'history'` (the default) or 'block', dream rows are kept
 * out of the conversation the agent is sent and compressed: the strategy's
 * own `viewFilter` (context-manager's ContextStrategy.viewFilter, composed
 * with the manager's filter agent-framework sets) leaves them out, and the
 * dreams module shows them otherwise: placed once each in the agent's
 * history, as its own stored rows ('history', src/dreams/history.ts), or in
 * a block of their own ('block'). And with dreams on, compression
 * is told to keep a dream a dream (`dreamRecallRule`), since the agent still
 * speaks of its dreams, unless the recipe's strategy sets the rule itself.
 */
import * as contextManager from '@animalabs/context-manager';
import type { ContextStrategy, StoredMessage } from '@animalabs/context-manager';
import { isDreamMessage } from './contract.js';

export interface DreamsSettings {
  placement: 'history' | 'block' | 'inline';
}

/** `modules.dreams` as the strategy needs it, or null when dreams are off. */
export function dreamsSettings(value: unknown): DreamsSettings | null {
  if (value === undefined || value === false || value === null) return null;
  const own = typeof value === 'object' ? (value as { placement?: unknown }).placement : undefined;
  const placement = own === 'inline' || own === 'block' ? own : 'history';
  return { placement };
}

/** One identity for every strategy: context-manager caches a filtered listing per predicate. */
export const keepNonDreams = (message: StoredMessage): boolean => !isDreamMessage(message);

/** Whether the installed context-manager composes a strategy's own viewFilter. */
export function strategyViewFilterSupported(): boolean {
  return (contextManager as Record<string, unknown>).STRATEGY_VIEW_FILTER === true;
}

let warned = false;

/** Whether a placement keeps the dream rows themselves out of the conversation: 'history' and 'block'. */
export function keepsDreamRowsOut(settings: DreamsSettings | null): boolean {
  return !!settings && settings.placement !== 'inline';
}

/** Keep dream rows out of this strategy's view, for `placement: 'history'` and 'block'. */
export function applyDreamPlacement(strategy: ContextStrategy, settings: DreamsSettings | null): ContextStrategy {
  if (!keepsDreamRowsOut(settings)) return strategy;
  (strategy as ContextStrategy & { viewFilter?: (m: StoredMessage) => boolean }).viewFilter = keepNonDreams;
  if (!strategyViewFilterSupported() && !warned) {
    warned = true;
    console.warn(
      '[dreams] the installed @animalabs/context-manager predates a strategy\'s own viewFilter, so dreams will also ' +
      'appear among events in the conversation (and be compressed with it); upgrade context-manager for placement "history" or "block".',
    );
  }
  return strategy;
}
