- `llm-calls.<iso>.jsonl` rolls over by size while the host runs. A record that
  would take the file past 256 MiB moves it to `llm-calls.<iso>.1.jsonl` first,
  over the one moved before, so one process keeps at most 512 MiB of them.
  Before, only a restart began a new file, and a host that ran for hours could
  fill the disk with one. `/bug`, the call ledger and `connectome-doctor` read
  the moved file too. Files from earlier runs are left as they are, and a host
  started with `LLM_CALLS_FULL_PAYLOADS=1` keeps its log whole, with no limit.
