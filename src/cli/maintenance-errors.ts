import { SafetyError } from '../backup/files.js';
import { GuardRefusal, PENDING_REMEDY } from '../backup/guard.js';
import { LockHeld } from '../update/launcher.js';

const lostPreimage = 'Check the vault mount and preserve evidence. Only for confirmed damage, move the preimage aside without deleting it. For loss or damage, see docs/OFFLINE.md before last-resort restore --abandon INTENT-ID (no repair).';

const remedies: Record<string, string> = {
  'nothing-pending': 'Nothing pending. Check the data path and reconcile the last result and inventories before starting.',
  abandon: 'Keep stopped. Check the exact pending intent ID, control directory and any existing audit record before proceeding.',
  busy: 'Wait for the host, store owner or other maintenance job to finish.',
  pending: PENDING_REMEDY,
  control: 'Inspect the backup control directory and its ownership.',
  unsupported: 'Use Linux with glibc 2.28 or newer and working directory locks.',
  installation: 'Use the matching installed command, release and data directory.',
  'go-back': 'Go back areas remain in .connectome-update (set-aside or staging). Check whether a Go back is still offered before cleanup.',
  update: 'Reconcile the update journal, trial and pending requests before maintenance.',
  layout: 'Check the private layout and recorded paths against the service configuration.',
  'missing-layout': 'Layout recording requested. Start normally, then stop cleanly and retry backup. See docs/OFFLINE.md for unsupported profiles.',
  'stale-layout': 'Start normally with the intended configuration, then stop cleanly before backup.',
  recipe: 'Check the local launch and saved recipes against the recorded configuration.',
  runtime: 'Reconcile the running process, clean exit and leftover runtime files.',
  permissions: 'Check ownership and permissions. No group- or other-writable directories. Data, control and vault directories must be private (0700).',
  filesystem: 'Use local ext4, XFS or top-level Btrfs without bind or nested mounts.',
  identity: 'Directory or layout identity changed. Check the original paths and preview a trusted generation with --adopt-layout.',
  scope: 'Check for changed roots, overlapping paths or credentials in the selected trees.',
  entry: 'Check selected files for links, special files, unsupported metadata or external Git state.',
  destination: 'Choose a new, non-reserved name in an existing private vault outside the selected trees.',
  space: 'Check free space, quotas and inodes for the copy and verification scratch.',
  sessions: 'Reconcile the session index, stores and import sidecars before retrying.',
  verification: 'Check the generation, storage and store health. Confirm no other writers are active.',
  exclusion: 'Check installation and data directory access and ensure the host is stopped.',
  capture: 'Check source readability, vault storage and permissions before retrying with a new name.',
};

function safetyReason(message: string) {
  switch (message) {
    case 'nothing pending': return 'nothing-pending';
    case 'wrong intent': case 'preimage present': return 'abandon';
    case 'wrong installation': return 'installation';
    case 'update pending': case 'incomplete update journal': return 'update';
    case 'go back areas': return 'go-back';
    case 'stale layout': return 'stale-layout';
    case 'missing layout': return 'missing-layout';
    case 'launch recipe changed': case 'saved recipe changed': return 'recipe';
    case 'runtime artifact': case 'reserved entry': case 'reserved socket': return 'runtime';
    case 'shared directory': case 'directory not writable': case 'unsafe directory': case 'unsafe layout': return 'permissions';
    case 'unsupported filesystem': case 'bind mount': case 'nested mount': return 'filesystem';
    case 'different identity': case 'changed device': case 'changed root': return 'identity';
    case 'different binding': case 'unsafe scope': case 'overlapping roots': return 'scope';
    case 'unsupported entry': case 'extended attributes': case 'symbolic link':
    case 'linked Git worktree': case 'external Git state': return 'entry';
    case 'destination exists or reserved': case 'missing vault': case 'unsafe destination': return 'destination';
    case 'insufficient space': return 'space';
    case 'missing store': case 'invalid session index': case 'invalid session': case 'orphan session':
    case 'invalid import field': case 'invalid import source': case 'legacy store': return 'sessions';
    case 'store recovery': case 'close failed': case 'source changed': case 'verification mismatch': return 'verification';
  }
}

export function maintenanceError(error: unknown, phase: string) {
  let reason = phase === 'platform' ? 'unsupported' : phase;
  if (error instanceof GuardRefusal) reason = error.reason;
  else if (error instanceof LockHeld) reason = 'busy';
  else if (error instanceof SafetyError) reason = safetyReason(error.message) ?? reason;
  else if (error instanceof Error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === 'ENOSPC' || code === 'EDQUOT') reason = 'space';
    if (code === 'EACCES' || code === 'EPERM' || code === 'EROFS') reason = 'permissions';
  }
  const remedy = remedies[reason] ?? 'Keep stopped and check storage and ownership before proceeding.';
  if (error instanceof SafetyError && error.message === 'preimage present') {
    return { reason, remedy: 'Keep stopped. Abandon requires an absent preimage path. ' + lostPreimage };
  }
  if (phase === 'rollback' && (reason === 'verification' || reason === 'rollback')) {
    return { reason, remedy: 'Keep stopped. Check the intent, preimage and target inventories and storage. ' + lostPreimage };
  }
  if (phase === 'rollback' && reason !== 'nothing-pending') {
    return { reason, remedy: 'Keep stopped. ' + remedy + ' For damaged evidence see docs/OFFLINE.md.' };
  }
  return { reason, remedy };
}
