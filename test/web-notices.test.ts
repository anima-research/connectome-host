import { describe, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
// The Web UI build's notices reader (web/vite.config.ts writes dist/web/THIRD-PARTY-NOTICES.txt from it).
import { collectNotices, licenseField, licenseFiles, noticesText, packageRoot, packageSection } from '../web/notices.mjs';

function pkg(root: string, name: string, manifest: Record<string, unknown>, files: Record<string, string | null>): string {
  const dir = join(root, 'node_modules', ...name.split('/'));
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'package.json'), JSON.stringify({ name, version: '1.0.0', ...manifest }));
  for (const [file, text] of Object.entries(files)) {
    if (text === null) mkdirSync(join(dir, file), { recursive: true });
    else writeFileSync(join(dir, file), text);
  }
  return dir;
}

describe('the notices the Web UI bundle ships (#698, #780)', () => {
  test('packageRoot: a plain and a scoped package, pnpm\'s layout, a query string, the app\'s own files and a virtual id', () => {
    expect(packageRoot('/w/node_modules/marked/lib/marked.esm.js')).toBe('/w/node_modules/marked');
    expect(packageRoot('/w/node_modules/@babel/helpers/lib/index.js')).toBe('/w/node_modules/@babel/helpers');
    expect(packageRoot('/w/node_modules/.pnpm/solid-js@1.9.18/node_modules/solid-js/dist/solid.js')).toBe('/w/node_modules/.pnpm/solid-js@1.9.18/node_modules/solid-js');
    expect(packageRoot('/w/node_modules/tailwindcss/index.css?inline')).toBe('/w/node_modules/tailwindcss');
    expect(packageRoot('/w/src/app.tsx')).toBeUndefined();
    expect(packageRoot('\0vite/modulepreload-polyfill.js')).toBeUndefined();
  });

  test('licenseField: a string, the old object form, the licenses array, parentheses, and nothing', () => {
    expect(licenseField({ license: 'MIT' })).toBe('MIT');
    expect(licenseField({ license: '(MPL-2.0 OR Apache-2.0)' })).toBe('MPL-2.0 OR Apache-2.0');
    expect(licenseField({ license: { type: 'MIT', url: 'https://x' } })).toBe('MIT');
    expect(licenseField({ licenses: [{ type: 'MIT' }, { type: 'Apache-2.0' }] })).toBe('MIT OR Apache-2.0');
    expect(licenseField({})).toBeUndefined();
  });

  test('a package with LICENSE and NOTICE ships both; one with a license/ directory ships its file alone; the old license form is read; a package with no license file is named as missing', () => {
    const root = mkdtempSync(join(tmpdir(), 'web-notices-'));
    try {
      const apache = pkg(root, 'apache-lib', { license: 'Apache-2.0' }, { LICENSE: 'Apache License 2.0 text', NOTICE: 'apache-lib\nCopyright 2026 Someone' });
      const old = pkg(root, '@scope/old-form', { license: { type: 'MIT' } }, { 'LICENSE.md': 'MIT text' });
      const withDir = pkg(root, 'dir-lib', { license: 'MIT' }, { license: null, 'LICENCE.txt': 'licence text' });
      const bare = pkg(root, 'bare-lib', { license: 'MIT' }, { 'README.md': 'no license here' });
      expect(licenseFiles(apache)).toEqual(['LICENSE', 'NOTICE']);
      expect(licenseFiles(withDir)).toEqual(['LICENCE.txt']);
      expect(packageSection(old)).toEqual({ text: '@scope/old-form 1.0.0 (MIT)\n\n--- LICENSE.md ---\n\nMIT text' });
      const { sections, missing } = collectNotices(new Map([[apache, undefined], [old, undefined], [withDir, 'CSS the build inlines'], [bare, undefined]]));
      expect(missing).toEqual(['bare-lib@1.0.0']);
      expect(sections).toHaveLength(3);
      expect(sections.find((s) => s.startsWith('apache-lib'))).toContain('--- NOTICE ---\n\napache-lib\nCopyright 2026 Someone');
      expect(sections.find((s) => s.startsWith('dir-lib'))).toBe('dir-lib 1.0.0 (MIT) — CSS the build inlines\n\n--- LICENCE.txt ---\n\nlicence text');
      const text = noticesText(sections);
      expect(text.startsWith('Third-party notices for the connectome-host Web UI (dist/web).')).toBe(true);
      expect(text.split('='.repeat(72))).toHaveLength(4);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
