import { defineConfig, type Plugin } from 'vite';
import solid from 'vite-plugin-solid';
import tailwind from '@tailwindcss/vite';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath, URL } from 'node:url';

/** The directory of the package a bundled module came from, or undefined for
 *  the app's own files and Rollup's virtual ids. Module ids use `/` on every
 *  platform; the last `node_modules` segment is the package's, under pnpm's
 *  `.pnpm` layout too. */
function packageRoot(id: string): string | undefined {
  if (id.startsWith('\0')) return undefined;
  const path = id.split('?')[0]!;
  const at = path.lastIndexOf('/node_modules/');
  if (at < 0) return undefined;
  const rest = path.slice(at + '/node_modules/'.length).split('/');
  const name = rest[0]!.startsWith('@') ? rest.slice(0, 2) : rest.slice(0, 1);
  return join(path.slice(0, at), 'node_modules', ...name);
}

/** Writes THIRD-PARTY-NOTICES.txt beside the bundle: for each package whose
 *  modules a chunk holds, its name, version, `license` field and every
 *  license file it ships. marked and solid-js are MIT and carry no banner in
 *  their dist files, so without this the bundle redistributed them with no
 *  notice at all (#698); dompurify's banner survives minification, and its
 *  two license files (MPL-2.0 OR Apache-2.0) are here as well. A bundled
 *  package with no license file fails the build: its terms can't be made up. */
function thirdPartyNotices(): Plugin {
  return {
    name: 'conhost:third-party-notices',
    generateBundle(_options, bundle) {
      const roots = new Set<string>();
      for (const output of Object.values(bundle)) {
        if (output.type !== 'chunk') continue;
        for (const id of Object.keys(output.modules)) {
          const root = packageRoot(id);
          if (root !== undefined) roots.add(root);
        }
      }
      const sections: string[] = [];
      const missing: string[] = [];
      for (const root of [...roots].sort()) {
        const pkg = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8')) as { name: string; version: string; license?: string };
        const files = readdirSync(root).filter((f) => /^(licen[cs]e|copying)($|[-_.])/i.test(f)).sort();
        if (files.length === 0) { missing.push(`${pkg.name}@${pkg.version}`); continue; }
        const texts = files.map((f) => `--- ${f} ---\n\n${readFileSync(join(root, f), 'utf8').trim()}`);
        const license = pkg.license?.replace(/^\((.*)\)$/, '$1');
        sections.push(`${pkg.name} ${pkg.version}${license ? ` (${license})` : ''}\n\n${texts.join('\n\n')}`);
      }
      if (missing.length > 0) {
        this.error(`no license file in ${missing.join(', ')}: the Web UI bundle carries their code, and THIRD-PARTY-NOTICES.txt can't say on what terms`);
      }
      const rule = '='.repeat(72);
      const header = 'Third-party notices for the connectome-host Web UI (dist/web).\n\n' +
        'The files under assets/ bundle the packages below. Each package\'s license text follows, as its distribution carries it.\n';
      this.emitFile({ type: 'asset', fileName: 'THIRD-PARTY-NOTICES.txt', source: `${header}\n${rule}\n\n${sections.join(`\n\n${rule}\n\n`)}\n` });
    },
  };
}

export default defineConfig({
  plugins: [solid(), tailwind(), thirdPartyNotices()],
  resolve: {
    alias: {
      '@conhost/state': fileURLToPath(new URL('../src/state', import.meta.url)),
      '@conhost/web': fileURLToPath(new URL('../src/web', import.meta.url)),
    },
  },
  build: {
    outDir: '../dist/web',
    emptyOutDir: true,
  },
  server: {
    proxy: {
      '/ws': {
        target: 'ws://127.0.0.1:7340',
        ws: true,
        changeOrigin: true,
      },
      '/debug': { target: 'http://127.0.0.1:7340', changeOrigin: true },
      '/healthz': { target: 'http://127.0.0.1:7340', changeOrigin: true },
      '/curve': { target: 'http://127.0.0.1:7340', changeOrigin: true },
      '/files': { target: 'http://127.0.0.1:7340', changeOrigin: true },
    },
  },
});
