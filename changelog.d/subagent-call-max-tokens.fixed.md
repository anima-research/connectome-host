- The `spawn` and `fork` tools refuse a `maxTokens` that isn't a whole
  number from 1 up (`0`, a negative, a fraction), by name and with the value,
  as they refuse an input of the wrong type; before, any finite number went
  to the provider as written and every call of that subagent failed there,
  with the provider's words and not the tool's (#830).
