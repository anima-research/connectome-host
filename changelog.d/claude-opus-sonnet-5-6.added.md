- Claude Opus 5.6 and Claude Sonnet 5.6 (`claude-opus-5-6`, `claude-sonnet-5-6`):
  the operator ledger and `priceCall` price Opus 5.6 at $4 input, $20 output, $5
  and $8 for 5-minute and 1-hour cache writes, and $0.20 for a cache read per
  million tokens, where it was priced as Opus 5 ($5/$25, reads at 0.1x), and
  Sonnet 5.6's cache reads at $0.10, where they took $0.20, under pricing version
  `anthropic-public-2026-12-24-5-6`; kv-unified's standard block prices both
  models' cache reads at 0.05x of input, where it took 0.1x; the start's fit check
  reads their 1,000,000-token window and 128,000 tokens of output without the
  Models API; their thinking is recorded as the 5.5 models' is, so the host sends
  the drop control and passes the window; and on both an 'omitted' thinking
  display is sent as 'updates', so the notes they write between tool calls are
  kept as text. `modules.fetch` and `modules.retrieval` no longer send
  `temperature: 0` to a Claude model that always thinks, since both 5.6 models
  answer one with a 400.
  - An agent already on either model with the standard kv-unified block may get
    another layout once, from the new cache-read price, and so write its prompt
    cache once more.
  - The costs in the TUI, `/usage` and the web UI beside the call ledger come from
    membrane's own price table. Until a membrane release lists these models, they
    show Opus 5's prices for Opus 5.6 and $0.20 cache reads for Sonnet 5.6.
  - Anthropic requires 30-day data retention for Opus 5.6 unless the organization
    is eligible to use it without. Where that isn't met, each request gets a 400.
