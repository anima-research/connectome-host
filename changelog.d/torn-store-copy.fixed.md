- A session's store directory that is a copy or a move of a store that didn't
  finish is refused at a start, a `/session switch`, the store audit and
  warmup, as a directory with no store is since 0.28.0, and nothing is written
  there: a `MANIFEST` with none of `records.log`, `state.bin` and
  `branches.bin` beside it (and a blob, `state-indexes.bin`, or no `blobs/`
  there), which Chronicle opened as a store with no past, so the resident
  began the session with no past and the start said nothing; and a
  `records.log` that holds records with no `branches.bin`, which Chronicle
  opens with main alone, since it rebuilds `state.bin` from the log but not
  the branches. `rsync` sends a directory's files before its subdirectories
  (`LOCK`, `MANIFEST`, `branches.bin`, `records.log`, `state-indexes.bin`,
  `state.bin`, then `blobs/`), so a copy it cut between the `MANIFEST` and
  `branches.bin` is the first shape; other copiers order as they will. The
  refusal names the directory and says to copy the store again from its
  source, whole. A `MANIFEST` with an empty `blobs/` and nothing else is what
  a create Chronicle stopped after its `MANIFEST` leaves, and Chronicle
  completes it on the next open, as before; a store Chronicle refuses itself
  is still refused in its words. A copy cut inside `blobs/` is not seen (#738).
