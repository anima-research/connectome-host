- Recipe `modules.instructions.timeoutMs`: how long a turn waits for the
  shared instructions document before it goes without it (default 2000, as
  before). The wait is wall time, so on a host whose turn assembly holds the
  event loop for seconds, as a large context can, a 2 s wait sent turns out
  without the document.
