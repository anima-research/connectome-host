- **Recipe:** `modules.fleet.childCommands` limits what the parent's agent can
  run in a child with `fleet--command`: only commands that read, such as
  `/status` and `/history`, and the ones listed, as in
  `["/newtopic", "/auth refresh"]`. An empty list allows only those that read.
  Without the key nothing changes: every command but `/bug` runs, `/puppet` and
  `/undo` included. `docs/fleet-protocol.md` §4.1 lists the entries (#826).
