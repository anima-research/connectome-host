import { describe, expect, test } from 'bun:test';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { validateRecipe } from '../src/recipe-schema.js';
import { IdentityModule, homeNameFault } from '../src/modules/identity-module.js';

const recipe = (identity: unknown, mcpServers?: unknown) => ({ name: 't', agent: { name: 'A', systemPrompt: 's' }, ...(mcpServers ? { mcpServers } : {}), modules: { identity } });
const dir = () => mkdtempSync(join(tmpdir(), 'ident-home-'));

describe('an identity home is a host name, as it stands in https://<home>/', () => {
  test.each([
    ['', 'is empty'], ['  ', 'is empty'], ['id example', 'whitespace'], ['a@b', 'has an @'],
    ['https://id.example', 'is a URL'], ['id.example/x', 'has a path'], ['ID.Example', 'reaches "id.example"'],
  ])('"%s" is no home: it %s', (name, why) => {
    expect(homeNameFault(name)).toContain(why);
  });

  test.each(['id.example', 'id.example:8443', 'localhost', '127.0.0.1', '[::1]'])('"%s" is a home', (name) => {
    expect(homeNameFault(name)).toBeUndefined();
  });

  test('the recipe refuses home, homes, audience and an access by the rule, naming the field', () => {
    expect(() => validateRecipe(recipe({ home: '' }))).toThrow('modules.identity.home');
    expect(() => validateRecipe(recipe({ home: 'https://id.example' }))).toThrow('a host name');
    expect(() => validateRecipe(recipe({ home: 'id.example', homes: ['a@b'] }))).toThrow('modules.identity.homes');
    expect(() => validateRecipe(recipe({ home: 'id.example', audience: '@id.example' }))).toThrow('modules.identity.audience');
    expect(() => validateRecipe(recipe({ home: 'id.example' }, { docs: { command: 'x', access: '@id.example' } }))).toThrow('access');
    expect(() => validateRecipe(recipe({ home: 'id.example', homes: ['id2.example:8443'], audience: 'svc@id2.example' },
      { docs: { command: 'x', access: 'docs@id.example' } }))).not.toThrow();
  });

  test('the module refuses a home from any source at construction, so IDENTITY_HOME is held to the rule too', () => {
    const d = dir();
    expect(() => new IdentityModule({ keyPath: join(d, 'k.pem'), home: 'https://id.example' })).toThrow('is a URL');
    expect(() => new IdentityModule({ keyPath: join(d, 'k.pem'), home: 'id.example', homes: [''] })).toThrow('is empty');
    expect(() => new IdentityModule({ keyPath: join(d, 'k.pem'), home: 'id.example', homes: ['id2.example'] })).not.toThrow();
  });

  test('an access name with nothing before its @ is refused as such, not as an unknown home', async () => {
    const mod = new IdentityModule({ keyPath: join(dir(), 'k.pem'), home: 'id.example' });
    await expect(mod.accessFor('@id.example')).rejects.toThrow('names no service before its @');
  });
});
