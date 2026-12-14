- Recipe `mcpServers.<id>.tokenCommand`: a program and its arguments that
  print the server's credential. The host runs it, without a shell, for
  each dial (the first connect and every reconnect) and sends what it prints
  as the server's token, so a single-use or short-lived token works where a
  static `token` can't. A command that fails, prints nothing or runs past
  30 s fails that dial's credential, with the last line it wrote to stderr.
  Not with `access`.
