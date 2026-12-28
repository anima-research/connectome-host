- A message, command or `@child` route sent from the Web UI while the page
  isn't connected, before a restarted host is ready to take it, or during a
  session switch stays in the composer with a note that it wasn't sent
  (#501). It was cleared, shown as sent, and lost at the next welcome. The
  host tells its pages of a switch with a new `host-detached` frame, which an
  older page ignores; the protocol version stays 4. A page that connects
  while the old session is stopping is welcomed once the new one is open.
- A read-only (observer) Web UI page keeps a message typed there, with a note
  that the host takes none from it. It was shown as sent, then refused.
