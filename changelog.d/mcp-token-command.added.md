- Recipe `mcpServers.<id>.tokenCommand`: a program and its arguments that
  prints a `url` server's token. It runs for every connection to a ws(s)
  server, so a single-use token works there, and for an http(s) server at first
  use and after a 401. An agent's own overlay can't set it.
