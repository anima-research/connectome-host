import { describe, expect, test } from 'bun:test';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { IdentityModule } from '../src/modules/identity-module.js';
import { overlayWarnings } from '../src/mcpl-config.js';

const dir = () => mkdtempSync(join(tmpdir(), 'access-home-'));

describe('an access whose home is none of the host\'s is named where it is written, not at the first dial', () => {
  test('the module says so without a request, listing its homes', async () => {
    const mod = new IdentityModule({ keyPath: join(dir(), 'k.pem'), home: 'id.example', homes: ['id2.example'] });
    expect(mod.homeNames()).toEqual(['id.example', 'id2.example']);
    expect(mod.accessFault('docs')).toBeUndefined();
    expect(mod.accessFault('docs@id2.example')).toBeUndefined();
    expect(mod.accessFault('docs@id.exmaple')).toBe('names a home this host isn\'t set up with: its homes are id.example and id2.example (modules.identity.home and homes in the recipe)');
    expect(mod.accessFault('svc@')).toContain('names a home this host isn\'t set up with');
    // accessFor says the same thing, so the two never disagree.
    await expect(mod.accessFor('docs@id.exmaple')).rejects.toThrow('access to "docs@id.exmaple" names a home this host isn\'t set up with: its homes are id.example and id2.example');
  });

  test('the boot names an overlay entry whose access names another home, given the host\'s homes', () => {
    const overlay = join(dir(), 'mcpl-agent.json');
    writeFileSync(overlay, JSON.stringify({ mcplServers: {
      typo: { command: 'x', access: 'docs@id.exmaple' },
      fine: { command: 'x', access: 'docs@id2.example' },
      plain: { command: 'x', access: 'docs' },
    } }));
    const lines = overlayWarnings([], overlay, ['id.example', 'id2.example']);
    const named = lines.filter((l) => l.includes('names a home this host isn\'t set up with'));
    expect(named).toHaveLength(1);
    expect(named[0]).toContain('server "typo"');
    expect(named[0]).toContain('its homes are id.example, id2.example');
    // Without homes (no identity module), the boot says nothing of it: the access is unused then.
    expect(overlayWarnings([], overlay).filter((l) => l.includes('names a home'))).toHaveLength(0);
  });
});
