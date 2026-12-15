- An answered or cancelled call's `llm-calls` record now holds the request the
  model was sent, for turns, subagents and compression alike. A record that
  doesn't keep it whole as `rawRequest` lists it as `request`, by the numbers of
  its parts (a message, a tool, a system block), and a file writes each part
  once, so a call adds only what is new to it.
  `bun scripts/llm-calls-requests.ts <file>` prints the records with their
  requests put back together. Base64 media is recorded by its size and SHA-256.
  On the `anthropic` and `bedrock` providers this puts conversation text in a
  log that held it only for some calls, so new files are readable by their
  owner only; mind that before you share one.
