import { lstatSync, readFileSync, realpathSync } from 'node:fs';
import { join } from 'node:path';
import {
  installPaths, JOURNAL_STEPS, pendingGoBack, readCurrent, readJournal, releaseDir, unfinishedTrial,
} from '../update/contract.js';
import { HOST_ROOT } from '../update/host.js';
import { machineOps, readInstallRecord, releaseLock, RELEASE_HOST, takeLock } from '../update/launcher.js';
import { lockData } from './guard.js';
import { SafetyError } from './files.js';

function checkInstall(root: string, data: string, recovering: boolean) {
  const record = readInstallRecord(root);
  if (record.dataDir !== data) throw new SafetyError('wrong installation');
  if (recovering) return;
  const { mark, current, journal } = installPaths(root);
  const version = readCurrent(root);
  if (!version || realpathSync(current) !== realpathSync(releaseDir(root, version)) ||
      realpathSync(join(current, RELEASE_HOST)) !== realpathSync(HOST_ROOT)) throw new SafetyError('wrong installation');
  const lines = readJournal(root);
  if (lstatSync(mark, { throwIfNoEntry: false }) || pendingGoBack(lines) || unfinishedTrial(lines, version) ||
      lines.some(line => !JOURNAL_STEPS.includes(line.step) || !['ok', 'failed', 'refused'].includes(line.outcome))) {
    throw new SafetyError('update pending');
  }
  if (lstatSync(journal, { throwIfNoEntry: false })) {
    const bytes = readFileSync(journal);
    if (bytes.length && bytes.at(-1) !== 10) throw new SafetyError('incomplete update journal');
  }
}

export function offline<T>(root: string | null, data: string, work: () => T, rollback = false): T {
  if (root) takeLock(root, machineOps());
  try {
    if (root) checkInstall(root, data, rollback);
    const unlock = lockData(data, rollback ? 'rollback' : 'offline');
    try {
      return work();
    } finally {
      unlock();
    }
  } finally {
    if (root) releaseLock(root);
  }
}
