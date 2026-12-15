- `/healthz` reuses each agent's compression debt and compression quarantine for
  10 s, so frequent monitors no longer make a large resident walk every chunk
  and parse its whole quarantine ledger for each answer.
