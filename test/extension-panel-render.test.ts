/**
 * The extension panel component (web/src/ExtensionPanel.tsx), rendered with
 * hostile strings in every field a snapshot can carry: each must come out as
 * text, and no link, image, style or script element, nor any attribute
 * drawn from panel data, may appear.
 *
 * The component is compiled the way the web build compiles it (the web
 * package's own babel-preset-solid), for Solid's server renderer, and its
 * HTML read back with Bun's HTMLRewriter, so this needs nothing beyond the
 * web package's installed dependencies. The server renderer draws the same
 * JSX the browser's does: a markup sink (innerHTML) or a data-bound
 * attribute (href, src, style) shows up in its output just the same.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const WEB = fileURLToPath(new URL('../web', import.meta.url));
const MODULES = join(WEB, 'node_modules');
const webDepsInstalled = ['esbuild', '@babel/core', 'babel-preset-solid', 'solid-js'].every((d) => existsSync(join(MODULES, d)));

const HOSTILE = [
  '<img src=x onerror=alert(1)>',
  '<a href="javascript:alert(2)">click</a>',
  '<style>body{display:none}</style>',
  '<script>alert(3)</script>',
  'javascript:alert(4)',
  '" onmouseover="alert(5)',
  '&lt;b&gt;already escaped&lt;/b&gt;',
];
const h = (i: number) => HOSTILE[i % HOSTILE.length]!;

const ELEMENTS_DRAWN = new Set(['div', 'span', 'button', 'section', 'dl', 'dt', 'dd', 'table', 'thead', 'tbody', 'tr', 'th', 'td']);

interface Rendered {
  tags: string[];
  attributes: Array<[string, string]>;
  text: string;
}

const decode = (s: string): string => s
  .replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&#39;/g, "'")
  .replace(/&#(\d+);/g, (_, n) => String.fromCodePoint(Number(n)))
  .replace(/&amp;/g, '&');

async function read(html: string): Promise<Rendered> {
  const out: Rendered = { tags: [], attributes: [], text: '' };
  await new HTMLRewriter()
    .on('*', {
      element(el) {
        out.tags.push(el.tagName);
        for (const [name, value] of el.attributes) out.attributes.push([name, value]);
      },
    })
    .onDocument({ text(t) { out.text += t.text; } })
    .transform(new Response(html))
    .text();
  out.text = decode(out.text);
  return out;
}

function expectOnlyText(r: Rendered, strings: string[]): void {
  for (const tag of r.tags) expect(ELEMENTS_DRAWN.has(tag)).toBe(true);
  for (const tag of ['a', 'img', 'style', 'script', 'iframe', 'link', 'object']) expect(r.tags).not.toContain(tag);
  for (const [name, value] of r.attributes) {
    expect(name).not.toMatch(/^(on|href$|src$|style$|srcdoc$)/);
    expect(value).not.toContain('alert');
  }
  for (const s of strings) expect(r.text).toContain(s);
}

describe.skipIf(!webDepsInstalled)('the extension panel component, rendered', () => {
  let dir: string;
  let renderToString: (fn: () => unknown) => string;
  let createComponent: (c: unknown, props: unknown) => unknown;
  let ExtensionPanel: unknown;
  let ExtensionPanelBody: unknown;

  beforeAll(async () => {
    const { transform } = await import(join(MODULES, 'esbuild/lib/main.js'));
    const babel = await import(join(MODULES, '@babel/core/lib/index.js'));
    const solidPreset = (await import(join(MODULES, 'babel-preset-solid/index.js'))).default;
    const solidServer = join(MODULES, 'solid-js/dist/server.js');
    const solidWebServer = join(MODULES, 'solid-js/web/dist/server.js');

    const source = await Bun.file(join(WEB, 'src/ExtensionPanel.tsx')).text();
    const { code: jsx } = await transform(source, { loader: 'tsx', jsx: 'preserve', format: 'esm' });
    const compiled = babel.transformSync(jsx, {
      babelrc: false,
      configFile: false,
      filename: 'ExtensionPanel.jsx',
      presets: [[solidPreset, { generate: 'ssr', hydratable: false }]],
    })!.code as string;
    const linked = compiled
      .replace(/from "solid-js\/web"/g, `from ${JSON.stringify(solidWebServer)}`)
      .replace(/from "solid-js"/g, `from ${JSON.stringify(solidServer)}`)
      .replace(/from "\.\/extension-panel-view"/g, `from ${JSON.stringify(join(WEB, 'src/extension-panel-view.ts'))}`);
    expect(linked).not.toMatch(/from "(?!\/)/);

    dir = mkdtempSync(join(tmpdir(), 'ext-panel-render-'));
    const file = join(dir, 'ExtensionPanel.mjs');
    writeFileSync(file, linked, 'utf8');
    ({ ExtensionPanel, ExtensionPanelBody } = await import(file));
    ({ renderToString, createComponent } = await import(solidWebServer));
  }, 30_000);
  afterAll(() => { if (dir) rmSync(dir, { recursive: true, force: true }); });

  const render = (component: unknown, props: unknown) => read(renderToString(() => createComponent(component, props)));

  test('every string of every section kind is drawn as text, and no element or attribute comes from it', async () => {
    const view = {
      state: 'data',
      truncated: true,
      sections: [
        { kind: 'key-value', title: h(0), items: HOSTILE.map((s, i) => ({ key: s, value: h(i + 1) })) },
        { kind: 'table', title: h(1), columns: HOSTILE, rows: [HOSTILE, HOSTILE.map((_, i) => h(i + 2))] },
        { kind: 'card', title: h(2), subtitle: h(3), body: HOSTILE.join('\n'), fields: HOSTILE.map((s) => ({ key: s, value: s })) },
      ],
    };
    const r = await render(ExtensionPanelBody, { view });
    expectOnlyText(r, HOSTILE);
    expect(r.tags).toContain('table');
    expect(r.tags).toContain('dl');
    expect(r.text).toContain("cut to the host's size limits");
  });

  test("an error's text is drawn as text", async () => {
    for (const message of HOSTILE) {
      expectOnlyText(await render(ExtensionPanelBody, { view: { state: 'error', message } }), [message]);
    }
  });

  test('the tab itself draws its label as text', async () => {
    const r = await render(ExtensionPanel, { id: 'p', label: h(0), scope: h(1) });
    expectOnlyText(r, [h(0)]);
    expect(r.text).toContain('Loading');
  });
});
