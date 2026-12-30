import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { createChat, createChildChat, type Chat, type ChildChat } from '../web/src/chat.js';
import { commandRow, entryToMessage, takeWelcome } from '../web/src/transcript.js';
import type { FleetChildWire, WelcomeMessageEntry } from '../src/web/protocol.js';

type Sent = Record<string, any>;

const OLD = { code: 'unsupported' as const, message: "kid's history couldn't be read" };
const HERE = { sessionId: 's1', branchId: '1' };
const row = (index: number, participant: 'user' | 'assistant' | 'tool', text: string, more: object = {}): WelcomeMessageEntry => ({
  index, id: `r${index}`, participant, text, blocks: [{ kind: 'text', text }], ...more,
} as WelcomeMessageEntry);

describe("a fleet child's chat on the page", () => {
  let sent: Sent[];
  let chat: ChildChat;
  let other: ChildChat;

  const running = (connection = 1): FleetChildWire => ({ name: 'kid', state: 'running', connection, agent: 'kid-agent' });
  beforeEach(() => {
    sent = [];
    chat = createChildChat('kid', (message) => { sent.push(message); });
    other = createChildChat('sib', (message) => { sent.push(message); });
    chat.setState(running());
    other.setState({ ...running(), name: 'sib', agent: 'sib-agent' });
  });
  afterEach(() => {
    chat.dispose();
    other.dispose();
  });

  const asked = (): Sent => sent.filter((m) => m.type === 'request-history').at(-1)!;
  const answer = (entries: WelcomeMessageEntry[], more: Sent = {}, corrId = asked().corrId): void => chat.takeNewest({
    type: 'history-page', corrId, agent: 'kid-agent', ...HERE,
    startIndex: entries[0]?.index ?? 0, totalCount: (entries.at(-1)?.index ?? -1) + 1, entries, ...more,
  });
  const store = (entry: WelcomeMessageEntry, at: object = HERE): void => chat.takeEvent({ type: 'record:appended', ...at, entry });
  const token = (content: string, agentName = 'kid-agent', to = chat): void =>
    to.takeEvent({ type: 'inference:tokens', agentName, content, blockType: 'text' });
  const change = (at: object = HERE): void => chat.takeEvent({ type: 'record:changed', ...at });
  const end = (how = 'completed', error?: string): void => chat.takeEvent({ type: `inference:${how}`, agentName: 'kid-agent', error });
  /** The id that the last message was sent under. */
  const sentAs = (): string => sent.filter((m) => m.type === 'route-to-child').at(-1)!.corrId;
  const said = (from = chat): string[] => from.rows.map((m) => `${m.participant}${m.streaming ? '…' : ''}: ${m.text}`);
  const openWith = (...entries: WelcomeMessageEntry[]): void => {
    chat.open();
    chat.setShown(true);
    answer(entries);
  };

  test('nothing is read until the tab is opened, and then the newest rows once', () => {
    expect(sent).toEqual([]);
    chat.open();
    chat.open();
    expect(sent).toEqual([{ type: 'request-history', scope: 'kid', corrId: expect.any(String) }]);
    expect(chat.reading()).toBe(true);
    answer([row(3, 'user', 'hi'), row(4, 'assistant', 'hello')]);
    expect(chat.reading()).toBe(false);
    expect(said()).toEqual(['user: hi', 'assistant: hello']);
    expect(chat.history()).toEqual({ startIndex: 3, totalCount: 5 });
  });

  test('older rows go above the shown ones, page by page, and a page of a record that is gone does not', () => {
    openWith(row(4, 'user', 'four'), row(5, 'assistant', 'five'));
    chat.requestOlder(2);
    expect(asked()).toMatchObject({ scope: 'kid', beforeIndex: 4, limit: 2 });
    answer([row(2, 'user', 'two'), row(3, 'assistant', 'three')], { totalCount: 6 });
    chat.requestOlder(2);
    answer([row(0, 'user', 'zero'), row(1, 'assistant', 'one')], { totalCount: 6 });
    expect(chat.rows.map((m) => m.text)).toEqual(['zero', 'one', 'two', 'three', 'four', 'five']);
    chat.requestOlder(2);
    expect(sent).toHaveLength(3);

    answer([row(4, 'user', 'four')], { startIndex: 4 }, 'not-asked');
    change({ sessionId: 's2', branchId: '1' });
    answer([row(8, 'user', 'eight')], { sessionId: 's2', startIndex: 8 });
    chat.requestOlder(2);
    answer([row(7, 'user', 'seven of the last session')], { totalCount: 9 });
    expect(chat.rows.map((m) => m.text)).toEqual(['eight']);
    expect(chat.loading()).toBe(false);
  });

  test("a sent message goes to the child, shows at once, and is the record's row once stored", () => {
    openWith();
    chat.say('do it');
    expect(sent.at(-1)).toEqual({ type: 'route-to-child', childName: 'kid', content: 'do it', corrId: expect.any(String) });
    expect(said()).toEqual(['user: do it']);
    store(row(0, 'user', 'do it', { sentAs: sentAs() }));
    expect(said()).toEqual(['user: do it']);
    expect(chat.rows[0]).toMatchObject({ storeId: 'r0', index: 0 });
  });

  test('a message says whether the page showed that it would be noted, as chosen here or by another page', () => {
    openWith();
    const told = () => { chat.say('x'); return (sent.at(-1) as { note?: boolean }).note; };
    expect([chat.noted(), told()]).toEqual([undefined, undefined]);
    chat.setState({ name: 'kid', state: 'running', connection: 1, noted: false });
    expect(told()).toBe(false);
    chat.note(true);
    expect(sent.at(-1)).toEqual({ type: 'note-child-messages', childName: 'kid', on: true });
    expect([chat.noted(), told()]).toEqual([true, true]);
    chat.setState({ name: 'kid', state: 'running', connection: 1, noted: false });
    expect([chat.noted(), told()]).toEqual([false, false]);
  });

  test('a reply streams in place and settles into its stored row, with what each call became', () => {
    openWith(row(0, 'user', 'q'));
    token('let me ');
    token('look');
    chat.takeEvent({ type: 'inference:tool_calls_yielded', agentName: 'kid-agent', calls: [{ id: 't1', name: 'read', input: {} }] });
    expect(said()).toEqual(['user: q', 'assistant…: let me look']);
    expect(chat.streaming()).toBe(true);
    chat.takeEvent({ type: 'tool:completed', callId: 't1', durationMs: 7 });
    store(row(1, 'assistant', 'let me look', { blocks: [{ kind: 'text', text: 'let me look' }, { kind: 'tool_use', id: 't1', name: 'read', inputJson: '{}' }] }));
    store(row(2, 'tool', ''));
    token('it says 4');
    expect(said()).toEqual(['user: q', 'assistant: let me look', 'tool: ', 'assistant…: it says 4']);
    expect(chat.rows[1]!.blocks![1]).toMatchObject({ status: 'done', durationMs: 7 });
    store(row(3, 'assistant', 'it says 4'));
    end();
    expect(said()).toEqual(['user: q', 'assistant: let me look', 'tool: ', 'assistant: it says 4']);
  });

  test('the reply after a cut one stands under its own question, and what the record never got is gone', () => {
    openWith();
    chat.say('ONE');
    store(row(0, 'user', 'ONE', { sentAs: sentAs() }));
    token('kid answers');
    const reads = sent.length;
    end('aborted');
    expect(sent).toHaveLength(reads + 1);
    chat.say('TWO');
    store(row(1, 'user', 'TWO', { sentAs: sentAs() }));
    answer([row(0, 'user', 'ONE')]);
    expect(said()).toEqual(['user: ONE', 'user: TWO']);
    token('kid answers both');
    store(row(2, 'assistant', 'kid answers both'));
    end();
    expect(said()).toEqual(['user: ONE', 'user: TWO', 'assistant: kid answers both']);
    expect(sent.filter((m) => m.type === 'request-history')).toHaveLength(2);
  });

  test('a stored reply never goes above a message, whatever a cut one before it had begun to say', () => {
    openWith(row(0, 'user', 'ONE'));
    token('I');
    chat.takeEvent({ type: 'stream-ended', agentName: 'kid-agent' });
    store(row(1, 'user', 'TWO'));
    store(row(2, 'assistant', 'In short: yes'));
    answer([row(0, 'user', 'ONE')]);
    expect(said()).toEqual(['user: ONE', 'user: TWO', 'assistant: In short: yes']);
  });

  test('two messages alike are each taken for what they are', () => {
    openWith();
    chat.say('continue');
    const first = sentAs();
    chat.say('continue');
    store(row(0, 'user', 'continue'));
    expect(said()).toHaveLength(3);
    store(row(1, 'user', 'continue', { sentAs: sentAs() }));
    store(row(2, 'user', 'continue', { sentAs: first }));
    expect(chat.rows.map((m) => m.storeId)).toEqual(['r0', 'r1', 'r2']);
  });

  test('a long message, which the record stores as several rows, is one row', () => {
    openWith(row(0, 'user', 'q'));
    chat.say('long');
    token('meanwhile');
    change();
    answer([row(0, 'user', 'q'), row(1, 'user', 'long', { sentAs: sentAs() })], { totalCount: 7 });
    expect(said()).toEqual(['user: q', 'user: long', 'assistant…: meanwhile']);
    store(row(7, 'assistant', 'meanwhile'));
    expect(said()).toEqual(['user: q', 'user: long', 'assistant: meanwhile']);
  });

  test('a row that takes the index of a removed one shows', () => {
    openWith(row(0, 'user', 'q'), row(1, 'assistant', 'a'), row(2, 'user', 'part one'));
    store({ ...row(2, 'user', 'part one and two'), id: 'merged' });
    change();
    answer([row(0, 'user', 'q'), row(1, 'assistant', 'a'), { ...row(2, 'user', 'part one and two'), id: 'merged' }]);
    store(row(3, 'assistant', 'its reply'));
    expect(said()).toEqual(['user: q', 'assistant: a', 'user: part one and two', 'assistant: its reply']);
  });

  test('a read of the record leaves a failed turn and what a page alone shows where it stood, and an unchanged row itself', () => {
    openWith(row(0, 'user', 'q'), row(1, 'assistant', 'a'));
    chat.takeLines([{ text: 'restarted kid' }]);
    store(row(2, 'user', 'next'));
    const kept = chat.rows[1];
    change();
    answer([row(0, 'user', 'q'), row(1, 'assistant', 'a'), row(2, 'user', 'next')]);
    expect(said()).toEqual(['user: q', 'assistant: a', 'command: restarted kid', 'user: next']);
    expect(chat.rows[1]).toBe(kept!);
  });

  test('a message written while the child replies stands in the order of the record, and neither row is doubled', () => {
    openWith();
    token('first ');
    chat.say('and this');
    token('reply');
    expect(said()).toEqual(['assistant…: first reply', 'user: and this']);
    store(row(0, 'user', 'and this', { sentAs: sentAs() }));
    expect(said()).toEqual(['user: and this', 'assistant…: first reply']);
    store(row(1, 'assistant', 'first reply'));
    expect(said()).toEqual(['user: and this', 'assistant: first reply']);
  });

  test("two children's replies at once stay apart, and a subagent's tokens out of its child's", () => {
    openWith();
    token('from kid');
    token('from sib', 'sib-agent', other);
    token('from a subagent', 'kid-subagent');
    token(' still');
    expect(said()).toEqual(['assistant…: from kid still']);
    expect(said(other)).toEqual(['assistant…: from sib']);
  });

  test('each chat keeps its own draft, and one whose tab is not shown tells that something came, the host\'s own notes aside', () => {
    openWith();
    chat.setDraft('half a thought');
    chat.setShown(false);
    expect([chat.draft(), other.draft(), chat.unread()]).toEqual(['half a thought', '', false]);
    store(row(0, 'user', 'Clock: noon', { speaker: 'host · clock' }));
    expect(chat.unread()).toBe(false);
    store(row(1, 'assistant', 'news'));
    expect(chat.unread()).toBe(true);
    chat.setShown(true);
    expect(chat.unread()).toBe(false);

    other.takeEvent({ type: 'record:appended', ...HERE, entry: row(0, 'assistant', 'news') });
    expect([other.unread(), sent.length]).toEqual([true, 1]);
  });

  test('a tab opened during a reply shows the stored rows and the reply under them', () => {
    token('half ');
    chat.open();
    token('of it');
    answer([row(0, 'user', 'q')]);
    token(', whole');
    expect(said()).toEqual(['user: q', 'assistant…: half of it, whole']);
    store(row(1, 'assistant', 'half of it, whole'));
    expect(said()).toEqual(['user: q', 'assistant: half of it, whole']);
  });

  test('rows stored while the newest are read show once, whichever side of the reading they fell on', () => {
    chat.open();
    store(row(0, 'user', 'zero'));
    store(row(1, 'assistant', 'one'));
    answer([row(0, 'user', 'zero')]);
    expect(said()).toEqual(['user: zero', 'assistant: one']);
    chat.read();
    store(row(2, 'user', 'two'));
    answer([row(0, 'user', 'zero'), row(1, 'assistant', 'one'), row(2, 'user', 'two')]);
    expect(said()).toEqual(['user: zero', 'assistant: one', 'user: two']);
  });

  test('a child on another session or branch shows that record, with no row of the last one', () => {
    openWith(row(0, 'user', 'old'), row(1, 'assistant', 'older'));
    const next = { sessionId: 's2', branchId: '1' };
    store(row(0, 'user', 'new'), next);
    chat.takeEvent({ type: 'record:changed', ...next });
    store(row(1, 'assistant', 'newer'), next);
    answer([row(0, 'user', 'new')], next);
    expect(said()).toEqual(['user: new', 'assistant: newer']);
    const reads = sent.length;
    chat.takeEvent({ type: 'record:changed', ...next });
    expect(sent).toHaveLength(reads);
    store(row(9, 'user', 'late, of the last record'));
    answer([row(0, 'user', 'new'), row(1, 'assistant', 'newer')], next);
    expect(said()).toEqual(['user: new', 'assistant: newer']);
    expect(sent).toHaveLength(reads + 1);
  });

  test('a child that is switching sessions is asked again until it answers', async () => {
    chat.open();
    const first = asked();
    chat.takeError({ type: 'error', corrId: first.corrId, code: 'busy', message: 'kid is switching sessions' });
    expect(chat.failure()).toBeNull();
    expect(chat.reading()).toBe(true);
    const deadline = performance.now() + 5_000;
    while (asked() === first && performance.now() < deadline) await Bun.sleep(20);
    expect(asked()).not.toBe(first);
    answer([row(0, 'user', 'here')]);
    expect(said()).toEqual(['user: here']);
  });

  test('a lost child says at once that its reply was cut, and what came of a message once it is back', () => {
    openWith(row(0, 'user', 'q'));
    token('half of');
    chat.say('hello?');
    const arrived = sentAs();
    chat.say('lost');
    chat.setState({ ...running(), state: 'crashed' });
    expect(chat.streaming()).toBe(false);
    expect(chat.rows.map((m) => m.note)).toEqual([undefined, 'cut off here', 'may not have arrived', 'may not have arrived']);
    chat.setState(running(2));
    answer([row(0, 'user', 'q'), row(1, 'user', 'hello?', { sentAs: arrived })]);
    store(row(2, 'assistant', 'back again'));
    expect(chat.rows.map((m) => [m.text, m.note])).toEqual([
      ['q', undefined], ['hello?', undefined], ['lost', 'may not have arrived'], ['back again', undefined],
    ]);
  });

  test("a page's own lost connection says nothing of a message before the record was read", () => {
    openWith(row(0, 'user', 'q'));
    chat.say('hello?');
    const id = sentAs();
    chat.setState(running(), true);
    expect(chat.rows.some((m) => m.note)).toBe(false);
    chat.say('and more');
    answer([row(0, 'user', 'q')]);
    expect(chat.rows.map((m) => m.note)).toEqual([undefined, 'may not have arrived', undefined]);
    store(row(1, 'user', 'hello?', { sentAs: id }));
    expect(chat.rows.map((m) => [m.text, m.note])).toEqual([['q', undefined], ['hello?', undefined], ['and more', undefined]]);
  });

  test('a welcome on the same connection leaves the reply under way and what was sent alone', () => {
    openWith(row(0, 'user', 'q'));
    token('half ');
    chat.say('hello?');
    const reads = sent.length;
    chat.setState(running(), false);
    token('a reply');
    expect(sent).toHaveLength(reads);
    expect(said()).toEqual(['user: q', 'assistant…: half a reply', 'user: hello?']);
    expect(chat.rows.some((m) => m.note)).toBe(false);
  });

  test('a read asks for all that is shown, up to a page, and what it brings is what shows', () => {
    openWith(row(800, 'user', 'late'));
    expect(asked()).not.toHaveProperty('limit');
    for (const [startIndex, limit] of [[790, 200], [500, 301], [100, 500]] as const) {
      chat.requestOlder();
      answer([row(startIndex, 'user', 'older')], { totalCount: 801 });
      change();
      expect(asked()).toMatchObject({ limit });
      expect(asked()).not.toHaveProperty('beforeIndex');
      answer([row(startIndex, 'user', 'older'), row(800, 'user', 'late')]);
    }
    chat.takeLines([{ text: 'restarted kid' }]);
    chat.setState(running(2));
    answer([row(1300, 'user', 'much later')]);
    expect(said()).toEqual(['user: much later']);
    expect(chat.history()?.startIndex).toBe(1300);
  });

  test('a row removed above the newest page is gone, with none missing or doubled, and what stood under a row still does', () => {
    const rows = [0, 1, 2, 3, 4, 5].map((i) => row(i, 'user', `r${i}`));
    openWith(...rows.slice(3));
    chat.requestOlder();
    answer(rows.slice(0, 3), { totalCount: 6 });
    end('failed', 'overloaded');
    store(row(6, 'user', 'r6'));
    change();
    answer([...rows, row(6, 'user', 'r6')].filter((_, i) => i !== 1).map((r, index) => ({ ...r, index })));
    expect(chat.rows.map((m) => m.text)).toEqual(['r0', 'r2', 'r3', 'r4', 'r5', 'The turn failed: overloaded', 'r6']);
  });

  test('older rows asked for while the newest are read again never leave a hole above them', () => {
    const rows = (from: number, to: number) => Array.from({ length: to - from }, (_, i) => row(from + i, 'user', `r${from + i}`));
    openWith(...rows(800, 1000));
    chat.setState(running(2));
    const newest = asked();
    chat.requestOlder();
    const older = asked();
    expect(older).toMatchObject({ beforeIndex: 800 });
    // 40 rows were stored while the page was away, so 800 to 839 aren't among the newest 200.
    answer(rows(840, 1040), {}, newest.corrId);
    answer(rows(600, 800), { totalCount: 1040 }, older.corrId);
    expect(chat.rows.map((m) => m.index)).toEqual(rows(840, 1040).map((r) => r.index));
    expect([chat.history()!.startIndex, chat.loading()]).toEqual([840, false]);
    chat.requestOlder();
    expect(asked()).toMatchObject({ beforeIndex: 840 });
    answer(rows(640, 840), { totalCount: 1040 });
    expect(chat.rows.map((m) => m.index)).toEqual(rows(640, 1040).map((r) => r.index));
  });

  test('what only the page shows goes with the rows it stood among, and stays over the first that still shows', () => {
    openWith(row(0, 'user', 'r0'));
    end('failed', 'long ago');
    for (const i of [1, 2]) store(row(i, 'user', `r${i}`));
    end('failed', 'just above');
    for (const i of [3, 4]) store(row(i, 'user', `r${i}`));
    end('failed', 'below');
    change();
    answer([row(3, 'user', 'r3'), row(4, 'user', 'r4')]);
    expect(chat.rows.map((m) => m.text)).toEqual(['The turn failed: just above', 'r3', 'r4', 'The turn failed: below']);
  });

  test('a row whose blocks changed shows them, though its text is the same', () => {
    const result = (text: string) => row(0, 'tool', '', { blocks: [{ kind: 'tool_result', toolUseId: 't1', text }] });
    openWith(result('before'));
    change();
    answer([result('after')]);
    expect(chat.rows[0]!.blocks).toMatchObject([{ text: 'after' }]);
  });

  test('a message the child could not be given says why, and other failures stand as their own row', () => {
    openWith();
    chat.say('hello');
    chat.takeError({ type: 'error', corrId: sent.at(-1)!.corrId, message: "child 'kid' has exited" });
    expect(chat.rows[0]).toMatchObject({ text: 'hello', note: "not sent: child 'kid' has exited" });
    chat.restart();
    expect(sent.at(-1)).toMatchObject({ type: 'fleet-restart', name: 'kid' });
    chat.takeError({ type: 'error', corrId: sent.at(-1)!.corrId, message: 'refused' });
    expect(said()).toEqual(['user: hello', 'system: Error: refused']);
  });

  test("a child whose host can't show its history says so and still shows what comes, in the order it came", () => {
    chat.open();
    chat.takeError({ type: 'error', corrId: asked().corrId, ...OLD });
    expect(chat.failure()).toMatchObject(OLD);
    const reads = sent.length;
    chat.say('hello');
    token('hi');
    end();
    chat.say('more');
    token('again');
    expect(said()).toEqual(['user: hello', 'assistant: hi', 'user: more', 'assistant…: again']);
    expect(sent.slice(reads).map((m) => m.type)).toEqual(['route-to-child', 'route-to-child']);

    chat.setState(running(2));
    chat.takeError({ type: 'error', corrId: asked().corrId, ...OLD });
    expect(chat.rows.some((m) => m.note)).toBe(false);
  });

  test("once a child of an older host is replaced, its record shows in place of what couldn't be told stored", () => {
    chat.open();
    chat.takeError({ type: 'error', corrId: asked().corrId, ...OLD });
    chat.say('one');
    token('reply one');
    end();
    chat.say('two');
    end('failed', 'overloaded');
    // Another connection to the same old host changes nothing.
    chat.setState(running(2));
    chat.takeError({ type: 'error', corrId: asked().corrId, ...OLD });
    expect(said()).toEqual(['user: one', 'assistant: reply one', 'user: two', 'system: The turn failed: overloaded']);
    chat.setState({ ...running(2), state: 'stopped' });
    chat.setState({ ...running(2), state: 'starting' });
    chat.setState(running(3));
    chat.say('three');
    answer([row(0, 'user', 'one'), row(1, 'assistant', 'reply one'), row(2, 'user', 'two'), row(3, 'user', 'since')]);
    expect(said()).toEqual(['user: one', 'assistant: reply one', 'user: two', 'user: since', 'user: three']);
    expect(chat.rows.some((m) => m.note)).toBe(false);
  });

  test('a read given up on says nothing when it fails late, and one that is awaited says so above the chat', () => {
    chat.open();
    const first = asked().corrId;
    chat.setState({ ...running(), state: 'crashed' });
    chat.takeError({ type: 'error', corrId: first, message: 'connection closed' });
    chat.setState(running(2));
    chat.takeError({ type: 'error', corrId: first, message: 'connection closed' });
    answer([row(4, 'user', 'four')]);
    expect([said(), chat.failure()]).toEqual([['user: four'], null]);

    chat.requestOlder();
    const older = asked().corrId;
    chat.dropPage();
    chat.takeError({ type: 'error', corrId: older, message: 'timed out' });
    expect([said(), chat.failure()]).toEqual([['user: four'], null]);
    chat.requestOlder();
    chat.takeError({ type: 'error', corrId: asked().corrId, message: 'timed out' });
    expect([said(), chat.loading(), chat.failure()?.message]).toEqual([['user: four'], false, 'timed out']);
  });

  test('a stopped child takes no message, and one that starts again is read again', () => {
    chat.setState({ name: 'kid', state: 'stopped', connection: 1 });
    expect(chat.takes()).toBe(false);
    chat.open();
    chat.takeError({ type: 'error', corrId: asked().corrId, message: "kid isn't connected" });
    const reads = sent.length;
    chat.setState({ name: 'kid', state: 'starting', connection: 1 });
    expect(sent).toHaveLength(reads);
    chat.setState(running(2));
    expect(sent).toHaveLength(reads + 1);
    expect([chat.takes(), chat.failure()]).toEqual([true, null]);
    answer([row(0, 'user', 'kept across the restart')]);
    expect(said()).toEqual(['user: kept across the restart']);
    chat.setState(null);
    expect([chat.takes(), said().length]).toEqual([false, 1]);
  });

  test("a boot's replayed events write nothing, and a failed turn says why, once", () => {
    openWith(row(0, 'user', 'q'));
    chat.takeEvent({ type: 'inference:tokens', agentName: 'kid-agent', content: 'of the boot', blockType: 'text', replay: true });
    expect(said()).toEqual(['user: q']);
    token('par');
    end('failed', 'overloaded');
    end('exhausted', 'overloaded');
    chat.takeEvent({ type: 'inference:failed', agentName: 'kid-subagent', error: 'its own' });
    answer([row(0, 'user', 'q')]);
    expect(said()).toEqual(['user: q', 'system: The turn failed: overloaded']);
  });

  test('each turn that failed says so, though the next one fails the same way, and its retries say it once', () => {
    openWith();
    const failed = 'system: The turn failed: overloaded';
    chat.say('ONE');
    store(row(0, 'user', 'ONE', { sentAs: sentAs() }));
    end('failed', 'overloaded');
    end('failed', 'overloaded');
    chat.say('TWO');
    end('exhausted', 'overloaded');
    store(row(1, 'user', 'TWO', { sentAs: sentAs() }));
    end('failed', 'overloaded');
    end('exhausted', 'overloaded');
    expect(said()).toEqual(['user: ONE', failed, 'user: TWO', failed]);
  });

  test('a turn that failed before the tab was opened stands where it failed', () => {
    end('failed', 'overloaded');
    end('exhausted', 'overloaded');
    store(row(1, 'user', 'newer'));
    end('failed', 'refused');
    end('exhausted', 'refused');
    store(row(2, 'user', 'newest'));
    chat.open();
    answer([row(0, 'user', 'old'), row(1, 'user', 'newer'), row(2, 'user', 'newest')]);
    expect(said()).toEqual([
      'user: old', 'system: The turn failed: overloaded', 'user: newer', 'system: The turn failed: refused', 'user: newest',
    ]);
  });

  test('a read says which rows an undo took out, and a redo brought back', () => {
    openWith(row(0, 'user', 'q'), row(1, 'assistant', 'a'));
    for (const undone of [{ undone: true }, {}]) {
      change();
      answer([row(0, 'user', 'q', undone), row(1, 'assistant', 'a', undone)]);
      expect(chat.rows.map((m) => !!m.undone)).toEqual([!!undone.undone, !!undone.undone]);
    }
  });

  test('a message that a child which came back elsewhere has not got stays, and says it may not have arrived', () => {
    openWith(row(0, 'user', 'q'));
    chat.say('hello?');
    chat.setState(running(2));
    answer([row(0, 'user', 'new')], { sessionId: 's2' });
    expect(chat.rows.map((m) => [m.text, m.note])).toEqual([['new', undefined], ['hello?', 'may not have arrived']]);
  });

  test("/clear empties the tab's display and sends nothing", () => {
    openWith(row(0, 'user', 'q'));
    const before = sent.length;
    chat.say('/clear');
    expect([chat.rows.length, sent.length - before]).toEqual([0, 0]);
  });

  describe('a slash command', () => {
    const run = (text: string): string => {
      chat.say(text);
      return sent.at(-1)!.corrId;
    };
    const line = (corrId: string, text: string): void => chat.takeEvent({ type: 'command-output', corrId, text, style: null });
    const done = (corrId: string, more: object = {}): void => chat.takeEvent({ type: 'command-done', corrId, ...more });

    test("runs in the child, and its lines come under it, not another page's nor the agent's own", () => {
      openWith(row(0, 'user', 'q'));
      const id = run('/status');
      expect(sent.at(-1)).toEqual({ type: 'command', scope: 'kid', command: '/status', corrId: id });
      const second = run('/help');
      line('kid/of-another-page', 'theirs');
      chat.takeEvent({ type: 'command-output', text: "the agent's", style: null });
      line(id, 'idle');
      line(second, 'commands');
      line(id, 'branch main');
      done(second, { error: 'it broke' });
      expect(chat.rows.slice(1).map((m) => m.lines!.map((l) => l.text))).toEqual([
        ['/status', 'idle', 'branch main'], ['/help', 'commands', 'Error: it broke'],
      ]);
    });

    test('that moved the record stays under the rows of the new place, with the rest of its answer', () => {
      openWith(row(0, 'user', 'q'), row(1, 'assistant', 'a'));
      const id = run('/session new');
      line(id, 'Session switched.');
      change({ sessionId: 's2', branchId: '1' });
      done(id);
      answer([row(0, 'user', 'new')], { sessionId: 's2' });
      expect(said()).toEqual(['user: new', 'command: /session new']);
      expect(chat.rows[1]!.lines).toHaveLength(2);
      store(row(1, 'assistant', 'hello'), { sessionId: 's2', branchId: '1' });
      expect(said().at(-1)).toBe('assistant: hello');
    });

    test("whose sending failed, or whose answer a lost connection may have taken, says so until one comes", () => {
      openWith();
      const [failed, answered, lost] = [run('/a'), run('/b'), run('/c')];
      chat.takeError({ type: 'error', corrId: failed, message: 'it has exited' });
      done(answered);
      chat.setState(running(2));
      answer([]);
      expect(lost).toBeDefined();
      expect(chat.rows.map((m) => m.note)).toEqual(['not sent: it has exited', undefined, 'may not have arrived']);
      line(lost!, 'here after all');
      const row = chat.rows.at(-1)!;
      expect([row.note, row.lines!.map((l) => l.text)]).toEqual([undefined, ['/c', 'here after all']]);
    });
  });

  test("an observer's page ends a stream it isn't told the end of", () => {
    openWith();
    token('so far');
    chat.takeEvent({ type: 'stream-ended', agentName: 'kid-subagent' });
    expect(chat.streaming()).toBe(true);
    chat.takeEvent({ type: 'stream-ended', agentName: 'kid-agent' });
    expect(chat.streaming()).toBe(false);
  });
});

describe("the parent's chat, whose rows go by the base's rules", () => {
  const parentWith = (...entries: WelcomeMessageEntry[]) => {
    const parent = createChat(() => {});
    parent.show(entries.map(entryToMessage), { startIndex: 0, totalCount: entries.length }, false);
    return parent;
  };
  const texts = (chat: Chat): string[] => chat.rows.map((m) => `${m.participant}: ${m.text}`);

  test('a reply stands under its question after an interrupted one, which stays', () => {
    const parent = parentWith(row(0, 'user', 'ONE'));
    parent.live.appendStreamToken('I');
    parent.live.finishStream();
    parent.append({ participant: 'user', text: 'TWO' });
    parent.store(row(1, 'user', 'TWO'));
    parent.live.appendStreamToken('In short');
    parent.store(row(2, 'assistant', 'In short: yes'));
    expect(texts(parent)).toEqual(['user: ONE', 'assistant: I', 'user: TWO', 'assistant: In short: yes']);
  });

  test('the note of a message to a child stands above a reply under way, which goes on', () => {
    const parent = parentWith(row(0, 'user', 'q'));
    parent.live.appendStreamToken('one ');
    parent.store(row(1, 'user', 'noted: hi', { toChild: 'kid', speaker: 'host · message to child' }));
    parent.live.appendStreamToken('two');
    expect(texts(parent)).toEqual(['user: q', 'user: noted: hi', 'assistant: one two']);
    parent.store(row(2, 'assistant', 'one two'));
    expect(texts(parent)).toEqual(['user: q', 'user: noted: hi', 'assistant: one two']);
  });

  test('a streamed round settles in place with what its calls became', () => {
    const parent = parentWith(row(0, 'user', 'q'));
    parent.live.appendStreamToken('let me look');
    parent.live.appendToolUseBlocks([{ id: 't1', name: 'read', input: {} }]);
    parent.live.updateToolStatus('t1', 'done', 7);
    parent.store(row(1, 'assistant', 'let me look', { blocks: [{ kind: 'tool_use', id: 't1', name: 'read', inputJson: '{}' }] }));
    expect(parent.rows[1]!.blocks).toMatchObject([{ status: 'done', durationMs: 7 }]);
  });

  describe('at a welcome', () => {
    const at = { session: 's1', branch: '1' };
    const answer = (chat: Chat, text: string): void => chat.append(commandRow([{ text }]));
    const welcome = (chat: Chat, to: typeof at, entries: WelcomeMessageEntry[], from: typeof at | null = at): void => {
      const history = { startIndex: entries[0]?.index ?? 0, totalCount: (entries.at(-1)?.index ?? -1) + 1 };
      const next = takeWelcome(chat.rows, from, to, chat.history(), entries.map(entryToMessage), history);
      chat.show(next.rows, next.history, next.joined);
    };

    test('to an earlier point of the session, the answers stay, and the one of the command that moved there is last', () => {
      const parent = parentWith(row(0, 'user', 'q'), row(1, 'assistant', 'a'));
      answer(parent, 'saved qa2');
      parent.store(row(2, 'user', 'GAMMA?'));
      parent.store(row(3, 'assistant', 'GAMMA'));
      answer(parent, 'branches: 2');
      answer(parent, 'restored qa2');
      welcome(parent, { ...at, branch: '2' }, [row(0, 'user', 'q'), row(1, 'assistant', 'a')]);
      expect(texts(parent)).toEqual(['user: q', 'assistant: a', 'command: saved qa2', 'command: branches: 2', 'command: restored qa2']);
    });

    test('to a branch that goes on from the shown rows, or shares none, the answer stands under its rows', () => {
      const parent = parentWith(row(0, 'user', 'q'), row(1, 'assistant', 'a'));
      answer(parent, 'on main');
      welcome(parent, { ...at, branch: '2' }, [row(0, 'user', 'q'), row(1, 'assistant', 'a'), row(2, 'user', 'more')]);
      expect(texts(parent)).toEqual(['user: q', 'assistant: a', 'user: more', 'command: on main']);
      welcome(parent, { ...at, branch: '3' }, [row(8, 'user', 'far')], { ...at, branch: '2' });
      expect(texts(parent)).toEqual(['user: far', 'command: on main']);
    });

    test('to the same branch, answers and errors keep their places, also between rows older than the ones sent', () => {
      const parent = parentWith(row(0, 'user', 'q'));
      answer(parent, 'idle');
      parent.store(row(1, 'assistant', 'a'));
      parent.append({ participant: 'system', text: 'Error: no such command' });
      const missed = [row(1, 'assistant', 'a'), row(2, 'user', 'meanwhile')];
      const shown = ['user: q', 'command: idle', 'assistant: a', 'system: Error: no such command', 'user: meanwhile'];
      welcome(parent, at, missed);
      expect(texts(parent)).toEqual(shown);
      welcome(parent, at, missed);
      expect(texts(parent)).toEqual(shown);
      expect(parent.history()).toEqual({ startIndex: 0, totalCount: 3 });
    });

    test('to the same branch, an answer given on a cleared page stands above what came since', () => {
      const parent = parentWith(row(0, 'user', 'q'));
      parent.clear();
      answer(parent, 'branches: 2');
      welcome(parent, at, [row(0, 'user', 'q'), row(1, 'user', 'meanwhile')]);
      expect(texts(parent)).toEqual(['user: q', 'command: branches: 2', 'user: meanwhile']);
    });

    test.each([['', false], [' and the page was cleared', true]])('to the same branch, where rows between are missing%s, an answer stands at the end', (_, cleared) => {
      const parent = parentWith(row(0, 'user', 'q'));
      if (cleared) parent.clear();
      answer(parent, 'idle');
      welcome(parent, at, [row(6, 'user', 'later')]);
      expect(texts(parent)).toEqual(['user: later', 'command: idle']);
    });

    test('to a branch that lacks rows from the middle, an answer stays under its row', () => {
      const parent = parentWith(row(0, 'user', 'q'), row(1, 'assistant', 'a'), row(2, 'user', 'more'));
      answer(parent, 'idle');
      parent.store(row(3, 'assistant', 'b'));
      parent.store(row(4, 'user', 'last'));
      welcome(parent, { ...at, branch: '2' }, [
        row(0, 'user', 'q'), row(1, 'user', 'more', { id: 'r2' }), row(2, 'assistant', 'b', { id: 'r3' }), row(3, 'user', 'last', { id: 'r4' }),
      ]);
      expect(texts(parent)).toEqual(['user: q', 'user: more', 'command: idle', 'assistant: b', 'user: last']);
    });

    test('to a branch that lacks the first rows, the answers from among them stay', () => {
      const parent = parentWith(row(0, 'user', 'q'), row(1, 'assistant', 'a'));
      answer(parent, 'idle');
      parent.store(row(2, 'user', 'more'));
      answer(parent, 'saved');
      parent.store(row(3, 'assistant', 'b'));
      welcome(parent, { ...at, branch: '2' }, [row(0, 'assistant', 'b', { id: 'r3' })]);
      expect(texts(parent)).toEqual(['command: idle', 'command: saved', 'assistant: b']);
    });

    test('that no longer sends the rows an answer stood among, the answer goes with them', () => {
      const parent = parentWith(row(0, 'user', 'q'));
      answer(parent, 'early');
      parent.store(row(1, 'assistant', 'a'));
      answer(parent, 'over b');
      parent.store(row(2, 'assistant', 'b'));
      answer(parent, 'late');
      welcome(parent, { ...at, branch: '2' }, [row(2, 'assistant', 'b'), row(3, 'user', 'more')]);
      expect(texts(parent)).toEqual(['command: over b', 'assistant: b', 'user: more', 'command: late']);
    });

    test('to another session, none of the rows of the one before stay', () => {
      const parent = parentWith(row(0, 'user', 'q'));
      answer(parent, 'Session switched.');
      welcome(parent, { session: 's2', branch: '1' }, [row(0, 'user', 'new')]);
      expect(texts(parent)).toEqual(['user: new']);
    });

    test('a call that ends after it is marked, however many answers stand below', () => {
      const parent = parentWith(row(0, 'assistant', '', { blocks: [{ kind: 'tool_use', id: 't1', name: 'read', inputJson: '{}' }] }));
      for (let i = 0; i < 12; i++) answer(parent, `idle ${i}`);
      welcome(parent, at, [row(0, 'assistant', '', { blocks: [{ kind: 'tool_use', id: 't1', name: 'read', inputJson: '{}' }] })]);
      parent.live.updateToolStatus('t1', 'done', 7);
      expect(parent.rows).toHaveLength(13);
      expect(parent.rows[0]!.blocks).toMatchObject([{ status: 'done', durationMs: 7 }]);
    });

    test.each([['the same branch', '1'], ['another branch', '2']])('to %s, a sent message and a cut reply show only as the record has them', (_, branch) => {
      const parent = parentWith(row(0, 'user', 'q'));
      parent.append({ participant: 'user', text: 'stored meanwhile' });
      parent.append({ participant: 'user', text: 'never stored' });
      parent.live.appendStreamToken('a reply under w');
      answer(parent, 'idle');
      welcome(parent, { ...at, branch }, [row(0, 'user', 'q'), row(1, 'user', 'stored meanwhile'), row(2, 'assistant', 'a reply under way')]);
      expect(texts(parent).filter((t) => !t.startsWith('command'))).toEqual(['user: q', 'user: stored meanwhile', 'assistant: a reply under way']);
      expect(texts(parent).filter((t) => t.startsWith('command'))).toEqual(['command: idle']);
    });
  });
});

describe('where a chat is scrolled to', () => {
  /** A pane of the browser's arithmetic: rows of 100 px, and what is opened in them. */
  const paneOf = (chat: Chat) => {
    let top = 0;
    let [tall, wide, opened] = [300, 400, 0];
    const pane = {
      get clientHeight() { return tall; },
      get offsetWidth() { return wide; },
      get scrollHeight() { return tall === 0 ? 0 : Math.max(tall, chat.rows.length * (wide < 400 ? 200 : 100) + opened); },
      get scrollTop() { return tall === 0 ? 0 : Math.min(top, pane.scrollHeight - tall); },
      set scrollTop(to: number) { if (tall > 0) top = Math.max(0, Math.min(to, pane.scrollHeight - tall)); },
    };
    chat.attachPane(pane as unknown as HTMLDivElement);
    chat.resized();
    return {
      fromEnd: () => pane.scrollHeight - pane.scrollTop - tall,
      top: () => pane.scrollTop,
      scrollTo: (to: number) => { pane.scrollTop = to; chat.onScroll(); },
      /** A scroll that the chat hasn't been told of yet. */
      scrolled: (to: number) => { pane.scrollTop = to; },
      /** A click that opens a block, which the pane reports to the chat. */
      open: (by: number) => { opened += by; chat.pressed(false); },
      /** The same for a <details>, which opens once the click's handlers have run. */
      openLate: (by: number) => { chat.pressed(true); opened += by; },
      /** What grows with nobody's doing: a picture that loads. */
      grow: (by: number) => { opened += by; },
      size: (height: number, width = wide) => { if (tall > 0) top = pane.scrollTop; [tall, wide] = [height, width]; },
    };
  };
  const chatOf = async (rows: number) => {
    const chat = createChat(() => {});
    const pane = paneOf(chat);
    chat.show(Array.from({ length: rows }, (_, i) => entryToMessage(row(i, 'assistant', `m${i}`))), { startIndex: 0, totalCount: rows }, false);
    await Promise.resolve();
    chat.resized();
    return { chat, pane, say: async (text: string) => { chat.append({ participant: 'assistant', text }); await Promise.resolve(); } };
  };

  test('at the end, it stays there when a row comes and when the pane gets lower or narrower', async () => {
    const { chat, pane, say } = await chatOf(10);
    expect(pane.top()).toBe(700);
    await say('new');
    expect(pane.fromEnd()).toBe(0);
    pane.size(120);
    chat.resized();
    expect(pane.fromEnd()).toBe(0);
    pane.size(120, 300);
    chat.resized();
    expect(pane.fromEnd()).toBe(0);
  });

  test('a block opened under the reader keeps its place, whatever the pane or the chat does next', async () => {
    const { chat, pane, say } = await chatOf(10);
    pane.open(600);
    chat.resized();
    expect(pane.top()).toBe(700);
    for (const [height, width] of [[120], [300], [0], [300], [300, 385], [300, 400]] as const) {
      pane.size(height, width);
      chat.resized();
    }
    expect(pane.top()).toBe(700);
    await say('new');
    expect(pane.top()).toBe(700);
  });

  test('nor does a token that comes before the page has drawn the opened block', async () => {
    const { chat, pane } = await chatOf(10);
    pane.open(600);
    chat.live.appendStreamToken('word');
    await Promise.resolve();
    expect(pane.top()).toBe(700);
  });

  test('back at the end, it follows again', async () => {
    const { chat, pane, say } = await chatOf(10);
    pane.open(600);
    chat.resized();
    pane.scrollTo(1300);
    await say('new');
    expect(pane.fromEnd()).toBe(0);
  });

  test('a picture that loads under a reader at the end is followed, and so is what comes after', async () => {
    const { chat, pane, say } = await chatOf(10);
    pane.grow(256);
    chat.resized();
    expect(pane.fromEnd()).toBe(0);
    pane.grow(256);
    await say('new');
    expect(pane.fromEnd()).toBe(0);
  });

  test("the browser's own move down, as a picture above loads, leaves the reader at the end", async () => {
    const { chat, pane, say } = await chatOf(10);
    pane.grow(256);
    pane.scrollTo(pane.top() + 64);
    chat.resized();
    expect(pane.fromEnd()).toBe(0);
    pane.scrollTo(pane.top() - 100);
    await say('new');
    expect(pane.fromEnd()).toBeGreaterThan(80);
  });

  test('a token between a scroll and its report does not take the reader back', async () => {
    const { chat, pane } = await chatOf(10);
    pane.scrolled(200);
    chat.live.appendStreamToken('word');
    await Promise.resolve();
    expect(pane.top()).toBe(200);
  });

  test('a small step up leaves the end, however long the reader then rests', async () => {
    const { chat, pane } = await chatOf(10);
    const token = async (): Promise<void> => { chat.live.appendStreamToken('word'); await Promise.resolve(); };
    await token();
    pane.scrollTo(pane.top() - 30);
    await new Promise((r) => setTimeout(r, 250));
    await token();
    expect(pane.fromEnd()).toBe(30);
    pane.scrollTo(5000);
    await token();
    expect(pane.fromEnd()).toBe(0);
  });

  test('a token between a click on a <details> and the next frame does not take the reader to the end', async () => {
    const frames: Array<() => void> = [];
    const real = globalThis.requestAnimationFrame;
    globalThis.requestAnimationFrame = ((run: () => void) => frames.push(run)) as typeof requestAnimationFrame;
    try {
      const { chat, pane, say } = await chatOf(10);
      const frame = (): void => { for (const run of frames.splice(0)) run(); chat.resized(); };
      pane.openLate(600);
      chat.live.appendStreamToken('word');
      await Promise.resolve();
      frame();
      expect(pane.top()).toBe(700);

      pane.scrollTo(5000);
      pane.openLate(-600);
      frame();
      await say('new');
      expect(pane.fromEnd()).toBe(0);
    } finally {
      globalThis.requestAnimationFrame = real;
    }
  });

  test('who sends is taken to the end, also from further back or from under an opened block', async () => {
    const { chat, pane, say } = await chatOf(10);
    pane.open(600);
    chat.follow();
    await say('mine');
    expect(pane.fromEnd()).toBe(0);
    pane.scrollTo(200);
    chat.follow();
    await say('mine too');
    expect(pane.fromEnd()).toBe(0);
    pane.scrolled(200);
    chat.follow();
    await say('sent before the scroll was told');
    expect(pane.fromEnd()).toBe(0);
  });

  test('rows that came while the pane was hidden are followed if the end was in view', async () => {
    const { chat, pane, say } = await chatOf(10);
    pane.size(0);
    chat.resized();
    chat.onScroll();
    for (const text of ['a', 'b', 'c']) await say(text);
    pane.size(300);
    chat.resized();
    expect(pane.fromEnd()).toBe(0);

    pane.scrollTo(200);
    pane.size(0);
    chat.resized();
    chat.onScroll();
    await say('d');
    pane.size(300);
    chat.resized();
    expect(pane.top()).toBe(200);
  });

  test('a token between a lower or narrower pane and its report loses nothing', async () => {
    for (const [height, width] of [[120], [300, 300]] as const) {
      const { chat, pane } = await chatOf(10);
      pane.size(height, width);
      chat.live.appendStreamToken('word');
      await Promise.resolve();
      chat.onScroll();
      chat.resized();
      expect(pane.fromEnd()).toBe(0);
    }
  });

  test('what a row turns into at the end of its stream is followed, with no row or token', async () => {
    const { chat, pane, say } = await chatOf(10);
    chat.live.appendStreamToken('word');
    await Promise.resolve();
    chat.live.finishStream();
    pane.grow(200);
    await Promise.resolve();
    chat.resized();
    expect(pane.fromEnd()).toBe(0);
    await say('next');
    expect(pane.fromEnd()).toBe(0);
  });
});
