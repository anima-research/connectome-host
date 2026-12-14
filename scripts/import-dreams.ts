#!/usr/bin/env bun
/**
 * Seed an agent's record with dreams from a seeding file (dreams.json).
 *
 *   bun scripts/import-dreams.ts <dreams.json> --data-dir <DATA_DIR>
 *     [--session <id> | --new-session <name>] [--participant Dream] [--dry-run]
 *
 * Each dream `{ id, title, text, sources, pattern, sensitivity, confidence }`
 * becomes a dream row of the session's record with source "seed"
 * (src/dreams/contract.ts); its sensitivity is kept in the row's metadata.
 * Without --session, the data dir's active session; --new-session creates a
 * session (and makes it active) for an agent seeded before its first start,
 * which is the recommended order. Run it on a STOPPED
 * agent: the store is opened for writing. Importing the same file again adds
 * only the dreams the record doesn't hold yet.
 *
 * Exit code: 0 when every dream in the file was imported or already there,
 * 1 on bad arguments or an unreadable file, 2 when some dreams were invalid
 * (the valid ones are imported all the same).
 */
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { JsStore } from '@animalabs/chronicle';
import { ContextManager } from '@animalabs/context-manager';
import { SessionManager } from '../src/session-manager.js';
import { importDreams, type DreamWriter } from '../src/dreams/import.js';

function usage(): never {
  console.error('Usage: bun scripts/import-dreams.ts <dreams.json> --data-dir <DATA_DIR> [--session <id> | --new-session <name>] [--participant <name>] [--dry-run]');
  process.exit(1);
}

function parseArgs(argv: string[]) {
  const args = argv.slice(2);
  if (!args[0] || args[0].startsWith('-')) usage();
  const source = resolve(args[0]);
  let dataDir = '';
  let session: string | undefined;
  let newSession: string | undefined;
  let participant: string | undefined;
  let dryRun = false;
  for (let i = 1; i < args.length; i++) {
    const a = args[i];
    if (a === '--data-dir') dataDir = resolve(args[++i] ?? usage());
    else if (a === '--session') session = args[++i] ?? usage();
    else if (a === '--new-session') newSession = args[++i] ?? usage();
    else if (a === '--participant') participant = args[++i] ?? usage();
    else if (a === '--dry-run') dryRun = true;
    else usage();
  }
  if (!dataDir || (session && newSession)) usage();
  return { source, dataDir, session, newSession, participant, dryRun };
}

async function main() {
  const opts = parseArgs(process.argv);
  let input: unknown;
  try {
    input = JSON.parse(readFileSync(opts.source, 'utf8'));
  } catch (error) {
    console.error(`Can't read ${opts.source}: ${error instanceof Error ? error.message : String(error)}`);
    process.exit(1);
  }
  if (opts.dryRun && opts.newSession !== undefined) {
    // Nothing to compare against: a new session's record is empty.
    const empty: DreamWriter = { addMessage: () => '', queryMessages: () => ({ messages: [] }) };
    const report = importDreams(empty, input, { participant: opts.participant, dryRun: true });
    console.log(JSON.stringify({ session: null, ...report }, null, 2));
    process.exit(report.invalid.length > 0 ? 2 : 0);
  }
  const sessions = new SessionManager(opts.dataDir);
  const sessionId = opts.newSession !== undefined
    ? sessions.createSession(opts.newSession).id
    : opts.session ?? sessions.getActiveSession()?.id;
  if (!sessionId) {
    console.error(`No session to import into: ${opts.dataDir} has no active session; name one with --session, or create one with --new-session.`);
    process.exit(1);
  }
  if (!sessions.load().sessions[sessionId]) {
    console.error(`${opts.dataDir} has no session ${sessionId}.`);
    process.exit(1);
  }
  // A session the host hasn't started yet has no store; the import creates it, as the importers do.
  const storePath = sessions.getStorePath(sessionId);
  const store = JsStore.openOrCreate({ path: storePath });
  let report;
  try {
    const cm = await ContextManager.open({ store });
    try {
      report = importDreams(cm as unknown as DreamWriter, input, { participant: opts.participant, dryRun: opts.dryRun });
    } finally {
      await cm.close?.();
    }
  } finally {
    store.close?.();
  }
  console.log(JSON.stringify({ session: sessionId, ...report }, null, 2));
  process.exit(report.invalid.length > 0 ? 2 : 0);
}

await main();
