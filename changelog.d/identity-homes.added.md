- `modules.identity.homes` lists further home nodes beside `home`, and the
  agent can register with each: every home has a key and a registration
  record of its own (`identity-key.<home>.pem` and `.json` beside the first
  home's). An MCPL server's `access` and an `identity--request` service are
  of `home` unless they name another home, as `"<name>@<home>"`. With
  several homes `identity--accept_invite` takes `home`, and
  `identity--status` shows the agent's standing with each. With one home,
  the identity tools' descriptions and what they answer are worded as
  before.
