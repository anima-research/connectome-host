- The Web UI bundle ships `dist/web/THIRD-PARTY-NOTICES.txt`: the name,
  version, license and license files of every package the bundle holds
  (marked and solid-js, MIT, whose dist files carry no banner, so the bundle
  redistributed them with no notice; dompurify, MPL-2.0 OR Apache-2.0, both
  files). The Vite build writes it from the packages the chunks hold and fails
  on a bundled package with no license file; the packed-release check asserts
  the file is in the tarball with a section for each of `web/package.json`'s
  dependencies (#698).
