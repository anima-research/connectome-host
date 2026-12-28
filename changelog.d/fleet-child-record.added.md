- **Fleet:** a headless host answers the panel op `history` with pages of its
  transcript, and tells a client that subscribes to them by name of each row it
  stores (`record:appended`) and of any other change of its record
  (`record:changed`). `*` doesn't cover the two, so an older parent isn't sent
  them. A `text` can carry a `corrId`, which its stored row keeps
  (docs/fleet-protocol.md).
