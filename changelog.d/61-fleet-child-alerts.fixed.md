- A fleet child's ops alerts, such as a compression quarantine, reach the
  parent's TUI whatever the child's `subscription` asks (#61). A recipe that
  narrowed `subscription` so that it didn't match `ops:alert`, as
  `recipes/triumvirate.json` does for its three children, turned them off
  without a word. The host now forces `ops:alert` into every child's
  subscription, as it does `usage:updated`. For such a child, `fleet--peek`
  now lists its alerts too, without their message and data.
