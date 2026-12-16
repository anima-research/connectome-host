- The bug report's version line, and the `versions` utility's, answer for the
  host's own checkout: the variables that name a repository's files
  (`GIT_DIR`, `GIT_WORK_TREE`, `GIT_INDEX_FILE`, `GIT_COMMON_DIR`,
  `GIT_OBJECT_DIRECTORY` and the rest of git's location variables) are left
  out of the three git calls the report makes (the commit, the modified flag,
  and the listing of the checkout's files), and `git status` runs with
  `GIT_OPTIONAL_LOCKS=0`, so a start doesn't take `index.lock`. Inherited
  from a hook in a linked worktree, or from a tool that runs the host inside
  its own git call, they named another repository, so the report carried that
  repository's commit as connectome-host's, or called a clean checkout
  modified. Configuration passed in the environment (`GIT_CONFIG_COUNT`,
  `GIT_CONFIG_PARAMETERS`) is kept, since an operator's `safe.directory`
  travels that way (#804).
