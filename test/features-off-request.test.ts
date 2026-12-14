/**
 * With `modules.dreams` and `modules.future` absent (or false), what the host
 * builds for a fixed conversation is byte for byte what it built before
 * either module existed: each request the provider is sent, the memory
 * strategy's own view filter and the compression instruction it would send,
 * and the subconscious config.
 *
 * The fixture (test/fixtures/features-off-request.json) was written on the
 * upstream base these modules were added to, by this file without the
 * control test and its three imports (everything else here exists there):
 * `UPDATE_FEATURES_OFF_FIXTURE=1 bun test test/features-off-request.test.ts`.
 * The control turns both modules on and checks that the same comparison
 * then fails, so the fixture test can fail.
 */
import { afterEach, beforeEach, describe, expect, setSystemTime, test } from 'bun:test';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { AgentFramework, HistoryModule, type Module, type ModuleContext, type ProcessEvent } from '@animalabs/agent-framework';
import { Membrane, MockAdapter } from '@animalabs/membrane';
import { validateRecipe } from '../src/recipe.js';
import { buildFrameworkStrategy, buildSubconsciousConfig } from '../src/framework-strategy.js';
import { buildFrameworkAgentConfig } from '../src/framework-agent-config.js';
// The control's alone (the base has none of them).
import { DEFAULT_DREAM_RECALL_RULE } from '@animalabs/context-manager';
import { DreamsModule } from '../src/modules/dreams-module.js';
import { FutureModule } from '../src/modules/future-module.js';

const FIXTURE = join(import.meta.dir, 'fixtures', 'features-off-request.json');
const MODEL = 'claude-opus-4-6';

// The clock row the framework adds is part of the request.
beforeEach(() => { setSystemTime(new Date('2026-01-05T09:00:00Z')); });

const dirs: string[] = [];
const frameworks: AgentFramework[] = [];
afterEach(async () => {
  setSystemTime();
  while (frameworks.length) await frameworks.pop()!.stop().catch(() => {});
  while (dirs.length) rmSync(dirs.pop()!, { recursive: true, force: true });
});

class Inbox implements Module {
  readonly name = 'inbox';
  async start(_ctx: ModuleContext) {}
  async stop() {}
  getTools() { return []; }
  async handleToolCall() { return { success: false, isError: true, error: 'no tools' }; }
  async onProcess(event: ProcessEvent) {
    if (event.type !== 'external-message') return {};
    const content = String((event as { content?: unknown }).content ?? '');
    return { addMessages: [{ participant: 'user', content: [{ type: 'text' as const, text: content }] }], requestInference: true };
  }
}

const RECIPE = {
  name: 'Features off',
  agent: {
    name: 'resident',
    model: MODEL,
    systemPrompt: 'You are a resident agent. Answer briefly.',
  },
  modules: { history: true },
};

const FIXED_CONVERSATION = [
  'Good morning. What is on the list today?',
  'The release notes still need an owner.',
  'Please remind me about the dependency upgrade on Friday.',
];

/** A value as JSON, a function named by its key rather than dropped. */
const serialize = (value: unknown) => JSON.stringify(value ?? null, (key, v) => (typeof v === 'function' ? `[function ${key}]` : v), 2);

/**
 * Run the fixed conversation through a framework built as the host builds
 * it: each request as the provider got it, the strategy's own fields and
 * the compression instruction it would send, and the subconscious config.
 */
async function run(modules: Record<string, unknown>, extraModules: () => Module[] = () => []) {
  const recipe = validateRecipe({ ...structuredClone(RECIPE), modules: { ...RECIPE.modules, ...modules } });
  const dir = mkdtempSync(join(tmpdir(), 'features-off-'));
  dirs.push(dir);
  const adapter = new MockAdapter();
  const strategy = buildFrameworkStrategy(recipe, MODEL, 'UTC');
  const own = strategy as unknown as Record<string, unknown> & { applyIdentityReminder?: (text: string, witnessed?: boolean) => string };
  const strategyShape = serialize({
    viewFilter: typeof own.viewFilter,
    compressionInstruction: own.applyIdentityReminder?.call(strategy, 'Summarise this chunk.', false) ?? null,
  });
  const framework = await AgentFramework.create({
    storePath: join(dir, 'store'),
    membrane: new Membrane(adapter),
    agents: [buildFrameworkAgentConfig(recipe, 'resident', MODEL, strategy)],
    modules: [new Inbox(), new HistoryModule({}), ...extraModules()],
  });
  frameworks.push(framework);
  await framework.start();
  const requests: string[] = [];
  for (const content of FIXED_CONVERSATION) {
    framework.pushEvent({ type: 'external-message', source: 'test', content, metadata: {} } as unknown as ProcessEvent);
    await framework.runUntilIdle();
    requests.push(JSON.stringify(adapter.getLastRequest(), null, 2));
  }
  const subconscious = buildSubconsciousConfig(
    validateRecipe({ ...structuredClone(RECIPE), modules: { ...RECIPE.modules, ...modules }, subconscious: { enabled: true, systemPrompt: 'You read along.' } } as never),
    MODEL, 'UTC',
  );
  return { requests, strategy: strategyShape, subconscious: serialize(subconscious) };
}

describe("dreams and future off: the request is the upstream base's", () => {
  test('absent: byte-identical to the fixture written on the base', async () => {
    const got = await run({});
    if (process.env.UPDATE_FEATURES_OFF_FIXTURE === '1') {
      writeFileSync(FIXTURE, `${JSON.stringify(got, null, 2)}\n`);
    }
    const want = JSON.parse(readFileSync(FIXTURE, 'utf8')) as typeof got;
    expect(got.requests.length).toBe(FIXED_CONVERSATION.length);
    for (let i = 0; i < want.requests.length; i++) expect(got.requests[i]).toBe(want.requests[i]!);
    expect(got.strategy).toBe(want.strategy);
    expect(got.subconscious).toBe(want.subconscious);
  });

  test('false: the same bytes as absent', async () => {
    const absent = await run({});
    const off = await run({ dreams: false, future: false });
    expect(off).toEqual(absent);
  });

  test('on (the control): the same comparison tells them apart', async () => {
    const want = JSON.parse(readFileSync(FIXTURE, 'utf8')) as Awaited<ReturnType<typeof run>>;
    const on = await run({ dreams: true, future: true }, () => [new DreamsModule({ dreaming: false }), new FutureModule({ minRebuildMs: 0 })]);
    expect(on.strategy).not.toBe(want.strategy);
    expect(on.strategy).toContain(DEFAULT_DREAM_RECALL_RULE.slice(0, 40));
    expect(on.subconscious).not.toBe(want.subconscious);
    expect(on.requests.at(-1)).not.toBe(want.requests.at(-1));
    expect(on.requests.at(-1)).toContain('future--note');
  });
});
