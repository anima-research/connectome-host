import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { FleetModule, HOST_FORCED_TELEMETRY_EVENTS, unionWithReducerRequired } from '../src/modules/fleet-module.js';
import type { FleetChildWire } from '../src/web/protocol.js';

const MOCK_CHILD_PATH = join(import.meta.dir, 'mock-headless-child.ts');

describe('what the fleet module gives a chat tab', () => {
  let dir: string;
  let fleet: FleetModule;
  let seen: FleetChildWire[][];

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'fleet-child-chat-'));
    fleet = new FleetModule({
      childIndexPath: MOCK_CHILD_PATH,
      childCommands: ['/crash'],
      socketWaitTimeoutMs: 10_000, readyTimeoutMs: 5_000, gracefulShutdownMs: 3_000, sigtermEscalationMs: 1_000,
    });
    seen = [];
    fleet.onChildrenChange(() => seen.push(fleet.childStates()));
  });
  afterEach(async () => {
    await fleet.stop();
    rmSync(dir, { recursive: true, force: true });
  });

  const call = async (name: string, input: Record<string, unknown>) => {
    const result = await fleet.handleToolCall({ id: name, name, input });
    if (!result.success) throw new Error(result.error);
  };
  const launch = (name = 'kid') => call('launch', { name, recipe: 'mock-recipe', dataDir: join(dir, name) });
  const settle = () => new Promise((r) => setTimeout(r, 20));
  const statesOf = (name: string) => seen
    .map((states) => states.find((s) => s.name === name)?.state)
    .filter((state, i, all) => state !== undefined && state !== all[i - 1]);
  const written = (name = 'kid') => {
    const socket = fleet.getChildren().get(name)!.socket!;
    const lines: unknown[] = [];
    const write = socket.write.bind(socket);
    socket.write = ((line: string) => {
      lines.push(JSON.parse(line));
      return write(line);
    }) as typeof socket.write;
    return lines;
  };

  test("a child's states are told as it starts, stops and starts again, each connection under another number", async () => {
    await launch();
    await settle();
    expect(statesOf('kid')).toEqual(['starting', 'running']);
    const first = fleet.childStates()[0]!;
    expect(first).toEqual({ name: 'kid', state: 'running', connection: first.connection, noted: false });

    seen = [];
    await call('kill', { name: 'kid' });
    await settle();
    expect(statesOf('kid')).toEqual(['stopping', 'stopped']);

    seen = [];
    await call('restart', { name: 'kid' });
    await settle();
    expect(statesOf('kid').slice(-2)).toEqual(['starting', 'running']);
    expect(fleet.childStates()[0]!.connection).toBeGreaterThan(first.connection);
  }, 30_000);

  test('a child that crashed says so, with how', async () => {
    await launch();
    await call('command', { name: 'kid', command: '/crash' });
    const deadline = performance.now() + 5_000;
    while (fleet.childStates()[0]!.state !== 'crashed' && performance.now() < deadline) await settle();
    expect(fleet.childStates()[0]).toMatchObject({ state: 'crashed', detail: 'code=1' });
    await settle();
    expect(statesOf('kid').at(-1)).toBe('crashed');
  }, 30_000);

  test("a person's message goes as a console line, and the agent's fleet--send as before", async () => {
    await launch();
    const lines = written();
    expect((await fleet.textChild('kid', 'hello', 't1')).success).toBe(true);
    await call('send', { name: 'kid', content: 'from the agent', from: 'console' });
    expect(lines).toEqual([
      { type: 'text', content: 'hello', from: 'console', corrId: 't1' },
      { type: 'text', content: 'from the agent' },
    ]);
    expect(await fleet.textChild('nobody', 'hello')).toMatchObject({ success: false });
  }, 30_000);

  test("a person's command goes with the id its answer will carry, /bug too, which the agent can't send", async () => {
    await launch();
    const lines = written();
    for (const command of ['/status', '/bug it broke']) expect((await fleet.commandChild('kid', command, 'c1')).success).toBe(true);
    await call('command', { name: 'kid', command: '/status' });
    expect(call('command', { name: 'kid', command: '/bug it broke' })).rejects.toThrow('/bug is for a person');
    expect(lines).toEqual([
      { type: 'command', command: '/status', from: 'fleet', corrId: 'c1' },
      { type: 'command', command: '/bug it broke', from: 'fleet', corrId: 'c1' },
      { type: 'command', command: '/status', from: 'fleet' },
    ]);
  }, 30_000);

  test("the record's events reach the host's readers under any subscription, and stay out of what fleet--peek shows", async () => {
    const forced = ['record:appended', 'record:changed'];
    expect(HOST_FORCED_TELEMETRY_EVENTS).toEqual(expect.arrayContaining(forced));
    expect(unionWithReducerRequired(['lifecycle'])).toEqual(expect.arrayContaining(forced));
    await launch();
    const child = fleet.getChildren().get('kid')! as { events: unknown[] };
    const before = child.events.length;
    const heard: string[] = [];
    fleet.onChildEvent('kid', (_name, event) => { heard.push(event.type); });
    const record = (fleet as unknown as { recordEvent(child: unknown, event: unknown): void });
    for (const type of forced) record.recordEvent(child, { type });
    expect(heard).toEqual(forced);
    expect(child.events).toHaveLength(before);
  }, 30_000);
});
