import { afterEach, expect, test } from 'bun:test';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { validateRecipe } from '../src/recipe.js';
import { loadMcplServers, mergeRecipeServers, readOverlayEntry } from '../src/mcpl-config.js';

const dirs: string[] = [];
afterEach(() => { for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }); });
function load(search: Record<string, unknown>) {
  const dir = mkdtempSync(join(tmpdir(), 'on-demand-'));
  dirs.push(dir);
  const path = join(dir, 'mcpl-servers.json');
  writeFileSync(path, JSON.stringify({ mcplServers: { search: { command: 'node', ...search } } }));
  return loadMcplServers(path);
}
const recipe = (onDemand: unknown) =>
  validateRecipe({ name: 'r', agent: { systemPrompt: 's' }, mcpServers: { search: { command: 'node', onDemand } } });

test('onDemand reaches agent-framework from a recipe and from mcpl-servers.json, and the recipe decides', () => {
  expect(mergeRecipeServers(recipe(true).mcpServers as never, [])[0]!.onDemand).toBe(true);
  expect(mergeRecipeServers({ search: {} }, load({ onDemand: true }) as never)[0]!.onDemand).toBe(true);
  expect(mergeRecipeServers({ search: { onDemand: false } }, load({ onDemand: true }) as never)[0]!.onDemand).toBe(false);
  expect('onDemand' in mergeRecipeServers({ search: {} }, load({}) as never)[0]!).toBe(false);
});

test('anything but true or false is refused, and left out of an agent overlay entry with a note', () => {
  expect(() => recipe('true')).toThrow('mcpServers.search.onDemand must be true or false');
  expect(() => load({ onDemand: 'true' })).toThrow('mcpl-servers.json: mcplServers.search.onDemand must be true or false');
  const read = readOverlayEntry({ command: 'node', onDemand: 'true' });
  expect(read.entry).toEqual({ command: 'node' });
  expect(read.notes!.join()).toContain("its onDemand isn't true or false");
});
