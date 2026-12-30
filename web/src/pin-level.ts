/** The deepest level the server takes (isClientMessage's `pin-add`). */
export const MAX_PIN_LEVEL = 32;

/** The level typed into the Pins panel, or undefined when it isn't one. Blank
 *  isn't level 0, which would pin the messages raw. */
export function pinLevel(text: string): number | undefined {
  const n = text.trim() === '' ? NaN : Number(text);
  return Number.isSafeInteger(n) && n >= 0 && n <= MAX_PIN_LEVEL ? n : undefined;
}
