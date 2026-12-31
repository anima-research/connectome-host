- **Operators:** the first start after this update deletes old request logs. At
  each start the host now deletes the oldest `llm-calls.*.jsonl` files in its
  data directory until the rest fit in 2 GB. The newest four, and any changed in
  the last three days, always stay. Before, nothing ever deleted them (#640).
  **Migration:** to keep them all, set `LLM_CALLS_KEEP_GB=all` before updating,
  in the host's `.env` or its service's environment. Another number sets another
  limit in GB. **Unchanged:** logs you moved, renamed or compressed, every other
  file, and every subdirectory. A fleet child's logs are deleted only by that
  child's own start, in its own data directory.
