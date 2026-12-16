- A turn whose read of the shared instructions document is late now gets the
  last copy read, where it went out with none, and `instructions-unavailable`
  is raised for it only once the read has taken 11 s. A session's first read,
  which has no copy to fall back on, gets 11 s in place of 1.5 s.
