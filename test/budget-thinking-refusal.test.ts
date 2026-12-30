import { afterEach, describe, expect, test } from 'bun:test';
import { existsSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { JsStore } from '@animalabs/chronicle';
import { clearModelFacts, installModelFacts, type ModelFacts } from '../src/model-facts.js';
import { budgetThinkingRefusal, type Recipe } from '../src/recipe.js';

const MODEL = 'claude-opus-5-5';

afterEach(() => clearModelFacts());

describe('a recipe\'s thinking budget on a model the Models API says takes none', () => {
  const facts = (thinking: ModelFacts['thinking'], model = MODEL) =>
    installModelFacts(model, { id: model, readAt: '2026-12-30', ...(thinking ? { thinking } : {}) });
  const refusal = (thinking: unknown, agent: Record<string, unknown> = {}, model = MODEL) =>
    budgetThinkingRefusal({ name: 't', agent: { name: 'A', systemPrompt: 's', thinking, ...agent } } as unknown as Recipe, model);

  test('is refused with type "enabled" and with no type, which membrane reads as "enabled"', () => {
    facts({ adaptive: true, enabled: false });
    expect(refusal({ enabled: true, type: 'enabled', budgetTokens: 2048 })).toBe(
      '[fit] Recipe agent.thinking.type is "enabled", and Anthropic\'s Models API lists no "enabled" thinking type for claude-opus-5-5 (read 2026-12-30), ' +
      'so every turn would be refused. Set agent.thinking.type to "adaptive", under which the model sizes its own thinking and budgetTokens isn\'t sent, or leave agent.thinking out.');
    expect(refusal({ enabled: true })).toStartWith('[fit] Recipe agent.thinking has no type, which means "enabled", and Anthropic\'s Models API lists no "enabled"');
  });

  test('is not refused with adaptive thinking, thinking off, no block, or facts that don\'t say so', () => {
    const budget = { enabled: true, budgetTokens: 2048 };
    facts({ adaptive: true, enabled: false });
    expect(refusal({ enabled: true, type: 'adaptive' })).toBeUndefined();
    expect(refusal({ enabled: false, type: 'enabled', budgetTokens: 2048 })).toBeUndefined();
    expect(refusal(undefined)).toBeUndefined();
    facts({ adaptive: true, enabled: true });
    expect(refusal(budget)).toBeUndefined();
    facts({ adaptive: true });
    expect(refusal(budget)).toBeUndefined();
    facts(undefined);
    expect(refusal(budget)).toBeUndefined();
    clearModelFacts();
    expect(refusal(budget)).toBeUndefined();
  });

  test('is not refused where membrane sends nothing from the block', () => {
    facts({ adaptive: true, enabled: false });
    expect(refusal({ enabled: true, budgetTokens: 1023 })).toBeUndefined();
    expect(refusal({ enabled: true, budgetTokens: 1024 })).toBeDefined();
    // The budget is kept 1024 below maxTokens, the default budget too.
    expect(refusal({ enabled: true, budgetTokens: 2000 }, { maxTokens: 2047 })).toBeUndefined();
    expect(refusal({ enabled: true, budgetTokens: 2000 }, { maxTokens: 2048 })).toBeDefined();
    expect(refusal({ enabled: true }, { maxTokens: 2047 })).toBeUndefined();
    // An XML request ends in an assistant prefill, which goes with no thinking config.
    expect(refusal({ enabled: true, budgetTokens: 2048 }, { formatter: 'anthropic-xml' })).toBeUndefined();
    facts({ adaptive: true, enabled: false }, 'claude-fable-5-2');
    expect(refusal({ enabled: true, budgetTokens: 2048 }, {}, 'claude-fable-5-2')).toBeUndefined();
  });

  test('names a way out the same facts allow', () => {
    facts({ adaptive: false, enabled: false });
    expect(refusal({ enabled: true })).toEndWith('The API lists no adaptive thinking type for it either: leave agent.thinking out, or name a model that takes one.');
    facts({ enabled: false });
    expect(refusal({ enabled: true })).toEndWith('Leave agent.thinking out, or name a model the API lists an "enabled" thinking type for.');
  });
});

/** A stand-in for Anthropic's API that refuses a thinking budget as the API does. */
function standInApi() {
  const thinking: unknown[] = [];
  const types = { adaptive: { supported: true }, enabled: { supported: false } };
  const server = Bun.serve({
    port: 0,
    hostname: '127.0.0.1',
    async fetch(request) {
      const { pathname } = new URL(request.url);
      if (pathname.startsWith('/v1/models/')) {
        return Response.json({ id: MODEL, capabilities: { thinking: { types } } });
      }
      const body = await request.json() as { stream?: boolean; thinking?: { type?: string } };
      if (body.stream) thinking.push(body.thinking?.type);
      if (body.thinking?.type === 'enabled') {
        return Response.json({ type: 'error', error: { type: 'invalid_request_error', message: '"thinking.type.enabled" is not supported for this model.' } }, { status: 400 });
      }
      const usage = { input_tokens: 10, output_tokens: 1 };
      const message = { id: 'msg_1', type: 'message', role: 'assistant', model: MODEL, content: [] as unknown[], stop_reason: null as string | null, stop_sequence: null, usage };
      if (!body.stream) return Response.json({ ...message, content: [{ type: 'text', text: 'pong' }], stop_reason: 'end_turn' });
      const events = [
        { type: 'message_start', message },
        { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } },
        { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'pong' } },
        { type: 'content_block_stop', index: 0 },
        { type: 'message_delta', delta: { stop_reason: 'end_turn', stop_sequence: null }, usage },
        { type: 'message_stop' },
      ];
      return new Response(events.map((event) => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`).join(''), { headers: { 'content-type': 'text/event-stream' } });
    },
  });
  return { thinking, types, url: `http://127.0.0.1:${server.port}`, stop: () => server.stop(true) };
}

describe('a real host start', () => {
  const START_LIMIT_MS = 30_000;

  async function start(dir: string, url: string, input = 'hello\n') {
    const path = join(dir, 'recipe.json');
    writeFileSync(path, JSON.stringify({
      name: 'Budget', agent: { name: 'agent', provider: 'anthropic', model: MODEL, systemPrompt: 'x', thinking: { enabled: true, budgetTokens: 2048 } },
      modules: { subagents: false, lessons: false, retrieval: false, wake: false, workspace: false, webui: false },
    }));
    const env: Record<string, string | undefined> = {
      ...process.env, DATA_DIR: join(dir, 'data'), MODEL_FACTS: 'on', ANTHROPIC_BASE_URL: url, ANTHROPIC_API_KEY: 'test',
    };
    for (const name of ['MODEL', 'ANTHROPIC_AUTH_TOKEN', 'ANTHROPIC_OAUTH_CREDENTIALS_FILE']) delete env[name];
    const host = Bun.spawn([process.execPath, resolve('src/index.ts'), path], {
      cwd: dir, env, stdin: new TextEncoder().encode(input), stdout: 'pipe', stderr: 'pipe', timeout: START_LIMIT_MS, killSignal: 'SIGKILL',
    });
    const [out, err] = await Promise.all([new Response(host.stdout).text(), new Response(host.stderr).text()]);
    return { code: await host.exited, output: `${out}\n${err}` };
  }

  /** As the agent's own agent_settings call saves it. */
  function saveReasoningOn(dir: string): void {
    const sessions = join(dir, 'data', 'sessions');
    const stores = readdirSync(sessions, { withFileTypes: true }).filter((entry) => entry.isDirectory());
    expect(stores).toHaveLength(1);
    const store = JsStore.openOrCreate({ path: join(sessions, stores[0]!.name) });
    try {
      store.setStateJson('modules/settings/state', { reasoning: { enabled: true } });
      store.sync();
    } finally {
      store.close();
    }
  }

  test('stops on a thinking budget the model takes none of, and goes ahead while the saved reasoning_enabled replaces it', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'budget-thinking-'));
    const api = standInApi();
    try {
      const refused = await start(dir, api.url);
      expect(refused.code, refused.output).toBe(1);
      expect(refused.output).toContain('[fit] Recipe agent.thinking has no type, which means "enabled"');
      expect(refused.output).not.toContain('Fatal error');
      expect(api.thinking).toEqual([]);

      saveReasoningOn(dir);
      const replaced = await start(dir, api.url, 'hello\n/session new two\n');
      expect(replaced.code, replaced.output).toBe(0);
      expect(replaced.output).toContain('The host starts because this session\'s reasoning_enabled setting is on');
      expect(replaced.output).toContain('pong');
      expect(api.thinking.length).toBeGreaterThan(0);
      expect(new Set(api.thinking)).toEqual(new Set(['adaptive']));
      // A new session has the setting off again.
      expect(replaced.output).toContain('This session\'s reasoning_enabled setting is off');
    } finally {
      api.stop();
      rmSync(dir, { recursive: true, force: true });
    }
  }, 3 * START_LIMIT_MS);

  test('stops before it opens a session where the model takes no adaptive thinking to replace the budget with', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'budget-thinking-'));
    const api = standInApi();
    api.types.adaptive.supported = false;
    try {
      const refused = await start(dir, api.url);
      expect(refused.code, refused.output).toBe(1);
      expect(refused.output).toContain('The API lists no adaptive thinking type for it either');
      expect(existsSync(join(dir, 'data', 'sessions'))).toBe(false);
    } finally {
      api.stop();
      rmSync(dir, { recursive: true, force: true });
    }
  }, 2 * START_LIMIT_MS);
});
