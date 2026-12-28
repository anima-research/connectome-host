- **WebUI:** `request-history` takes a fleet child's name as `scope`, and the
  page is told of each child's state and of the rows it stores. An observer gets
  a child's rows by the same scopes as the parent's, and none without
  `messages`.
