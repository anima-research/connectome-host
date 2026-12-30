import { describe, expect, test } from 'bun:test';
import { spawn } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { FleetModule } from '../src/modules/fleet-module.js';
import { validateRecipe } from '../src/recipe.js';
import { connectWhenAccepting } from './ipc-connect.js';

/** A fleet with one ready child, and the commands that child was sent. */
function fleetWithChild(childCommands?: string[]) {
  const fleet = new FleetModule({ childCommands });
  const sent: string[] = [];
  (fleet as unknown as { children: Map<string, object> }).children.set('kid', {
    name: 'kid', status: 'ready', events: [], subscription: ['*'],
    socket: { write: (line: string) => { sent.push((JSON.parse(line) as { command: string }).command); return true; } },
  });
  const run = (command: string) => fleet.handleToolCall({ id: 'c', name: 'command', input: { name: 'kid', command } });
  return { fleet, sent, run };
}

const CHANGES = [
  '/puppet shell {"command":"id"}', '/undo', '/redo', '/checkout main', '/branchto m1', '/newtopic', '/newtopic on', '/nudge',
  '/checkpoint cp', '/restore cp', '/budget 5k', '/fast on', '/export', '/quit', '/q',
  '/session new', '/session create', '/session switch other', '/session sw other', '/session rename x', '/session delete x --confirm', '/session rm x',
  '/mcp add x sh', '/mcp remove x', '/mcp env x A=b', '/mcp', '/mcp list',
  '/fleet stop x', '/fleet kill x', '/fleet restart x',
  '/auth login', '/auth refresh', '/auth recheck', '/auth token x',
  '/update install', '/update restart', '/update back', '/release-provider-wait', '/a-command-added-later',
];
const READS = [
  '/help', '/status', '/usage', '/history', '/history 5', '/find some words', '/lessons', '/branches', '/tools', '/tools kid', '/recipe',
  '/session', '/session list', '/session ls', '/fleet', '/fleet list', '/fleet status x',
  '/auth', '/auth status', '/fast', '/fast status', '/update', '/update check', '/budget', '/checkpoint', '/restore',
];

describe('what an agent may run in a child with fleet--command', () => {
  test('by default, the commands that read, and none that changes the child', async () => {
    const { sent, run } = fleetWithChild();
    for (const command of READS) expect([command, (await run(command)).success]).toEqual([command, true]);
    expect(sent).toEqual(READS);
    for (const command of CHANGES) {
      const result = await run(command);
      expect([command, result.success, result.isError]).toEqual([command, false, true]);
      expect(result.error).toContain('modules.fleet.childCommands');
    }
    expect(sent).toEqual(READS);
  });

  test('a line is read as the child reads it, whatever its first character and spacing', async () => {
    const { sent, run } = fleetWithChild();
    for (const command of ['/ puppet x', '!undo', 'xundo', '/\tundo', '/session\tswitch x', '/budget\n5k', '/auth  token x', '/', '']) {
      expect([command, (await run(command)).success]).toEqual([command, false]);
    }
    expect(sent).toEqual([]);
    expect((await run('/ session   list ')).success).toBe(true);
  });

  test('the refusal leaves out what followed the command, which can be a credential', async () => {
    const { run } = fleetWithChild();
    const { error } = await run('/auth token sk-secret');
    expect(error).toStartWith("Nothing was sent: this /auth command isn't one this host lets its agent run in a child");
    expect(error).not.toContain('sk-secret');
  });

  test("the recipe's childCommands allows more: the lines that begin with an entry's words, and /bug never", async () => {
    const { fleet, sent, run } = fleetWithChild(['/newtopic', '/auth refresh', '/bug']);
    const allowed = ['/newtopic', '/newtopic Moving on.', '/auth refresh', '/status'];
    for (const command of allowed) expect([command, (await run(command)).success]).toEqual([command, true]);
    for (const command of ['/newtopics', '/auth token x', '/auth refreshed', '/undo', '/bug it broke']) {
      expect([command, (await run(command)).success]).toEqual([command, false]);
    }
    expect(sent).toEqual(allowed);
    const described = (f: FleetModule) => f.getTools().find((tool) => tool.name === 'command')!.description;
    expect(described(fleet)).toContain('/newtopic, /auth refresh');
    expect(described(fleetWithChild().fleet)).not.toContain('/newtopic');
  });

  test("a person's command to a child isn't checked", async () => {
    const { fleet, sent } = fleetWithChild();
    for (const command of CHANGES) expect((await fleet.commandChild('kid', command, 'c1')).success).toBe(true);
    expect(sent).toEqual(CHANGES);
  });
});

describe('modules.fleet.childCommands', () => {
  const withCommands = (childCommands: unknown) => validateRecipe({
    name: 'r', agent: { systemPrompt: 's' }, modules: { fleet: { childCommands } },
  });

  test('takes slash commands, and refuses a pattern or a name without its slash', () => {
    expect(withCommands(['/newtopic', '/auth refresh', '/budget']).modules?.fleet).toEqual({ childCommands: ['/newtopic', '/auth refresh', '/budget'] });
    for (const bad of ['*', '/*', '/session *', 'newtopic', '/', '', '/bug', '/bug it broke']) {
      expect(() => withCommands([bad])).toThrow(/childCommands\[0\] must be a slash command/);
    }
    expect(() => withCommands('/newtopic')).toThrow(/childCommands must be a list of strings/);
  });

  test('allows each command that the shipped conductor is told of', async () => {
    const recipe = validateRecipe(JSON.parse(readFileSync(join(import.meta.dir, '../recipes/triumvirate.json'), 'utf8')));
    const line = String(recipe.agent.systemPrompt).split('\n').find((text) => text.includes('`fleet--command'))!;
    const told = [...line.matchAll(/`(\/[^`]+)`/g)].map((match) => match[1]!);
    expect(told).toEqual(['/status', '/newtopic']);
    const { run } = fleetWithChild((recipe.modules!.fleet as { childCommands?: string[] }).childCommands);
    for (const command of told) expect([command, (await run(command)).success]).toEqual([command, true]);
  });

  test("reaches the host's fleet from its recipe", async () => {
    const dir = mkdtempSync(join(tmpdir(), 'fleet-child-commands-'));
    const recipe = join(dir, 'recipe.json');
    writeFileSync(recipe, JSON.stringify({
      name: 'Parent', agent: { name: 'parent', systemPrompt: 'never asked to infer in this test' },
      modules: { subagents: false, lessons: false, retrieval: false, wake: false, workspace: false, fleet: { childCommands: ['/undo'] } },
    }));
    const host = spawn(process.execPath, [join(import.meta.dir, '../src/index.ts'), recipe, '--headless'], {
      cwd: dir, env: { ...process.env, ANTHROPIC_API_KEY: 'sk-test-child-commands', DATA_DIR: join(dir, 'data') }, stdio: 'ignore',
    });
    const until = async (check: () => boolean, label: string) => {
      for (const deadline = Date.now() + 20_000; !check(); await Bun.sleep(25)) {
        if (Date.now() > deadline) throw new Error(`Timed out: ${label}`);
      }
    };
    try {
      await until(() => existsSync(join(dir, 'data', 'ipc.sock')), 'the socket');
      const socket = await connectWhenAccepting(join(dir, 'data', 'ipc.sock'));
      let said = '';
      socket.setEncoding('utf8');
      socket.on('data', (chunk: string) => { said += chunk; });
      await until(() => said.includes('"ready"'), 'ready');
      const puppet = async (command: string) => {
        said = '';
        socket.write(`${JSON.stringify({
          type: 'command', corrId: 'p', command: `/puppet fleet--command ${JSON.stringify({ name: 'nobody', command })}`,
        })}\n`);
        await until(() => said.includes('"command-done"'), command);
        return said;
      };
      expect(await puppet('/undo')).toContain("There's no child named 'nobody'");
      expect(await puppet('/redo')).toContain("this /redo command isn't one this host lets its agent run");
      socket.destroy();
    } finally {
      host.kill('SIGKILL');
      rmSync(dir, { recursive: true, force: true });
    }
  }, 60_000);
});
