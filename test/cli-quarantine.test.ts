import { afterEach, expect, test } from 'bun:test';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, type Server } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { COMMANDS } from '../src/cli/connectome.js';
import { quarantine, waiver } from '../src/cli/quarantine.js';

const made: string[] = [];
const servers: Server[] = [];
afterEach(() => {
  for (const server of servers.splice(0)) server.close();
  for (const dir of made.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const KEY = 'b'.repeat(64);
const BINDING = { namespace: 'agents/resident', branch: 'main', loadId: 'load-1' };

function install(): { root: string; data: string } {
  const top = realpathSync(mkdtempSync(join(tmpdir(), 'cli-quarantine-')));
  made.push(top);
  const root = join(top, 'connectome-host');
  const data = join(top, 'data');
  mkdirSync(root);
  mkdirSync(data);
  writeFileSync(join(root, 'install.json'), JSON.stringify({ v: 1, dataDir: data, extraState: [] }));
  return { root, data };
}

/** A host that answers each quarantine-request with `answer`'s value, or closes the connection unanswered for 'close'. */
async function fakeHost(data: string, answer: (request: Record<string, unknown>) => Record<string, unknown> | 'close'):
  Promise<Array<Record<string, unknown>>> {
  const asked: Array<Record<string, unknown>> = [];
  const server = createServer((socket) => {
    socket.write(`${JSON.stringify({ type: 'lifecycle', phase: 'ready', pid: 4242, recipe: 'Resident', turnWork: false })}\n`);
    let buffer = '';
    socket.setEncoding('utf8');
    socket.on('data', (chunk: string) => {
      buffer += chunk;
      for (let index = buffer.indexOf('\n'); index >= 0; index = buffer.indexOf('\n')) {
        const message = JSON.parse(buffer.slice(0, index));
        buffer = buffer.slice(index + 1);
        if (message.type !== 'quarantine-request') continue;
        asked.push(message.request);
        const reply = answer(message.request);
        if (reply === 'close') socket.destroy();
        else socket.write(`${JSON.stringify({ ...reply, type: 'quarantine-response', corrId: message.corrId })}\n`);
      }
    });
    socket.on('error', () => {});
  });
  servers.push(server);
  await new Promise<void>((listening) => server.listen(join(data, 'quarantine.sock'), () => listening()));
  return asked;
}

async function run(root: string, argv: string[]): Promise<{ status: number; out: string[]; err: string[] }> {
  const out: string[] = [];
  const err: string[] = [];
  const status = await quarantine({ root, argv, out: (line) => out.push(line), err: (line) => err.push(line) });
  return { status, out, err };
}

const inspected = (generation: string | null = '42', loadId = 'load-1') => ({
  status: 'ok', binding: { ...BINDING, loadId }, records: generation === null ? [] : [{ key: KEY, generation, selectable: true }],
  totalRecords: generation === null ? 0 : 1, complete: true,
});

test('connectome lists quarantine among its commands', () => {
  expect(COMMANDS.map((command) => command.name)).toContain('quarantine');
});

test('words it doesn\'t take, a release without its exact confirmation among them, exit 2 and ask no host', async () => {
  const { root } = install();
  for (const argv of [[], ['inspect'], ['inspect', 'resident', KEY, 'more'], ['clear', 'resident'], ['result', 'resident', KEY],
    ['release', 'resident', KEY, '42', 'load-1'], ['release', 'resident', KEY, '42', 'load-1', '--confirm', 'yes'],
    ['release', 'resident', KEY, '42', 'load-1', '--confirm', waiver(KEY, '43')]]) {
    const ran = await run(root, argv);
    expect(ran.status).toBe(2);
    expect(ran.err.join('\n')).toContain('usage: ');
  }
  expect((await run(root, ['release', 'resident', KEY, '42', 'load-1', '--confirm', 'yes'])).err[0])
    .toStartWith(`connectome: release takes --confirm "waive ${KEY} 42", word for word; nothing was asked.`);
});

test('inspect prints the host\'s answer and exits 0 only for ok', async () => {
  const { root, data } = install();
  let answer: Record<string, unknown> = inspected();
  const asked = await fakeHost(data, () => answer);
  const ran = await run(root, ['inspect', 'resident']);
  expect(ran.status).toBe(0);
  expect(JSON.parse(ran.out.join('\n'))).toEqual(inspected());
  expect(asked).toEqual([{ op: 'inspect', agent: 'resident' }]);
  answer = { status: 'refused', reason: 'no agent named "x" is loaded' };
  const refused = await run(root, ['inspect', 'x', KEY]);
  expect(refused.status).toBe(1);
  expect(JSON.parse(refused.out.join('\n'))).toEqual(answer);
  expect(asked[1]).toEqual({ op: 'inspect', agent: 'x', key: KEY });
});

test('release sends the strategy the binding it just read, once, when that is still the load named', async () => {
  const { root, data } = install();
  const asked = await fakeHost(data, (request) => request.op === 'inspect' ? inspected()
    : { status: 'released', key: KEY, generation: '42', remainingRecords: 0 });
  const ran = await run(root, ['release', 'resident', KEY, '42', 'load-1', '--confirm', waiver(KEY, '42')]);
  expect(ran.status).toBe(0);
  expect(JSON.parse(ran.out.join('\n'))).toEqual({ status: 'released', key: KEY, generation: '42', remainingRecords: 0 });
  expect(asked).toEqual([
    { op: 'inspect', agent: 'resident', key: KEY },
    { op: 'release', agent: 'resident', key: KEY, expectedGeneration: '42', expectedBinding: BINDING },
  ]);
});

test('release against another load sends no release', async () => {
  const { root, data } = install();
  const asked = await fakeHost(data, () => inspected('42', 'load-2'));
  const ran = await run(root, ['release', 'resident', KEY, '42', 'load-1', '--confirm', waiver(KEY, '42')]);
  expect(ran.status).toBe(1);
  expect(JSON.parse(ran.out.join('\n'))).toMatchObject({ status: 'stale', binding: { loadId: 'load-2' } });
  expect(asked.map((request) => request.op)).toEqual(['inspect']);
});

test('a release the strategy answers stale or not-held exits 1', async () => {
  const { root, data } = install();
  for (const status of ['stale', 'not-held', 'uncertain']) {
    const asked = await fakeHost(data, (request) => request.op === 'inspect' ? inspected() : { status });
    const ran = await run(root, ['release', 'resident', KEY, '42', 'load-1', '--confirm', waiver(KEY, '42')]);
    expect(ran.status).toBe(1);
    expect(JSON.parse(ran.out.join('\n'))).toEqual({ status });
    expect(asked.map((request) => request.op)).toEqual(['inspect', 'release']);
    servers.splice(0).forEach((server) => server.close());
  }
});

test('a release whose answer doesn\'t come is sent once, and points to result', async () => {
  const { root, data } = install();
  const asked = await fakeHost(data, (request) => request.op === 'inspect' ? inspected() : 'close');
  const ran = await run(root, ['release', 'resident', KEY, '42', 'load-1', '--confirm', waiver(KEY, '42')]);
  expect(ran.status).toBe(1);
  expect(ran.out).toEqual([]);
  expect(ran.err.join('\n')).toContain('whether it cleared that generation is unknown. Nothing was retried.');
  expect(ran.err.join('\n')).toContain(`quarantine result resident ${KEY} 42\` says whether it is still held.`);
  expect(asked.map((request) => request.op)).toEqual(['inspect', 'release']);
});

test('the result it points to is one shell word per argument, whatever the agent is named', async () => {
  const { root, data } = install();
  await fakeHost(data, (request) => request.op === 'inspect' ? inspected() : 'close');
  const agent = "My Resident's $(touch pwned) `x` ;|&";
  const ran = await run(root, ['release', agent, KEY, '42', 'load-1', '--confirm', waiver(KEY, '42')]);
  expect(ran.status).toBe(1);
  const suggested = /`(\S+) quarantine result (.*)` says whether it is still held\./.exec(ran.err.join('\n'));
  expect(suggested).not.toBeNull();
  // What a shell makes of the suggestion's arguments, word by word, with nothing run.
  const words = spawnSync('sh', ['-c', `printf '%s\\0' ${suggested![2]}`], { cwd: data, encoding: 'utf8' });
  expect(words.status).toBe(0);
  expect(words.stdout.split('\0').slice(0, -1)).toEqual([agent, KEY, '42']);
  expect(existsSync(join(data, 'pwned'))).toBe(false);
});

test('result reads that generation back: 0 when not held, 1 when held', async () => {
  const { root, data } = install();
  let answer = inspected('42');
  const asked = await fakeHost(data, () => answer);
  const held = await run(root, ['result', 'resident', KEY, '42']);
  expect(held.status).toBe(1);
  expect(JSON.parse(held.out.join('\n'))).toEqual({ status: 'held', agent: 'resident', key: KEY, generation: '42', binding: BINDING });
  answer = inspected(null);
  const gone = await run(root, ['result', 'resident', KEY, '42']);
  expect(gone.status).toBe(0);
  expect(JSON.parse(gone.out.join('\n'))).toEqual({ status: 'not-held', agent: 'resident', key: KEY, generation: '42', binding: BINDING });
  answer = inspected('43');
  const another = await run(root, ['result', 'resident', KEY, '42']);
  expect(another.status).toBe(0);
  expect(JSON.parse(another.out.join('\n'))).toMatchObject({ status: 'not-held', heldGeneration: '43' });
  expect(asked.every((request) => request.op === 'inspect')).toBe(true);
});

test('with no host, nothing is asked', async () => {
  const { root } = install();
  const ran = await run(root, ['inspect', 'resident']);
  expect(ran.status).toBe(1);
  expect(ran.err[0]).toStartWith('connectome: no host answers (there\'s no socket at ');
  expect(ran.err[0]).toContain('quarantine.sock');
  expect(ran.err[0]).toEndWith('A host older than this command opens no quarantine socket. Nothing was asked.');
});
