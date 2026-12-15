- `llm-calls.<iso>.jsonl` rolls over by size: a record that would take it past
  256 MiB moves it to `llm-calls.<iso>.1.jsonl` first, over the one moved before.
  `/bug` and `connectome-doctor` read on into the moved file. With
  `LLM_CALLS_FULL_PAYLOADS=1` the log never moves and has no limit.
