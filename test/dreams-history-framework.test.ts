/**
 * Dreams and the future block placed in the agent's history, through a real
 * AgentFramework: what the provider is sent. A new dream, or a change of the
 * future, is one more row at the tail, so the system prompt and everything
 * before that row are sent byte for byte as before (the prompt cache
 * holds); the seed is placed once, after the head, across a restart.
 */
import { afterEach, describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { AgentFramework, storedInjectionMarkOf, type Module, type ModuleContext, type ProcessEvent } from '@animalabs/agent-framework';
import { PassthroughStrategy } from '@animalabs/context-manager';
import { Membrane, MockAdapter } from '@animalabs/membrane';
import { DreamsModule } from '../src/modules/dreams-module.js';
import { FutureModule } from '../src/modules/future-module.js';
import { applyDreamPlacement } from '../src/dreams/strategy.js';

const dirs: string[] = [];
const frameworks: AgentFramework[] = [];
afterEach(async () => {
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

const SEED = {
  set: 'fw-set',
  groups: [
    { key: 'G01', description: 'What repeats: owners go missing.', dreams: [{ id: 'S1', text: 'I dream of a list with no owners.' }] },
    { key: 'G02', dreams: [{ id: 'S2', text: 'I dream of an answer on the ninth day.' }] },
  ],
};

type Wire = { system?: unknown; messages: unknown[] };
/** A request as the provider got it, with the cache markers (which move to the newest turn) taken off. */
const unmarked = (value: unknown): unknown => JSON.parse(JSON.stringify(value, (k, v) => (k === 'cache_control' ? undefined : v)));

async function host(dir: string, pastHead: () => boolean | undefined) {
  const adapter = new MockAdapter();
  const dreams = new DreamsModule({
    primaryAgent: 'prime',
    seedFile: join(dir, 'seed.json'),
    timeZone: 'Europe/Athens',
    historyPastHead: pastHead,
    dreaming: { labels: { dream: '[sueño]', datedDream: '[sueño · {date}]' } },
  });
  const future = new FutureModule({ minRebuildMs: 0 });
  const framework = await AgentFramework.create({
    storePath: join(dir, 'store'),
    membrane: new Membrane(adapter),
    agents: [{
      name: 'prime', model: 'test-model', systemPrompt: 'You are prime.',
      strategy: applyDreamPlacement(new PassthroughStrategy(), { placement: 'history' }),
    }],
    modules: [new Inbox(), dreams, future],
  });
  frameworks.push(framework);
  await framework.start();
  const say = async (content: string) => {
    framework.pushEvent({ type: 'external-message', source: 'test', content, metadata: {} } as unknown as ProcessEvent);
    await framework.runUntilIdle();
    return adapter.getLastRequest() as unknown as Wire;
  };
  const rows = (namespace: string) => framework.getAgent('prime')!.getContextManager().getAllMessages()
    .filter((m) => storedInjectionMarkOf(m.metadata)?.namespace === namespace);
  return { framework, dreams, future, say, rows };
}

describe('dreams and the future in the history, as the provider is sent them', () => {
  test('a dream and a future change are rows at the tail: the system prompt and the history before them are byte-identical', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'dreams-history-fw-')); dirs.push(dir);
    writeFileSync(join(dir, 'seed.json'), JSON.stringify(SEED));
    let pastHead = false;
    const h = await host(dir, () => pastHead);

    // The head: no seed yet.
    const r1 = await h.say('hello, first');
    expect(JSON.stringify(r1)).not.toContain('[sueño]');
    expect(h.rows('dreams')).toHaveLength(0);

    // Past the head: the seed is placed, after what is there, and nothing goes to the system prompt.
    pastHead = true;
    const r2 = await h.say('second');
    expect(h.rows('dreams')).toHaveLength(2);
    expect(JSON.stringify(r2.messages)).toContain('[sueño] I dream of a list with no owners.');
    expect(JSON.stringify(r2.system ?? '')).not.toContain('[sueño]');
    expect(JSON.stringify(r2.system ?? '')).not.toContain('# Dreams');
    expect(JSON.stringify(r2)).not.toMatch(/seed/i);

    // A dream, and a to-do: each one row more at the tail.
    await h.dreams.handleToolCall({ id: 'c1', name: 'record', input: { text: 'I dream the staging is frozen.' } });
    await h.future.handleToolCall({ id: 'c2', name: 'note', input: { action: 'add', type: 'todo', text: 'Close the open actions' } });
    const r3 = await h.say('third');
    expect(h.rows('dreams')).toHaveLength(3);
    expect(h.rows('future')).toHaveLength(1);
    const text3 = JSON.stringify(r3.messages);
    expect(text3).toMatch(/\[sueño · \d\d\.\d\d\] I dream the staging is frozen\./);
    expect(text3).toContain('Close the open actions');
    // The cache prefix: the system prompt, and every message the previous
    // request sent, are sent again unchanged, before the new rows.
    expect(unmarked(r3.system)).toEqual(unmarked(r2.system));
    expect(unmarked(r3.messages.slice(0, r2.messages.length))).toEqual(unmarked(r2.messages));
    const placedAt = text3.indexOf('frozen');
    expect(placedAt).toBeGreaterThan(JSON.stringify(r3.messages.slice(0, r2.messages.length)).length - 10);

    // Nothing new: no new rows, and the prefix still holds.
    const r4 = await h.say('fourth');
    expect(h.rows('dreams')).toHaveLength(3);
    expect(h.rows('future')).toHaveLength(1);
    expect(unmarked(r4.system)).toEqual(unmarked(r3.system));
    expect(unmarked(r4.messages.slice(0, r3.messages.length))).toEqual(unmarked(r3.messages));
  });

  test('a restart places nothing again: the seed and the dreams once, the system prompt as before', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'dreams-history-fw-')); dirs.push(dir);
    writeFileSync(join(dir, 'seed.json'), JSON.stringify(SEED));
    const first = await host(dir, () => true);
    await first.say('hello');
    await first.dreams.handleToolCall({ id: 'c1', name: 'record', input: { text: 'I dream of the release.' } });
    const before = await first.say('again');
    expect(first.rows('dreams')).toHaveLength(3);
    await first.framework.stop();
    frameworks.splice(frameworks.indexOf(first.framework), 1);

    const second = await host(dir, () => true);
    const after = await second.say('after the restart');
    expect(second.rows('dreams')).toHaveLength(3);
    const dreamRows = second.framework.getAgent('prime')!.getContextManager().getAllMessages()
      .filter((m) => (m.metadata as { kind?: unknown } | undefined)?.kind === 'dream');
    expect(dreamRows).toHaveLength(3); // two seed groups and the recorded dream, each written once
    expect(unmarked(after.system)).toEqual(unmarked(before.system));
  });
});
