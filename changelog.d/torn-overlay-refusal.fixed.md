- A start on an agent overlay (`mcpl-servers.agent.json`) or a servers file
  (`mcpl-servers.json`) that can't be read as what it is — not JSON, `null`,
  empty, a directory where the file should be, or unreadable — is refused by
  one `[mcpl] …` line that names the file, what is wrong with it and the way
  on, and exits 1, as a saved recipe that can't be resumed is; before, the
  overlay ended the start with `Fatal error:` and a trace, and the servers
  file still did. The check runs before a session is chosen, a thinking
  probe is sent or a framework is built, so a supervised host that restarts
  on the failure sends no provider request for it. An empty overlay has its
  own sentence (there is nothing in it to fix: restore it from a copy, or
  remove it to start without the agent's deployments and unloads). A
  `/session new` or `switch` that meets the same file in line mode prints
  the sentence and keeps the prompt, instead of ending the host (#783).
