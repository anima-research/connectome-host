- An `llm-calls` record of an OpenAI Responses or Codex call no longer keeps
  the copy of the request's `instructions` and `tools` that the API sends back
  in each response. The rest of `rawResponse` is kept as it came.
