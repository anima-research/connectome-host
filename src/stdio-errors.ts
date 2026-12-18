let heard = false;

/** Hear the process's own stdout and stderr: a write to either that fails
 *  (a full disk under a redirected stderr, a closed pipe) errors the stream,
 *  and an unheard stream error ends the process. Heard, that write is lost
 *  and the host goes on. Called at the start of main(), before anything
 *  writes, so every mode has it: headless, readline and the TUI once it has
 *  given the terminal back. */
export function hearStdioErrors(): void {
  if (heard) return;
  heard = true;
  process.stdout.on('error', () => {});
  process.stderr.on('error', () => {});
}
