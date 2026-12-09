/**
 * The Web UI's Dreams tab: the dreams and the future modules as they
 * stand, read-only.
 *
 *   GET /debug/dreams-future
 *
 * Operator-only (basic auth, or the full session it mints; an observer's
 * 'debug' scope isn't enough): the dreams are given whole, sensitive ones
 * included, each with its sensitivity as the agent's block marks it, since
 * the one reading is the agent's owner. Nothing is written, no block is
 * rebuilt, and no compressionMark is read.
 */
import type { DreamsSnapshot } from '../modules/dreams-module.js';
import type { FutureSnapshot } from '../modules/future-module.js';

export interface DreamsFuturePayload {
  generatedAt: string;
  /** null where the recipe has no modules.dreams. */
  dreams: DreamsSnapshot | null;
  /** null where the recipe has no modules.future. */
  future: FutureSnapshot | null;
}

type ModuleSource = { getModule?: (name: string) => unknown } | null | undefined;

export function buildDreamsFuture(framework: ModuleSource, now: Date = new Date()): DreamsFuturePayload {
  const moduleOf = <T>(name: string) => {
    const m = framework?.getModule?.(name) as { snapshot?: () => T } | null | undefined;
    return m && typeof m.snapshot === 'function' ? m.snapshot() : null;
  };
  return {
    generatedAt: now.toISOString(),
    dreams: moduleOf<DreamsSnapshot>('dreams'),
    future: moduleOf<FutureSnapshot>('future'),
  };
}
