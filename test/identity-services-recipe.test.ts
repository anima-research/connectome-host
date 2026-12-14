import { describe, expect, test } from 'bun:test';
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
});
