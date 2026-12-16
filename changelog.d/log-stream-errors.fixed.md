- A write to `headless.log` or `tui-error.log` that fails — a full disk,
  an I/O error — no longer ends the host: the streams' errors were unheard,
  so the first failed write became an uncaught exception. The headless host
  now says so once on stderr, runs with its log lines there, and opens the
  file again a MiB on (as after a start whose open failed); the TUI gives the
  log up for the run and says so at exit. Errors on the process's own stdout
  and stderr are heard too, so a supervisor's closed pipe or a full disk under
  a redirected stderr can't end it either (#689).
