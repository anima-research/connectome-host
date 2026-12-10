import { join } from 'node:path';

/** The host's quarantine socket (docs/fleet-protocol.md §1.1): in the data directory, beside ipc.sock, whatever `--socket-path` says. */
export function quarantineSocketOf(dataDir: string): string {
  return join(dataDir, 'quarantine.sock');
}
