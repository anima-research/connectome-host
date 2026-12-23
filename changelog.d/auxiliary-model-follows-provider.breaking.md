- **Recipe authors:** an unknown key under `sessionNaming`, such as `model`, is
  now refused by name, where it loaded with a warning that the host does not
  read it. A saved recipe with one is refused at the next start: remove the
  key, and start with the recipe as the argument once. `sessionNaming` with
  `examples` only loads as before.
