- An `openai-codex` recipe that names no model, with `MODEL` unset or empty, runs
  on `gpt-6.1-sol`, where it ran on `gpt-5.4`. The Codex backend refused `gpt-5.4`
  on the ChatGPT-plan account it was tried on, so such a recipe loaded and then
  failed every call (#627). The README's Codex example names `gpt-6.1-sol` too,
  and has the `name` a recipe needs to load. A model named in the recipe or in
  `MODEL` is still the one used. Where your account serves `gpt-5.4` and you want
  to stay on it, set `"model": "gpt-5.4"` in the recipe's `agent`.
  - Compression and subagents that name no model of their own follow the new
    default.
  - Membrane 0.10.4 has no price for `gpt-6.1-sol`, so its calls add tokens to
    `/usage` but no dollars. A session with only such calls shows no dollar amount.
    One that already ran on `gpt-5.4` keeps showing the dollars of its earlier
    calls, which are then not the whole session's.
  - With prompt caching on, the standard kv-unified block takes the new model's
    lower cache-read price, so it may choose other context layouts.
