- An `openai-codex` recipe that names no model, with `MODEL` unset, runs on
  `gpt-6.1-sol`, where it ran on `gpt-5.4`. The Codex backend refused `gpt-5.4`
  on the ChatGPT-plan account it was tried on, so such a recipe loaded and then
  failed every call (#627). The README's Codex example names `gpt-6.1-sol` too. A
  recipe that names a model, or a host with `MODEL` set, is unchanged. Where your
  account serves `gpt-5.4` and you want to stay on it, set
  `"model": "gpt-5.4"` in the recipe's `agent`.
  - For an agent that did run on the `gpt-5.4` default, usage totals show no dollar
    estimate until a membrane release prices `gpt-6.1-sol`, and with the standard
    kv-unified block its context may get another layout once, from the new model's
    lower cache-read price.
