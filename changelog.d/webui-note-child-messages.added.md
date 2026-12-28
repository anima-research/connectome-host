- **WebUI:** a checkbox below the message box in a fleet child's tab, off by
  default, tells the parent's agent what people write to that child there, or
  with `@child` in the parent's WebUI chat, where the checkbox shows too once
  the child is named. The agent gets a note in its context with the child's
  name and the message; one over 8,000 characters is cut, and the note says to
  ask the child for the rest with `fleet--send` and to read the answer with
  `fleet--peek`. The note starts no turn: the agent reads it when it next runs.
  The parent's chat shows it as one line that opens on click, and an `@child`
  message as that line alone. The choice is each child's own, acts at once on
  every open page, and is kept over a restart, per session. An observer can't
  switch it.
- **Recipe authors:** `noteDirectMessages: true` on a child in
  `modules.fleet.children` starts that checkbox ticked. What a person has chosen
  goes before it.
