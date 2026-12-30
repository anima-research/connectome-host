- Web UI: the Pins panel no longer warns that a level pin "degrades to raw" on
  an agent that folds with `kv-unified`, the default, where the level is
  honored. It now does warn on `kv-stable` with `adaptiveResolution: false`,
  where pins stay raw. The warning also no longer suggests a `max L` pin, which
  is kept raw wherever an `at L` pin is (#876).
