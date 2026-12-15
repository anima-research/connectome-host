- The bug report's version line answers for the host's own checkout whatever
  git's environment says: `GIT_DIR`, `GIT_WORK_TREE` and `GIT_INDEX_FILE` are
  left out of the three git calls the report makes (the commit, the modified
  flag, and the listing of the checkout's files). Inherited from a hook, or
  from a tool that runs the host inside its own git call, they named another
  repository, so the report carried that repository's commit as
  connectome-host's, or called a clean checkout modified (#804).
