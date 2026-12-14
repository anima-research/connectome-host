import { afterAll, describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { validateRecipe } from '../src/recipe-schema.js';
import { IdentityModule } from '../src/modules/identity-module.js';

const dir = mkdtempSync(join(tmpdir(), 'ident-svc-'));
afterAll(() => rmSync(dir, { recursive: true, force: true }));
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

  test("the recipe's services win over the home's directory", async () => {
    const m = new IdentityModule({
      keyPath: join(dir, 'k.pem'), home: 'id.test', services: { zulip: 'https://zulip.near.example' },
      fetchImpl: (async () => new Response(JSON.stringify({ services: { zulip: 'https://zulip.example', wiki: 'https://wiki.example' } }))) as unknown as typeof fetch,
    });
    const home = (m as unknown as { homes: Map<string, { resolveServices(o?: { force?: boolean }): Promise<Record<string, string>> }> }).homes.get('id.test')!;
    expect(await home.resolveServices({ force: true })).toEqual({ zulip: 'https://zulip.near.example', wiki: 'https://wiki.example' });
  });
});
