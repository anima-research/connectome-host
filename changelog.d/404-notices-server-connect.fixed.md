- Status channels told that an MCPL server is down (`mcpl-down`) are now also
  told when a connect or restart, such as `mcpl-admin--mcpl_restart`, brings it
  back (#404). Only a reconnect the server's own retry loop made cleared the
  notice; after a connect or restart the warning stood.
