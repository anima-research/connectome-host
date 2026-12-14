import { afterEach, describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { JsStore } from '@animalabs/chronicle';
import { ContextManager } from '@animalabs/context-manager';
import { HistoryModule } from '@animalabs/agent-framework';
import { DreamAwareHistoryModule } from '../src/modules/dream-aware-history.js';
import { importDreams, type DreamWriter } from '../src/dreams/import.js';
import { dreamContent, dreamMetadata } from '../src/dreams/contract.js';

const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

async function boundHistory() {
  const dir = mkdtempSync(join(tmpdir(), 'dream-history-'));
  dirs.push(dir);
  const store = JsStore.openOrCreate({ path: join(dir, 'store') });
  const cm = await ContextManager.open({ store });
  cm.addMessage('User', [{ type: 'text', text: 'Discussed the release at the sync' }]);
  importDreams(cm as unknown as DreamWriter, [{ id: 'S001', title: 'Release', text: 'I dream of a release without a deadline' }]);
  cm.addMessage('Dream', dreamContent('Release in a dream, a second time', { source: 'night' }), dreamMetadata({ source: 'night' }));
  cm.addMessage('Resident', [{ type: 'text', text: 'Release postponed' }]);
  const history = new DreamAwareHistoryModule();
  history.bind(cm);
  return { history, close: async () => { await cm.close?.(); store.close?.(); } };
}

type Row = Record<string, unknown>;
const call = (history: HistoryModule, name: string, input: Row) => history.handleToolCall({ id: 'c', name, input });

describe('DreamAwareHistoryModule', () => {
  test('adds a "dreams" filter to extract, search and semantic_search, and nothing to the rest', () => {
    const history = new DreamAwareHistoryModule();
    const plain = new HistoryModule();
    const tools = new Map(history.getTools().map((t) => [t.name, t]));
    const before = new Map(plain.getTools().map((t) => [t.name, t]));
    for (const name of ['extract', 'search']) {
      const props = (tools.get(name)!.inputSchema as { properties: Row }).properties;
      expect(props.dreams).toMatchObject({ enum: ['include', 'exclude', 'only'] });
      expect(tools.get(name)!.description).toContain('isDream');
    }
    for (const name of ['stats', 'overview']) expect(tools.get(name)).toEqual(before.get(name)!);
  });

  test('search marks every match, and filters dreams in or out', async () => {
    const { history, close } = await boundHistory();
    try {
      const all = await call(history, 'search', { query: 'Release', caseSensitive: false });
      expect(all.success).toBe(true);
      const matches = (all.data as { matches: Row[] }).matches;
      expect(matches.map((m) => [m.kind, m.isDream, m.dreamSource ?? null])).toEqual([
        // A seed dream's source isn't named to the agent (it stays in metadata).
        ['event', false, null], ['dream', true, null], ['dream', true, 'night'], ['event', false, null],
      ]);

      const events = await call(history, 'search', { query: 'Release', caseSensitive: false, dreams: 'exclude' });
      const eventData = events.data as { matches: Row[]; dreamsLeftOut?: number };
      expect(eventData.matches.every((m) => m.isDream === false)).toBe(true);
      expect(eventData.matches).toHaveLength(2);
      // Filtered before the page is cut (rowFilter): nothing left out of the page.
      expect(eventData.dreamsLeftOut).toBeUndefined();

      const dreams = await call(history, 'search', { query: 'Release', caseSensitive: false, dreams: 'only' });
      expect((dreams.data as { matches: Row[] }).matches.map((m) => m.dreamSource ?? null)).toEqual([null, 'night']);
    } finally {
      await close();
    }
  });

  test('extract marks rows and keeps "returned" in step with the filtered page', async () => {
    const { history, close } = await boundHistory();
    try {
      const r = await call(history, 'extract', { dreams: 'exclude' });
      expect(r.success).toBe(true);
      const data = r.data as { messages: Row[]; returned: number; dreamsLeftOut?: number };
      expect(data.returned).toBe(2);
      expect(data.messages).toHaveLength(2);
      expect(data.dreamsLeftOut).toBeUndefined();
      expect(data.messages.every((m) => m.kind === 'event')).toBe(true);
    } finally {
      await close();
    }
  });

  test('the filter is applied before the page is cut: a page of one is full past the rows it leaves out', async () => {
    const { history, close } = await boundHistory();
    try {
      // The record: an event, a seed dream, a night dream, an event.
      const first = await call(history, 'extract', { dreams: 'only', limit: 1 });
      const data = first.data as { messages: Row[]; resume?: Row };
      expect(data.messages.map((m) => [m.isDream, m.dreamSource ?? null])).toEqual([[true, null]]);
      expect(data.resume).toBeDefined();
      const next = await call(history, 'extract', { dreams: 'only', limit: 1, ...data.resume });
      expect((next.data as { messages: Row[] }).messages.map((m) => m.dreamSource)).toEqual(['night']);
      const found = await call(history, 'search', { query: 'Release', caseSensitive: false, dreams: 'exclude', limit: 2 });
      expect((found.data as { matches: Row[] }).matches.map((m) => m.isDream)).toEqual([false, false]);
    } finally {
      await close();
    }
  });

  test('overview says its summaries can retell dreams when dreams are inline, and nothing when in a block', async () => {
    const inline = new DreamAwareHistoryModule(undefined, { placement: 'inline' });
    const block = new DreamAwareHistoryModule(undefined, { placement: 'block' });
    const placed = new DreamAwareHistoryModule();
    const fake = { success: true, data: { spans: [] } };
    const orig = HistoryModule.prototype.handleToolCall;
    HistoryModule.prototype.handleToolCall = async function () { return fake as never; };
    try {
      expect(((await inline.handleToolCall({ id: 'c', name: 'overview', input: {} })).data as Row).dreamsNote).toContain('retell dreams');
      expect(((await block.handleToolCall({ id: 'c', name: 'overview', input: {} })).data as Row).dreamsNote).toBeUndefined();
      // Placed in the history (the default), dreams are compressed with it too.
      expect(((await placed.handleToolCall({ id: 'c', name: 'overview', input: {} })).data as Row).dreamsNote).toContain('retell dreams');
    } finally {
      HistoryModule.prototype.handleToolCall = orig;
    }
  });

  test('a dream placed in the history is a dream too, and a dream row\'s tag is given bare', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'dream-history-placed-'));
    const store = JsStore.openOrCreate({ path: join(dir, 'store') });
    const cm = await ContextManager.open({ store });
    try {
      cm.addMessage('User', [{ type: 'text', text: 'Release talk' }]);
      importDreams(cm as unknown as DreamWriter, [{ id: 'S001', title: 'Release', text: 'I dream of a release' }]);
      cm.addMessage('system_context:dreams', [{ type: 'text', text: '[dream · 08.12] I dream of a release again' }], {
        system: true, kind: 'context-injection',
        contextInjection: { agent: 'Resident', namespace: 'dreams', contentHash: 'h', part: 0, parts: 1 },
      });
      const history = new DreamAwareHistoryModule();
      history.bind(cm);
      const found = await call(history, 'search', { query: 'release', caseSensitive: false });
      const matches = (found.data as { matches: Row[] }).matches;
      expect(matches.map((m) => [m.kind, m.isDream])).toEqual([['event', false], ['dream', true], ['dream', true]]);
      const only = await call(history, 'extract', { dreams: 'only' });
      const rows = (only.data as { messages: Row[] }).messages;
      expect(rows).toHaveLength(2);
      const text = JSON.stringify(rows);
      expect(text).toContain('<dream>');
      expect(text).not.toContain('seed');
      expect((await call(history, 'extract', { dreams: 'exclude' })).data).toMatchObject({ returned: 1 });
    } finally {
      await cm.close?.();
      store.close?.();
    }
  });

  test('refuses an unknown filter, and passes other tools through', async () => {
    const { history, close } = await boundHistory();
    try {
      const bad = await call(history, 'search', { query: 'x', dreams: 'maybe' });
      expect(bad.success).toBe(false);
      const stats = await call(history, 'stats', {});
      expect(stats.success).toBe(true);
    } finally {
      await close();
    }
  });

  test('semantic hits keep their own kind and gain isDream', () => {
    const history = new DreamAwareHistoryModule();
    (history as unknown as { dreamLookup: unknown }).dreamLookup = {
      getMessage: (id: string) => (id === 'd1' ? { metadata: { kind: 'dream', dream: { source: 'seed' } } } : { metadata: {} }),
    };
    const out = history.markDreams('semantic_search', { hits: [
      { id: 'msg:d1', messageId: 'd1', kind: 'message' },
      { id: 'msg:e1', messageId: 'e1', kind: 'message' },
      { id: 'sum:1', messageId: null, kind: 'summary' },
    ] }, 'include');
    expect((out.hits as Row[]).map((h) => [h.kind, h.isDream, h.dreamSource ?? null])).toEqual([
      ['message', true, null], ['message', false, null], ['summary', false, null],
    ]);
  });
});
