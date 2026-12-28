- **The web UI is usable on a phone.** Below 768 px the fixed-width sidebar
  left the chat a few characters wide. A two-tab bar now shows either the chat
  and context pane or the sidebar ("Panels") at full width. The stream, usage
  and branches panels cover the screen until closed, and a sidebar action that
  answers in the main pane (a dry run, an update) switches to it. The header
  wraps and cuts a long recipe or session name short, the page is as tall as
  the visible viewport, and the composer's text is 16 px so iOS doesn't zoom
  in on focus. From 768 px up the layout is the same, except that the
  sidebar's tabs are narrower below 1280 px: they overflowed the sidebar there
  and made the whole page scroll sideways (#713).
