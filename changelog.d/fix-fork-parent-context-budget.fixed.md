- A fork now runs at its parent's context budget, with a recent window no
  smaller than the parent's, and compiles the parent's context at the budget
  the parent's own turns compile at. It took context-manager's 100k default
  for both, so a parent with a larger budget whose unsummarized tail was over
  100k could never fork: the launch was refused with "Renderer dropped N
  middle message(s) that no summary covers". A spawn is unchanged. A fork's
  stored launch records the budget, so a resumed fork keeps it; one launched
  before this keeps the default.
