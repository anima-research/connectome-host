import { describe, test, expect, spyOn } from 'bun:test';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { AgentFramework, workerSpec } from '@animalabs/agent-framework';
import type { Module, ToolCall } from '@animalabs/agent-framework';
import { Membrane, NativeFormatter } from '@animalabs/membrane';
import { buildFrameworkAgentConfig, subagentModuleConfig, warnUnknownDeniedTools } from '../src/framework-agent-config.js';
import { heartbeatOptionsFor } from '../src/heartbeat-options.js';
import { SubagentModule } from '../src/modules/subagent-module.js';
import { validateRecipe } from '../src/recipe.js';
import { modelOf, ScriptedAdapter, until } from './presented-host.js';

const recipeWith = (agent: Record<string, unknown>) =>
  validateRecipe({ name: 'r', agent: { systemPrompt: 'sys', ...agent }, modules: { subagents: true, heartbeat: true } });

/** A running host whose recipe denies `denyTools`. Beside its resident `parent` runs `narrow`, which an extension
 *  denied `observers--revoke` too. `ran` is what the calls of `observers--grant` and `observers--revoke` reached. */
async function host(denyTools: string[]) {
  const recipe = recipeWith({ denyTools });
  const dir = mkdtempSync(join(tmpdir(), 'agent-deny-tools-'));
  const adapter = new ScriptedAdapter();
  const ran: string[] = [];
  const observers = {
    name: 'observers', start: async () => {}, stop: async () => {},
    getTools: () => ['grant', 'revoke'].map((name) => ({ name, description: name, inputSchema: { type: 'object', properties: {} } })),
    handleToolCall: async (call: ToolCall) => { ran.push(call.name); return { success: true, data: 'ran' }; },
  } as unknown as Module;
  const subagent = new SubagentModule(subagentModuleConfig(recipe, 'parent', modelOf('child'), 'UTC'));
  const resident = buildFrameworkAgentConfig(recipe, 'parent', modelOf('parent'), undefined);
  const framework = await AgentFramework.create({
    storePath: join(dir, 'store'),
    membrane: new Membrane(adapter, { formatter: new NativeFormatter() }),
    agents: [resident, { ...resident, name: 'narrow', model: modelOf('narrow'), denyToolsAtDispatch: [...resident.denyToolsAtDispatch!, 'observers--revoke'] }],
    modules: [subagent as unknown as Module, observers],
    heartbeat: heartbeatOptionsFor(recipe.modules?.heartbeat, dir),
  } as never);
  subagent.setFramework(framework);
  framework.start();
  let calls = 0;
  const as = (callerAgentName: string, name: string, input: Record<string, unknown> = {}) => ({ id: `call-${++calls}`, name, input, callerAgentName }) as ToolCall;
  return {
    framework, adapter, ran,
    callAs: (caller: string, name: string, input?: Record<string, unknown>) => framework.executeToolCall(as(caller, name, input)),
    /** What the agent's model reaches when it calls both observers tools. */
    async reaches(agent: string, start: () => Promise<unknown> | unknown): Promise<string[]> {
      const from = ran.length;
      const before = adapter.callsFor(agent);
      adapter.script(agent, { call: 'observers--grant' }, { call: 'observers--revoke' }, { text: 'done' });
      await start();
      await until(() => adapter.callsFor(agent) === before + 3, `${agent}'s last round`);
      return ran.slice(from);
    },
    launch: async (caller: string, kind: 'spawn' | 'fork' | 'resume', name: string) => {
      const result = await subagent.handleToolCall(as(caller, kind, { name, ...(kind === 'resume' ? {} : { task: 't', systemPrompt: 'Look.', sync: true }) }));
      expect(result).toMatchObject({ success: true });
    },
    cleanup: async () => { await framework.stop().catch(() => {}); rmSync(dir, { recursive: true, force: true }); },
  };
}

describe('agent.denyTools', () => {
  test("a denied tool never runs, whether the resident's model calls it, a host does for it, or its spawn or fork", async () => {
    const h = await host(['observers--grant']);
    try {
      expect(await h.reaches('parent', () => { expect(h.framework.nudgeAgent('parent', 'test').ok).toBe(true); })).toEqual(['revoke']);
      expect(await h.reaches('child', () => h.launch('parent', 'spawn', 'a'))).toEqual(['revoke']);
      expect(await h.reaches('child', () => h.launch('parent', 'fork', 'b'))).toEqual(['revoke']);
      expect(await h.callAs('parent', 'observers--grant')).toMatchObject({ success: false, error: expect.stringContaining('not available to parent') });
      expect(h.ran).toEqual(['revoke', 'revoke', 'revoke']);
    } finally { await h.cleanup(); }
  }, 60_000);

  test("a subagent is refused what its caller is, also beyond the recipe's list, and stays so when resumed", async () => {
    const h = await host(['observers--grant']);
    try {
      expect(await h.reaches('child', () => h.launch('narrow', 'spawn', 'a'))).toEqual([]);
      const record = h.framework.listAgents({ includeEnded: true }).find((r) => (r.metadata as { subagent?: string } | undefined)?.subagent === 'a')!;
      const { launch } = record.metadata as { launch: Record<string, unknown> };
      expect(launch.deniedTools).toEqual(['observers--revoke']);
      // Resumed by `parent`, which has the recipe's list alone, and one that `parent` might have launched, resumed by `narrow`.
      const { registry } = h.framework as unknown as { registry: { register(spec: unknown): void; end(name: string, reason: string, by: string): void } };
      const { deniedTools: _, ...wide } = launch;
      for (const [subagent, spawnedBy, stored] of [['stored', 'parent', launch], ['wide', 'narrow', wide]] as const) {
        registry.register(workerSpec(`spawn-${subagent}-1`, { spawnedBy, metadata: { subagent, task: 't', launch: stored } }));
        registry.end(`spawn-${subagent}-1`, 'failed', 'test');
        expect(await h.reaches('child', () => h.launch(spawnedBy, 'resume', subagent))).toEqual([]);
      }
    } finally { await h.cleanup(); }
  }, 60_000);

  test('a heartbeat tool denied by either of its names runs under neither', async () => {
    for (const denied of ['heartbeat--reminder_list', 'mcpl--heartbeat--reminder_list']) {
      const h = await host([denied]);
      try {
        for (const name of ['heartbeat--reminder_list', 'mcpl--heartbeat--reminder_list']) {
          expect(await h.callAs('parent', name)).toMatchObject({ success: false, error: expect.stringContaining('not available to parent') });
        }
        expect(await h.callAs('parent', 'mcpl--heartbeat--heartbeat_status')).toMatchObject({ success: true });
      } finally { await h.cleanup(); }
    }
  }, 60_000);

  test('the start warns of a name no tool has, and names the nearest', async () => {
    const h = await host([]);
    const warned = spyOn(console, 'warn').mockImplementation(() => {});
    try {
      const offered = h.framework.listToolClasses().map((t) => t.tool);
      const said = (denyTools: string[]) => warnUnknownDeniedTools(recipeWith({ denyTools }), offered);
      expect(said(['observers--grant', 'toolsets--act', 'agent_settings', 'heartbeat--reminder_add', 'mcpl--heartbeat--reminder_add'])).toEqual([]);
      for (const name of ['observers:grant', 'Observers--grant', 'observers—grant']) {
        expect(said([name])).toEqual([expect.stringContaining(`"${name}", but this host lists no tool of that name now (did you mean "observers--grant"?)`)]);
      }
      expect(said(['mcpl--absent--tool'])).toHaveLength(1);
      expect(warned).toHaveBeenCalledTimes(4);
    } finally { warned.mockRestore(); await h.cleanup(); }
  }, 60_000);

  describe('a started host', () => {
    /** What a host prints whose recipe denies `denyTools`, with an extension that has the tool `probe--poke`. */
    async function printed(denyTools: string[]): Promise<string> {
      const dir = mkdtempSync(join(tmpdir(), 'agent-deny-tools-'));
      writeFileSync(join(dir, 'probe.ts'), `
        export function register(api) {
          api.registerModule((context) => {
            console.error('the factory got ' + JSON.stringify(context.denyTools));
            return {
              name: 'probe',
              getTools: () => [{ name: 'poke', description: 'Poke.', inputSchema: { type: 'object', properties: {} } }],
              start: async () => {}, stop: async () => {}, onProcess: async () => ({}),
              handleToolCall: async () => ({ success: true }),
            };
          });
        }
      `);
      const mock = JSON.parse(readFileSync(resolve(import.meta.dir, '../recipes/mock-test.json'), 'utf8'));
      writeFileSync(join(dir, 'recipe.json'), JSON.stringify({
        ...mock, agent: { ...mock.agent, denyTools }, modules: { ...mock.modules, webui: false },
        extensions: { probe: { kind: 'module', path: join(dir, 'probe.ts') } },
      }));
      const started = Bun.spawn([process.execPath, '--no-env-file', resolve(import.meta.dir, '../src/index.ts'), join(dir, 'recipe.json')], {
        cwd: dir, stdin: new TextEncoder().encode('hello\n'), stdout: 'pipe', stderr: 'pipe', timeout: 50_000,
        env: { PATH: process.env.PATH, HOME: dir, XDG_CONFIG_HOME: dir, DATA_DIR: join(dir, 'data'), CONNECTOME_UPDATE_CHECK: '0' },
      });
      try {
        const [out, err] = await Promise.all([new Response(started.stdout).text(), new Response(started.stderr).text()]);
        expect(await started.exited, out + err).toBe(0);
        return out + err;
      } finally { rmSync(dir, { recursive: true, force: true }); }
    }

    test('gives the list to a module factory', async () => {
      expect(await printed(['probe--poke'])).toContain('the factory got ["probe--poke"]');
    }, 60_000);

    test('warns of a misspelled entry, and of no other', async () => {
      const output = await printed(['probe--poke', 'probe--pok']);
      expect(output).toContain('agent.denyTools names "probe--pok", but this host lists no tool of that name now (did you mean "probe--poke"?)');
      expect(output).not.toContain('agent.denyTools names "probe--poke"');
    }, 60_000);
  });

  test('is refused at load when it could not deny what it says', () => {
    for (const name of ['observers--*', 'observers--grant,observers--revoke', ' observers--grant', '']) {
      expect(() => recipeWith({ denyTools: [name] })).toThrow(/agent\.denyTools\[0\] must be the full name of one tool/);
    }
    expect(() => recipeWith({ denyTools: 'observers--grant' })).toThrow(/agent\.denyTools must be a list of tool names/);
  });
});
