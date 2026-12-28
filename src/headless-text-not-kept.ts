/** A text the framework completed without keeping: the module response that
 *  adds the message threw at the store (a full disk, an I/O error), so the
 *  framework's process:completed carries the fact only inside that module's
 *  response, as `threw`, and a client that reads completions as success never
 *  learns the message is gone (#831). */
export interface TextNotKept {
  content: string;
  corrId?: unknown;
  at: string;
  error: string;
}

type Completed = {
  type?: unknown;
  processEvent?: { type?: unknown; content?: unknown; metadata?: { corrId?: unknown } };
  responses?: Array<{ moduleName?: unknown; threw?: { at?: unknown; error?: unknown } }>;
};

/** The text a process:completed didn't keep, or null: a completion of
 *  anything but an external message, or one whose responses all applied, or
 *  one that threw after the message was added (the message is kept then). */
export function textNotKept(event: unknown): TextNotKept | null {
  const completed = event as Completed | null;
  if (completed?.type !== 'process:completed' || completed.processEvent?.type !== 'external-message') return null;
  const threw = completed.responses?.find((response) => typeof response?.threw?.at === 'string' && response.threw.at.startsWith('adding message'))?.threw;
  if (!threw) return null;
  const content = typeof completed.processEvent.content === 'string' ? completed.processEvent.content : '';
  const corrId = completed.processEvent.metadata?.corrId;
  return { content, ...(corrId === undefined ? {} : { corrId }), at: String(threw.at), error: String(threw.error ?? 'unknown error') };
}

/** One line when the store starts refusing messages, one when it takes them
 *  again with the count lost between: the framework prints two stack traces
 *  per message meanwhile, and nothing in words. */
export class StoreOutage {
  private open: { since: string; count: number } | null = null;
  constructor(private readonly log: (line: string) => void, private readonly now: () => Date = () => new Date()) {}

  failed(error: string): void {
    if (!this.open) {
      this.open = { since: this.now().toISOString(), count: 0 };
      this.log(`[host] the store refused a message (${error}); it and every message until the store takes writes again are not kept`);
    }
    this.open.count += 1;
  }

  kept(): void {
    if (!this.open) return;
    const { since, count } = this.open;
    this.open = null;
    this.log(`[host] the store takes writes again; ${count} message${count === 1 ? '' : 's'} since ${since} ${count === 1 ? 'was' : 'were'} not kept`);
  }
}
