// Third-party notices for the Web UI bundle: the packages whose files the
// bundle holds, each with its license files. web/vite.config.ts writes
// dist/web/THIRD-PARTY-NOTICES.txt from this at build; test/web-notices.test.ts
// runs it over stand-in packages (#698, #780).
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';

/** The directory of the package a module id lives in, or undefined for the
 *  app's own files and Rollup's virtual ids. Module ids use `/` on every
 *  platform; the last `node_modules` segment is the package's, under pnpm's
 *  `.pnpm` layout too.
 *  @param {string} id
 *  @returns {string | undefined} */
export function packageRoot(id) {
  if (id.startsWith('\0')) return undefined;
  const path = id.split('?')[0];
  const at = path.lastIndexOf('/node_modules/');
  if (at < 0) return undefined;
  const rest = path.slice(at + '/node_modules/'.length).split('/');
  const name = rest[0].startsWith('@') ? rest.slice(0, 2) : rest.slice(0, 1);
  return join(path.slice(0, at), 'node_modules', ...name);
}

/** The license texts a package ships: its LICENSE, LICENCE, COPYING and
 *  NOTICE files (any case, any extension), regular files only. Apache-2.0
 *  asks for the NOTICE to travel with the license, so it counts.
 *  @param {string} root
 *  @returns {string[]} */
export function licenseFiles(root) {
  return readdirSync(root)
    .filter((f) => /^(licen[cs]e|copying|notice)($|[-_.])/i.test(f))
    .filter((f) => { try { return statSync(join(root, f)).isFile(); } catch { return false; } })
    .sort();
}

/** The package's license expression as a string: `"MIT"`, the old npm forms
 *  `{ type: "MIT" }` and `licenses: [{ type }]` folded, surrounding
 *  parentheses dropped; undefined where the manifest says nothing.
 *  @param {Record<string, unknown>} pkg
 *  @returns {string | undefined} */
export function licenseField(pkg) {
  const one = (l) => (typeof l === 'string' ? l : l && typeof l === 'object' && typeof l.type === 'string' ? l.type : undefined);
  const value = pkg.license !== undefined
    ? one(pkg.license)
    : Array.isArray(pkg.licenses) ? pkg.licenses.map(one).filter((t) => t !== undefined).join(' OR ') || undefined : undefined;
  return value?.replace(/^\((.*)\)$/, '$1');
}

/** One package's section: its name, version and license, then each license
 *  file's text as its distribution carries it; `note` says why the package
 *  is here when its files don't enter the module graph.
 *  @param {string} root
 *  @param {string} [note]
 *  @returns {{ text: string } | { missing: string }} */
export function packageSection(root, note) {
  const pkg = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'));
  const files = licenseFiles(root);
  if (files.length === 0) return { missing: `${pkg.name}@${pkg.version}` };
  const license = licenseField(pkg);
  const head = `${pkg.name} ${pkg.version}${license ? ` (${license})` : ''}${note ? ` \u2014 ${note}` : ''}`;
  const texts = files.map((f) => `--- ${f} ---\n\n${readFileSync(join(root, f), 'utf8').trim()}`);
  return { text: `${head}\n\n${texts.join('\n\n')}` };
}

/** The sections for `roots` (a map of package root to an optional note),
 *  sorted by root, and the packages that ship no license file.
 *  @param {Map<string, string | undefined>} roots
 *  @returns {{ sections: string[]; missing: string[] }} */
export function collectNotices(roots) {
  const sections = [];
  const missing = [];
  for (const root of [...roots.keys()].sort()) {
    const got = packageSection(root, roots.get(root));
    if ('missing' in got) missing.push(got.missing); else sections.push(got.text);
  }
  return { sections, missing };
}

/** The file's text: a header, then the sections under rules.
 *  @param {string[]} sections
 *  @returns {string} */
export function noticesText(sections) {
  const rule = '='.repeat(72);
  const header = 'Third-party notices for the connectome-host Web UI (dist/web).\n\n' +
    'The files under assets/ bundle the packages below: those whose modules the JavaScript bundle holds, those whose ' +
    'CSS the build inlines, and code one of them inlines from another. Each package\'s license text follows, as its ' +
    'distribution carries it.\n';
  return `${header}\n${rule}\n\n${sections.join(`\n\n${rule}\n\n`)}\n`;
}
