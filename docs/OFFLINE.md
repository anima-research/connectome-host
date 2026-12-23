# Offline maintenance

Backup and restore require Linux with glibc 2.28 or newer (for `renameat2`).

On Linux (Bun with glibc), host starts and manual store audits now take an
exclusive, non-waiting flock on the data directory itself. A busy directory
stops the operation. Don't remove a file to break a lock: the kernel
releases it at process exit. If locking is unavailable, starts and audits
still check for pending restores but run without exclusion. Offline work
requires working locks for every participant; don't mix runtimes or run
maintenance where lock support is unreliable.

An installed start takes the install lock first and checks the directory
before update recovery. If recovery recreates a missing data directory,
the launcher takes the directory lock immediately after creation, before
filling it. It holds that lock until exec. The install lock covers exec;
the host takes the directory lock again before writing. A manual audit
refuses missing data directories before auditing any supplied path. On
Linux, failure to open the directory stops the operation; it isn't a
fallback to unlocked access. Don't mix direct and installed starts or
use older binaries. This doesn't exclude unrelated writers.

Reserve `.host-backup` inside the data directory. A pending restore there
inhibits startup, audit and updates. Keep the supervisor disabled until
recovery; never remove a pending record by hand. See
[Apply or recover](#apply-or-recover) for rollback and last-resort abandonment.

## What belongs to one host

Layout recording is opt-in. Before scheduling backups, run the backup
command below once with the host stopped. On a new setup this creates
`.host-backup/enabled` and **refuses** with `missing-layout` (exit 1).
No backup exists yet. Start normally, stop cleanly and retry the command.
Starts without that marker still check for pending restores but don't
expire or record layouts.

To opt out, stop the host and all maintenance, disable scheduled backups
and confirm **no restore is pending** (no `.host-backup/pending.json`).
Remove only `enabled`, `layout.json` and `stale`, if present, from
`.host-backup`. Leave the directory and any audit records alone. This
discards the local layout ID; restoring older backups may require explicit
adoption. A later backup request enables recording again.

After opt-in, a normal supporting Linux start records a private layout in
`.host-backup/layout.json`. Keep that local record safe from other writers.
It records paths, package versions, recipe hashes and directory identities,
not resolved recipe contents. A start expires the previous layout for
capture before changing state; failure to mark it stale prevents that start.
Framework initialization can refresh it even if serving later fails. If
recording fails (for example through a symlink), the host warns unless
already stale, and capture stays unavailable. Start normally
with the intended configuration and canonical paths before backing up.
Use the same release, environment, paths and local launch recipe throughout.

The scope is the whole data directory (all indexed sessions and import
sidecars), declared workspaces including read-only mounts and dirty Git files,
the two MCPL configuration files, installed extra state and configured key,
observer and heartbeat files. Missing optional files count as absent.
The backup control directory is excluded. Reconcile runtime files, update
scratch and incomplete sessions before capture. At each tree root,
`.connectome-update` is reserved for the updater and excluded, even on
restore. Empty scaffolding is fine. Entries in its `set-aside` or `staging`
areas block maintenance: check the Go back offer, journal and retained
data before considering cleanup. Don't remove a store LOCK.

Neither fleet parents nor their children can record a backup layout,
including children launched from a checkout or package. Keep both the
selected paths and the destination separate from the host's dotenv file,
Anthropic credentials and Codex `auth.json` (`CODEX_HOME` or `~/.codex`).
The planner checks these paths even when the files don't exist yet.

Use dedicated, existing, owner-controlled directories outside the code and
install trees, private data and vault directories (0700), and Linux local
ext4, XFS or Btrfs without bind aliases or nested mounts. Btrfs must
be mounted at the top level, not through a subvolume mount. Links, special
files, extended attributes, external Git stores, shared writable trees,
fleets, remote recipes, extensions and unrestricted workspace writes aren't
supported. No directory in a selected tree may be group- or other-writable.
Use a service umask such as `0022` or `0077` and check existing permissions.
The xattr refusal includes `security.selinux`: SELinux-labelled trees
(such as typical Fedora or RHEL installs) are unsupported. Keep rotating
credentials outside the selected trees.

## Generations

A generation is one private directory. `items` holds independent copies,
`manifest.json` describes their exact names, metadata and SHA-256 digests,
and `COMPLETE` hashes that manifest. An empty directory, an absent optional
file and a zero-byte file differ. File modification times use nanoseconds.
Don't select a `.connectome-part-*` directory, even with a completion file.

Verification opens a disposable writable copy of each session with the
installed Chronicle, refuses any recovery report and checks branches,
sequence and close. It never opens the original or the archive as a store.
That doesn't test every blob reference, conversation load or restart.
Capture repeats these probes when checking the finished stage. Allow room
for a full copy plus verification scratch. On filesystems with dynamic
inodes only the block count can be checked in advance. After interruption
or a cleanup warning, inspect leftover private staging directories and
discard them once maintenance has stopped. Keep the generation
private: it can contain credentials and Git history. Hashes neither encrypt
nor authenticate it; keep the digest independently.

## Backup when idle

Run the install's own `connectome backup --to /vault/r-17`, or from the
matching standalone package `connectome-host backup --data-dir /srv/r/data
--to /vault/r-17`. Use canonical absolute paths and a **new** name beneath a
private directory. A managed host requires its installed command. Expect
one JSON result: exit 0 for a published backup, 2 for usage, 1 for refusal,
failure or uncertain publication. Never reuse a name after uncertainty.
The JSON reason distinguishes a busy owner, a pending restore, stale
layout, runtime artifacts, vault permissions and destination conflicts.
Read the remedy on stderr. Without an explicit data directory the package
may delegate `backup` or `restore` to a local install; older releases may not know either
command. In contrast, the package's `stop-if-idle` never looks for an install
and always needs `--data-dir`.

Backup doesn't stop, start, contact the host, or prove that the last stop
was clean. After an independent clean stop you can use it directly. For a
scheduled cut, enable `CONNECTOME_IDLE_STOP=1` on a supporting headless
host. Use one job outside the service group, as the same owner. Prevent
competing starts, updates, editors, Git writers, shell jobs and separate
daemons. Check the actual supervisor policy: a successful exit must stay
down. Inhibit always-restart **without stopping the host** first, or skip
the job. Keep maintenance exclusive until copying and verification finish.

Check [DEPLOYMENTS](./DEPLOYMENTS.md) and [the idle-stop protocol,
§1.2](./fleet-protocol.md#12-idle-stop-socket) before scheduling. For
example, `conversations` is refused; a judge rule or MCPL heartbeat server
can keep a host busy indefinitely. A clean stop doesn't guarantee delivery
of every event. Use an independently supervised clean stop where needed.

Only `stop-if-idle` returns 3 for `busy` (still serving). It returns 2 for
usage, 1 for refusal, failure or unknown outcome, and 0 only after a
`closed` reply and process disappearance. A backup refused because another
process holds the lock returns **1**, with reason `busy`, not 3.

For example, the job's three actions could be:

    /srv/r/connectome-host/connectome stop-if-idle
    /srv/r/connectome-host/connectome backup --to /vault/r-17
    systemctl --user start connectome-r.service

Don't chain these with &&. This shell sketch needs site-specific checks:
`confirmed_clean` matches the stop receipt to the original invocation,
now inactive with normal status 0 and no replacement. `safe_to_start`
confirms the copier ended, originals, storage and ownership are safe, no
restore is pending and no replacement won. `start_service` uses the
supervisor once and checks readiness, expected session and serving mode.

```sh
scheduled_cut() {
    receipt=$("$command" stop-if-idle) || return "$?"
    confirmed_clean "$receipt" || return 1
    copied=0
    "$command" backup --to "$new" || copied=$?
    started=1
    if safe_to_start; then
        started=0
        start_service || started=$?
    fi
    printf 'backup=%s restart=%s\n' "$copied" "$started" >&2
    test "$copied" = 0 && test "$started" = 0
}
```

Busy (3) means skip, no forced stop. On a lost reply, failed stop or
uncertain exit reconcile the process and supervisor; never retry blindly.
After a confirmed stop, restart safe unchanged originals even if backup
failed. Otherwise stay down and alert. Restore supervisor policy when safe.
Monitor the job itself: interruption can strand the service. This backs up
restart state, not process memory or a guarantee every input became a turn.

## Preview a restore

Keep all writers and the supervisor stopped. Run
`connectome restore --from /vault/r-17` (standalone: add `--data-dir D`).
Exit 0 with `checked` means verification succeeded, **nothing restored**.
Like `backup`, `restore` exits 2 for usage and 1 for other non-success
outcomes, including a busy lock.
Review the generation digest, active session, destination roots and all
additions, replacements and deletions. Treat the output as private. Even
later sessions and untracked files can disappear in a restore.

By default, restore requires the original installation, local layout ID
and directory identities, down to device, inode, owner, group and mode.
The recorded host and dependency versions and recipe hashes must match;
upgrading or changing the launch recipe can rule out older generations.
A damaged current session index doesn't prevent preview. The incoming
index and every incoming store must pass. Verification needs writable
scratch beside the generation; no target contents are changed. A changed
tree must be writable, even for an agent's read-only mount. This includes
every directory in that tree, not just parents of changed files. Capacity
checks are estimates, not reservations.

### Recover after losing directories or the layout

**Don't start fresh** or try to regenerate a missing layout first. A start
can write new state and permanently change the binding needed by an old
generation. Don't delete an existing layout to bypass a refusal.

1. Disable the supervisor and other writers. Preserve surviving state
   separately. Use the same release, install root, user, environment and
   local launch recipe. Verify the SHA-256 of `manifest.json` against your
   independently kept digest and `COMPLETE`. **Only adopt a trusted
   generation**: without a local layout the manifest supplies the paths
   that may be overwritten. Check every slot against independent records.
2. Recreate missing tree roots and file parents at their **original**
   absolute paths with the original filesystem type, owner, group and safe permissions
   (0700 for data). The tool doesn't create roots or relocate state.
3. Preview with `connectome restore --from /vault/r-17 --adopt-layout`.
   Inspect the JSON `identities`: `generation`, `recorded` (null if
   missing) and proposed `live`, including layout IDs and each root's
   `dev:ino:uid:gid:mode` in decimal. File slots identify their parents.
   This does not save a layout. Where a local layout exists only layout
   ID, device, inode and safe directory mode may differ. The flag doesn't
   override versions, launch recipe, installation, slot roles, paths,
   filesystem type, ownership, scope or content verification.
4. Only after checking all paths and deletions, repeat with **both**
   `--adopt-layout --apply`. Apply keeps the live directory modes and
   records the generation's layout ID with the live identities after
   checking the restored contents, before clearing intent. This opts in
   to layout recording. Older generations still retain their historical
   identities, so another restore may need the flag again.

### Manual disaster recovery

Work offline on isolated copies. Never mirror onto targets still under
a pending restore. For a lost root with a valid intent, first follow
[last-resort abandonment](#last-resort-abandonment). If the intent itself
is unusable, see [isolated recovery](#isolated-recovery) instead.
Keep the originals, control records and recovery source intact. Verify the manifest digest as above. Reject links, unexpected or
unsafe names and overlapping paths. Map each `layout.slots[i]` to its
independently confirmed destination. In a clean staging area, copy the
**contents** of `items/i` for a tree (including dotfiles and empty
directories), or the file itself for a file slot. Leave slots listed in
`absent` absent. Preserve ownership, modes and nanosecond file mtimes.

Compare the exact staged inventory to `entries` by slot and relative
path, including type, mode, uid, gid, file size and mtime. Check every
file's SHA-256 against its `hash` (for example with `sha256sum`) and reject
missing or extra entries. Only then mirror to the confirmed original paths,
preserving excluded control and update state. Verify again at destination.
Check the session index, stores on disposable copies, local configuration
and service readiness before returning to service. A preimage may contain
damaged stores: matching bytes alone don't prove it's safe to boot.

## Apply or recover

After reviewing the preview, still stopped, run
`connectome restore --from /vault/r-17 --apply`. This repeats verification
and replaces the selected contents **including deletions**. No root
directory is moved. Matching files stay in place, but changed files can
get new inodes. Don't use individually bound files. Keep exclusive ownership
and all roots, configuration and the vault available throughout.

Apply first saves all current contents, even damaged stores, in a private
`preimage-*` sibling of the generation and reports the path. This is rollback
evidence, not a selectable backup. After `restored`, neither `--from` nor
`--rollback` accepts it; retain it for manual recovery only while testing the
restart. The host syncs a pending record before changing targets. This is
recoverable across roots, **not atomic**. Exit 0 with `restored` means the
installed contents and fresh store probes checked out and intent cleared.
Inspect them before starting the service yourself.

On interruption or failure, keep starts inhibited. If
`.host-backup/pending.json` exists, check storage and ownership, then use
`connectome restore --rollback` without a generation. It verifies the bound
preimage (including the full inventory) and restores the contents of the
slots apply could change. It uses the layout bound by the intent and
preimage, not today's layout file, launch recipe or package versions.
The data directory and affected roots must still be the same directories
(filesystem type, device, inode, owner and group); safe changes to their modes are preserved.
Installed recovery still takes the install lock and checks the data
directory but doesn't gate on the current release or journal. Keep updates
disabled and reconcile update state before restarting. Rollback only reads
the vault. It checks space on target devices for changed entries, not
another preimage or probe copies. Actual write or sync failures can still
require operator intervention. Resolve storage problems and retry this
same command after an interrupted rollback. Exit 0 with `rolled-back` does not
mean those originals are bootable. A retry with no intent returns
`refused / nothing-pending`; that alone doesn't establish what committed.
Check the data path, inventories and any audit records. If evidence is missing, a root changed,
sync failed or commit is uncertain, reconcile both inventories and the
actual record before acting. Never delete the guard or select another
generation to finish a partial restore. No restore command starts a service.

### Rollback after device renumbering

After a reboot, Linux can assign a different device number to the same
filesystem. Normal rollback still refuses that change. Stay stopped.

1. Run `connectome restore --rollback --adopt-layout --preview`. This checks
   the bound preimage and root identities only, not space or writability.
   Exit 0 (`checked`) leaves targets, temporary files and intent alone.
   Compare the `recorded` and `live` decimal `dev:ino:uid:gid` in
   `identities` for data and every affected slot. For a file the identity
   belongs to its parent directory.
2. **Independently confirm the mounts** against your storage records, e.g.
   by filesystem UUID. An ext4 mount root normally has inode 2: matching
   inode, ownership and filesystem type don't prove it's the right volume.
   If unsure, don't adopt. Restore the original mounts or recover manually.
3. Only for confirmed renumbering, run
   `connectome restore --rollback --adopt-layout` **without** `--preview`.
   This prints the identities and performs rollback. It permits a device
   change, not a different inode, owner, group, path or filesystem type.
   Safe directory modes are preserved as in normal rollback. It doesn't
   rebind the local layout. If interrupted, check again before repeating.

### Last resort: abandonment

Disable **all** automatic starts. Keep other writers out. Preserve the
partial trees and control records separately and plan manual recovery.
Read the exact `id` and `preimage` path in `.host-backup/pending.json` and
inspect the affected slots. Check the vault mount, permissions and storage:
a missing mount can look like lost data. A verification failure alone
doesn't prove damage to the preimage; check the intent and targets too.
Restore access or recover an intact copy at the recorded path if possible.

Reinstate the original directories, mounts and ownership if possible.
Don't move a usable preimage if the root can be reinstated or the device
was merely renumbered. A new directory at the same path isn't the original.

If an affected root is permanently lost or replaced and cannot be
reinstated, **set the entire intact preimage aside for manual recovery**.
Do the same to preserve evidence if preimage damage is confirmed and
irreparable. Rename it to a new, unused sibling on the same
private vault filesystem without overwriting anything (for example
`mv -nT -- /vault/preimage-ID /vault/saved-ID` with the actual paths).
Check the original path is absent, the renamed directory is intact as
found and the rename is synced to storage. Preserve it for investigation.

Only if the preimage is truly gone or set aside as above and you accept
losing automatic rollback, run
`connectome restore --abandon INTENT-ID` (standalone: add `--data-dir D`).
It requires the recorded preimage path to be absent and the ID to match.

Exit 0 (`abandoned`) means **only the guard is cleared**. The unchanged
intent is retained in `.host-backup/abandoned-INTENT-ID.json`, without
overwriting an existing record. The JSON `inconsistent` paths may contain
a mixture of old and new state. Nothing is repaired or verified there.
Keep stopped until you have recovered and checked every affected path.
After a sync error check both pending and audit records before proceeding.

If an audit name already exists, preserve both records, reconcile their
origin and set the prior audit aside without overwrite and sync it before
retrying. Never overwrite an audit to clear the guard.

After abandonment for a lost root, use the intact set-aside preimage,
not the incoming backup, for [manual disaster recovery](#manual-disaster-recovery).
Check its manifest digest against `hash` in the archived intent, then
rebuild the affected slots at their confirmed paths and verify the whole
host. For a lost or damaged preimage use an independently verified backup
and account for any newer changes that can't be recovered.

### Isolated recovery

If `pending.json` is unreadable, invalid or disagrees with the vault,
keep starts disabled and preserve everything. Check the original build,
mounts, owner, access and file mode (0600). If access can be restored and
the records verified, resume normal recovery. Don't guess an ID, edit
the record or move the preimage to fix an intent error.

If the intent can't be trusted, neither rollback nor abandonment is safe.
Leave the entire installation and guarded trees quarantined. Rebuild on
a separate clean host with independent storage at the expected paths,
using [manual disaster recovery](#manual-disaster-recovery) from an
independently verified source. Don't import the old control directory.
Verify all roots and stores before switching service; keep the old host
disabled. Without trustworthy evidence, stop and seek storage recovery.
