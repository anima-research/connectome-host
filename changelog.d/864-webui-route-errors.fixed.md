- An error that a Web UI route doesn't handle itself, such as a failed `/quota`
  read, answers a generic JSON 500 and goes to the host's log. Unless `NODE_ENV`
  was `production`, it answered with Bun's development page, which showed the
  error's text and a piece of the host's source to whoever asked, a read-only
  observer included (#864).
