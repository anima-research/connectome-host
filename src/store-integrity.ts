import { existsSync } from 'node:fs';
import { join } from 'node:path';

/**
 * Detects a torn Chronicle store copy where `MANIFEST` is present but
 * `records.log` is missing (issue #738). Returns a diagnostic reason string
 * when torn, or `null` otherwise.
 */
export function tornStoreReason(dir: string): string | null {
  const manifestPath = join(dir, 'MANIFEST');
  const recordsPath = join(dir, 'records.log');
  if (existsSync(manifestPath) && !existsSync(recordsPath)) {
    return `torn store: ${manifestPath} is present, but ${recordsPath} is missing`;
  }
  return null;
}
