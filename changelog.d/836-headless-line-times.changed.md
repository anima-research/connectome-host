- A headless host starts each line it writes to its stdout and stderr with
  the time, as `[<ISO time>] `, the same as its own `headless.log` lines:
  lines said through the `console` methods (`log`, `info`, `debug`, `warn`,
  `error`, `dir`, `dirxml`, `trace`, `table`, `group`, `count`, `assert`,
  `timeLog`, `timeEnd`, `write`) and through `process.stdout.write` and
  `process.stderr.write`, by the host and by agent-framework and
  context-manager alike. So headless.log and a fleet child's startup.log
  (or the service's log) now say when each `[budget-hold]`,
  `[autobiographical]` or `[plan-vs-actual]` line was written. A console
  line and a host log line are whole lines: one said while the
  destination is in the middle of another writer's line ends that line
  and starts its own, with its own time. A `process.stdout.write` or
  `process.stderr.write` that continues a partial line gets no time, also
  when stdout and stderr go to one file, and a line that already opens
  with a time keeps just that one. Lines said while the host booted carry
  the time they were said, in headless.log too. Anything that reads a
  headless host's output by the start of its lines must allow for the
  time first; `/bug`'s reading of headless.log does, and so does
  `connectome-doctor`, which now takes the last delivery's time from its
  line in `agent.log` (from the file's modification time for a line with
  no time, as an older host wrote). The TUI and readline modes are
  unchanged (#836).
  - In headless mode the console is the host's own: each call is rendered
    once, with Node's `util.inspect` layout and its default limits, the
    ones `headless.log` used before: an object nested more than two levels
    inside an argument is shown as `[Object]`, and a string or array inside
    an object is cut after 10,000 characters or 100 items. A string
    argument, a `%s` value and an error's message are printed whole. So an
    error that carries the request it failed on, as a provider's error
    does, shows its message and stack, not the conversation in that
    request. That one rendering goes to the
    descriptors and, for `console.error` and `console.warn`, to
    headless.log. Each method writes to the stream Bun's console writes it
    to, and `console.trace` shows the caller's frames, none of the
    console's own.
  - While a host runs on trial after an update, the lines kept for the
    release it would fall back to are the console's printed text, with
    its time, for every console method, rather than a second rendering of
    the call's arguments.
  - When stdout or stderr is a pipe whose reader stops taking writes, a
    console call doesn't wait for it: what the pipe doesn't take waits in
    memory, up to 1 MiB, and goes out as the reader takes it, while the
    host runs on. If the pipe then takes nothing for 10 seconds, what is
    waiting is dropped, and later console lines are dropped at once until
    the pipe takes a write again; a console line that would put more than
    1 MiB waiting is dropped too. The next console line to go out is
    preceded by one line, on a line of its own, saying how many console
    writes were dropped or cut short. At exit the host waits for the pipe
    to take what is still waiting, while it takes something at least once
    a second. Before this change, Bun's console waited for the reader for
    as long as it took.
  - Known limits. Objects are laid out as Node lays them out, not as Bun
    did (`{ a: 'x' }` on one line where it fits, single quotes), and
    without colours. An error is printed as its stack, without the source
    lines Bun showed above it. A group indents every line of a message, not
    only the first. A line that starts with what could be a time, such as
    `[`, is held for a quarter of a second in case the rest of a time
    follows in the next write; a time whose rest comes later than that gets
    a second time in front of it, and a `write` callback for the held bytes
    is called before they reach the descriptor. Output that a child process
    writes to descriptors it inherited is not stamped, and neither is Bun's
    own report of an uncaught error, printed as the process dies. While a
    pipe is stalled, a `process.stdout.write` or `process.stderr.write`
    that goes to it (before headless.log is open, or while it can't be)
    is queued by Bun's own stream, apart from the console's lines, so the
    two can reach the reader in another order than they were written.
