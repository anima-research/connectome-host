/**
 * `modules.dreams.dreaming.includeTunedOut`: generated dreams may draw on a
 * tune-out's traffic (the periphery), but never on an undone or
 * otherwise held row, a row a suppress rule hid, or a stored context
 * injection. A dream drawn from the periphery is `periphery: true` and
 * carries its channels' sensitivities.
 *
 * The record is read through a probe that marks rows as agent-framework
 * does for a resident primary (held-writes.ts asModuleRow): a tune-out's row
 * and a suppress rule's are both `heldFromResidents`, and, its window being
 * written down, both read `held` as an undone row does; the window lookup
 * (windowStatusOf) says `'out'` for the first two and `'undone'` for the
 * undone. The view is agent-framework's resident view (residentViewFilter).
 */
import { afterEach, describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { JsStore } from '@animalabs/chronicle';
import { ContextManager } from '@animalabs/context-manager';
import { residentViewFilter, type ModuleContext } from '@animalabs/agent-framework';
import type { NormalizedRequest, NormalizedResponse } from '@animalabs/membrane';
import { DreamsModule, readDreams } from '../src/modules/dreams-module.js';
import { validateRecipe } from '../src/recipe.js';
import {
  DEFAULT_DREAMING,
  PERIPHERY_MARK,
  PERIPHERY_NOTE,
  dreamEventsOf,
  dreamRequest,
  dreamSensitivities,
  tunedOutEvent,
  type RecordRow,
  type RowWindowStatus,
} from '../src/dreams/dreaming.js';

const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

const TUNE_OUT = { tuneOut: { epochId: 'ep1' } };
const SUPPRESSED = { suppressed: { rule: 'bots', eventType: 'message' } };
const INJECTION = { contextInjection: { agent: 'other', namespace: 'x', contentHash: 'h', part: 0, parts: 1 } };
const at = (channelId: string) => ({ channelId, serverId: 'discord' });

const row = (id: string, marks: Partial<RecordRow> = {}, metadata?: Record<string, unknown>): RecordRow =>
  ({ id, sequence: Number(id.slice(1)), participant: 'U', timestamp: new Date(0), content: [{ type: 'text', text: `event ${id}` } as { type: string }], ...marks, ...(metadata ? { metadata } : {}) });

describe('which rows are the periphery (tunedOutEvent, dreamEventsOf)', () => {
  // As agent-framework marks them for a resident whose window is written down.
  const rows: RecordRow[] = [
    row('r1'), // shown
    row('r2', { held: true, heldFromResidents: true }, { ...TUNE_OUT, ...at('noise') }), // a tune-out's: never presented, 'out'
    row('r3', { held: true }), // undone
    row('r4', { held: true, heldFromResidents: true }, { ...TUNE_OUT, ...at('noise') }), // a tune-out's row, but undone
    row('r5', { held: true, heldFromResidents: true }, { ...SUPPRESSED }), // a suppress rule's
    row('r6', { held: true, heldFromResidents: true }, { ...TUNE_OUT, ...SUPPRESSED }), // tuned out and suppressed
    row('r7', { held: true, heldFromResidents: true }, { ...TUNE_OUT, ...INJECTION }), // a stored injection
    row('r8', { heldFromResidents: true }), // held from residents with no stamp saying why
    row('r9', { heldFromResidents: true }, { ...TUNE_OUT }), // a tune-out's in a window still the record (legacy): not held
    row('r10', {}, { ...TUNE_OUT }), // gone from the record
  ];
  const status: Record<string, RowWindowStatus> = { r1: 'in', r2: 'out', r3: 'undone', r4: 'undone', r5: 'out', r6: 'out', r7: 'out', r8: 'out', r9: 'in', r10: 'absent' };
  const statusOf = (id: string) => status[id];

  test('includeTunedOut false (the default): as before, only what the agent is shown', () => {
    expect(DEFAULT_DREAMING.includeTunedOut).toBe(false);
    expect(dreamEventsOf(rows, DEFAULT_DREAMING, statusOf).map((e) => e.id)).toEqual(['r1']);
    expect(dreamEventsOf(rows, DEFAULT_DREAMING).map((e) => e.id)).toEqual(['r1']);
    expect(dreamEventsOf(rows, DEFAULT_DREAMING, statusOf).some((e) => e.periphery)).toBe(false);
  });

  test('includeTunedOut true: a tune-out\'s rows, marked periphery; never undone, suppressed, injections, or unstamped holds', () => {
    const events = dreamEventsOf(rows, { ...DEFAULT_DREAMING, includeTunedOut: true }, statusOf);
    expect(events.map((e) => e.id)).toEqual(['r1', 'r2', 'r9']);
    expect(events.map((e) => e.periphery ?? false)).toEqual([false, true, true]);
    expect(events[1]!.channels).toEqual(['noise', 'discord:noise']);
  });

  test('a held row is taken only when the window lookup says "out": without the lookup, or when it throws, never', () => {
    const settings = { ...DEFAULT_DREAMING, includeTunedOut: true };
    expect(dreamEventsOf(rows, settings).map((e) => e.id)).toEqual(['r1', 'r9', 'r10']);
    expect(dreamEventsOf(rows, settings, () => { throw new Error('unknown agent'); }).map((e) => e.id)).toEqual(['r1']);
    expect(tunedOutEvent(rows[1]!, 'out')).toBe(true);
    for (const s of ['in', 'undone', 'absent', undefined] as const) expect(tunedOutEvent(rows[1]!, s)).toBe(false);
  });

  test('channels still limit the periphery', () => {
    const events = dreamEventsOf(rows, { ...DEFAULT_DREAMING, includeTunedOut: true, channels: ['general'], unchanneled: true }, statusOf);
    expect(events.map((e) => e.id)).toEqual(['r1', 'r9']); // r2 is of "noise"
  });

  test('the request marks the periphery, and says what it is, only when there is any', () => {
    const events = dreamEventsOf(rows, { ...DEFAULT_DREAMING, includeTunedOut: true }, statusOf);
    const text = (r: NormalizedRequest) => (r.messages[0]!.content[0] as { text: string }).text;
    const withPeriphery = text(dreamRequest({ events, seeds: [] }, {}, DEFAULT_DREAMING, 'm'));
    expect(withPeriphery).toContain(PERIPHERY_NOTE);
    expect(withPeriphery).toContain(`[#2 · U · 1970-01-01 00:00 · ${PERIPHERY_MARK}] event r2`);
    expect(withPeriphery).toContain('[#1 · U · 1970-01-01 00:00] event r1');
    const without = text(dreamRequest({ events: events.filter((e) => !e.periphery), seeds: [] }, {}, DEFAULT_DREAMING, 'm'));
    expect(without).not.toContain(PERIPHERY_MARK);
  });
});

describe('a dream\'s sensitivity from its channels (dreamSensitivities)', () => {
  const general = new Set(['general']);
  test('every non-general sensitivity of the channels it is drawn from, with the recipe\'s', () => {
    const settings = { sensitivity: 'private', channelSensitivity: { 'discord:dm-*': 'people', budget: 'budget', general: 'general' } };
    expect(dreamSensitivities([{ channels: ['general', 'discord:general'] }], settings, general)).toEqual(['private']);
    expect(dreamSensitivities([{ channels: ['dm-alice', 'discord:dm-alice'], periphery: true }, { channels: ['budget'] }], settings, general))
      .toEqual(['private', 'people', 'budget']);
  });
  test('a periphery row of a channel with none is never unmarked; without channelSensitivity or periphery, as before', () => {
    expect(dreamSensitivities([{ channels: ['x'], periphery: true }], { sensitivity: 'general' }, general)).toEqual(['private']);
    expect(dreamSensitivities([{ channels: ['x'], periphery: true }], { sensitivity: 'general', channelSensitivity: { x: 'general' } }, general)).toEqual([]);
    expect(dreamSensitivities([{ channels: ['x'] }], { sensitivity: 'general' }, general)).toEqual([]);
    expect(dreamSensitivities([{ channels: ['x'] }], { sensitivity: 'private' }, general)).toEqual(['private']);
  });
  test('peripherySensitivity: what such a periphery row carries in place of "private"', () => {
    expect(DEFAULT_DREAMING.peripherySensitivity).toBe('private');
    expect(dreamSensitivities([{ channels: ['x'], periphery: true }], { sensitivity: 'general', peripherySensitivity: 'privado' }, general)).toEqual(['privado']);
    expect(dreamSensitivities([{ channels: ['x'], periphery: true }], { sensitivity: 'general', peripherySensitivity: 'general' }, general)).toEqual([]);
    // Only for a periphery row with no channel sensitivity, and only when `sensitivity` is general.
    expect(dreamSensitivities([{ channels: ['x'] }], { sensitivity: 'general', peripherySensitivity: 'privado' }, general)).toEqual([]);
    expect(dreamSensitivities([{ channels: ['x'], periphery: true }], { sensitivity: 'general', peripherySensitivity: 'privado', channelSensitivity: { x: 'budget' } }, general)).toEqual(['budget']);
    expect(dreamSensitivities([{ channels: ['x'], periphery: true }], { sensitivity: 'people', peripherySensitivity: 'privado' }, general)).toEqual(['people']);
  });
});

describe('DreamsModule with includeTunedOut', () => {
  /**
   * A record read as agent-framework reads it for a resident primary:
   * `window` is the rows its window holds; `undone` the rows taken out as
   * an undone turn's. Every other row is 'out' (stored, not presented).
   */
  async function record(window: (ids: Record<string, string>) => Set<string>, undone: (ids: Record<string, string>) => Set<string> = () => new Set()) {
    const dir = mkdtempSync(join(tmpdir(), 'dreams-periphery-'));
    dirs.push(dir);
    const store = JsStore.openOrCreate({ path: join(dir, 'store') });
    const cm = await ContextManager.open({ store });
    const state = { value: {} as unknown };
    const ids: Record<string, string> = {};
    const statusOf = (id: string): RowWindowStatus => (inWindow().has(id) ? 'in' : taken().has(id) ? 'undone' : 'out');
    const inWindow = () => window(ids);
    const taken = () => undone(ids);
    const ctx = {
      queryMessages: (filter: Parameters<ContextManager['queryMessages']>[0]) => {
        const r = cm.queryMessages(filter);
        return {
          ...r,
          messages: r.messages.map((m) => {
            const md = m.metadata as Record<string, unknown> | undefined;
            const fromResidents = !!md?.tuneOut || !!md?.suppressed;
            const held = statusOf(m.id) !== 'in';
            return { ...m, ...(fromResidents ? { heldFromResidents: true } : {}), ...(held ? { held: true } : {}) };
          }),
        };
      },
      viewKeeps: (m: { metadata?: unknown }) => residentViewFilter('Resident')(m as never),
      windowStatusOf: (id: string) => statusOf(id),
      addMessage: (participant: string, content: never, metadata?: Record<string, unknown>) => {
        const id = cm.addMessage(participant, content, metadata);
        ids[`dream:${id}`] = id;
        return id;
      },
      getState: () => structuredClone(state.value),
      setState: (v: unknown) => { state.value = structuredClone(v); },
    } as unknown as ModuleContext;
    const add = (key: string, participant: string, text: string, metadata?: Record<string, unknown>) => {
      ids[key] = cm.addMessage(participant, [{ type: 'text', text }], metadata);
    };
    return { cm, ctx, ids, add, close: async () => { await cm.close?.(); store.close?.(); } };
  }

  function dreamer() {
    const calls: NormalizedRequest[] = [];
    const complete = async (request: NormalizedRequest): Promise<NormalizedResponse> => {
      calls.push(request);
      return { content: [{ type: 'text', text: 'Title: Noise behind the wall\n\nI dream that someone behind the wall is talking about the release.' }], usage: { inputTokens: 900, outputTokens: 100 } } as unknown as NormalizedResponse;
    };
    return { complete, calls, user: (i = 0) => (calls[i]!.messages[0]!.content[0] as { text: string }).text };
  }

  const shownOnly = (ids: Record<string, string>) => new Set([ids.shown!]);

  async function scene(includeTunedOut: boolean | undefined, extra: Record<string, unknown> = {}) {
    const r = await record(shownOnly, (ids) => new Set([ids.undone!, ids.undoneTuned!]));
    r.add('shown', 'Alice', 'The release is on Friday', at('general'));
    r.add('tuned', 'Bot', 'in a background channel they argue about staging', { ...at('dm-ops'), ...TUNE_OUT });
    r.add('undone', 'Resident', 'an undone reply about the budget', at('general'));
    r.add('undoneTuned', 'Bot', 'an undone tune-out about the keys', { ...at('dm-ops'), ...TUNE_OUT });
    r.add('suppressed', 'Bot', 'a message hidden by a suppress rule', { ...at('general'), ...SUPPRESSED });
    r.add('tunedSuppressed', 'Bot', 'a tune-out that a suppress rule touched', { ...at('dm-ops'), ...TUNE_OUT, ...SUPPRESSED });
    r.add('injection', 'Other', 'another agent\'s stored injection', { ...TUNE_OUT, ...INJECTION });
    const d = dreamer();
    const dreaming = { ...(includeTunedOut === undefined ? {} : { includeTunedOut }), ...extra };
    const module = new DreamsModule({ complete: d.complete, model: 'm', primaryAgent: 'Resident', dreaming });
    await module.start(r.ctx);
    const result = await module.handleToolCall({ id: 'c', name: 'dream', input: {} });
    return { ...r, d, result };
  }

  const NEVER = ['an undone reply', 'an undone tune-out', 'hidden by a suppress rule', 'a suppress rule touched', 'stored injection'];

  test('false (and unset): the tune-out\'s traffic isn\'t drawn on; the dream is no periphery', async () => {
    for (const flag of [undefined, false]) {
      const s = await scene(flag);
      try {
        expect(s.result.success).toBe(true);
        const user = s.d.user();
        expect(user).toContain('The release is on Friday');
        expect(user).not.toContain('argue about staging');
        expect(user).not.toContain(PERIPHERY_MARK);
        for (const t of NEVER) expect(user).not.toContain(t);
        const f = readDreams(s.ctx).at(-1)!.fields;
        expect(f.periphery).toBeUndefined();
        expect(f.sensitivity).toBe('private');
        expect(f.basedOn!.events.map((e) => e.messageId)).toEqual([s.ids.shown]);
      } finally {
        await s.close();
      }
    }
  });

  test('true: the tune-out\'s row is drawn on, marked as the periphery; the dream is periphery: true with its channels\' sensitivity', async () => {
    const s = await scene(true, { channelSensitivity: { 'discord:dm-*': 'people' } });
    try {
      expect(s.result.success).toBe(true);
      const user = s.d.user();
      expect(user).toContain(PERIPHERY_NOTE);
      expect(user).toMatch(new RegExp(`\\[#\\d+ · Bot · [^\\]]* · ${PERIPHERY_MARK}\\] in a background channel they argue about staging`));
      expect(user).toMatch(/\[#\d+ · Alice · [^\]]*\d\] The release is on Friday/); // what the agent is shown: no mark
      for (const t of NEVER) expect(user).not.toContain(t);
      const f = readDreams(s.ctx).at(-1)!.fields;
      expect(f.periphery).toBe(true);
      expect(f.sensitivity).toBe('private; people');
      expect(f.basedOn!.events).toEqual([
        { messageId: s.ids.shown!, sequence: expect.any(Number) },
        { messageId: s.ids.tuned!, sequence: expect.any(Number), periphery: true },
      ]);
    } finally {
      await s.close();
    }
  });

  test('true with a general sensitivity: a dream of the periphery is still marked "private" unless its channel is said to be general', async () => {
    for (const [channelSensitivity, expected] of [[{}, 'private'], [{ 'dm-ops': 'general' }, undefined], [{ 'dm-ops': 'budget' }, 'budget']] as const) {
      const s = await scene(true, { sensitivity: 'general', channelSensitivity });
      try {
        const f = readDreams(s.ctx).at(-1)!.fields;
        expect(f.periphery).toBe(true);
        expect(f.sensitivity).toBe(expected);
      } finally {
        await s.close();
      }
    }
  });

  test('true with a general sensitivity and peripherySensitivity: a dream of the periphery carries it ("private" when unset)', async () => {
    for (const [peripherySensitivity, expected] of [['privado', 'privado'], ['people', 'people'], [undefined, 'private']] as const) {
      const s = await scene(true, { sensitivity: 'general', ...(peripherySensitivity ? { peripherySensitivity } : {}) });
      try {
        const f = readDreams(s.ctx).at(-1)!.fields;
        expect(f.periphery).toBe(true);
        expect(f.sensitivity).toBe(expected);
      } finally {
        await s.close();
      }
    }
  });

  test('true with only undone rows (tuned out or not): never drawn on, nothing to dream from', async () => {
    const r = await record(() => new Set(), (ids) => new Set([ids.undone!, ids.undoneTuned!]));
    try {
      r.add('undone', 'Resident', 'an undone reply about the budget', at('general'));
      r.add('undoneTuned', 'Bot', 'an undone tune-out about the keys', { ...at('dm-ops'), ...TUNE_OUT });
      const d = dreamer();
      const module = new DreamsModule({ complete: d.complete, model: 'm', primaryAgent: 'Resident', dreaming: { includeTunedOut: true } });
      await module.start(r.ctx);
      const result = await module.handleToolCall({ id: 'c', name: 'dream', input: {} });
      expect(result.success).toBe(false);
      expect(result.error).toContain('no events to dream from');
      expect(d.calls).toHaveLength(0);
    } finally {
      await r.close();
    }
  });

  test('true with only rows a suppress rule hid (tuned out too or not): never drawn on', async () => {
    const r = await record(() => new Set());
    try {
      r.add('suppressed', 'Bot', 'a message hidden by a suppress rule', { ...at('general'), ...SUPPRESSED });
      r.add('tunedSuppressed', 'Bot', 'a tune-out that a suppress rule touched', { ...at('dm-ops'), ...TUNE_OUT, ...SUPPRESSED });
      const d = dreamer();
      const module = new DreamsModule({ complete: d.complete, model: 'm', primaryAgent: 'Resident', dreaming: { includeTunedOut: true } });
      await module.start(r.ctx);
      const result = await module.handleToolCall({ id: 'c', name: 'dream', input: {} });
      expect(result.success).toBe(false);
      expect(result.error).toContain('no events to dream from');
      expect(d.calls).toHaveLength(0);
    } finally {
      await r.close();
    }
  });

  test('true without the window lookup: a held tune-out\'s row is not drawn on (it can\'t be told from an undone one)', async () => {
    const s = await record(shownOnly);
    try {
      s.add('shown', 'Alice', 'The release is on Friday');
      s.add('tuned', 'Bot', 'in a background channel they argue about staging', { ...at('dm-ops'), ...TUNE_OUT });
      const { windowStatusOf: _lookup, ...rest } = s.ctx as unknown as Record<string, unknown>;
      const ctx = rest as unknown as ModuleContext;
      const d = dreamer();
      const module = new DreamsModule({ complete: d.complete, model: 'm', primaryAgent: 'Resident', dreaming: { includeTunedOut: true } });
      await module.start(ctx);
      expect((await module.handleToolCall({ id: 'c', name: 'dream', input: {} })).success).toBe(true);
      expect(d.user()).not.toContain('argue about staging');
      expect(readDreams(ctx).at(-1)!.fields.periphery).toBeUndefined();
    } finally {
      await s.close();
    }
  });

  test('the recipe takes includeTunedOut (a boolean), channelSensitivity and peripherySensitivity', () => {
    const recipe = (dreaming: unknown) => validateRecipe({ name: 't', agent: { systemPrompt: 'x' }, modules: { dreams: { dreaming } } } as never);
    expect(() => recipe({ includeTunedOut: true, channelSensitivity: { 'discord:dm-*': 'people' } })).not.toThrow();
    expect(() => recipe({ includeTunedOut: 'yes' })).toThrow();
    expect(() => recipe({ channelSensitivity: { x: '' } })).toThrow();
    expect(() => recipe({ peripherySensitivity: 'privado' })).not.toThrow();
    expect(() => recipe({ peripherySensitivity: '' })).toThrow();
    expect(() => recipe({ labels: { title: 'Título', pattern: 'Patrón', peripheryMark: 'de reojo', redacted: '[oculto]' } })).not.toThrow();
    expect(() => recipe({ labels: { heading: 'x' } })).toThrow();
  });
});
