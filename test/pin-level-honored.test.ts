/**
 * Whether the Pins panel says a pin's `level` holds (#876): for each recipe,
 * the snapshot's `levelHonored` is what the strategy the host builds from that
 * recipe does with a pin's level. Agents that don't run that strategy get
 * their own answer.
 */
import { describe, expect, test } from 'bun:test';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { AgentFramework, type Agent, type Module, type ToolCall } from '@animalabs/agent-framework';
import { AutobiographicalStrategy } from '@animalabs/context-manager';
import { Membrane, MockAdapter, NativeFormatter } from '@animalabs/membrane';
import { buildFrameworkStrategy, standardKvUnifiedConfig } from '../src/framework-strategy.js';
import { SubagentModule } from '../src/modules/subagent-module.js';
import { validateRecipe } from '../src/recipe.js';
import { buildPinsSnapshot, runPanelOp, type PanelAppRef, type PinsSnapshotData } from '../src/web/panel-data.js';
import { pinBound } from '../web/src/pin-level';

const CASES: Array<[name: string, strategy: Record<string, unknown> | undefined, honored: boolean]> = [
  ['no strategy block', undefined, true],
  ['a strategy with no foldingStrategy', { type: 'autobiographical' }, true],
  ['frontdesk with no foldingStrategy', { type: 'frontdesk' }, true],
  ['kv-unified', { type: 'autobiographical', foldingStrategy: 'kv-unified' }, true],
  ['kv-stable', { type: 'autobiographical', foldingStrategy: 'kv-stable' }, true],
  ['flat-profile', { type: 'autobiographical', foldingStrategy: 'flat-profile' }, false],
  ['oldest-first', { type: 'autobiographical', foldingStrategy: 'oldest-first' }, false],
  ['no foldingStrategy, adaptive resolution off', { type: 'autobiographical', adaptiveResolution: false }, false],
  ['kv-stable, adaptive resolution off', { type: 'autobiographical', foldingStrategy: 'kv-stable', adaptiveResolution: false }, false],
  ['kv-unified, adaptive resolution off', { type: 'autobiographical', foldingStrategy: 'kv-unified', adaptiveResolution: false }, false],
];

const recipeWith = (strategy?: Record<string, unknown>) =>
  ({ name: 'pin-levels', agent: { name: 'clerk', systemPrompt: 'sys', ...(strategy ? { strategy } : {}) } });

const readsLevels = (strategy: unknown) => (strategy as { readsPinBounds(): boolean }).readsPinBounds();

function appOver(recipe: unknown, live: unknown): PanelAppRef {
  const cm = { listPins: () => [], pinRange: () => 'pin-1', getStrategy: () => live };
  return {
    framework: { getAgent: () => ({ name: 'clerk', getContextManager: () => cm }), getModule: () => null },
    recipe,
  } as unknown as PanelAppRef;
}

describe("a pins snapshot's levelHonored", () => {
  test.each(CASES)('%s', (_name, strategy, honored) => {
    const recipe = validateRecipe(recipeWith(strategy));
    const live = buildFrameworkStrategy(recipe, 'some-model', 'UTC');
    expect(buildPinsSnapshot(appOver(recipe, live), 'clerk').levelHonored).toBe(honored);
    expect(readsLevels(live)).toBe(honored);
  });

  // The host fills in no default for an extension's type, so one whose factory
  // hands its config to context-manager's strategy gets what the recipe states.
  test.each([
    [{}, false],
    [{ foldingStrategy: 'kv-stable' }, false],
    [{ foldingStrategy: 'kv-stable', adaptiveResolution: false }, false],
    [{ foldingStrategy: 'kv-stable', adaptiveResolution: true }, true],
    [{ foldingStrategy: 'kv-unified' }, false],
    [{ foldingStrategy: 'kv-unified', adaptiveResolution: true }, true],
  ])("an extension's strategy type, %j", (stated, honored) => {
    const live = new AutobiographicalStrategy({
      ...stated,
      ...(stated.foldingStrategy === 'kv-unified'
        ? { kvUnified: standardKvUnifiedConfig(validateRecipe(recipeWith()), 'some-model') } : {}),
    } as ConstructorParameters<typeof AutobiographicalStrategy>[0]);
    expect(buildPinsSnapshot(appOver(recipeWith({ type: 'custom', ...stated }), live), 'clerk').levelHonored).toBe(honored);
    expect(readsLevels(live)).toBe(honored);
  });

  test("beside a resident whose levels hold, a subagent's don't, and the persistent reader takes no pins", async () => {
    const dir = mkdtempSync(join(tmpdir(), 'pin-levels-'));
    const recipe = validateRecipe(recipeWith());
    const subagent = new SubagentModule({ parentAgentName: 'clerk', defaultModel: 'mock', maxRetries: 0 });
    const framework = await AgentFramework.create({
      storePath: join(dir, 'store'),
      membrane: new Membrane(new MockAdapter({ defaultResponse: 'ok' }), { formatter: new NativeFormatter() }),
      agents: [{
        name: 'clerk', model: 'mock', systemPrompt: 'sys', maxTokens: 256,
        strategy: buildFrameworkStrategy(recipe, 'mock', 'UTC'),
      }],
      subconscious: { enabled: true, name: 'reader', systemPrompt: 'read' },
      modules: [subagent as unknown as Module],
    });
    try {
      subagent.setFramework(framework);
      const app = { framework, recipe } as unknown as PanelAppRef;
      const pin = async (agent: string) => {
        const result = await runPanelOp(app, 'pin-add', { agent, firstMessageId: 'm1', level: 1 });
        return result.ok ? result.data as PinsSnapshotData : result;
      };

      // The worker's turn is held here, while its agent is live.
      let worker: { asked: PinsSnapshotData; pinned: unknown; reads: boolean } | undefined;
      const agents = (framework as unknown as { agents: Map<string, Agent> }).agents;
      framework.runEphemeralToCompletion = async (agent) => {
        agents.set(agent.name, agent);
        worker = {
          asked: buildPinsSnapshot(app, agent.name),
          pinned: await pin(agent.name),
          reads: readsLevels(agent.getContextManager().getStrategy()),
        };
        agents.delete(agent.name);
        return { speech: 'done', toolCallsCount: 0 };
      };
      const spawned = await subagent.handleToolCall({
        id: 'tc', name: 'spawn', callerAgentName: 'clerk',
        input: { name: 'worker', systemPrompt: 'work', task: 'count', sync: true },
      } as unknown as ToolCall);
      expect(spawned.success).toBe(true);

      expect(worker).toMatchObject({
        asked: { pinsSupported: true, levelHonored: false },
        pinned: { pins: [{ level: 1 }], pinsSupported: true, levelHonored: false },
        reads: false,
      });
      expect(await pin('clerk')).toMatchObject({ pins: [{ level: 1 }], pinsSupported: true, levelHonored: true });
      expect(buildPinsSnapshot(app, 'reader')).toMatchObject({ pinsSupported: false, levelHonored: false });
      expect(await pin('reader')).toMatchObject({ ok: false, status: 501 });
    } finally {
      await framework.stop().catch(() => {});
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('the Pins panel', () => {
  const panel = readFileSync(new URL('../web/src/Pins.tsx', import.meta.url), 'utf8');

  test('its warning says both kinds of level pin stay raw, and names both solvers that read levels', () => {
    const warning = /<Show when=\{!props\.state!\.levelHonored\}>([\s\S]*?)<\/Show>/.exec(panel)![1]!
      .replace(/<[^>]*>/g, '').replace(/\s+/g, ' ');
    expect(warning).toContain('"at Lk" and "max Lk" pins keep their messages raw');
    expect(warning).toContain('Levels need kv-unified or kv-stable folding with adaptive resolution on.');
    expect(warning).toContain('For a strategy type an extension adds, this is an estimate from the recipe.');
    expect(warning).not.toContain('Prefer');
  });

  test('its form sends "at" as level and "max" as maxLevel, and adds no pin at a level the server refuses or a blank one', () => {
    expect(['0', '3', '32'].map((text) => pinBound('at', text))).toEqual([{ level: 0 }, { level: 3 }, { level: 32 }]);
    expect(['0', '3', '32'].map((text) => pinBound('max', text))).toEqual([{ maxLevel: 0 }, { maxLevel: 3 }, { maxLevel: 32 }]);
    for (const text of ['', ' ', '33', '-1', '1.5', 'x']) {
      expect([pinBound('at', text), pinBound('max', text), pinBound('raw', text)]).toEqual([undefined, undefined, {}]);
    }
    // The form itself isn't rendered here: this only holds it to that rule.
    expect(panel).toContain('const bound = () => pinBound(mode(), lvl());');
    expect(panel).toContain('if (!f || !levels) return;');
    expect(panel).toContain('...levels,');
    expect(panel).toContain('disabled={!first().trim() || !bound()}');
  });
});
