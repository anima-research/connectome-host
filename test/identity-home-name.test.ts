import { describe, expect, test } from 'bun:test';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { validateRecipe } from '../src/recipe-schema.js';
import { IdentityModule, homeNameFault, serviceNameFault, identityHome } from '../src/modules/identity-module.js';
import { overlayWarnings, readOverlayEntry } from '../src/mcpl-config.js';
import { writeFileSync } from 'node:fs';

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
    const d = dir();
    writeFileSync(join(d, 'k.json'), JSON.stringify({ sub: 's', name: 'n', home: 'ID.Example', enrolledAt: 'x' }));
    expect(() => new IdentityModule({ keyPath: join(d, 'k.pem'), home: 'ID.Example' })).toThrow('names this spelling');
    expect(() => validateRecipe(recipe({ home: 'https://id.example' }))).toThrow('a host name');
    expect(() => validateRecipe(recipe({ home: 'id.example', homes: ['a@b'] }))).toThrow('modules.identity.homes');
    expect(() => validateRecipe(recipe({ home: 'id.example', audience: '@id.example' }))).toThrow('modules.identity.audience');
    expect(() => validateRecipe(recipe({ home: 'id.example', audience: '' }, { docs: { command: 'x', access: '' } }))).not.toThrow();
    expect(() => validateRecipe(recipe({ home: 'id.example' }, { docs: { command: 'x', access: '@id.example' } }))).toThrow('access');
    expect(() => validateRecipe(recipe({ home: 'id.example', homes: ['id2.example:8443'], audience: 'svc@id2.example' },
      { docs: { command: 'x', access: 'docs@id.example' } }))).not.toThrow();
  });

  test('the default home is the recipe\'s, else IDENTITY_HOME where it names one, else id.animalabs.ai: an empty IDENTITY_HOME is the default', () => {
    expect(identityHome({}, {})).toBe('id.animalabs.ai');
    expect(identityHome({}, { IDENTITY_HOME: '' })).toBe('id.animalabs.ai');
    expect(identityHome({}, { IDENTITY_HOME: 'env.example' })).toBe('env.example');
    expect(identityHome({ home: 'recipe.example' }, { IDENTITY_HOME: 'env.example' })).toBe('recipe.example');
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

  test('a service the agent names with nothing before its @ is answered as no service, with the list the home directory gives, which the agent can correct', async () => {
    let fetches = 0;
    const fetchImpl = (async () => { fetches++; return new Response(JSON.stringify({ services: { docs: 'https://docs.example' } }), { status: 200, headers: { 'content-type': 'application/json' } }); }) as unknown as typeof fetch;
    const mod = new IdentityModule({ keyPath: join(dir(), 'k.pem'), home: 'id.example', fetchImpl });
    const result = await mod.handleToolCall({ id: 'c1', name: 'request', input: { service: '@id.example' } } as never) as { success: boolean; error?: string };
    expect(result.success).toBe(false);
    expect(result.error).toBe('Nothing was sent: "@id.example" names no service before its @; a service is "<name>" or "<name>@<home>". The services are docs.');
    expect(fetches).toBeGreaterThan(0);
    // A directory that can't be read is said to be unread, not empty.
    const offline = (async () => { throw new Error('offline'); }) as unknown as typeof fetch;
    const unread = new IdentityModule({ keyPath: join(dir(), 'k.pem'), home: 'id.example', fetchImpl: offline });
    const answer = await unread.handleToolCall({ id: 'c2', name: 'request', input: { service: '@id.example' } } as never) as { error?: string };
    expect(answer.error).toContain("The service list of id.example couldn't be read just now");
  });

  test("the registration note reads the record the home's own key file keeps, not only the default's", () => {
    const d = dir();
    writeFileSync(join(d, 'k.json'), JSON.stringify({ sub: 's', name: 'n', home: 'id.a.example', enrolledAt: 'x' }));
    writeFileSync(join(d, 'k.ID.Example.json'), JSON.stringify({ sub: 's', name: 'n', home: 'ID.Example', enrolledAt: 'x' }));
    let message = '';
    try { new IdentityModule({ keyPath: join(d, 'k.pem'), home: 'id.a.example', homes: ['ID.Example'] }); } catch (e) { message = (e as Error).message; }
    expect(message).toContain(join(d, 'k.ID.Example.pem'));
    expect(message).toContain('enrol again with a new invitation');
  });

  test('the boot names an access saved by an earlier mcpl_deploy that the rule refuses', () => {
    const d = dir();
    const overlay = join(d, 'mcpl-agent.json');
    writeFileSync(overlay, JSON.stringify({ mcplServers: { docs: { command: 'x', access: '@id.example' }, fine: { command: 'x', access: 'docs@id.example' } } }));
    const lines = overlayWarnings([], overlay);
    expect(lines.filter((l) => l.includes('names no service before its @'))).toHaveLength(1);
    expect(lines.find((l) => l.includes('names no service before its @'))).toContain('server "docs"');
    expect(lines.find((l) => l.includes('names no service before its @'))).toContain("so it can't supply a credential; deploy it again with mcpl_deploy");
    // A tombstone's access, hand-edited in, dials nothing and gets no line.
    writeFileSync(overlay, JSON.stringify({ mcplServers: { gone: { disabled: true, access: '@id.example' } } }));
    expect(overlayWarnings([], overlay).filter((l) => l.includes('names no service'))).toHaveLength(0);
  });

  test("an overlay entry's access, from mcpl_deploy, is held to the same rule", () => {
    expect(serviceNameFault('@id.example')).toBe('names no service before its @');
    expect(serviceNameFault('docs@id.example')).toBeUndefined();
    const read = readOverlayEntry({ command: 'x', access: '@id.example' }, { strict: true } as never);
    expect(JSON.stringify(read)).toContain('names no service before its @');
    expect(JSON.stringify(readOverlayEntry({ command: 'x', access: 'docs@id.example' }, { strict: true } as never))).not.toContain('names no service');
  });
});
