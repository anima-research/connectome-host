/** The deepest level the server takes over the WebSocket (isClientMessage's
 *  `pin-add`). */
export const MAX_PIN_LEVEL = 32;

/** The level fields of a `pin-add` for the panel's choice, or undefined when
 *  the text typed in isn't a level. Blank isn't level 0, which would pin the
 *  messages raw. */
export function pinBound(mode: 'raw' | 'max' | 'at', text: string): { level?: number; maxLevel?: number } | undefined {
  if (mode === 'raw') return {};
  const n = text.trim() === '' ? NaN : Number(text);
  if (!Number.isSafeInteger(n) || n < 0 || n > MAX_PIN_LEVEL) return undefined;
  return mode === 'at' ? { level: n } : { maxLevel: n };
}
