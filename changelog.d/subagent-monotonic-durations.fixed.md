- A subagent's time limit, its retry gate, the rate-limit cooldown, the
  startup watchdog's remainder and the zombie sweep's silence are measured on
  a monotonic clock. They read the wall clock, so a step of it (a fresh VM's
  first NTP sync, a resume from suspend) counted as time: a step forward of
  the limit reported every running subagent's next failure as "its time limit
  ran out" and refused its retries, a step of two minutes reclaimed every
  subagent between requests as a zombie, and a step back gave each limit that
  much longer. What is shown and recorded (started, last active, completed)
  stays on the wall clock (#781).
