import { defineConfig, type Plugin } from 'vite';
import solid from 'vite-plugin-solid';
import tailwind from '@tailwindcss/vite';
import { dirname, join } from 'node:path';
import { fileURLToPath, URL } from 'node:url';
import { collectNotices, noticesText, packageRoot } from './notices.mjs';

const WEB_DIR = dirname(fileURLToPath(import.meta.url));

/** Writes THIRD-PARTY-NOTICES.txt beside the bundle (web/notices.mjs does the
 *  reading): for each package whose files the bundle holds, its name, version,
 *  license field and every license file it ships. The packages come from
 *  three places: the modules the chunks hold (marked, solid-js, dompurify;
 *  marked and solid-js are MIT and carry no banner in their dist files, so
 *  without this the bundle redistributed them with no notice at all, #698);
 *  the CSS files the build inlines, which Rollup never sees as modules and
 *  which Tailwind registers as watch files (tailwindcss, whose preflight and
 *  utilities are in the built CSS under a banner with no copyright line); and
 *  code a package inlines from another (Babel's regenerator helpers in
 *  dompurify's dist, under @babel/helpers' license). A package with no
 *  license file fails the build: its terms can't be made up. */
function thirdPartyNotices(): Plugin {
  return {
    name: 'conhost:third-party-notices',
    generateBundle(_options, bundle) {
      const roots = new Map<string, string | undefined>();
      for (const output of Object.values(bundle)) {
        if (output.type !== 'chunk') continue;
        for (const id of Object.keys(output.modules)) {
          const root = packageRoot(id);
          if (root !== undefined && !roots.has(root)) roots.set(root, undefined);
        }
      }
      for (const id of this.getWatchFiles()) {
        const root = id.endsWith('.css') ? packageRoot(id) : undefined;
        if (root !== undefined && !roots.has(root)) roots.set(root, 'CSS the build inlines');
      }
      roots.set(join(WEB_DIR, 'node_modules', '@babel', 'helpers'), 'regenerator helpers inlined in dompurify\'s dist');
      const { sections, missing } = collectNotices(roots);
      if (missing.length > 0) {
        this.error(`no license file in ${missing.join(', ')}: the Web UI bundle carries their code, and THIRD-PARTY-NOTICES.txt can't say on what terms`);
      }
      this.emitFile({ type: 'asset', fileName: 'THIRD-PARTY-NOTICES.txt', source: noticesText(sections) });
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
    // One chunk, and index.html has no modulepreload link, so the polyfill (MIT code of its own, 1.3 kB) has nothing to do.
    modulePreload: { polyfill: false },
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
