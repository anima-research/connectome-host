- Web UI: the Pins panel no longer warns that a level pin "degrades to raw" on
  an agent that folds with adaptive `kv-unified`, the default. It now does warn
  on `kv-stable` with `adaptiveResolution: false`. The warning no longer
  suggests a `max L` pin: where levels aren't read, that one stays raw too
  (#876).
- Web UI: on an agent with the `passthrough` strategy, which takes no pins, the
  Pins panel says so instead of offering a form whose pins are refused.
- Web UI: the Pins panel no longer adds a raw pin when the level typed in is
  blank or out of range. It asks for a level from 0 to 32.
