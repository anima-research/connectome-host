- A sync subagent that was moved to the background is reported to the agent that
  started it if the host crashes or is killed meanwhile ("the host restarted
  while … was still working for you"), as one started in the background is.
  Before, the agent had been promised a message and got nothing.
