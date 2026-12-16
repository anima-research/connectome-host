- **Operators:** the first start after this update deletes old request logs. At
  each start the host now deletes the oldest `llm-calls.*.jsonl` files in its
  data directory until the rest fit in 2 GB; the newest four always stay. Set
  `LLM_CALLS_KEEP_GB=all` before updating to keep them all, or to another number
  of GB (#640). Before, nothing ever deleted them.
