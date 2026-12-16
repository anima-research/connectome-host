import { describe, expect, test } from 'bun:test';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { IdentityModule, identityConfigOf } from '../src/modules/identity-module.js';
import { validateRecipe } from '../src/recipe-schema.js';

const recipe = (services: unknown) => () => validateRecipe({ name: 'x', agent: { name: 'a', provider: 'anthropic', model: 'm' },
  modules: { identity: { home: 'id.test', services } } });

describe('modules.identity.services', () => {
  test('takes a map of service name to an https URL, or http to this machine or the tailnet', () => {
    const loaded = recipe({ zulip: 'https://zulip.example', local: 'http://127.0.0.1:8080' })();
    const identity = loaded.modules?.identity as { services?: Record<string, string> };
    expect(identity.services).toEqual({ zulip: 'https://zulip.example', local: 'http://127.0.0.1:8080' });
    expect(recipe({ zulip: 'http://zulip.example' })).toThrow(/services/);
    expect(recipe({ zulip: 'zulip.example' })).toThrow(/services/);
    expect(recipe(['https://zulip.example'])).toThrow(/services/);
  });

  test.each(['https://zulip.example ', 'https://zulip.example/ ', 'https://zulip.example?x=1', 'https://zulip.example/?', 'https://zulip.example#a', 'https://u:p@zulip.example'])(
    'refuses "%s": a path joined to it would go astray, or a password with the token', (url) => {
      expect(recipe({ zulip: url })).toThrow('modules.identity.services.zulip must be an https URL');
    });

  test.each(['', 'docs@id.other', '@id.test'])('refuses the name "%s": the map is the default home\'s', (name) => {
    expect(recipe({ [name]: 'https://docs.example' })).toThrow(`modules.identity.services names ${JSON.stringify(name)}`);
  });

  test('a request goes to the recipe\'s URL, not to the one the home\'s directory gives', async () => {
    const asked: string[] = [];
    const fetchImpl = (async (input: string | URL | Request) => {
      asked.push(String(input));
      return new Response(JSON.stringify(String(input) === 'https://id.test/services'
        ? { services: { zulip: 'https://directory.example' } }
        : { sub: 'agent:a@id.test', token: 't' }));
    }) as typeof fetch;
    const identity = recipe({ zulip: 'https://zulip.example/' })().modules!.identity!;
    const mod = new IdentityModule({ ...identityConfigOf(identity, undefined), keyPath: join(mkdtempSync(join(tmpdir(), 'ident-services-')), 'k.pem'), fetchImpl });
    await mod.handleToolCall({ id: 'c1', name: 'accept_invite', input: { invite: 'i', name: 'A' } } as never);
    await mod.handleToolCall({ id: 'c2', name: 'request', input: { service: 'zulip', path: '/api/ops' } } as never);
    expect(asked).toContain('https://id.test/services');
    expect(asked.at(-1)).toBe('https://zulip.example/api/ops');
  });
});
