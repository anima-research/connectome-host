- Extensions can register a read-only Web UI panel with
  `api.registerPanel({ id, label, snapshot })`. `snapshot` returns data only
  (`key-value`, `table` and `card` sections), drawn by one built-in component
  as plain text; no extension code reaches the browser. Each panel is a tab in
  the main area next to Chat and Context, shown only when a panel is
  registered. The host serves `GET /panels` and
  `GET /panels/<id>`, to the operator only (no observer reads a panel);
  a snapshot that throws or passes its 5 s timeout shows as
  an error in its tab, and its output is capped. One call per panel and
  agent runs at a time, and its `signal` aborts at the timeout. The timeout
  covers awaited work only: `snapshot` runs on the host's event loop, so
  blocking work in it stalls the whole host.
