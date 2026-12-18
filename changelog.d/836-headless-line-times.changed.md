- A headless host starts each line it writes to its stdout and stderr with
  the time, as `[<ISO time>] `, the same as its own `headless.log` lines:
  lines said through the `console` methods (`log`, `info`, `debug`, `warn`,
  `error`, `dir`, `dirxml`, `trace`, `table`, `group`, `count`, `assert`,
  `timeLog`, `timeEnd`, `write`) and through `process.stdout.write` and
  `process.stderr.write`, by the host and by agent-framework and
  context-manager alike. So headless.log and a fleet child's startup.log
  (or the service's log) now say when each `[budget-hold]`,
  `[autobiographical]` or `[plan-vs-actual]` line was written. A write that
  continues a partial line gets no time, also when stdout and stderr go to
  one file, and a line that already opens with a time keeps just that one.
  Lines said while the host booted carry the time they were said, in
  headless.log too. Anything that reads a headless host's output by the
  start of its lines must allow for the time first; `/bug`'s reading of
  headless.log does. The TUI and readline modes are unchanged (#836).
  - In headless mode the console is the host's own: each call is rendered
    once, with Node's `util.inspect` layout and no length limits (long
    strings and arrays are printed in full, objects to ten levels deep), and
    that one rendering goes to the descriptors and, for `console.error` and
    `console.warn`, to headless.log. Each method writes to the stream Bun's
    console writes it to, and `console.trace` shows the caller's frames,
    none of the console's own.
  - Known limits. Objects are laid out as Node lays them out, not as Bun
    did (`{ a: 'x' }` on one line where it fits, single quotes), and
    without colours. An error is printed as its stack, without the source
    lines Bun showed above it. A group indents every line of a message, not
    only the first. A line that starts with what could be a time, such as
    `[`, is held for a quarter of a second in case the rest of a time
    follows in the next write; a time whose rest comes later than that gets
    a second time in front of it. Output that a child process writes to
    descriptors it inherited is not stamped, and neither is Bun's own report
    of an uncaught error, printed as the process dies.
