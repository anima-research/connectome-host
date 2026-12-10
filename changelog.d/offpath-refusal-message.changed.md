- Off-path refusal alert messages no longer end with "— likely
  compression/summarizer": the shared adapter cannot tell which caller made
  the request. This reaches every host, with or without Service Home, wherever
  the alert message shows (TUI, Web UI health, `failures.log`, ops webhook).
