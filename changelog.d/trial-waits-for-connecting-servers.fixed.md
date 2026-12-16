- A start on a new release waits for MCPL servers that are still connecting
  before it commits, so a slow server no longer sends the host back to the
  release before.
