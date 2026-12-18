- A write to `headless.log` or `tui-error.log` that fails — a full disk,
  an I/O error — no longer ends the host: the streams' errors were unheard,
  so the first failed write became an uncaught exception. The headless host
  says so once on stderr when the failure begins, runs with its log lines
  there, and tries the file again a MiB on; a disk that stays full is not
  announced again. Once a line has landed in the file, the host says how
  many bytes went to stderr meanwhile. The same file, with this run's
  session marker in it, goes on as the same session, so `/bug` still sees
  the whole run; any other file opens a session of its own, which `/bug`
  reads as a cut run. The TUI gives the log up for the run and says so at
  exit. Errors on the process's own stdout and stderr are heard from the
  start of `main()`, in every mode (headless, readline, TUI), so a
  supervisor's closed pipe or a full disk under a redirected stderr can't
  end it either (#689).
