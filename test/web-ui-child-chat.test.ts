import { afterAll, beforeAll, beforeEach, describe, expect, test } from 'bun:test';
import { startObservedHost, type Connection, type ObservedHost } from './web-ui-observed-host.js';
import { isClientMessage } from '../src/web/protocol.js';

type Frame = Record<string, any>;

const entry = (index: number, blocks: unknown[], text = `row ${index}`) => ({
  index, id: `m${index}`, participant: 'assistant', blocks, text,
});
const SAID = { kind: 'text', text: 'said' };
const THOUGHT = { kind: 'thinking', text: 'private thought' };
const TOOL = { kind: 'tool_use', id: 't1', name: 'read', inputJson: '{"path":"private path"}' };

describe("a fleet child's chat over the Web UI's socket", () => {
  let host: ObservedHost;
  let states: Frame[];
  let changed: () => void = () => {};
  let childEvent: (name: string, event: Frame) => void = () => {};
  let calls: unknown[][] = [];
  let panel: (child: string, params: Frame) => Promise<Frame> | Frame;
  let sent: () => Promise<Frame>;
  let agents: Frame[] = [];
  let notes = false;
  let choose: () => void = () => {};
  let noted: unknown[][] = [];
  const open: Connection[] = [];

  const page = () => ({
    agent: 'kid-agent', sessionId: 's9', branchId: '2', startIndex: 7, totalCount: 10,
    entries: [entry(7, [THOUGHT]), entry(8, [SAID, TOOL]), entry(9, [SAID, THOUGHT])],
  });

  const fleet = {
    name: 'fleet',
    getChildren: () => new Map(),
    autoStartLaunching: () => new Set(),
    onChildEvent: (name: string, listener: typeof childEvent) => { if (name === '*') childEvent = listener; return () => {}; },
    childStates: () => states,
    onChildrenChange: (callback: () => void) => { changed = callback; return () => {}; },
    requestPanel: async (child: string, op: string, params: Frame) => {
      calls.push(['requestPanel', child, op, params]);
      return panel(child, params);
    },
    textChild: (...text: unknown[]) => { calls.push(['textChild', ...text]); return sent(); },
    notesMessagesTo: (name: string) => name === 'kid' && notes,
    chooseNotes: (...choice: unknown[]) => { calls.push(['chooseNotes', ...choice]); choose(); },
    noteTextToChild: (...note: unknown[]) => { noted.push(note); return true; },
    commandChild: (...command: unknown[]) => { calls.push(['commandChild', ...command]); return sent(); },
    handleToolCall: async (call: { name: string; input: unknown }) => { calls.push([call.name, call.input]); return sent(); },
  };

  beforeAll(async () => {
    host = await startObservedHost({
      grants: {
        reader: ['messages'],
        interior: ['messages', 'thinking', 'tools'],
        watch: ['health', 'ops'],
        operations: ['messages', 'ops'],
      },
      framework: { getAllModules: () => [fleet], getAllAgents: () => agents, getHostModeStatus: () => ({ quiesced: false }) },
    });
  });
  beforeEach(() => {
    calls = [];
    noted = [];
    notes = false;
    choose = () => {};
    agents = [{ name: 'parent-agent', getContextManager: () => undefined }];
    states = [{ name: 'kid', state: 'running', connection: 1, agent: 'kid-agent' }];
    panel = () => ({ ok: true, data: page() });
    sent = async () => ({ success: true });
  });
  afterAll(async () => {
    for (const c of open) c.ws.close();
    await host.stop();
  });

  const operator = async () => { const c = await host.operator(); open.push(c); return c; };
  const observer = async (label: string) => { const c = await host.observer(label); open.push(c); return c; };
  const ask = async (c: Connection, message: Frame, answer: string): Promise<Frame> => {
    c.ws.send(JSON.stringify(message));
    return c.until(answer, (f) => f.corrId === message.corrId) as Promise<Frame>;
  };
  const kinds = (entries: Frame[]) => entries.map((e) => e.blocks.map((b: Frame) => b.kind).join('+'));

  test('the frames of a child tab have a shape, and a page of the parent\'s own history still needs its index', () => {
    for (const ok of [
      { type: 'request-history', corrId: 'a', scope: 'kid' },
      { type: 'request-history', corrId: 'a', scope: 'kid', beforeIndex: 4, limit: 20 },
      { type: 'request-history', corrId: 'a', beforeIndex: 4 },
      { type: 'route-to-child', childName: 'kid', content: 'x' },
      { type: 'route-to-child', childName: 'kid', content: 'x', corrId: 'a' },
      { type: 'route-to-child', childName: 'kid', content: 'x', note: false },
      { type: 'note-child-messages', childName: 'kid', on: true },
      { type: 'fleet-restart', name: 'kid', corrId: 'a' },
      { type: 'command', scope: 'kid', command: '/status', corrId: 'a' },
    ]) expect(isClientMessage(ok), JSON.stringify(ok)).toBe(true);
    for (const bad of [
      { type: 'request-history', corrId: 'a' },
      { type: 'request-history', corrId: 'a', scope: 'local' },
      { type: 'request-history', corrId: 'a', scope: 7, beforeIndex: 4 },
      { type: 'route-to-child', childName: 'kid', content: 'x', corrId: 7 },
      { type: 'route-to-child', childName: 'kid', content: 'x', note: 'yes' },
      { type: 'note-child-messages', childName: 'kid' },
      { type: 'note-child-messages', on: true },
      { type: 'fleet-restart', name: 'kid', corrId: '' },
      { type: 'command', scope: 'kid', command: '/status' },
      { type: 'command', scope: 'local', command: '/status', corrId: 'a' },
      { type: 'command', scope: 7, command: '/status', corrId: 'a' },
    ]) expect(isClientMessage(bad), JSON.stringify(bad)).toBe(false);
  });

  test("a child's history is asked of the child and answered to the client that asked", async () => {
    const [c, other] = [await operator(), await operator()];
    const newest = await ask(c, { type: 'request-history', corrId: 'h1', scope: 'kid' }, 'history-page');
    expect(newest).toEqual({ type: 'history-page', corrId: 'h1', ...page() });
    await ask(c, { type: 'request-history', corrId: 'h2', scope: 'kid', beforeIndex: 7, limit: 3 }, 'history-page');
    expect(calls).toEqual([
      ['requestPanel', 'kid', 'history', { beforeIndex: undefined, limit: undefined }],
      ['requestPanel', 'kid', 'history', { beforeIndex: 7, limit: 3 }],
    ]);
    await host.fence([other]);
    expect(other.framesOf('history-page')).toEqual([]);
  });

  test("an observer's page holds what its scopes cover, though the child sent everything", async () => {
    const reader = await observer('reader');
    const answer = await ask(reader, { type: 'request-history', corrId: 'h1', scope: 'kid' }, 'history-page');
    expect(calls[0]![3]).toMatchObject({ scopes: ['messages'] });
    expect(kinds(answer.entries)).toEqual(['text', 'text']);
    expect(JSON.stringify(answer)).not.toContain('private');
    const interior = await observer('interior');
    const whole = await ask(interior, { type: 'request-history', corrId: 'h1', scope: 'kid' }, 'history-page');
    expect(whole.entries).toEqual(page().entries);
  });

  test("an observer without messages gets no child's history, and none may write to a child", async () => {
    const watch = await observer('watch');
    watch.ws.send(JSON.stringify({ type: 'request-history', corrId: 'h1', scope: 'kid' }));
    await watch.until('error');
    const reader = await observer('reader');
    for (const message of [
      { type: 'route-to-child', childName: 'kid', content: 'x', corrId: 'a' },
      { type: 'note-child-messages', childName: 'kid', on: true },
      { type: 'fleet-stop', name: 'kid' },
      { type: 'command', scope: 'kid', command: '/status', corrId: 'a' },
    ]) {
      reader.ws.send(JSON.stringify(message));
      await reader.until('error', (f) => String(f.message).includes(message.type));
    }
    expect(calls).toEqual([]);
  });

  test("a page is told which failures it can act on, and why a child's history can't be read only as a holder of ops", async () => {
    const [c, reader] = [await operator(), await observer('reader')];
    let n = 0;
    for (const [answer, code] of [
      [{ status: 400, error: 'unknown panel op: history' }, 'unsupported'],
      [{ status: 501, error: 'no windowed reads' }, 'unsupported'],
      [{ status: 409, error: 'the session is being switched' }, 'busy'],
      [{ status: 502, error: 'its socket at /srv/kid closed' }, undefined],
    ] as const) {
      panel = () => ({ ok: false, ...answer });
      const corrId = `h${++n}`;
      const told = await ask(c, { type: 'request-history', corrId, scope: 'kid' }, 'error');
      expect(told.code).toBe(code);
      expect(told.message).toContain(answer.error);
      const toReader = await ask(reader, { type: 'request-history', corrId, scope: 'kid' }, 'error');
      expect(toReader).toEqual({ ...told, message: "kid's history couldn't be read" });
    }
  });

  test("a child's stored rows go to each client as its scopes cover them, and its other record events with messages", async () => {
    const clients = {
      operator: await operator(), reader: await observer('reader'), interior: await observer('interior'), watch: await observer('watch'),
    };
    const at = { sessionId: 's9', branchId: '2' };
    childEvent('kid', { type: 'record:appended', ...at, entry: entry(10, [SAID, THOUGHT, TOOL]) });
    childEvent('kid', { type: 'record:appended', ...at, entry: entry(11, [THOUGHT]) });
    childEvent('kid', { type: 'record:changed', sessionId: 's10', branchId: '1' });
    await host.fence(Object.values(clients));
    const got = (c: Connection) => c.framesOf('child-event').map((f) => {
      const event = f.event as Frame;
      return event.entry ? `${event.entry.id}: ${event.entry.blocks.map((b: Frame) => b.kind).join('+')}` : event.type;
    });
    const all = ['m10: text+thinking+tool_use', 'm11: thinking', 'record:changed'];
    expect(got(clients.operator)).toEqual(all);
    expect(got(clients.interior)).toEqual(all);
    expect(got(clients.reader)).toEqual(['m10: text', 'record:changed']);
    expect(got(clients.watch)).toEqual([]);
    expect(clients.operator.framesOf('message-appended')).toEqual([]);
  });

  test("the welcome and a frame at each change tell the children's states, with why one isn't running for ops alone", async () => {
    states = [{ name: 'kid', state: 'crashed', connection: 1, detail: 'code=1' }];
    const clients = {
      operator: await operator(), operations: await observer('operations'), reader: await observer('reader'), watch: await observer('watch'),
    };
    const bare = [{ name: 'kid', state: 'crashed', connection: 1 }];
    const welcomed = (c: Connection) => (c.framesOf('welcome')[0] as Frame).fleet;
    expect(welcomed(clients.operator)).toEqual(states);
    expect(welcomed(clients.operations)).toEqual(states);
    expect(welcomed(clients.reader)).toEqual(bare);
    expect(welcomed(clients.watch)).toBeUndefined();

    changed();
    changed();
    await host.fence(Object.values(clients));
    const told = (c: Connection) => c.framesOf('fleet-children').map((f) => f.children);
    expect(told(clients.operator)).toEqual([states]);
    expect(told(clients.operations)).toEqual([states]);
    expect(told(clients.reader)).toEqual([bare]);
    expect(told(clients.watch)).toEqual([]);
  });

  test("a message goes to the child as a person's, from its tab with the id its row will carry, and there only a failure is answered", async () => {
    const c = await operator();
    c.ws.send(JSON.stringify({ type: 'route-to-child', childName: 'kid', content: 'hello', corrId: 't1' }));
    c.ws.send(JSON.stringify({ type: 'route-to-child', childName: 'kid', content: 'aside' }));
    expect((await c.until('command-result')).lines).toEqual([{ text: '→ @kid: aside', style: 'system' }]);
    expect(calls).toEqual([['textChild', 'kid', 'hello', 't1'], ['textChild', 'kid', 'aside', undefined]]);

    sent = async () => ({ success: false, error: "child 'kid' has exited" });
    const failed = await ask(c, { type: 'route-to-child', childName: 'kid', content: 'again', corrId: 't2' }, 'error');
    expect(failed).toEqual({ type: 'error', corrId: 't2', message: "child 'kid' has exited" });
    c.ws.send(JSON.stringify({ type: 'route-to-child', childName: 'kid', content: 'aside' }));
    expect(await c.until('command-result', (f) => f.lines[0].style === 'tool'))
      .toMatchObject({ lines: [{ text: "route failed: child 'kid' has exited" }] });
    expect(c.framesOf('command-result')).toHaveLength(2);
    expect(noted).toEqual([]);
  });

  test("where a child's messages are noted, the parent's agent is told of each message a person got through to a child, and its row is the only answer", async () => {
    notes = true;
    const c = await operator();
    const write = (content: string, more: Frame = {}): void =>
      c.ws.send(JSON.stringify({ type: 'route-to-child', childName: 'kid', content, ...more }));
    write('from the tab', { corrId: 'n1' });
    write('by name');
    await ask(c, { type: 'request-history', corrId: 'h1', scope: 'kid' }, 'history-page');
    expect(noted).toEqual([['parent-agent', 'kid', 'from the tab'], ['parent-agent', 'kid', 'by name']]);
    expect(c.framesOf('command-result')).toEqual([]);

    sent = async () => ({ success: false, error: 'gone' });
    await ask(c, { type: 'route-to-child', childName: 'kid', content: 'lost', corrId: 'n2' }, 'error');
    write('lost too');
    expect((await c.until('command-result')).lines).toMatchObject([{ text: '→ @kid: lost too' }, { text: 'route failed: gone' }]);
    expect(noted).toHaveLength(2);

    sent = async () => ({ success: true });
    agents = [];
    write('to no agent');
    expect((await c.until('command-result', (f) => f.lines.length === 1)).lines).toMatchObject([{ text: '→ @kid: to no agent' }]);
    expect(noted).toHaveLength(2);
  });

  test('a message is noted as its page showed, whatever has been chosen by the time it comes or gets through', async () => {
    const c = await operator();
    const send = (content: string, note?: boolean) => c.ws.send(JSON.stringify(
      { type: 'route-to-child', childName: 'kid', content, corrId: content, ...(note === undefined ? {} : { note }) }));
    send('shown on, now off', true);
    await host.fence([c]);
    notes = true;
    send('shown off, now on', false);
    await host.fence([c]);
    sent = async () => { notes = false; return { success: true }; };
    send('from an older page, chosen on as it came');
    await host.fence([c]);
    expect(noted.map((note) => note[2])).toEqual(['shown on, now off', 'from an older page, chosen on as it came']);
  });

  test("a choice goes to the fleet, and one that isn't kept is told with how the children stand", async () => {
    const [c, other] = [await operator(), await operator()];
    c.ws.send(JSON.stringify({ type: 'note-child-messages', childName: 'kid', on: true }));
    await host.fence([c]);
    expect(calls).toEqual([['chooseNotes', 'kid', true]]);
    expect(c.framesOf('error')).toEqual([]);

    choose = () => { throw new Error('disk full'); };
    c.ws.send(JSON.stringify({ type: 'note-child-messages', childName: 'kid', on: true }));
    expect((await c.until('error')).message).toBe("The choice for kid wasn't changed: disk full");
    expect((await c.until('fleet-children')).children).toEqual(states);
    await host.fence([other]);
    expect(other.framesOf('fleet-children')).toEqual([]);
  });

  test("a command for a child runs there, not here, and only one that wasn't sent is answered", async () => {
    const c = await operator();
    c.ws.send(JSON.stringify({ type: 'command', scope: 'kid', command: '/help', corrId: 'c1' }));
    sent = async () => ({ success: false, error: "child 'kid' has exited" });
    expect(await ask(c, { type: 'command', scope: 'kid', command: '/help', corrId: 'c2' }, 'error'))
      .toEqual({ type: 'error', corrId: 'c2', message: "child 'kid' has exited" });
    expect(calls).toEqual([['commandChild', 'kid', '/help', 'c1'], ['commandChild', 'kid', '/help', 'c2']]);
    expect(c.framesOf('command-result')).toEqual([]);
  });

  test("a restart asked from a child's tab is answered there", async () => {
    const c = await operator();
    expect(await ask(c, { type: 'fleet-restart', name: 'kid', corrId: 'r1' }, 'command-result')).toEqual({
      type: 'command-result', corrId: 'r1', lines: [{ text: 'restarted kid', style: 'system' }],
    });
    c.ws.send(JSON.stringify({ type: 'fleet-restart', name: 'kid' }));
    expect(await c.until('command-result', (f) => f.corrId === undefined)).toEqual({
      type: 'command-result', lines: [{ text: 'restarted kid', style: 'system' }],
    });
  });

  test("once the host has begun to stop, it tells the page that it takes no message, and what a child's tab asks is refused under its corrId and reaches no child", async () => {
    const c = await operator();
    const refused = 'the host is stopping, so nothing was done; try again once it is back';
    try {
      host.module.refuseFromNowOn();
      await c.until('host-detached');
      for (const message of [
        { type: 'request-history', scope: 'kid', corrId: 'kid/1' },
        { type: 'route-to-child', childName: 'kid', content: 'x', corrId: 'kid/2', note: true },
        { type: 'command', scope: 'kid', command: '/status', corrId: 'kid/3' },
      ]) expect(await ask(c, message, 'error')).toEqual({ type: 'error', corrId: message.corrId, message: refused });
      expect(await ask(c, { type: 'fleet-restart', name: 'kid', corrId: 'kid/4' }, 'command-result')).toEqual({
        type: 'command-result', corrId: 'kid/4', lines: [{ text: `fleet-restart kid refused: ${refused}`, style: 'tool' }],
      });
      c.ws.send(JSON.stringify({ type: 'note-child-messages', childName: 'kid', on: true }));
      await c.until('error', (f) => f.corrId === undefined);
      expect([calls, noted]).toEqual([[], []]);
    } finally {
      host.rebind();
    }
  });
});

test('a host without a fleet module says nothing of a fleet', async () => {
  const host = await startObservedHost({ grants: {} });
  const c = await host.operator();
  expect(c.framesOf('welcome')[0]).not.toHaveProperty('fleet');
  c.ws.send(JSON.stringify({ type: 'request-history', corrId: 'h1', scope: 'kid' }));
  expect(await c.until('error')).toMatchObject({ corrId: 'h1', message: expect.stringContaining('fleet module not loaded') });
  c.ws.close();
  await host.stop();
});
