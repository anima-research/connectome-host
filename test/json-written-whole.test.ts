/**
 * The sessions index, the identity record and the observers file are written
 * through the host's one atomic writer (writeJsonAtomic in update/contract.ts:
 * a temporary file, synced, renamed over the file, the directory synced), so a
 * host or a machine that stops mid-write leaves what was there (#740). The
 * writer's options this change added are tested here: an existing file keeps
 * its mode, a link's target is written, a replacer is JSON.stringify's, and a
 * write that fails leaves nothing beside the file. The agent overlay, the MCPL
 * servers file and the recipe snapshot write in place on purpose (a single-file
 * bind mount can't be renamed over), and are not this test's business.
 */
import { describe, expect, test } from 'bun:test';
import { chmodSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, readlinkSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { writeJsonAtomic } from '../src/update/contract.js';

const SRC = join(import.meta.dir, '..', 'src');
/** The writers this change moved: none of them writes its JSON in place, or renames a file of its own, any more. */
const MOVED = ['session-manager.ts', 'modules/identity-module.ts', 'modules/web-ui-observers.ts'];

describe('JSON the host rewrites through writeJsonAtomic', () => {
  test('the moved writers call writeJsonAtomic and write no JSON of their own', () => {
    for (const file of MOVED) {
      const text = readFileSync(join(SRC, file), 'utf-8');
      expect(text, file).toContain('writeJsonAtomic(');
      expect(text.match(/\bwriteFileSync\(\s*[^;]*JSON\.stringify\(/g) ?? [], file).toEqual([]);
      expect(text.match(/\brenameSync\([^;]*\.tmp/g) ?? [], file).toEqual([]);
    }
  });

  test('keeps an existing file its mode, follows a link to its target, takes a replacer, and a failed write leaves nothing beside the file', () => {
    const dir = mkdtempSync(join(tmpdir(), 'json-atomic-'));
    try {
      const path = join(dir, 'a.json');
      writeJsonAtomic(path, { n: 1 }, undefined, { keepMode: true });
      expect(readFileSync(path, 'utf-8')).toBe('{\n  "n": 1\n}\n');
      expect(readdirSync(dir)).toEqual(['a.json']);
      // Overwrite: the file that exists keeps its own mode (an operator may have widened it).
      chmodSync(path, 0o640);
      writeJsonAtomic(path, { n: 2 }, undefined, { keepMode: true });
      expect(readFileSync(path, 'utf-8')).toBe('{\n  "n": 2\n}\n');
      expect(statSync(path).mode & 0o777).toBe(0o640);
      // A mode given wins, as before.
      writeJsonAtomic(path, { n: 3 }, 0o600, { keepMode: true });
      expect(statSync(path).mode & 0o777).toBe(0o600);
      // A replacer is JSON.stringify's.
      writeJsonAtomic(path, { n: Infinity }, undefined, { replacer: (_k, v) => (v === Infinity ? '1e309' : v) });
      expect(readFileSync(path, 'utf-8')).toBe('{\n  "n": "1e309"\n}\n');
      // A link: its target is written, the link stays a link, and the target keeps its mode.
      const target = join(dir, 'real.json');
      writeFileSync(target, '{}\n', { mode: 0o644 });
      chmodSync(target, 0o644);
      const link = join(dir, 'link.json');
      symlinkSync(target, link);
      writeJsonAtomic(link, { via: 'link' }, undefined, { followLink: true, keepMode: true });
      expect(lstatSync(link).isSymbolicLink()).toBe(true);
      expect(readlinkSync(link)).toBe(target);
      expect(readFileSync(target, 'utf-8')).toBe('{\n  "via": "link"\n}\n');
      expect(statSync(target).mode & 0o777).toBe(0o644);
      expect(readdirSync(dir).sort()).toEqual(['a.json', 'link.json', 'real.json']);
      // A write that can't finish (the path is a directory, so the rename fails) leaves no temporary file.
      const taken = join(dir, 'taken.json');
      mkdirSync(taken);
      expect(() => writeJsonAtomic(taken, { n: 1 })).toThrow();
      expect(readdirSync(dir).sort()).toEqual(['a.json', 'link.json', 'real.json', 'taken.json']);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
