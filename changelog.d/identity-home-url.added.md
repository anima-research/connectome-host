- `modules.identity.homeUrls` (and `IDENTITY_HOME_URL` for the default home)
  name a nearer base URL per identity home, such as `http://127.0.0.1:7361`
  for a home on the same machine. `/token`, `/enroll` and `/services` try it
  first and fall back to `https://<home>` on a network error or a 502/503/504.
  Signed statements still name the home. URLs must be https, or http to a
  loopback or tailnet host.
