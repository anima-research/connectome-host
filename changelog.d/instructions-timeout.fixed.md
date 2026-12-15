- A turn waits up to 15 s for the shared instructions document, not 2 s: on a
  host whose event loop was held for longer than that, the turn went out
  without it.
