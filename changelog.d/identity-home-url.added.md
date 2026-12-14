- `modules.identity.homeUrls` (and `IDENTITY_HOME_URL` for the default home)
  name a nearer base URL per identity home, such as `http://127.0.0.1:7360`,
  used once it answers as that home at `/.well-known/mcpl-identity`; requests
  fall back to `https://<home>`, a registration only when the connection was
  refused.
