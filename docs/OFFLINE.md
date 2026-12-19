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
