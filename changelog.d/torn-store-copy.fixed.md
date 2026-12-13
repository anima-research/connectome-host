- A session's store directory that holds a `MANIFEST` and none of the files
  a store's past is in (`records.log`, `state.bin`, `branches.bin`) is
  refused at a start, a `/session switch`, the store audit and warmup, as a
  directory with no store is since 0.27.0: it is a copy or a move of a store
  that didn't finish (a copy cut before `records.log` is in place leaves
  exactly that), and Chronicle opened it as a store with no past, so the
  resident began the session with no past and the start said nothing.
  Nothing is written there. A directory with `records.log` beside its
  `MANIFEST` is a store whatever else is missing (Chronicle rebuilds the rest
  from the log), and one without `records.log` but with `state.bin` or
  `branches.bin` Chronicle refuses itself, as before (#738).
