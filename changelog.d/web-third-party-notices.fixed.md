- The Web UI bundle ships `dist/web/THIRD-PARTY-NOTICES.txt`: the name,
  version, license and license files of every package the bundle holds. The
  JavaScript modules (marked and solid-js, MIT, whose dist files carry no
  banner, so the bundle redistributed them with no notice; dompurify, MPL-2.0
  OR Apache-2.0, both files), the CSS the build inlines (tailwindcss, whose
  banner names no copyright) and code one package inlines from another
  (Babel's regenerator helpers in dompurify). The Vite build writes it from
  what Rollup bundled and what the CSS build inlined, and fails on a bundled
  package with no license file; the packed-release check asserts the file is
  in the tarball with a section for each of `web/package.json`'s dependencies
  and each package `web/src`'s CSS imports. Vite's modulepreload polyfill,
  which the single-chunk bundle never used, is no longer bundled. The Web UI
  serves the file as text (#698).
