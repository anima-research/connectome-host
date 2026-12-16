import { describe, test, expect } from 'bun:test';
import { validateRecipe } from '../src/recipe.js';
import { externalContentOption } from '../src/external-content-option.js';
import { serverBoundModuleWarnings } from '../src/framework-agent-config.js';

const recipe = (externalContent?: unknown) => validateRecipe({ name: 'Test', agent: { name: 'a', systemPrompt: 'test' }, externalContent });
const FULL = {
  sources: ['discord', 'mail'],
  toolServers: ['discord', 'browser'],
  hostLinePattern: '\\[host\\b|operator:',
  exemptTags: { discord: ['operator'] },
};

describe('recipe externalContent', () => {
  test.each([
    ['a missing sources', {}],
    ['an unknown key', { sources: [], exempt: 'x' }],
    ['a pattern that is no regular expression', { sources: [], hostLinePattern: '(' }],
    ['a pattern that is invalid with the u flag', { sources: [], hostLinePattern: '\\-' }],
    ['a pattern written as a literal', { sources: [], hostLinePattern: '/operator:/i' }],
    ['a toolServers that is no list', { sources: [], toolServers: 'browser' }],
    ['exemptTags for no server', { sources: [], exemptTags: ['operator'] }],
  ])('%s stops the load', (_what, block) => {
    expect(() => recipe(block)).toThrow(/externalContent/);
  });

  test('an agent-framework without the option stops the start, unless the recipe leaves it out', () => {
    expect(() => externalContentOption(recipe(FULL), {})).toThrow(/predates it/);
    expect(externalContentOption(recipe(), {})).toEqual({});
  });

  test("the pattern becomes a RegExp that ignores case, and a tag exempts on its own server only", () => {
    const { externalContent } = externalContentOption(recipe(FULL), { ExternalContent: class {} }) as { externalContent: Record<string, any> };
    const { hostLinePattern, exempt, ...rest } = externalContent;
    expect(rest).toEqual({ sources: FULL.sources, toolServers: FULL.toolServers });
    expect(hostLinePattern.test('Operator: go')).toBe(true);
    const unicode = externalContentOption(recipe({ sources: [], hostLinePattern: '\\p{Lu}+:' }), { ExternalContent: class {} }) as { externalContent: Record<string, any> };
    expect(unicode.externalContent.hostLinePattern.test('ÉVE:')).toBe(true);
    expect(exempt({ serverId: 'discord', tags: ['operator'] })).toBe(true);
    expect(exempt({ serverId: 'mail', tags: ['operator'] })).toBe(false);
    expect(exempt({ serverId: 'discord' })).toBe(false);
  });

  test('a name that is no server of the host is warned about at start', () => {
    const lines = serverBoundModuleWarnings(recipe({ sources: ['discrod', 'mail'], toolServers: ['fetch'] }), ['discord', 'mail']);
    expect(lines).toHaveLength(2);
    expect(lines[0]).toContain('externalContent.sources names "discrod", and this host has no server "discrod" (its servers: "discord", "mail")');
    expect(lines[1]).toContain('externalContent.toolServers names "fetch"');
    expect(serverBoundModuleWarnings(recipe({ sources: ['discord'], exemptTags: { discrod: ['operator'], discord: ['operator'] } }), ['discord']))
      .toEqual([expect.stringContaining('externalContent.exemptTags names "discrod"')]);
    expect(serverBoundModuleWarnings(recipe(FULL), ['discord', 'mail', 'browser'])).toEqual([]);
  });
});
