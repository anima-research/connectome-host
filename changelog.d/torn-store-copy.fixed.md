- A session's store directory that is a copy or a move of a store that didn't
  finish is refused at a start, a `/session switch`, the store audit and
  warmup, as a directory with no store is since 0.28.0, and nothing is written
  there. Three shapes are the host's: a `MANIFEST` with none of `records.log`,
  `state.bin` and `branches.bin` beside it, and a blob, a shard directory
  under `blobs/`, `state-indexes.bin`, or no `blobs/` there, which Chronicle
  opened as a store with no past, so the resident began the session with no
  past and the start said nothing; a `records.log` that holds records beside
  a `state.bin` with no `branches.bin`, which Chronicle opens with main alone,
  since it rebuilds `state.bin` from the log but not the branches (one
  checkpoint writes both, so that shape is a `branches.bin` lost); and a
  `records.log` with no `blobs/` at all, which no Chronicle leaves. The
  refusal names the directory and says to copy the store again from its
  source, whole (and, for a store that never branched, that one open with
  context-manager's inspect-store writes a main-only `branches.bin`; for a
  source whose `blobs/` is empty, to make an empty one). `rsync` makes `blobs/` and its shard directories first,
  renames the files into place (`LOCK`, `MANIFEST`, `branches.bin`,
  `records.log`, `state-indexes.bin`, `state.bin`), and fills `blobs/` last,
  so a copy it cut between the `MANIFEST` and `branches.bin` is the first
  shape; other copiers order as they will. A `MANIFEST` with an empty
  `blobs/` and nothing else is what a create Chronicle stopped after its
  `MANIFEST` leaves, and Chronicle completes it on the next open, as before;
  a cut copy of a store that holds no blob looks the same, and is not told
  apart. A store Chronicle refuses itself (no `records.log` beside saved
  heads, a log of 0 bytes beside them, a past file that is a link to nothing)
  is refused in its words, at a switch before the running session is
  stopped; where that open takes a `LOCK` that wasn't there, the words say
  so. A copy cut inside `blobs/`, or a file cut short, is not seen (#738).
