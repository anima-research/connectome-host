- The `frontdesk` strategy no longer cuts an emoji in half when it shortens an
  open question to 200 characters for a compression request, and the TUI no
  longer sends half an emoji when it asks a model for an agent's status line in
  the fleet view. A provider that refuses the half, as #839 reports of
  Anthropic, refused the whole request.
