- Every `llm-calls` record of a turn, a subagent's turn or a compression now
  holds the request the model was sent. A record that doesn't keep it whole as
  `rawRequest` lists it as `request`, by the numbers of its parts (a message, a
  tool, a system block), and a file writes each part once, so a call adds only
  what is new to it. `bun scripts/llm-calls-requests.ts <file>` prints the
  records with their requests put back together. Base64 media is recorded by
  its size and SHA-256.
