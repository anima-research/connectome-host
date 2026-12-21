# Offline maintenance

On Linux (Bun with glibc), host starts and manual store audits now take an
exclusive, non-waiting flock on the data directory itself. A busy directory
stops the operation. Don't remove a file to break a lock: the kernel
releases it at process exit. If locking is unavailable, starts and audits
still check for pending restores but run without exclusion. Offline work
requires working locks for every participant; don't mix runtimes or run
maintenance where lock support is unreliable.

An installed start takes the install lock first and checks the directory
before update recovery. The install lock covers exec; the host takes the
directory lock again before writing. Don't mix direct and installed starts
or use older binaries. This doesn't exclude unrelated writers.

Reserve `.host-backup` inside the data directory. A pending restore there
inhibits startup, audit and updates. Keep the supervisor disabled until
recovery; never remove a pending record to make a host start.

## What belongs to one host

A normal supporting Linux start records a private layout in
`.host-backup/layout.json`. Keep that local record safe from other writers.
It records paths, package versions, recipe hashes and directory identities,
not resolved recipe contents. A start expires the previous layout for
capture before changing state. Framework initialization can refresh it
even if serving later fails. If recording fails (for example through a
symlink), the host warns and capture stays unavailable. Start normally
with the intended configuration and canonical paths before backing up.
Use the same release, environment, paths and local launch recipe throughout.

The scope is the whole data directory (all indexed sessions and import
sidecars), declared workspaces including read-only mounts and dirty Git files,
the two MCPL configuration files, installed extra state and configured key,
observer and heartbeat files. Missing optional files count as absent.
The backup control directory is excluded. Reconcile runtime files, update
scratch and incomplete sessions before capture. Don't remove a store LOCK.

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
supported. Keep rotating credentials outside the selected trees.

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
