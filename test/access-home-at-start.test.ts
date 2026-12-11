import { describe, expect, test } from 'bun:test';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { IdentityModule, identityHomesOf, identityHomesForStartCheck, accessHomeFault } from '../src/modules/identity-module.js';
import { overlayWarnings, accessHomeRefusal, operatorServers, openedBy } from '../src/mcpl-config.js';

const dir = () => mkdtempSync(join(tmpdir(), 'access-home-'));
const homes = ['id.example', 'id2.example'];
const fault = (named: string) => accessHomeFault(named, homes);

describe('an access whose home is none of the host\'s is named where it is written, not at the first dial', () => {
  test('the homes and the fault are known from the recipe alone, as the module knows them', async () => {
    expect(identityHomesOf(undefined, 'env.example')).toBeUndefined();
    expect(identityHomesOf(false, 'env.example')).toBeUndefined();
    expect(identityHomesOf(true, undefined)).toEqual(['id.animalabs.ai']);
    expect(identityHomesOf({}, 'env.example')).toEqual(['env.example']);
    expect(identityHomesOf({ home: 'id.example', homes: ['id2.example', 'id.example'] }, 'env.example')).toEqual(homes);
    expect(fault('docs')).toBeUndefined();
    expect(fault('docs@id2.example')).toBeUndefined();
    expect(fault('docs@id.exmaple')).toBe('names a home this host isn\'t set up with: its homes are id.example and id2.example (modules.identity.home and homes in the recipe; with no home there, IDENTITY_HOME, else id.animalabs.ai)');
    expect(fault('svc@')).toContain('names a home this host isn\'t set up with');
    const mod = new IdentityModule({ keyPath: join(dir(), 'k.pem'), home: 'id.example', homes: ['id2.example'] });
    expect(mod.homeNames()).toEqual(homes);
    expect(mod.accessFault('docs@id.exmaple')).toBe(fault('docs@id.exmaple'));
    expect(mod.accessFault('docs@id2.example')).toBeUndefined();
    // accessFor says the same thing, so the two never disagree.
    await expect(mod.accessFor('docs@id.exmaple')).rejects.toThrow('access to "docs@id.exmaple" names a home this host isn\'t set up with: its homes are id.example and id2.example');
    // The agent is told of identity services and what to name, not of recipe keys.
    expect(mod.accessFaultForAgent('docs@id2.example')).toBeUndefined();
    expect(mod.accessFaultForAgent('docs@id.exmaple')).toBe('names an identity service this host isn\'t set up with: its identity services are id.example and id2.example; name one of them after the @, or none for id.example.');
  });

  test('the start refuses the recipe\'s access by name, with the way out, unless the agent overlay unloads or replaces the server', () => {
    const overlay = join(dir(), 'mcpl-agent.json');
    const servers = [{ id: 'typo', url: 'wss://typo.example', access: 'docs@id.exmaple' }, { id: 'fine', url: 'wss://fine.example', access: 'docs@id2.example' }, { id: 'plain', url: 'wss://plain.example' }];
    const refusal = accessHomeRefusal(servers, overlay, fault);
    expect(refusal).toContain('[mcpl] server "typo": access "docs@id.exmaple" names a home this host isn\'t set up with');
    expect(refusal).toContain('the server would be dialled without it');
    expect(refusal).toContain('add the home to modules.identity.homes');
    expect(accessHomeRefusal(servers.slice(1), overlay, fault)).toBeUndefined();
    writeFileSync(overlay, JSON.stringify({ mcplServers: { typo: { disabled: true } } }));
    expect(accessHomeRefusal(servers, overlay, fault)).toBeUndefined();
    writeFileSync(overlay, JSON.stringify({ mcplServers: { typo: { command: 'x', access: 'docs' } } }));
    expect(accessHomeRefusal(servers, overlay, fault)).toBeUndefined();
    // A stdio server never uses its access: not refused, whatever it says.
    expect(accessHomeRefusal([{ id: 'stdio', command: 'x', access: 'docs@id.exmaple' }], join(dir(), 'none.json'), fault)).toBeUndefined();
    // A malformed overlay entry loads nothing, so the recipe's server dials: refused.
    writeFileSync(overlay, JSON.stringify({ mcplServers: { typo: 5 } }));
    expect(accessHomeRefusal(servers, overlay, fault)).toContain('server "typo"');
    // The audience is checked the same way, first.
    expect(accessHomeRefusal([], overlay, fault, 'docs@id.exmaple')).toContain('modules.identity.audience "docs@id.exmaple" names a home');
    expect(accessHomeRefusal([], overlay, fault, 'docs@id2.example')).toBeUndefined();
  });

  test('a home spelt wrong leaves the start check out, so the module\'s own refusal of the home speaks, not a right access blamed for it', () => {
    expect(identityHomesForStartCheck(true, 'https://id.example')).toBeUndefined();
    expect(identityHomesForStartCheck(true, 'id.example ')).toBeUndefined();
    expect(identityHomesForStartCheck({ homes: ['id.example', 'https://id2.example'] }, undefined)).toBeUndefined();
    expect(identityHomesForStartCheck(true, 'id.example')).toEqual(['id.example']);
  });

  test('the operator\'s server is classified with its fields intact: one the framework refuses for asking MCPL behaviour of an http(s) server is not dialled, so its access is not checked', () => {
    const refused = { id: 'modern', url: 'https://127.0.0.1:9/mcp', allowHostCommands: true, access: 'docs@id.exmaple' };
    expect(openedBy(refused, { operator: true })).toBeNull();
    // An overlay entry is read without those fields, as the boot reads it.
    expect(openedBy(refused)).toBe('dial');
    expect(accessHomeRefusal([refused], join(dir(), 'none.json'), fault)).toBeUndefined();
    expect(accessHomeRefusal([{ ...refused, allowHostCommands: undefined }], join(dir(), 'none.json'), fault)).toContain('server "modern"');
  });

  test('the start reads the servers as createFramework dials them: a recipe entry naming a file server by id alone loads, and its access is checked', () => {
    const d = dir();
    const file = join(d, 'mcpl-servers.json');
    // The registry gives the command; a recipe entry that adopts WebSocket transport gives url, transport and the access: that is a dialled id-only server.
    writeFileSync(file, JSON.stringify({ mcplServers: { fake: { command: 'fake-server' } } }));
    const overlay = join(d, 'mcpl-agent.json');
    const idOnly = operatorServers({ mcpServers: { fake: { toolPrefix: 'f' } } }, file);
    expect(idOnly.map((s) => s.id)).toEqual(['fake']);
    expect(accessHomeRefusal(idOnly, overlay, fault)).toBeUndefined();
    const withAccess = operatorServers({ mcpServers: { fake: { url: 'wss://fake.example', transport: 'websocket', access: 'docs@id.exmaple' } } }, file);
    expect(accessHomeRefusal(withAccess, overlay, fault)).toContain('server "fake": access "docs@id.exmaple"');
    // One agent-framework refuses as written (command and url, no transport) is not dialled: no access refusal, its own line instead.
    const refusedAsWritten = operatorServers({ mcpServers: { fake: { url: 'wss://fake.example', access: 'docs@id.exmaple' } } }, file);
    expect(accessHomeRefusal(refusedAsWritten, overlay, fault)).toBeUndefined();
    // The file's stdio definition behind an id-only entry is never dialled, so its access is not checked.
    writeFileSync(file, JSON.stringify({ mcplServers: { fake: { command: 'x' } } }));
    expect(accessHomeRefusal(operatorServers({ mcpServers: { fake: { access: 'docs@id.exmaple' } } }, file), overlay, fault)).toBeUndefined();
  });

  test('the boot names an overlay entry whose access names another home, by the module\'s rule, and skips a tombstone', () => {
    const overlay = join(dir(), 'mcpl-agent.json');
    writeFileSync(overlay, JSON.stringify({ mcplServers: {
      typo: { url: 'wss://typo.example', access: 'docs@id.exmaple' },
      fine: { url: 'wss://fine.example', access: 'docs@id2.example' },
      plain: { url: 'wss://plain.example', access: 'docs' },
      gone: { disabled: true, access: 'docs@id.exmaple' },
      stdio: { command: 'x', access: 'docs@id.exmaple' },
    } }));
    const lines = overlayWarnings([], overlay, fault);
    const named = lines.filter((l) => l.includes('names a home this host isn\'t set up with'));
    expect(named).toHaveLength(1);
    expect(named[0]).toContain('server "typo"');
    expect(named[0]).toContain('its homes are id.example and id2.example');
    expect(named[0]).toContain('the server is dialled without it (with its token, or none; one with credentialRequired fails)');
    expect(named[0]).toContain(`or correct the entry's access in ${overlay} and start again`);
    // Without a fault (no identity module), the boot says nothing of it: the access is unused then.
    expect(overlayWarnings([], overlay).filter((l) => l.includes('names a home'))).toHaveLength(0);
  });
});
