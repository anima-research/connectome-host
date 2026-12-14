- `set-token` with a new token drops the quota readings of the token it
  replaces and reads the quota again at once, so an old spent window no
  longer keeps the credential in `quota-spent`.
