/**
 * Recipe `externalContent` (agent-framework FrameworkConfig.externalContent,
 * agent-framework#1084): schema validation, the mapping of the recipe's
 * lists and pattern string to the framework's functions and RegExp, the
 * default spillDir, and the refusal to start on an agent-framework without
 * the option (it would ignore the key, leaving outside content unmarked).
 */
import { describe, test, expect } from 'bun:test';
import { join } from 'node:path';
import { validateRecipe } from '../src/recipe.js';
import { externalContentOption, externalContentUnsupported } from '../src/external-content-option.js';

const baseRecipe = (extra: Record<string, unknown> = {}) => ({ name: 'Test', agent: { name: 'a', systemPrompt: 'test' }, ...extra });
const STORE = join('data', 'sessions', 'abc');

const FULL = {
  sources: ['discord', 'mail'],
  labels: { discord: 'chat' },
  signed: ['mail'],
  hostLinePattern: '\\[host\\b|operator:',
  exemptTags: ['operator'],
  cap: { maxChars: 8000 },
  flood: { maxMessages: 30, exemptAuthors: ['lead'] },
  capToolResults: ['web'],
  toolServers: ['browser', 'web'],
};

describe('validateRecipe: externalContent', () => {
  test('absent is accepted and maps to nothing', () => {
    const recipe = validateRecipe(baseRecipe());
    expect(recipe.externalContent).toBeUndefined();
    expect(externalContentOption(recipe, STORE)).toEqual({});
  });

  test('a full block is accepted as written', () => {
    expect(validateRecipe(baseRecipe({ externalContent: FULL })).externalContent).toEqual(FULL);
  });

  test.each([
    ['a missing sources', {}],
    ['an unknown key', { sources: [], exempt: 'x' }],
    ['a pattern that is no regular expression', { sources: [], hostLinePattern: '(' }],
    ['a cap that is no whole number above 0', { sources: [], cap: { maxChars: 0 } }],
    ['an unknown flood key', { sources: [], flood: { exempt: ['lead'] } }],
    ['a toolServers that is no list', { sources: [], toolServers: 'browser' }],
  ])('%s stops the load', (_what, block) => {
    expect(() => validateRecipe(baseRecipe({ externalContent: block }))).toThrow(/externalContent/);
  });
});

describe('externalContentOption: what the host hands AgentFramework.create()', () => {
  test('lists become the exemption functions, the pattern a RegExp; the rest passes through', () => {
    const { externalContent } = externalContentOption(validateRecipe(baseRecipe({ externalContent: FULL })), STORE) as {
      externalContent: Record<string, any>;
    };
    expect(externalContent).toMatchObject({
      sources: ['discord', 'mail'], labels: { discord: 'chat' }, signed: ['mail'], cap: { maxChars: 8000 },
      capToolResults: ['web'], toolServers: ['browser', 'web'], spillDir: join(STORE, 'external-content'),
    });
    expect(externalContent.hostLinePattern).toBeInstanceOf(RegExp);
    expect(externalContent.hostLinePattern.test('[host] ready')).toBe(true);
    expect(externalContent).not.toHaveProperty('exemptTags');
    expect(externalContent.exempt({ serverId: 'discord', where: '#a', tags: ['operator'] })).toBe(true);
    expect(externalContent.exempt({ serverId: 'discord', where: '#a', tags: ['other'] })).toBe(false);
    expect(externalContent.exempt({ serverId: 'discord', where: '#a' })).toBe(false);
    expect(externalContent.flood).not.toHaveProperty('exemptAuthors');
    expect(externalContent.flood.maxMessages).toBe(30);
    expect(externalContent.flood.exempt({ serverId: 'mail', where: 'x', authorId: 'lead' })).toBe(true);
    expect(externalContent.flood.exempt({ serverId: 'mail', where: 'x', authorId: 'eve' })).toBe(false);
  });

  test('a spillDir is passed only where the framework needs one, and a recipe\'s own wins', () => {
    const map = (block: object) => (externalContentOption(validateRecipe(baseRecipe({ externalContent: block })), STORE) as {
      externalContent: Record<string, unknown>;
    }).externalContent;
    expect(map({ sources: ['chat'], toolServers: ['browser'] })).toEqual({ sources: ['chat'], toolServers: ['browser'] });
    expect(map({ sources: ['chat'], flood: {} }).spillDir).toBe(join(STORE, 'external-content'));
    expect(map({ sources: ['chat'], capToolResults: ['web'] }).spillDir).toBe(join(STORE, 'external-content'));
    expect(map({ sources: ['chat'], cap: {}, spillDir: '/var/spill' }).spillDir).toBe('/var/spill');
  });
});

describe('externalContentUnsupported', () => {
  const recipe = validateRecipe(baseRecipe({ externalContent: { sources: ['chat'] } }));
  test('an agent-framework without ExternalContent stops a start that asks for it', () => {
    expect(externalContentUnsupported(recipe, {})).toContain('agent would read outside content unmarked');
  });
  test('one with it, or a recipe without the block, starts', () => {
    expect(externalContentUnsupported(recipe, { ExternalContent: class {} })).toBeUndefined();
    expect(externalContentUnsupported(validateRecipe(baseRecipe()), {})).toBeUndefined();
  });
});
