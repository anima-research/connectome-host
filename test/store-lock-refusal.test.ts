import { test, expect } from 'bun:test';
import { spawn } from 'node:child_process';
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { JsStore } from '@animalabs/chronicle';
import { StartRefusal } from '../src/update/host.js';
import { isStoreLocked, headlessHolder, storeLockedRefusal } from '../src/store-lock-refusal.js';

/** A child process that opens the store at `path` and holds it until killed; resolves once a second open is
 *  refused as Locked (the LOCK file appears before the lock itself is taken, so the file alone isn't enough). */
async function holdStore(path: string) {
  const child = spawn(process.execPath, [join(import.meta.dir, 'mock-store-holder.ts'), path], { cwd: join(import.meta.dir, '..'), stdio: ['ignore', 'pipe', 'pipe'] });
  let stderr = ''; child.stderr!.on('data', (c) => { stderr += c; });
  let held = false; child.stdout!.on('data', (c) => { if (String(c).includes('held')) held = true; });
  const deadline = performance.now() + 10_000;
  for (;;) {
    if (child.exitCode !== null || child.signalCode !== null) throw new Error(`holder exited (${child.exitCode}/${child.signalCode}): ${stderr}`);
    if (held) {
      let opened: { close(): void } | null = null;
      try { opened = JsStore.openOrCreate({ path }); } catch (err) { return { child, locked: err as unknown }; }
      opened.close();
    }
    if (performance.now() > deadline) throw new Error(`the store was never refused as locked after 10 s (held=${held}): ${stderr}`);
    await new Promise((r) => setTimeout(r, 25));
  }
}

test("Chronicle's refusal to open a held store is the Locked error, and the host turns it into a start refusal naming the holder from headless.pid (#822)", async () => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'store-lock-')));
  const { child: holder, locked } = await holdStore(join(dir, 'store'));
  try {
    expect(isStoreLocked(locked)).toBe(true);
    expect((locked as Error).message).toBe('Store is locked by another process');
    expect(isStoreLocked(new Error('Store is locked by another process'))).toBe(false);

    // No headless.pid: a TUI host, or another machine.
    const none = storeLockedRefusal(locked, dir)!;
    expect(none).toBeInstanceOf(StartRefusal);
    expect(none.message).toMatch(/^Another process holds the store under .* \(there is no headless\.pid beside it, .*\), so this one stops: Store is locked by another process\.\nStop that host first, or give this one its own DATA_DIR\.$/s);

    // A live headless host: its pid, from the file.
    writeFileSync(join(dir, 'headless.pid'), `${holder.pid}\n`);
    expect(headlessHolder(dir)).toEqual({ pid: holder.pid, alive: true });
    expect(storeLockedRefusal(locked, dir)!.message).toMatch(new RegExp(`^A host is already running on .* \\(pid ${holder.pid}, from its headless\\.pid\\), so this one stops: Store is locked`));

    // A stale pid: said as gone, the holder named as elsewhere.
    const gone = (() => { for (let pid = 2_000_000; ; pid++) { try { process.kill(pid, 0); } catch { return pid; } } })();
    writeFileSync(join(dir, 'headless.pid'), `${gone}`);
    expect(headlessHolder(dir)).toEqual({ pid: gone, alive: false });
    expect(storeLockedRefusal(locked, dir)!.message).toContain(`its headless.pid names ${gone}, which is gone`);

    // Not a pid at all, and any other error: not this refusal.
    writeFileSync(join(dir, 'headless.pid'), 'garbage');
    expect(headlessHolder(dir)).toBeNull();
    expect(storeLockedRefusal(new Error('ENOSPC'), dir)).toBeNull();
    expect(storeLockedRefusal('Locked', dir)).toBeNull();
  } finally {
    holder.kill('SIGKILL');
    rmSync(dir, { recursive: true, force: true });
  }
}, 20_000);
