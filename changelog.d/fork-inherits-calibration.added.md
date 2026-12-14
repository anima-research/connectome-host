- A fork starts from its parent's token-estimate calibration multiplier,
  through context-manager's `inheritCalibration` (context-manager#526), as a
  provisional value its own first provider sample replaces. Before, a fork's
  copy of the parent's context was priced at the base estimate in its new
  store, so a parent at 0.63 handed over a copy its fork measured over
  budget and recompressed before its first turn. A context-manager without
  `inheritCalibration` leaves forks as they were.
