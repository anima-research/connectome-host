/**
 * What a composer's Send does with its text: whether it may go to the host
 * now, and whether the composer keeps it. For any composer on this page's
 * wire; what a row in the transcript looks like is the caller's.
 */
import type { WebUiClientMessage } from '@conhost/web/protocol';
import type { WireClient } from './wire.js';

type SendingWire = Pick<WireClient, 'fullAuthority' | 'send'>;

/** One composer's text, and the text it last failed to send (null: none). */
export interface ComposerDraft {
  setDraft(text: string): void;
  setUnsent(text: string | null): void;
}

/** Sends the frame made from the composer's `text` if the host takes operator
 *  frames from this page now, and clears the composer only then. True when an
 *  open socket took the frame: only then is there anything to show as sent. */
export function sendFromComposer(
  wire: SendingWire, composer: ComposerDraft, text: string, frame: WebUiClientMessage,
): boolean {
  const sent = wire.fullAuthority() && wire.send(frame);
  composer.setUnsent(sent ? null : text);
  if (sent) composer.setDraft('');
  return sent;
}

/** The note beside a composer that still holds the text it failed to send,
 *  and null once that text is edited or sent. */
export function unsentNote(wire: Pick<WireClient, 'observerState'>, unsent: string | null, draft: string): string | null {
  if (unsent === null || unsent !== draft.trim()) return null;
  // The host asks only a page without full authority to sign in, so one that
  // is signing in is at most an observer.
  return wire.observerState() === 'none'
    ? "Not sent: the host wasn't connected or ready. Your text is still here; send it again once the host is ready."
    : "Not sent: this page is read-only, so the host takes no messages from it. Your text is still here.";
}

/** The frame the host's own chat sends for a text, and the row it shows for
 *  it (null: none, as a command's answer is its row). `note` is what the page
 *  shows of whether the host notes a message to this child for its agent;
 *  where it does, the host's note is the message's only row. */
export function operatorFrame(text: string, note?: boolean): { frame: WebUiClientMessage; row: string | null } {
  if (text.startsWith('/')) return { frame: { type: 'command', command: text }, row: null };
  const route = parseRoute(text);
  if (route) {
    return {
      frame: { type: 'route-to-child', ...route, ...(note === undefined ? {} : { note }) },
      row: note === true ? null : `→ @${route.childName}: ${route.content}`,
    };
  }
  return { frame: { type: 'user-message', content: text }, row: text };
}

/** The child an `@child` text is for, and what it says to it. */
export function parseRoute(input: string): { childName: string; content: string } | null {
  const trimmed = input.trimStart();
  if (!trimmed.startsWith('@') || trimmed.startsWith('@@')) return null;
  const m = /^@([a-zA-Z0-9_.-]+)(?::|\s)\s*([\s\S]+)$/.exec(trimmed);
  if (!m) return null;
  const content = m[2]!.trim();
  if (!content) return null;
  return { childName: m[1]!, content };
}
