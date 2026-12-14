- `modules.identity.homeUrls` (and `IDENTITY_HOME_URL` for the default home)
  name a nearer base URL per identity home, such as `http://127.0.0.1:7360`
  for a home on the same machine. The host first checks that the URL answers
  as that home (`/.well-known/mcpl-identity`), then sends the home's requests
  there. `/token` and `/services` fall back to `https://<home>` after an error
  or a 502/503/504, within their usual deadline; `/enroll`, which uses up an
  invite, falls back only when the near URL refused the connection, and
  otherwise reports an unknown outcome as before. A near URL that can't be
  reached is passed over for 60 s. Signed statements still name the home.
  URLs must be https, or http to a loopback or tailnet host, with no user,
  query or fragment, and each key must be the home or one of `homes`; a bad
  value, from the recipe or the environment, stops the start.
