- An identity registration stays with the home that holds it. The key file
  (`IDENTITY_KEY_FILE`, or `identity-key.pem` in the data dir) belongs to
  the home its record names, so a recipe whose `modules.identity.home`
  changes no longer pairs the old home's key and record with the new home:
  the new home gets a key of its own and can be registered with, and the
  old registration is used again once the recipe names its home, as `home`
  or in `homes`.
- Only a host whose home is `id.animalabs.ai` knows the `orrery` and
  `eidoverse` services before the home's directory answers. A host with
  another home lists what that home's directory lists, where it used to
  list those two at their animalabs addresses as well.
