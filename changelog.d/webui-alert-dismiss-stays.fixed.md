- Web UI: a dismissed alert stays away while the same problem goes on. The
  next health read, within 15 seconds, used to put it back. It returns when
  the problem changes in more than a count, a time or a request id, or when
  it ended and came back. A provider wait returns each time a longer one is
  set, and a compression quarantine once it holds twice the records it was
  dismissed at. A more serious alert of another kind always shows. An
  alert that the host raises anew each time returns with each new one: lost
  messages, for example, or failing context maintenance, about every 15
  minutes. The Health panel lists the dismissed alerts, with a button to show
  each again. A reload of the page forgets the dismissals.
