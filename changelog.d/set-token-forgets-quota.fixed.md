- "Use another token" (`set-token`) drops the quota meter's readings of the
  token it replaces and reads the quota again at once. Before, a spent
  window the old token had read kept the credential in `quota-spent`, and
  its error backoff kept the meter from reading the new token, until the
  next scheduled read. Setting the same token again keeps its readings.
