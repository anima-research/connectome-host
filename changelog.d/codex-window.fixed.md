- On provider `openai-codex`, a turn on `gpt-6.1-sol` or `gpt-6-astra` whose
  tool rounds grow its request toward the backend's context window now starts
  a fresh stream from a new compile before the backend refuses it. Before, the
  host gave the framework no window on this provider, and `maxStreamTokens`
  counts only input the provider didn't serve from cache, so a long,
  well-cached turn reached the window and ended on `context_length_exceeded`.
  The window the host passes is 900,000 tokens, a margin under the largest
  prompts measured as accepted there (912,515 in #628); subagents on those
  models get it too. The host still sets no window for other models on
  `openai-codex`, or on other providers besides `anthropic`. The start-up
  line `[fit] Not checked` now says so for the two models; the budget still
  isn't checked against the window on this provider.
