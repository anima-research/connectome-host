- **WebUI:** each fleet child has a chat tab beside the parent's. It shows the
  child's stored messages, pages older ones, also after a page reload, streams
  its replies, and has its own message box, draft and scroll position. A mark
  on a tab says that something new came or that a reply is under way. A child
  that is starting, stopped, crashed, out of reach or gone from the fleet says
  so in its tab, which can start it again. A click on a child in the agent tree
  opens its tab, and its `stream` button still opens its events. A host without
  a fleet keeps the page it had.
- **WebUI:** a child that a host of an older release left running shows what it
  says from now on, but no history until it is restarted. Observers need the
  `messages` scope for the tabs.
