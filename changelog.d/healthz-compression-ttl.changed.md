- `/healthz` reuses each agent's compression debt for 10 s; reading it on a
  large resident took 0.3-0.4 s per call.
