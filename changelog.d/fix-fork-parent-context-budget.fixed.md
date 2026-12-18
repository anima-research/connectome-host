- A fork whose parent runs a context budget over 100k gets room for that
  parent's context up to the subagent launch cap and its own model's window,
  so a resident whose recent window is over 100k can fork. The copy is sized
  as the fork prices it, so it isn't summarized again at launch when the
  parent can fold it to the fork's recent window.
