/**
 * The history tools, with dreams marked and filterable (`modules.history`
 * together with `modules.dreams`).
 *
 * agent-framework's HistoryModule reads the record, and dreams are rows of
 * the record (src/dreams/contract.ts), so its tools find them like any
 * event. This subclass, which the host uses instead when dreams are on, adds
 * to `extract`, `search` and `semantic_search`:
 *  - on every returned row: `isDream` (true/false) and, for a dream,
 *    `dreamSource`; on extract's and search's rows also `kind`
 *    ("dream" | "event"). semantic_search's hits already have a `kind`
 *    (message | summary), which stays as it is;
 *  - a `dreams` argument: "include" (default), "exclude" or "only".
 *
 * For `extract` over a range and for `search` the filter is applied before
 * the page is cut (agent-framework's HistoryModule.rowFilter), as the author filter is: `limit` counts the rows it
 * keeps, and `resume` goes on from there. For `semantic_search` and
 * `extract` around an id it applies to the page the framework returned, so
 * that page can be shorter than `limit`; the answer says how many it left
 * out with `dreamsLeftOut`.
 *
 * A dream placed in the agent's history (placement "history",
 * src/dreams/history.ts) is a stored row of its own beside the dream's row,
 * and is marked a dream as that row is. A dream row's text is given with
 * its tag bare (`<dream>`): the tag's attributes name where it came from,
 * which is kept in metadata alone (`dreamSource`, given for every source
 * but the one the agent was started with).
 *
 * With dreams in the conversation (placement "history" or "inline"), the
 * summaries `overview` returns can retell dreams; its answer says so
 * (`dreamsNote`). With dreams in a block of their own, compression never
 * sees them, so summaries hold none.
 */
import { HistoryModule, type ToolCall, type ToolDefinition, type ToolResult } from '@animalabs/agent-framework';
import type { ContextManager, StoredMessage } from '@animalabs/context-manager';
import { dreamFieldsOf, isDreamMessage } from '../dreams/contract.js';
import { isPlacedDream } from '../dreams/history.js';

/** A dream's row, or a dream placed in the agent's history. */
export function isDreamRow(m: Pick<StoredMessage, 'metadata'> | null | undefined): boolean {
  return isDreamMessage(m) || isPlacedDream(m?.metadata);
}

/** A dream tag's attributes (its id, source and title) left out of text a tool returns. */
export function bareDreamTags(text: string): string {
  return text.replace(/<dream\b[^>]*>/g, '<dream>');
}

export type DreamsFilter = 'include' | 'exclude' | 'only';
const FILTERED_TOOLS = new Set(['extract', 'search', 'semantic_search']);
const DREAMS_PROPERTY = {
  type: 'string',
  enum: ['include', 'exclude', 'only'],
  description:
    'Dreams in the results: "include" (default; each row says isDream), "exclude" (events only) or "only" ' +
    '(dreams only). extract (a range) and search apply it before limit, so a page is full while rows remain; ' +
    'semantic_search and extract around an id apply it to the page as read (dreamsLeftOut says how many).',
};
const DREAMS_SENTENCE =
  ' Rows that are dreams (scenes you dreamt, not events) carry isDream: true; "dreams" filters them.';

type Row = Record<string, unknown>;

/** INLINE_OVERVIEW_NOTE: what overview says when dreams are in the conversation. */
export const INLINE_OVERVIEW_NOTE =
  'Dreams are kept in the conversation here, so these summaries can retell dreams: a summary that says something ' +
  'was dreamt is a dream, not an event; check an event with extract or search (dreams: "exclude").';

export class DreamAwareHistoryModule extends HistoryModule {
  private dreamLookup: Pick<ContextManager, 'getMessage'> | null = null;
  private readonly placement: 'history' | 'block' | 'inline';

  constructor(options?: ConstructorParameters<typeof HistoryModule>[0], dreams: { placement?: 'history' | 'block' | 'inline' } = {}) {
    super(options);
    this.placement = dreams.placement ?? 'history';
  }

  /** extract (a range) and search filter dreams before the page is cut (agent-framework's rowFilter). */
  protected override rowFilter(_tool: 'extract' | 'search', input: Readonly<Record<string, unknown>>): ((m: StoredMessage) => boolean) | null {
    if (input.dreams === 'exclude') return (m) => !isDreamRow(m);
    if (input.dreams === 'only') return (m) => isDreamRow(m);
    return null;
  }

  override bind(contextManager: ContextManager, ...rest: unknown[]): void {
    this.dreamLookup = contextManager;
    (super.bind as (...args: unknown[]) => void)(contextManager, ...rest);
  }

  override getTools(): ToolDefinition[] {
    return super.getTools().map((tool) => {
      if (!FILTERED_TOOLS.has(tool.name)) return tool;
      const schema = tool.inputSchema;
      return {
        ...tool,
        description: `${tool.description ?? ''}${DREAMS_SENTENCE}`,
        inputSchema: { ...schema, properties: { ...(schema.properties ?? {}), dreams: DREAMS_PROPERTY } },
      } as unknown as ToolDefinition;
    });
  }

  override async handleToolCall(call: ToolCall): Promise<ToolResult> {
    if (call.name === 'overview' && this.placement !== 'block') {
      const result = await super.handleToolCall(call);
      if (!result.success || !result.data || typeof result.data !== 'object') return result;
      return { ...result, data: { ...(result.data as Row), dreamsNote: INLINE_OVERVIEW_NOTE } };
    }
    if (!FILTERED_TOOLS.has(call.name)) return super.handleToolCall(call);
    const input = { ...((call.input ?? {}) as Row) };
    const filter = input.dreams ?? 'include';
    if (filter !== 'include' && filter !== 'exclude' && filter !== 'only') {
      return { success: false, isError: true, error: 'Nothing was read: "dreams" is "include", "exclude" or "only".' };
    }
    // `dreams` goes on to the framework's module, whose rowFilter reads it;
    // the page it returns is marked, and filtered again where it wasn't.
    input.dreams = filter;
    const result = await super.handleToolCall({ ...call, input });
    if (!result.success || !result.data || typeof result.data !== 'object') return result;
    return { ...result, data: this.markDreams(call.name, result.data as Row, filter) };
  }

  /** The answer's rows marked, and filtered by `filter`. */
  markDreams(tool: string, data: Row, filter: DreamsFilter): Row {
    const key = tool === 'extract' ? 'messages' : tool === 'search' ? 'matches' : 'hits';
    const rows = data[key];
    if (!Array.isArray(rows)) return data;
    let leftOut = 0;
    const kept: Row[] = [];
    for (const row of rows as Row[]) {
      const id = tool === 'semantic_search' ? row.messageId : row.id;
      const message = typeof id === 'string' ? this.dreamLookup?.getMessage(id) ?? null : null;
      const fields = dreamFieldsOf(message);
      const isDream = fields !== null || isPlacedDream(message?.metadata);
      if ((filter === 'exclude' && isDream) || (filter === 'only' && !isDream)) {
        leftOut++;
        continue;
      }
      kept.push({
        ...(fields ? bareTagsOf(row) : row),
        ...(tool === 'semantic_search' ? {} : { kind: isDream ? 'dream' : 'event' }),
        isDream,
        ...(fields && fields.source !== 'seed' ? { dreamSource: fields.source } : {}),
      });
    }
    return {
      ...data,
      [key]: kept,
      ...(typeof data.returned === 'number' ? { returned: kept.length } : {}),
      ...(leftOut > 0 ? { dreamsLeftOut: leftOut } : {}),
    };
  }
}

/** A dream row's returned text (content, raw or flat, and snippets) with its tags bare (bareDreamTags). */
function bareTagsOf(row: Row): Row {
  const out: Row = { ...row };
  for (const key of ['content', 'snippet', 'text']) {
    const v = out[key];
    if (typeof v === 'string') out[key] = bareDreamTags(v);
    else if (Array.isArray(v)) {
      out[key] = v.map((b) => (b && typeof b === 'object' && typeof (b as Row).text === 'string'
        ? { ...(b as Row), text: bareDreamTags((b as Row).text as string) }
        : b));
    }
  }
  return out;
}
