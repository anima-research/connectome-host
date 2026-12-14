- Recipe `modules.subagents.resumeAfterRestart` (default false): about 30 s
  after the host starts, each subagent its restart cut off is resumed, the
  shallowest first, as its launcher would resume it with `subagent--resume`,
  and each launcher gets one note naming the runs that came back. A run
  already resumed six times is left for its launcher.
