- A start on a new release waits for MCPL servers that are still connecting
  before it commits, so a server that is only slow doesn't send the host back
  to the release before.
