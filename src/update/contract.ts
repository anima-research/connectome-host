/**
 * The contract between a running host and the launcher of an install that
 * updates itself: every file one side writes and the other reads, where it
 * lives, and its form.
 *
 * An install keeps each release side by side under one root, which the entry
 * point passes to the host as CONNECTOME_INSTALL_ROOT. A host started without
 * it, such as a checkout or an install that setup hasn't wrapped, writes none
 * of these files and behaves as it always has. A fleet child is such a host:
 * it runs its parent's entry, but the fleet starts it without the variable,
 * whatever its own environment or its entry's `env` holds, so it finds no
 * install.
 *
 * The rule for changing it: a field never changes meaning in place. A new
 * meaning is a new field, and the old one keeps being written, so the release
 * before can still read everything a newer host writes, and its fallback
 * never strands. Added fields keep `v: 1`, and readers ignore fields they
 * don't know. A reader that meets any other `v` refuses, naming the file.
 *
 * Who writes what:
 * - the host: the mark (Restart, and its Go back), the fleet's children
 *   file, and the commit, which moves `current`. It appends the journal's
 *   `commit` line after it moves `current`, never before, so a `commit` line
 *   always means `current` moved; and, on trial, the trial log, readable by
 *   this user alone, if it exits before its commit (trial-log.ts);
 * - the launcher: every other journal line, the lock, the copy and its label,
 *   and what a restore sets aside; and, run from a shell with `--go-back`, a
 *   Go back's mark (writeMark);
 * - setup: the install record;
 * - whichever half first reads a spent mark: removing it (readMark).
 *
 * The journal has one writer at a time: the launcher appends before it starts
 * a release and after one ends, and the host while it runs. A mark is written
 * only after a commit, by the committed host or by the launcher of the
 * release `current` names.
 */
import { randomUUID } from 'node:crypto';
import {
  closeSync, fchmodSync, fsyncSync, lstatSync, openSync, readFileSync, readlinkSync, realpathSync, renameSync, rmSync,
  statSync, symlinkSync, truncateSync, unlinkSync, writeSync,
} from 'node:fs';
import { basename, dirname, isAbsolute, join, resolve } from 'node:path';

/** The environment variable through which the entry point names the install's root. */
export const INSTALL_ROOT_ENV = 'CONNECTOME_INSTALL_ROOT';

/** The entry point setup writes in the install root: the service runs it as
 *  it ran the host, and it hands over to the launcher of the release
 *  `current` names. It stays as setup wrote it. Run from a shell with
 *  `--go-back`, the launcher asks the next start for a Go back instead
 *  (launcher.ts). */
export const ENTRY_POINT = 'start.js';

/** The host's exit status when it stops so that its next start switches
 *  release or goes back: 75, EX_TEMPFAIL, "try again". It needs a supervisor
 *  that restarts a host exiting non-zero, as the units the deployment docs
 *  show do (systemd's Restart=on-failure, launchd's KeepAlive). */
export const RESTART_EXIT_CODE = 75;

export const SUPERVISED_ENV = 'CONNECTOME_SUPERVISED';

/** The install's root, or null when the host wasn't started through the
 *  entry point, in which case it writes none of this contract's files. */
export function installRootFromEnv(env: Record<string, string | undefined> = process.env): string | null {
  const root = env[INSTALL_ROOT_ENV];
  return root ? resolve(root) : null;
}

export interface InstallPaths {
  root: string;
  /** One exact npm install per release, at `releases/<version>/`. */
  releases: string;
  /** A link to `releases/<version>`: the release that last committed on this install's data. */
  current: string;
  /** Setup's record of the data directory this install serves (InstallRecord). */
  install: string;
  /** The release to switch to, and why (Mark). */
  mark: string;
  /** One JournalLine per step, appended. */
  journal: string;
  /** The launcher's lock (LockRecord). */
  lock: string;
  /** The switch's copy: each item it holds, under the name copyItemName gives
   *  it, and its label (CopyLabel, at copyLabelPath). Taken as `copy.tmp` and
   *  renamed once whole, with the copy before it moved to `copy.prev` first
   *  and removed after, so a cut never leaves neither. */
  copy: string;
  copyTmp: string;
  copyPrev: string;
  /** What a restore set aside of a file item, one directory per mark
   *  (setAsideDir), kept, with a Go back's list of its places. A directory
   *  item's goes inside it (itemSetAsideDir). */
  setAside: string;
  /** The last lines a release on trial wrote, if it exited before its commit
   *  (TrialLog, trial-log.ts). */
  trialLog: string;
}

export function installPaths(root: string): InstallPaths {
  return {
    root,
    releases: join(root, 'releases'),
    current: join(root, 'current'),
    install: join(root, 'install.json'),
    mark: join(root, 'mark.json'),
    journal: join(root, 'journal.jsonl'),
    lock: join(root, 'lock.json'),
    copy: join(root, 'copy'),
    copyTmp: join(root, 'copy.tmp'),
    copyPrev: join(root, 'copy.prev'),
    setAside: join(root, 'set-aside'),
    trialLog: join(root, 'trial-log.json'),
  };
}

export function releaseDir(root: string, version: string): string {
  return join(root, 'releases', segment(version, 'release'));
}

/** A copy's label, in the copy itself: `copy.tmp/copy.json` while it's taken,
 *  then `copy/copy.json`. */
export function copyLabelPath(copyDir: string): string {
  return join(copyDir, 'copy.json');
}

/** The longest name a directory entry takes on Linux's and macOS's filesystems, in bytes. */
const NAME_MAX = 255;

/** The name a copy gives the item at `position` in its label, whose path is
 *  `path`: the position, a `-`, and the path's last part, cut at the end of a
 *  character to fit one directory entry. The position keeps any two names
 *  apart on every filesystem, one that ignores case or Unicode form included,
 *  and keeps every name from being the label's own; the last part lets an
 *  operator recognize the item. */
export function copyItemName(position: number, path: string): string {
  let name = `${position}-`;
  let room = NAME_MAX - Buffer.byteLength(name);
  for (const char of basename(path)) {
    room -= Buffer.byteLength(char);
    if (room < 0) break;
    name += char;
  }
  return name;
}

/** Where a restore keeps what a file item held before it, named by the mark
 *  it acts on: the file's content under `kept/`, or under `absent/` an empty
 *  note that it wasn't there, each under the item's name in the copy
 *  (copyItemName), so no two share an entry. A Go back's own fallback keeps
 *  what the older release's trial left the same way under `put-back/`. A Go
 *  back that keeps the newer data keeps a copy of each file here too, before
 *  the older release's trial, so that trial's fallback can put it back. Each
 *  file's content is copied there. A directory item's content is set aside
 *  inside it instead (itemSetAsideDir). A Go back keeps its list of places
 *  here too (goBackListPath). */
export function setAsideDir(root: string, markId: string): string {
  return join(root, 'set-aside', segment(markId, 'mark id'));
}

/** Where a restore sets aside a directory item's newer content: inside the
 *  item, under the launcher's `.connectome-update/`. A Go back that keeps
 *  the newer data sets a copy of it aside here too, before the older
 *  release's trial, so that trial's fallback can put it back. The
 *  launcher's copy of an item leaves that directory out. */
export function itemSetAsideDir(item: string, markId: string): string {
  return join(item, ITEM_UPDATE_DIR, 'set-aside', segment(markId, 'mark id'));
}

/** The directory inside a directory item where an update keeps what it works
 *  with (itemSetAsideDir). No copy of an item holds it, and nothing that puts
 *  an item's contents in place of others moves it. */
export const ITEM_UPDATE_DIR = '.connectome-update';

/** The fleet's children file, in the parent's data directory: each child of
 *  the host's fleet, in any of its sessions, with its process, boot and
 *  data directory, which the launcher checks before a switch. The launcher
 *  reads it before anything is copied or restored. */
export function childrenFilePath(dataDir: string): string {
  return join(dataDir, 'fleet-children.json');
}

/** install.json, written by setup. */
export interface InstallRecord {
  v: 1;
  /** The data directory this install serves; the entry point refuses another. */
  dataDir: string;
  /** State kept outside the data directory, which each update copies with it. */
  extraState: string[];
}

/** How the block setup prints each run with the state kept outside the data directory opens, which the remedy
 *  below names. */
export const EXTRA_STATE_LINE = 'State kept outside the data directory';

/** How that block's last line, the command that lists a place, opens. */
export const LIST_A_PLACE = 'To list another place';

/** The lines of a finished setup's output that say which state outside the data directory each update copies: its
 *  opening line, one indented line per place, and the line with the command that lists another. */
export function keptOutsideLines(output: string): string[] {
  const lines = output.split('\n');
  const at = lines.findIndex((line) => line.startsWith(EXTRA_STATE_LINE));
  if (at < 0) return [];
  let end = at + 1;
  while (end < lines.length && lines[end].startsWith('  ')) end++;
  if (end < lines.length && lines[end].startsWith(LIST_A_PLACE)) end++;
  return lines.slice(at, end);
}

export function copyShows(those: string): string {
  return 'shows under "items" and "absent" what the last update copied or found missing: the data directory, its fleet ' +
    'children\'s data directories and the files every update copies (mcpl-servers.json and the agent overlay, ' +
    'mcpl-servers.agent.json or the file MCPL_AGENT_OVERLAY_FILE names, each resolved from the service\'s working ' +
    `directory), ${those}, and among the rest, those places as that update found them: each through any link to where ` +
    'it led, and one inside another shown only as the outer one.';
}

export function missingDataDir(recordPath: string, dataDir: string, stops: string, then: string): string | null {
  if (statSync(dataDir, { throwIfNoEntry: false })?.isDirectory() === true) return null;
  return `${recordPath} names ${dataDir} as its data directory, and no directory is there, as after the install is ` +
    `moved. A host started now would begin with an empty one, so ${stops}. Put that directory back, or write its ` +
    `present absolute path into ${recordPath} as dataDir, or make an empty directory there to start the resident ` +
    `with no memory. Then ${then}.`;
}

/** How to put an install record right, which setup's refusals of a lost record, or of one that isn't JSON, has no
 *  version or names no data directory, end with. It holds only words true wherever it's printed. */
export const WRITE_RECORD_AGAIN = 'To put it right, write the record again as\n' +
  '  {"v": 1, "dataDir": "<data directory>", "extraState": [<places>]}\n' +
  'where <data directory> is the absolute path of the data directory its host was started with: the DATA_DIR its ' +
  'service gives it, or else the one Bun reads from the .env files in the service\'s working directory, or else ' +
  './data, resolved from that working directory. If it isn\'t the one its service starts the host with, the ' +
  'host\'s next start through start.js refuses, naming both.\n' +
  'And <places> are the places of state kept outside the data directory that each update copies, such as an MCPL ' +
  'server\'s state, each a JSON string, or none. Only setup writes that list, and each setup run that finished ' +
  `printed it, after "${EXTRA_STATE_LINE}". If the install has updated, copy/copy.json beside the record ` +
  `${copyShows('which stay out of the list')} An update copies only the places the ` +
  'record lists, beside those, so a place that isn\'t one of them or inside one isn\'t in an update\'s copy, and a Go ' +
  'back from that update doesn\'t put it back.\n' +
  'Then run setup again as before, with no --extra-state, so it keeps the list as written, since a run given any ' +
  'records only those: it writes the record, start.js and connectome again, or says what else stops it first, such ' +
  'as a current that names no release. Its service can keep running ' +
  'meanwhile, since a running host doesn\'t read the record, but don\'t restart or update it until setup has run ' +
  'again: its next start runs start.js, whose launcher reads the record.';

/** mark.json, written by the host's Restart, or by the launcher's Go back
 *  from a shell (writeMark). */
export interface Mark {
  v: 1;
  /** Names this request, so the journal lines that act on it can say so
   *  (JournalLine.mark): a random UUID, new for each request. */
  id: string;
  /** The release to switch to. */
  to: string;
  why: 'update' | 'go-back';
  at: string;
  /** A Go back that keeps the newer data instead of restoring the copy. */
  keepData?: boolean;
  /** The ids of the MCPL servers the host had connected when it wrote this
   *  mark. A release that reads this field holds its commit only for these
   *  (commitRelease); one from before the field ignores it. The launcher's
   *  Go back from a shell has no host to ask and writes none, and a release
   *  before this field wrote none; then every server the release on trial is
   *  configured with holds its commit, closed tabs aside. */
  connected?: string[];
  /** The agent whose update tool armed this request, by name; none for a
   *  person's, or for the launcher's Go back from a shell. A launcher copies
   *  it onto each journal line it writes for the request (JournalLine.by). */
  by?: string;
}

export function askedBy(by: unknown): { by?: string } {
  return typeof by === 'string' && by !== '' ? { by } : {};
}

export function connectedWhenMarked(mark: Mark): string[] | null {
  const { connected } = mark;
  return Array.isArray(connected) && connected.every((id) => typeof id === 'string') ? connected : null;
}

export const JOURNAL_STEPS = [
  'lock', 'children-check', 'copy', 'trial-start', 'commit', 'fallback', 'go-back',
] as const;
export type JournalStep = typeof JOURNAL_STEPS[number];

/** One line of journal.jsonl, written by the launcher, except `commit`,
 *  which the host writes. The journal carries each request from the
 *  first change to its data on, so the line that lets the data change goes in
 *  before it does: a switch's `trial-start` before its trial starts, and a Go
 *  back's `go-back` once the Go back has prepared and synced everything it
 *  can without changing the data, such as a restore's staged items or the
 *  newer data's copy set aside, and before it changes any. A directory the
 *  Go back restores that isn't there yet has nowhere to stage its content
 *  but inside itself, so it's made, and its content staged, after the line.
 *  An ok `go-back` says the data may change from that line on: a start that
 *  finds it with no ok `trial-start`, `commit` or `fallback` after it resumes
 *  that Go back from the line, whatever the mark file holds.
 *  A `go-back` that isn't ok, refused or failed, says the data wasn't
 *  touched. */
export interface JournalLine {
  v: 1;
  at: string;
  step: JournalStep;
  from: string;
  to: string;
  outcome: 'ok' | 'refused' | 'failed';
  /** Why, for `refused` and `failed`. */
  reason?: string;
  /** The id of the mark a launcher's line acts on: every step of the switch
   *  it asks for, its fallback included, and a Go back's. */
  mark?: string;
  /** On every ok `go-back` line: whether the Go back keeps the newer data
   *  rather than restoring the copy, as its mark's `keepData` asked. A start
   *  that resumes the Go back reads it here, since it goes on whatever the
   *  mark file holds. */
  keptData?: boolean;
  /** The agent that asked for the request this line acts on, as its mark
   *  names it (Mark.by), on each line a launcher writes from that mark. */
  by?: string;
}

/** lock.json, written by the launcher. Its holder is gone when its pid isn't
 *  running, or when the machine has booted since (bootId). */
export interface LockRecord {
  v: 1;
  pid: number;
  bootId: string | null;
  at: string;
}

/** The start of the reason a switch quiesces under. A quiesce's reason
 *  outlives the process, so a start can tell the switch's own quiesce, which
 *  it ends, from an operator's, which it leaves. Both releases of a switch
 *  read it, so it never changes. A release that writes a switch's mark (its
 *  Restart) ends this quiesce at its own start, and a switch goes only to
 *  such a release: an Update's switch only to a release newer than the one
 *  running, cut from the same line, and a Go back only to the release whose
 *  Restart took the copy it goes back from. That is the rule a switch keeps,
 *  so that none starts a release that leaves the quiesce in place. */
export const SWITCH_QUIESCE_PREFIX = 'connectome-host update: ';

/** The reason a switch to `to` quiesces under. */
export function switchQuiesceReason(to: string): string {
  return `${SWITCH_QUIESCE_PREFIX}stopping to switch to ${to}`;
}

/** Whether a quiesce's reason is a switch's. */
export function isSwitchQuiesce(reason: string | undefined): boolean {
  return typeof reason === 'string' && reason.startsWith(SWITCH_QUIESCE_PREFIX);
}

/** copy.json, the copy's label, written by the launcher as the last file of a
 *  copy it takes, once every item is copied and synced. A copy is never
 *  removed in place: the next one takes its name only once whole, and the
 *  one it replaces is moved to copy.prev first and removed there, so `copy`
 *  is always a whole copy, or not there. */
export interface CopyLabel {
  v: 1;
  /** The release whose data the copy holds. */
  from: string;
  at: string;
  /** Each item the copy holds, one at least: where it lives, as an absolute
   *  path, and its name in the copy, which copyItemName gives from its
   *  position in this list and that path. A reader checks that the name is
   *  one path segment starting with that position and a `-`, and nothing
   *  after that, so a later release can change what follows the `-`. */
  items: Array<{ path: string; name: string }>;
  /** The places the switch would have copied that weren't there, such as a
   *  fleet child's data directory before the child first ran, each with the
   *  name copyItemName gives it from its position after the items. A restore
   *  of the copy keeps aside, and takes away, whatever has appeared at one
   *  since, so the release it restores doesn't meet what the trial made. */
  absent?: Array<{ path: string; name: string }>;
  /** The id of the mark whose switch took the copy, which the launcher
   *  writes on every label it writes. A switch's fallback restores the copy
   *  only when this is the mark its `trial-start` names, so a copy an earlier
   *  switch to the same release left can't stand in for this one's; a label
   *  without it is no switch's copy a fallback can use. */
  mark?: string;
}

/** What a place an update copies or restores holds: a directory, a file, or
 *  nothing. */
export const PLACE_KINDS = ['dir', 'file', 'none'] as const;
export type PlaceKind = typeof PLACE_KINDS[number];

/** A Go back's list of its places, at goBackListPath, written before
 *  anything else of the Go back: one place at least, since a Go back always
 *  lists the data directory, each with its absolute path, its name in what
 *  the Go back keeps (copyItemName, numbered by its position in the list),
 *  what it held when the Go back began, which the Go back's fallback puts
 *  back, and what the Go back puts there. */
export interface GoBackList {
  v: 1;
  places: Array<{ path: string; name: string; before: PlaceKind; target: PlaceKind }>;
}

/** Where the Go back under `markId` lists its places (GoBackList). */
export function goBackListPath(root: string, markId: string): string {
  return join(setAsideDir(root, markId), 'places.json');
}

/** The places of the Go back under `markId`. A list that's missing, or whose
 *  contents this release can't read, is a ContractError; a filesystem error
 *  reading it is passed on as it is. */
export function readGoBackList(root: string, markId: string): GoBackList['places'] {
  const path = goBackListPath(root, markId);
  const list = readRecord<GoBackList>(path, "Go back's list of places");
  const kinds: readonly unknown[] = PLACE_KINDS;
  const readable = list !== null && Array.isArray(list.places) && list.places.length > 0 &&
    list.places.every((place, at) =>
      typeof place?.path === 'string' && isAbsolute(place.path) && pathSegment(place.name) &&
      place.name.startsWith(`${at}-`) && kinds.includes(place.before) && kinds.includes(place.target));
  if (!readable) {
    throw new ContractError(
      `The Go back under mark ${markId} has no list of its places at ${path} that this release can read, so what it ` +
      'changed can\'t be found.',
    );
  }
  return list.places;
}

/** fleet-children.json, written by the fleet. Each write lists the fleet's
 *  own children as its record has them, and keeps what's already there that
 *  it doesn't replace, such as another session's child. A `pid` is null
 *  once nothing of the child can be running: the fleet found the process
 *  group it led, whose id is its pid, empty after the child ended, whether
 *  or not it signalled that group, or the record is from an earlier boot.
 *  Until then the child keeps its pid, and the launcher reads it as running
 *  while a process holds that pid or the group has a member, its boot this
 *  one's or unknown. A store audit's entry is written and read the same
 *  way. */
export interface ChildrenFile {
  v: 1;
  children: Array<{ name: string; pid: number | null; bootId: string | null; dataDir: string }>;
}

/** A path's real form as the places of a trial are written (trialPlaces): its
 *  real path when it's there, and otherwise its nearest existing ancestor's
 *  real path with the rest of it as written, so a path that isn't there yet,
 *  under a directory reached through a link, compares with the places. */
export function realOrResolved(path: string): string {
  const rest: string[] = [];
  for (let at = resolve(path); ; at = dirname(at)) {
    try {
      return join(realpathSync(at), ...rest);
    } catch (error) {
      // A path that isn't there, or that runs through a file, resolves by
      // its nearest ancestor that is; any other error is the path's own.
      const code = (error as NodeJS.ErrnoException).code;
      if (code !== 'ENOENT' && code !== 'ENOTDIR') throw error;
      if (dirname(at) === at) return resolve(path);
      rest.unshift(basename(at));
    }
  }
}

/** Whether a children file's entry has a child's shape (ChildrenFile). The
 *  fleet's write reads only those as children, and keeps anything else as it
 *  is; a reader of the file can take the same test. */
export function isChildEntry(entry: unknown): entry is ChildrenFile['children'][number] {
  if (typeof entry !== 'object' || entry === null) return false;
  const e = entry as Record<string, unknown>;
  return typeof e.name === 'string' && typeof e.dataDir === 'string' &&
    (e.pid === null || typeof e.pid === 'number') && (e.bootId === null || typeof e.bootId === 'string');
}

export class ContractError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ContractError';
  }
}

function pathSegment(value: unknown): value is string {
  return typeof value === 'string' && value !== '' && value !== '.' && value !== '..' &&
    !value.includes('/') && !value.includes('\0') && Buffer.byteLength(value) <= NAME_MAX;
}

function segment(value: string, what: string): string {
  if (!pathSegment(value)) {
    throw new ContractError(`The ${what} ${JSON.stringify(value)} isn't one path segment, so it can't name a directory.`);
  }
  return value;
}

/** Sync a directory, so the renames and links made in it are on disk. */
export function syncDir(dir: string): void {
  const fd = openSync(dir, 'r');
  try { fsyncSync(fd); } finally { closeSync(fd); }
}

/** A write can come back short, as when the disk fills or the file reaches
 *  its size limit. */
function writeAll(fd: number, text: string): void {
  const bytes = Buffer.from(text, 'utf-8');
  for (let done = 0; done < bytes.length;) done += writeSync(fd, bytes, done, bytes.length - done);
}

export interface AtomicWriteOptions {
  /** Without `mode`, an existing file keeps the mode it has (a new one gets the umask's). */
  keepMode?: boolean;
  /** A symbolic link at `path` is followed, and its target written; a link to a file not made yet makes that file, as an open through the link would. */
  followLink?: boolean;
  /** JSON.stringify's replacer, for writeJsonAtomic. */
  replacer?: (key: string, value: unknown) => unknown;
}

/** Write `value` as JSON at `path`, as writeTextAtomic writes. */
export function writeJsonAtomic(path: string, value: unknown, mode?: number, opts: AtomicWriteOptions = {}): void {
  writeTextAtomic(path, `${JSON.stringify(value, opts.replacer, 2)}\n`, mode, opts);
}

/** Write `text` at `path` so that a reader sees the old file or the new one,
 *  never part of either: a temporary file, synced, renamed over it, and its
 *  directory synced. Each file has one writer at a time, so the temporary
 *  file's name is fixed. One a crash left is taken away and made anew, not
 *  written over, since a reader holding it open would see the new text through
 *  it whatever mode it then had; a directory there fails the write, as it did.
 *  A write that fails at any step up to its rename, the rename included, tries
 *  to take the temporary file away. Given `mode`, the file gets that mode. */
/** What opening `path` would open, for a path whose last component is a link to a file not there: each
 *  link's text is walked component by component, as the kernel walks it, so a `..` after a component
 *  goes through that component (a link followed, a missing one ENOENT) instead of being dropped as text
 *  — which mapped a link such as `missing/../self.json` onto itself and the save never returned, or made
 *  `sub/../f.json` beside the link's directory where `sub` is a link elsewhere — and the hops are
 *  bounded as the kernel bounds them (#741 R5-1). Bun's realpathSync folds `..` in its argument as
 *  text (on 1.4.3 `.native` too), so the walk is done here. */
function openTarget(path: string): string {
  for (let hops = 0; ; hops++) {
    if (!lstatSync(path, { throwIfNoEntry: false })?.isSymbolicLink()) return path;
    if (hops === 40) throw Object.assign(new Error(`ELOOP: too many symbolic links, ${path}`), { code: 'ELOOP' });
    const target = readlinkSync(path);
    let at = isAbsolute(target) ? '/' : realpathSync(dirname(path));
    const parts = target.split('/').filter((part) => part !== '' && part !== '.');
    for (let i = 0; i < parts.length; i++) {
      if (parts[i] === '..') { at = dirname(at); continue; }
      const next = join(at, parts[i]!);
      // The last component is what is opened: a link there is followed by the outer loop, a file or
      // nothing there is the answer. Every earlier one has to exist, and is read through its links.
      at = i === parts.length - 1 ? next : realpathSync(next);
    }
    path = at;
  }
}

export function writeTextAtomic(path: string, text: string, mode?: number, opts: AtomicWriteOptions = {}): void {
  if (opts.followLink && lstatSync(path, { throwIfNoEntry: false })?.isSymbolicLink()) {
    // The link's target is written, as an in-place write through the link would write it. A link to a
    // file not made yet names the file to make, as opening it would: a relative link is read from the
    // link's real directory, and further links are followed; the last target's directory has to exist.
    // Bun's realpathSync reads a link such as `missing/../self.json` as a loop (it folds the `..` as
    // text); the walk below answers as the kernel does, ENOENT there and ELOOP for a real loop.
    try {
      path = realpathSync(path);
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code !== 'ENOENT' && code !== 'ELOOP') throw error;
      path = openTarget(path);
    }
  }
  if (mode === undefined && opts.keepMode) {
    const had = statSync(path, { throwIfNoEntry: false });
    if (had?.isFile()) mode = had.mode & 0o777;
  }
  const tmp = `${path}.tmp`;
  try {
    const left = lstatSync(tmp, { throwIfNoEntry: false });
    if (left && !left.isDirectory()) rmSync(tmp, { force: true });
    const fd = openSync(tmp, left?.isDirectory() ? 'w' : 'wx', mode);
    try {
      if (mode !== undefined) fchmodSync(fd, mode);
      writeAll(fd, text);
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
    renameSync(tmp, path);
  } catch (error) {
    try {
      rmSync(tmp, { force: true });
    } catch {
      throw error;
    }
    throw error;
  }
  syncDir(dirname(path));
}

/** Read one of this contract's files: null when it doesn't exist, the record
 *  when its `v` is 1, and a ContractError naming the file when what it holds
 *  isn't a record this release reads. Any other failure to read it is the
 *  filesystem's own error. */
export function readRecord<T extends { v: 1 }>(path: string, what: string): T | null {
  let text: string;
  try {
    text = readFileSync(path, 'utf-8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw error;
  }
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    throw new ContractError(`The ${what} at ${path} isn't JSON, so this release can't read it.`);
  }
  return checkVersion<T>(value, `The ${what} at ${path}`);
}

function checkVersion<T>(value: unknown, named: string): T {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new ContractError(`${named} isn't an object, so this release can't read it.`);
  }
  const v = (value as { v?: unknown }).v;
  if (v !== 1) {
    throw new ContractError(`${named} has version ${JSON.stringify(v)}, and this release reads only version 1.`);
  }
  return value as T;
}

/** Append one line to the journal and sync it, and the root, so a later start
 *  can trust it whichever append created the journal. A last line without its
 *  newline was cut off as it was written, and readJournal takes it as not
 *  recorded. It's cut away first. */
export function appendJournal(root: string, line: Omit<JournalLine, 'v'>): void {
  const path = installPaths(root).journal;
  cutTornTail(path);
  const fd = openSync(path, 'a');
  try {
    writeAll(fd, `${JSON.stringify({ v: 1, ...line })}\n`);
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
  syncDir(root);
}

function cutTornTail(path: string): void {
  let bytes: Buffer;
  try {
    bytes = readFileSync(path);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return;
    throw error;
  }
  if (bytes.length > 0 && bytes[bytes.length - 1] !== 0x0a) truncateSync(path, bytes.lastIndexOf(0x0a) + 1);
}

/** The journal's lines, oldest first, and none when there's no journal. A
 *  journal that is there but can't be read is the filesystem's own error, so a
 *  start never takes it for an empty history. A last line without its newline
 *  was cut off as it was written, so its step is taken as not recorded. Any
 *  other line that can't be read is a ContractError naming it. */
export function readJournal(root: string): JournalLine[] {
  const path = installPaths(root).journal;
  let text: string;
  try {
    text = readFileSync(path, 'utf-8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return [];
    throw error;
  }
  const complete = text.endsWith('\n') ? text : text.slice(0, text.lastIndexOf('\n') + 1);
  const lines: JournalLine[] = [];
  complete.split('\n').forEach((raw, i) => {
    if (!raw) return;
    let value: unknown;
    try {
      value = JSON.parse(raw);
    } catch {
      throw new ContractError(`Line ${i + 1} of the journal at ${path} isn't JSON, so this release can't read it.`);
    }
    lines.push(checkVersion<JournalLine>(value, `Line ${i + 1} of the journal at ${path}`));
  });
  return lines;
}

/** The release `current` names, or null when there's no link yet. */
export function readCurrent(root: string): string | null {
  try {
    return basename(readlinkSync(installPaths(root).current));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw error;
  }
}

/** Point `current` at a release in one step: a new link renamed over the old.
 *  At a switch, this is the commit. */
export function moveCurrent(root: string, version: string): void {
  const { current } = installPaths(root);
  const target = join('releases', segment(version, 'release'));
  // A link can't be made over one a crash left, so that one is removed first.
  const tmp = `${current}.tmp`;
  try {
    unlinkSync(tmp);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
  }
  symlinkSync(target, tmp);
  renameSync(tmp, current);
  syncDir(root);
}

/** The trial a start must fall back from: the journal's last successful
 *  `trial-start` with no successful `commit`, `fallback` or `go-back` after
 *  it, while `current` doesn't name the release it tried. A `current` that
 *  does name it means the trial committed, whatever the journal managed to
 *  record, and a Go back comes only after a commit. A fallback that failed
 *  leaves the trial unfinished, for the next start. */
export function unfinishedTrial(lines: JournalLine[], current: string | null): JournalLine | null {
  let trial: JournalLine | null = null;
  for (const line of lines) {
    if (line.outcome !== 'ok') continue;
    if (line.step === 'trial-start') trial = line;
    else if (line.step === 'commit' || line.step === 'fallback' || line.step === 'go-back') trial = null;
  }
  return trial && current !== trial.to ? trial : null;
}

/** The places the fallback of the trial under way would undo, or null when
 *  no trial is under way: for a switch's trial, the copy's items and the
 *  places that weren't there (CopyLabel), which the fallback restores and
 *  takes away; for a Go back's, every place in its list (GoBackList), which
 *  the fallback puts back. Each is the absolute path its record holds, which
 *  the launcher resolved through the filesystem (a place that's there by its
 *  real path, one that isn't by its nearest existing parent's), so a caller
 *  compares its own path's real form. A host on trial changes in place only
 *  what's under one of these, since only that goes back if the trial ends
 *  before its commit. A record that's missing,
 *  whose contents this release can't read, or that isn't this trial's (a
 *  label the fallback would refuse) is a ContractError, since nothing then
 *  says what the fallback undoes; a filesystem error reading one is passed
 *  on as it is. */
export function trialPlaces(root: string): string[] | null {
  const lines = readJournal(root);
  const current = readCurrent(root);
  const trial = unfinishedTrial(lines, current);
  if (trial === null) return null;
  const markId = trial.mark;
  if (typeof markId !== 'string') {
    throw new ContractError(`The journal's trial-start line for ${trial.to} names no mark, so what its fallback would undo can't be told.`);
  }
  if (lines.some((line) => line.step === 'go-back' && line.outcome === 'ok' && line.mark === markId)) {
    return readGoBackList(root, markId).map((place) => place.path);
  }
  const label = lastCopy(root);
  if (label === null || label.from !== current || label.mark !== markId) {
    throw new ContractError(
      `The copy at ${installPaths(root).copy} isn't the one the switch to ${trial.to} under mark ${markId} took from ` +
      `${current ?? 'no release'}, the release current names` +
      `${label ? ` (it holds ${label.from}'s data for mark ${label.mark ?? 'none'})` : ''}, so what its fallback would ` +
      'undo can\'t be told.',
    );
  }
  return [...label.items, ...(label.absent ?? [])].map((item) => item.path);
}

/** The Go back a start must carry on: the journal's last successful
 *  `go-back` with no successful `trial-start`, `commit` or `fallback` after
 *  it. From that line on the Go back may have changed the data, so a start
 *  goes on with it from the line, whatever the mark file holds (JournalLine).
 *  Only successful lines count: after a `trial-start` refused, or a
 *  `fallback` that failed, the data may not be back as it was, so the Go
 *  back stays pending and the next start goes on from its line. */
export function pendingGoBack(lines: JournalLine[]): JournalLine | null {
  let pending: JournalLine | null = null;
  for (const line of lines) {
    if (line.outcome !== 'ok') continue;
    if (line.step === 'go-back') pending = line;
    else if (line.step === 'trial-start' || line.step === 'commit' || line.step === 'fallback') pending = null;
  }
  return pending;
}

/** Whether a mark's request has run its course: its switch committed, so
 *  `current` names its `to`, or a fallback that names it succeeded, so the
 *  same failing request isn't run again. A request refused before it
 *  touched the data isn't spent by its line: the launcher removes its mark
 *  once the line is synced, and a start cut off between the two tries it
 *  once more, still the start right after the host's stop. A Go back's
 *  `go-back` line doesn't spend its mark, since the Go back is under way
 *  from there, not done. Like any mark, it's spent by its commit, the older
 *  release's, or by a successful fallback that names it. */
export function markSpent(mark: Mark, lines: JournalLine[], current: string | null): boolean {
  return current === mark.to || (typeof mark.id === 'string' &&
    lines.some((line) => line.step === 'fallback' && line.outcome === 'ok' && line.mark === mark.id));
}

/** The mark standing at this install, or null when there is none. A spent
 *  mark (markSpent) is removed here, so whichever half reads it first clears
 *  it, and both decide the same way. A mark this release can't use is
 *  refused, spent or not, and kept for whoever reads the refusal: no line can
 *  say that a mark without a usable id has run. */
export function readMark(root: string): Mark | null {
  const path = installPaths(root).mark;
  const mark = readRecord<Mark>(path, 'mark');
  if (mark === null) return null;
  const remedy = 'Removing the mark file drops its request, which can then be made again, unless the request is ' +
    'under way: a switch from its ok trial-start line, or a Go back from its ok go-back line, until current ' +
    'names the release it asked for or an ok fallback line follows. A request under way goes on from the ' +
    "journal whatever the mark file holds, and before those lines a request hasn't changed the data.";
  if (!pathSegment(mark.id)) {
    throw new ContractError(
      `The mark at ${path} has no id this release can use: an id names the request and the directory a restore ` +
      `sets aside into, so it is one path segment (the host writes a random UUID). ${remedy}`,
    );
  }
  if (!pathSegment(mark.to)) {
    throw new ContractError(
      `The mark at ${path} names no release this release can use: its \`to\` names the release's directory, so it ` +
      `is one path segment. ${remedy}`,
    );
  }
  if (!markSpent(mark, readJournal(root), readCurrent(root))) return mark;
  try {
    unlinkSync(path);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
  }
  return null;
}

/** Ask the next start for a switch or a Go back, and return the mark that
 *  asks: one with a new id, written whole and synced in place of any mark
 *  standing. Its writer then stops the host (Restart), or tells the operator
 *  to start the service (the launcher's --go-back). A write that throws once
 *  its rename has put the mark in place, as when syncing the directory fails,
 *  has still asked: the mark is returned, since the next start reads it, with
 *  that error as `unsynced`, which its writer tells the operator. A power cut
 *  that loses the unsynced entry leaves what stood before the write: no
 *  request, so the release that ran starts and ends the switch's quiesce, or
 *  the request this one replaced. */
export function writeMark(
  root: string, request: Pick<Mark, 'to' | 'why' | 'keepData' | 'connected' | 'by'>, now: Date = new Date(), write = writeJsonAtomic,
): { mark: Mark; unsynced: Error | null } {
  const mark: Mark = {
    v: 1, id: randomUUID(), to: segment(request.to, 'release'), why: request.why, at: now.toISOString(),
    ...(request.keepData ? { keepData: true } : {}),
    ...(request.connected !== undefined ? { connected: [...request.connected] } : {}),
    ...(request.by ? { by: request.by } : {}),
  };
  const path = installPaths(root).mark;
  try {
    write(path, mark);
  } catch (error) {
    let standing: Mark | null = null;
    try {
      standing = readRecord<Mark>(path, 'mark');
    } catch {
    }
    if (standing?.id !== mark.id) throw error;
    return { mark, unsynced: error instanceof Error ? error : new Error(String(error)) };
  }
  return { mark, unsynced: null };
}

/** What a mark's writer tells the operator when its write threw once the mark
 *  was in place (writeMark's `unsynced`): the request stands, and may not
 *  survive a power cut. */
export function unsyncedText(error: Error): string {
  return `The request is written, though syncing it to the disk failed (${error.message.replace(/\.+$/, '')}), so a ` +
    'power cut could still undo it.';
}

/** The switch's copy, as its label says: the release whose data it holds,
 *  when it was taken, and its items. The launcher writes the label once every
 *  item is copied and synced, and never removes a copy in place (CopyLabel),
 *  so a copy with its label holds every item the label lists. Null when
 *  there's no label: no copy is there to use. A start finds that before any
 *  copy is taken, after a start cut off between moving the last copy to
 *  copy.prev and putting the new one in its place, which the next start
 *  settles, and after damage that took the label, which this can't tell
 *  apart; the journal can. While a switch's
 *  trial is unfinished there is always a copy, since the switch took one
 *  before it, so null then is damage. (A Go back's trial took no copy: its
 *  fallback puts back what the Go back set aside, and doesn't read this.) A
 *  copy whose label lists an item that isn't there has been damaged too,
 *  since nothing the launcher does removes one item alone, so that is a
 *  ContractError naming the item. Either way a switch's fallback can't
 *  restore, and must stop rather than start the older release on the trial's
 *  data. A label whose contents this release can't read is a ContractError
 *  naming it, and a failure to read the label at all is the filesystem's own
 *  error.
 *
 *  A restore copies the items back and leaves the copy whole, so the copy
 *  still reads here after it. Which restore may use it is decided from its
 *  `from` and its `mark`: a switch's fallback, when `from` is the release
 *  `current` names, whose data the trial started from, and `mark` is the
 *  mark its `trial-start` names, so a copy an earlier switch to the same
 *  release left can't stand in; a Go back's, when `from` is the release the
 *  Go back goes back to. The journal's `copy` lines are the step's record,
 *  and nothing reads them for this. */
export function lastCopy(root: string): CopyLabel | null {
  const { copy } = installPaths(root);
  const path = copyLabelPath(copy);
  const label = readRecord<CopyLabel>(path, "copy's label");
  if (label === null) return null;
  const absent = label.absent === undefined ? [] : label.absent;
  const listed = (list: unknown, from: number) => Array.isArray(list) && list.every((item, at) =>
    typeof item?.path === 'string' && isAbsolute(item.path) && pathSegment(item.name) &&
    item.name.startsWith(`${from + at}-`));
  const readable = Array.isArray(label.items) && label.items.length > 0 && listed(label.items, 0) &&
    listed(absent, label.items.length);
  if (!readable) {
    throw new ContractError(
      `The copy's label at ${path} has no list of items this release can read: it lists one or more, each with an ` +
      'absolute path and a name in the copy that is one path segment and starts with its position in the list ' +
      'and a "-", as copyItemName gives it, and then any places that weren\'t there the same way, numbered on.',
    );
  }
  if (label.mark !== undefined && !pathSegment(label.mark)) {
    throw new ContractError(`The copy's label at ${path} names a mark this release can't read: a mark's id is one path segment.`);
  }
  for (const item of label.items) {
    try {
      lstatSync(join(copy, item.name));
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
      throw new ContractError(
        `The copy at ${copy} has lost ${item.name}, its copy of ${item.path}, so it's damaged and no restore can ` +
        'use it.',
      );
    }
  }
  return label;
}
