import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { AgentFramework, type Module } from '@animalabs/agent-framework';
import { Membrane, MockAdapter, NativeFormatter } from '@animalabs/membrane';
import { FleetModule } from '../src/modules/fleet-module.js';
import { TuiModule } from '../src/modules/tui-module.js';
import { toWireEntry } from '../src/web/history.js';

describe("a parent agent's note of what a person wrote to its child", () => {
  let dir: string;
  let adapter: MockAdapter;
  let fleet: FleetModule;
  let framework: AgentFramework;

  beforeEach(async () => {
    dir = mkdtempSync(join(tmpdir(), 'fleet-parent-note-'));
    adapter = new MockAdapter({ defaultResponse: 'ok' });
    fleet = new FleetModule();
    framework = await AgentFramework.create({
      storePath: join(dir, 'store'),
      membrane: new Membrane(adapter, { formatter: new NativeFormatter() }),
      agents: [{ name: 'parent', model: 'mock', systemPrompt: 'parent', maxTokens: 256 }],
      modules: [new TuiModule(), fleet as unknown as Module],
    });
    framework.start();
  });
  afterEach(async () => {
    await framework.stop();
    rmSync(dir, { recursive: true, force: true });
  });

  const notes = () => framework.getAgent('parent')!.getContextManager().getAllMessages()
    .map((m, i) => toWireEntry(m, i))
    .filter((entry) => entry.speaker === 'host · message to child');
  const turn = async () => {
    const before = adapter.getRequestLog().length;
    framework.pushEvent({ type: 'external-message', source: 'tui', content: 'hi', metadata: {}, triggerInference: true } as never);
    const deadline = performance.now() + 5_000;
    while (adapter.getRequestLog().length === before) {
      if (performance.now() > deadline) throw new Error('no turn started');
      await new Promise((r) => setTimeout(r, 10));
    }
    return JSON.stringify(adapter.getRequestLog().at(-1)!.request);
  };

  test('it is stored at once and starts no turn, and the next turn reads it', async () => {
    expect(fleet.noteTextToChild('parent', 'miner', 'dig here')).toBe(true);
    expect(notes()).toMatchObject([{
      toChild: 'miner', blocks: [{ text: expect.stringContaining("fleet child 'miner' directly") }, { text: 'dig here' }],
    }]);
    await new Promise((r) => setTimeout(r, 300));
    expect(adapter.getRequestLog()).toEqual([]);

    expect(await turn()).toContain('dig here');
  });

  test('a long message is cut, and the note says how to get the rest', () => {
    fleet.noteTextToChild('parent', 'miner', 'x'.repeat(8_000));
    fleet.noteTextToChild('parent', 'miner', 'x'.repeat(8_200));
    const [whole, cut] = notes().map((note) => note.blocks as Array<{ text: string }>);
    expect(whole).toMatchObject([{ text: expect.stringMatching(/'miner' answers it\.$/) }, { text: 'x'.repeat(8_000) }]);
    expect(cut).toMatchObject([
      { text: expect.stringMatching(/Only the start of its 8200 characters is here: for the rest, ask 'miner' with fleet--send, and read the answer with fleet--peek\.$/) },
      { text: `${'x'.repeat(8_000)}…` },
    ]);
  });

  test('an agent the host has not got is no error for who wrote', () => {
    expect(fleet.noteTextToChild('nobody', 'miner', 'dig here')).toBe(false);
    expect(notes()).toEqual([]);
  });

  test("only the host's own note is shown as one", () => {
    const row = { id: 'm1', participant: 'user', content: [{ type: 'text', text: 'hi' }], metadata: { toChild: 'miner' } };
    expect(toWireEntry(row, 0)).not.toHaveProperty('toChild');
  });
});

describe('which children a parent agent is told about', () => {
  let dir: string;
  let fleet: FleetModule;
  let framework: AgentFramework;

  const start = async (store = 'store') => {
    fleet = new FleetModule({
      childIndexPath: join(import.meta.dir, 'mock-headless-child.ts'),
      socketWaitTimeoutMs: 10_000, readyTimeoutMs: 5_000, gracefulShutdownMs: 3_000, sigtermEscalationMs: 1_000,
      autoStart: [
        { name: 'told', recipe: 'mock-recipe', dataDir: join(dir, 'told'), autoStart: false, noteDirectMessages: true },
        { name: 'untold', recipe: 'mock-recipe', dataDir: join(dir, 'untold'), autoStart: false },
      ],
    });
    framework = await AgentFramework.create({
      storePath: join(dir, store),
      membrane: new Membrane(new MockAdapter({ defaultResponse: 'ok' }), { formatter: new NativeFormatter() }),
      agents: [{ name: 'parent', model: 'mock', systemPrompt: 'parent', maxTokens: 256 }],
      modules: [new TuiModule(), fleet as unknown as Module],
    });
    framework.start();
  };
  const restart = async (store?: string) => {
    await framework.stop();
    await start(store);
  };
  const call = async (name: string, input: Record<string, unknown>) => {
    const result = await fleet.handleToolCall({ id: name, name, input });
    if (!result.success) throw new Error(result.error);
  };
  const launch = (name: string, more: Record<string, unknown> = {}) =>
    call('launch', { name, recipe: 'mock-recipe', dataDir: join(dir, name), ...more });
  const noted = () => Object.fromEntries(fleet.childStates().map((c) => [c.name, c.noted]));

  beforeEach(async () => {
    dir = mkdtempSync(join(tmpdir(), 'fleet-note-choice-'));
    await start();
  });
  afterEach(async () => {
    await framework.stop();
    rmSync(dir, { recursive: true, force: true });
  });

  test("a child starts as its recipe entry says, one without an entry off, whatever the agent's launch asks", async () => {
    await launch('told');
    await launch('untold');
    await launch('own', { noteDirectMessages: true });
    expect(noted()).toEqual({ told: true, untold: false, own: false });
    expect(() => fleet.chooseNotes('nobody', true)).toThrow("no child 'nobody'");
  });

  test('a choice is for its child alone, and holds over its stop, a launch anew and a restart of the host', async () => {
    await launch('told');
    await launch('own');
    const seen: unknown[] = [];
    fleet.onChildrenChange(() => seen.push(noted()));
    fleet.chooseNotes('own', true);
    await new Promise((r) => setTimeout(r, 0));
    expect(seen).toEqual([{ told: true, own: true }]);
    fleet.chooseNotes('told', false);

    await call('kill', { name: 'own' });
    expect(noted()).toEqual({ told: false, own: true });
    await launch('own');
    expect(noted()).toEqual({ told: false, own: true });

    await restart();
    expect(noted()).toEqual({ told: false, own: true });
    await restart('another-session');
    await launch('told');
    expect(noted()).toEqual({ told: true });
  });

  test('a choice holds over a move to a branch from before it, and a restart there', async () => {
    await launch('own');
    await call('kill', { name: 'own' });
    const cm = framework.getAgent('parent')!.getContextManager();
    const first = cm.addMessage('user', [{ type: 'text', text: 'one' }]);
    cm.addMessage('user', [{ type: 'text', text: 'two' }]);
    fleet.chooseNotes('own', true);
    const before = cm.currentBranch().id;
    await framework.rollbackToMessage('parent', { messageId: first });
    expect(cm.currentBranch().id).not.toBe(before);
    expect(noted()).toEqual({ own: true });
    await restart();
    expect(noted()).toEqual({ own: true });
  });

  test("a choice that can't be kept isn't made", async () => {
    await launch('own');
    fleet.setStoreSync(() => { throw new Error('disk full'); });
    expect(() => fleet.chooseNotes('own', true)).toThrow('disk full');
    fleet.setStoreSync(() => {});
    expect(noted()).toEqual({ own: false });
  });
});
