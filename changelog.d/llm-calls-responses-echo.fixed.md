- The generic wrapper's `llm-calls` records leave out `instructions` and `tools`
  from `rawResponse`, which OpenAI's Responses API repeats from the request in
  each reply. The rest of `rawResponse` is kept as it came (#651).
