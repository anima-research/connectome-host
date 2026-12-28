- **The web UI plays audio clips.** An audio block in a stored message (a
  Discord voice message a listening model heard, for one) now gets a
  `/media/` ref, as an image does, and shows as an `<audio>` player instead
  of a `📎 audio/…` chip. `/media/` serves an inline audio block whose media
  type is `audio/*`; video and documents stay chips.
