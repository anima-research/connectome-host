- The Web UI keeps the answers to commands, and errors, when the host's chat is
  redrawn within a session (#647). After a command that moved the branch, such
  as `/restore`, `/checkout` or `/branchto`, its own answer and every earlier
  one were gone, and a reconnect took them too. After a branch move the
  command's answer now normally stands below the new branch's rows. A session
  switch still clears the old session's answers, and an earlier answer can go
  when the rows around it are too old to be sent again.
