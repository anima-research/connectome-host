import { describe, expect, test } from 'bun:test';
import { spawn } from 'node:child_process';
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ALLOWABLE_COMMANDS, READING_COMMANDS, READING_COMMANDS_ALONE } from '../src/command-name.js';
import { handleCommand } from '../src/commands.js';
import { FleetModule } from '../src/modules/fleet-module.js';
import { settingFault } from '../src/recipe-schema.js';
import { loadRecipeDetailed, loadSavedRecipe, saveRecipe, validateRecipe } from '../src/recipe.js';
import { connectWhenAccepting } from './ipc-connect.js';

/** A fleet with one ready child, and the commands that child was sent. Without `childCommands`, no limit. */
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

const described = (fleet: FleetModule) => fleet.getTools().find((tool) => tool.name === 'command')!.description;

const CHANGES = [
  '/puppet shell {"command":"id"}', '/undo', '/redo', '/checkout main', '/branchto m1', '/newtopic', '/newtopic on', '/nudge',
  '/checkpoint cp', '/restore cp', '/budget 5k', '/fast on', '/export', '/quit', '/q',
  '/session new', '/session create', '/session switch other', '/session sw other', '/session rename x', '/session delete x --confirm', '/session rm x',
  '/mcp add x sh', '/mcp remove x', '/mcp env x A=b', '/mcp', '/mcp list',
  '/fleet', '/fleet list', '/fleet stop x', '/fleet kill x', '/fleet restart x',
  '/auth login', '/auth refresh', '/auth recheck', '/auth token x',
  '/update install', '/update restart', '/update back', '/update back keep', '/update back restore', '/release-provider-wait', '/a-command-added-later',
];
const READS = [
  '/help', '/status', '/usage', '/history', '/history 5', '/find some words', '/lessons', '/branches', '/tools', '/tools kid', '/recipe',
  '/session', '/session list', '/session ls',
  '/auth', '/auth status', '/fast', '/fast status', '/update', '/update check', '/budget', '/checkpoint', '/restore',
];

describe('what an agent may run in a child with fleet--command', () => {
  test('without childCommands, any but /bug, and the description says nothing of a limit', async () => {
    const { fleet, sent, run } = fleetWithChild();
    const commands = [...READS, ...CHANGES, '/ puppet x', 'xundo', '/', ''];
    for (const command of commands) expect([command, (await run(command)).success]).toEqual([command, true]);
    expect((await run('/bug it broke')).error).toStartWith('Nothing was sent: /bug is for a person to run in a console');
    expect(sent).toEqual(commands);
    expect(described(fleet)).toBe('Run a slash command in a child (e.g. "/status", "/help"). Output streams back as command-output events.');
  });

  test('with an empty list, the commands that read, and none that changes the child', async () => {
    const { sent, run } = fleetWithChild([]);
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
    const { sent, run } = fleetWithChild([]);
    for (const command of ['/ puppet x', '!undo', 'xundo', '/\tundo', '/session\tswitch x', '/budget\n5k', '/auth  token x', '/', '']) {
      expect([command, (await run(command)).success]).toEqual([command, false]);
    }
    expect(sent).toEqual([]);
    expect((await run('/ session   list ')).success).toBe(true);
  });

  test('the refusal leaves out what followed the command, which can be a credential', async () => {
    const { run } = fleetWithChild([]);
    const { error } = await run('/auth token sk-secret');
    expect(error).toStartWith("Nothing was sent: this /auth command isn't one this host lets its agent run in a child");
    expect(error).not.toContain('sk-secret');
  });

  test("an entry allows more: the lines that begin with an entry's words, and /bug never", async () => {
    const { fleet, sent, run } = fleetWithChild(['/newtopic', '/auth refresh', '/bug']);
    const allowed = ['/newtopic', '/newtopic Moving on.', '/auth refresh', '/status'];
    for (const command of allowed) expect([command, (await run(command)).success]).toEqual([command, true]);
    for (const command of ['/newtopics', '/NEWTOPIC', '/auth REFRESH', '/auth token x', '/auth refreshed', '/undo', '/bug it broke']) {
      expect([command, (await run(command)).success]).toEqual([command, false]);
    }
    expect(sent).toEqual(allowed);
    expect(described(fleet)).toContain('/newtopic, /auth refresh');
    expect(described(fleetWithChild([]).fleet)).not.toContain('/newtopic');
  });

  test("an entry allows a command's other spelling only where its own words begin it", async () => {
    for (const [entry, command, success] of [
      ['/session', '/session rm x', true], ['/session delete', '/session rm x', false], ['/quit', '/q', false],
    ] as const) {
      expect([entry, command, (await fleetWithChild([entry]).run(command)).success]).toEqual([entry, command, success]);
    }
  });

  test('the description and the refusal list each command once, by whether anything may follow it', async () => {
    const { fleet, run } = fleetWithChild(['/auth', '/budget', '/status']);
    const lists = 'llowed with anything or nothing after them: /help, /status, /usage, /history, /find, /lessons, /branches, /tools, ' +
      '/recipe, /session list, /session ls, /auth status, /fast status, /update check, ' +
      '/auth, /budget. Allowed with nothing after them: /session, /fast, /update, /checkpoint, /restore. ';
    expect(described(fleet)).toContain(lists);
    expect((await run('/undo')).error).toContain(lists);
  });

  test("a person's command to a child isn't checked", async () => {
    const { fleet, sent } = fleetWithChild([]);
    for (const command of CHANGES) expect((await fleet.commandChild('kid', command, 'c1')).success).toBe(true);
    expect(sent).toEqual(CHANGES);
  });
});

describe('modules.fleet.childCommands', () => {
  const withCommands = (childCommands: unknown) => validateRecipe({
    name: 'r', agent: { systemPrompt: 's' }, modules: { fleet: { childCommands } },
  });

  test('takes a command or a command and its action, and nothing else', () => {
    for (const childCommands of [[], ['/newtopic', '/auth refresh', '/budget'], ALLOWABLE_COMMANDS, READING_COMMANDS]) {
      expect(withCommands(childCommands).modules?.fleet).toEqual({ childCommands });
    }
    for (const bad of ['*', '/*', '/session *', 'newtopic', '/newtopics', '/', '', '/puppet ', '/auth  refresh', '/auth x', '/auth token x',
      '/puppet shell', '/fleet', '/update back', '/bug', '/bug it broke', '/clear', '/release-provider-wait']) {
      expect(() => withCommands([bad])).toThrow(/childCommands\[0\] must be a command that docs\/fleet-protocol\.md/);
    }
    for (const bad of ['/newtopic', null, { 0: '/newtopic' }, true]) {
      expect(() => withCommands(bad)).toThrow(/^Recipe modules\.fleet\.childCommands must be a list of commands/);
    }
    expect(() => withCommands(new Array(1))).toThrow(/childCommands\[0\] must be a command/);
    expect(() => withCommands(['/undo', 5, '/bad'])).toThrow(/childCommands\[1\] must be a command[^]*childCommands\[2\] must be a command/);
  });

  test("checked alone, a fault has the field's name too", () => {
    const name = 'modules.fleet.childCommands';
    expect(settingFault(name, ['/newtopic'])).toBeUndefined();
    expect(settingFault(name, '/bad')).toStartWith(`${name} must be a list of commands`);
    expect(settingFault(name, ['/undo', '/bad'])).toStartWith(`${name}[1] must be a command that`);
  });

  test('a refused value is quoted neither by the load nor by fleet--launch, and an action after a space that is empty on a resume is refused', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'fleet-child-commands-'));
    const recipe = join(dir, 'recipe.json');
    const write = (childCommands: string | string[]) => writeFileSync(recipe, JSON.stringify({
      name: 'r', agent: { systemPrompt: 's' }, modules: { fleet: { childCommands } },
    }));
    try {
      process.env.CHILD_COMMANDS_TEST = 'sentinel';
      const refused = async (said: string) => {
        const refusal = await loadRecipeDetailed(recipe).then(() => 'loaded', (error: Error) => error.message);
        expect(refusal).toStartWith(`Recipe ${said}`);
        expect(refusal).not.toContain('sentinel');
      };
      const launchRefused = async (said: string) => {
        const fleet = new FleetModule({ childIndexPath: join(import.meta.dir, '../src/index.ts') });
        const launched = await fleet.handleToolCall({ id: 'c', name: 'launch', input: { name: 'kid', recipe, dataDir: join(dir, 'data') } });
        expect(launched.error).toContain(said);
        expect(launched.error).not.toContain('sentinel');
      };
      const values = ['/auth token ${CHILD_COMMANDS_TEST}', '/auth ${CHILD_COMMANDS_TEST}', '/auth token ${CHILD_COMMANDS_UNSET:-sentinel}', '/auth token sentinel'];
      for (const value of values) {
        write(value);
        await refused('modules.fleet.childCommands must be a list of commands');
      }
      await launchRefused('modules.fleet.childCommands must be a list of commands');
      for (const value of values) {
        write([value]);
        await refused('modules.fleet.childCommands[0] must be a command that');
      }
      await launchRefused('modules.fleet.childCommands[0] must be a command that');
      process.env.CHILD_COMMANDS_TEST = 'refresh';
      write(['/auth ${CHILD_COMMANDS_TEST}']);
      saveRecipe(dir, (await loadRecipeDetailed(recipe)).persistable);
      expect((await loadSavedRecipe(dir))!.modules!.fleet).toEqual({ childCommands: ['/auth refresh'] });
      for (const gone of ['', ' ']) {
        process.env.CHILD_COMMANDS_TEST = gone;
        await expect(loadSavedRecipe(dir)).rejects.toThrow(/childCommands\[0\] must be/);
      }
    } finally {
      delete process.env.CHILD_COMMANDS_TEST;
      rmSync(dir, { recursive: true, force: true });
    }
  }, 60_000);

  test('each command that begins a line of /help is one that reads or one that an entry can allow, but for four', () => {
    const { lines } = handleCommand('/help', { recipe: {} } as Parameters<typeof handleCommand>[1]);
    const helped = lines.flatMap(({ text }) => /^  (\/[^\s,]+(?: [a-z]+)?)(?=[\s,]|$)/.exec(text)?.[1] ?? []);
    expect(helped.length).toBeGreaterThan(30);
    const known = [...READING_COMMANDS, ...READING_COMMANDS_ALONE, ...ALLOWABLE_COMMANDS];
    expect(helped.filter((command) => !known.includes(command))).toEqual(['/clear', '/bug', '/fleet', '/release-provider-wait']);
  });

  const NO_CHILD = "There's no child named 'nobody'";
  test.each([
    ['limits the fleet of a host whose recipe has it', { childCommands: ['/undo'] }, ['/status', '/undo']],
    ['empty in the recipe, allows only what reads', { childCommands: [] }, ['/status']],
    ['left out of the recipe, limits nothing', {}, ['/status', '/undo', '/redo']],
  ])('%s', async (_title, fleet, allowed) => {
    const dir = mkdtempSync(join(tmpdir(), 'fleet-child-commands-'));
    const recipe = join(dir, 'recipe.json');
    writeFileSync(recipe, JSON.stringify({
      name: 'Parent', agent: { name: 'parent', systemPrompt: 'never asked to infer in this test' },
      modules: { subagents: false, lessons: false, retrieval: false, wake: false, workspace: false, fleet },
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
      for (const command of ['/status', '/undo', '/redo']) {
        expect(await puppet(command)).toContain(allowed.includes(command) ? NO_CHILD : `this ${command} command isn't one this host lets its agent run`);
      }
      socket.destroy();
    } finally {
      host.kill('SIGKILL');
      rmSync(dir, { recursive: true, force: true });
    }
  }, 60_000);
});
