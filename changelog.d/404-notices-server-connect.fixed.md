- Status channels that got an MCPL server's `mcpl-down` warning are now told it
  has cleared when a connect or restart, such as `mcpl-admin--mcpl_restart`,
  brings the server back; before, the warning stood (#404). A status
  warning whose delivery is confirmed only after its outage ended and began
  again no longer posts "cleared" during the new outage; recovery from that
  outage posts it.
