- The host knows agent-framework's alert `context-maintenance-held`: an agent's
  context maintenance waits until the provider takes its calls again, and
  nothing has failed. `modules.notices` posts its start and its end to the
  status channels, and `modules.notices.home` shows it by its name.
- `connectome-doctor` no longer lists a `logs/failures.log` record whose kind
  ends in `-clear` as a failure: it says that an alert is over.
