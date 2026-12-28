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

  test('a link to a file not made yet is written where opening it would write: from the link\'s real directory, through further links', () => {
    const dir = mkdtempSync(join(tmpdir(), 'json-whole-'));
    try {
      // A link straight to a file not there yet: the file is made at the target, and the link stays.
      mkdirSync(join(dir, 'real'));
      symlinkSync(join(dir, 'real', 'direct.json'), join(dir, 'direct.json'));
      writeJsonAtomic(join(dir, 'direct.json'), { n: 1 }, undefined, { followLink: true });
      expect(lstatSync(join(dir, 'direct.json')).isSymbolicLink()).toBe(true);
      expect(readFileSync(join(dir, 'real', 'direct.json'), 'utf-8')).toBe('{\n  "n": 1\n}\n');
      // A chain of links whose last target is missing: every link stays a link, and the last target is made.
      symlinkSync(join(dir, 'real', 'chain.json'), join(dir, 'chain-b.json'));
      symlinkSync(join(dir, 'chain-b.json'), join(dir, 'chain-a.json'));
      writeJsonAtomic(join(dir, 'chain-a.json'), { n: 2 }, undefined, { followLink: true });
      expect(lstatSync(join(dir, 'chain-a.json')).isSymbolicLink()).toBe(true);
      expect(lstatSync(join(dir, 'chain-b.json')).isSymbolicLink()).toBe(true);
      expect(readFileSync(join(dir, 'real', 'chain.json'), 'utf-8')).toBe('{\n  "n": 2\n}\n');
      // A relative link under a data directory that is itself a link: the kernel reads the relative
      // target from the link's real directory, so the file is made beside the real data directory,
      // not beside the link to it (#741 R3-1).
      mkdirSync(join(dir, 'vol', 'host', 'data'), { recursive: true });
      mkdirSync(join(dir, 'vol', 'host', 'shared'));
      symlinkSync(join(dir, 'vol', 'host', 'data'), join(dir, 'data'));
      symlinkSync(join('..', 'shared', 'i.json'), join(dir, 'vol', 'host', 'data', 'sessions.json'));
      writeJsonAtomic(join(dir, 'data', 'sessions.json'), { n: 3 }, undefined, { followLink: true });
      expect(readFileSync(join(dir, 'vol', 'host', 'shared', 'i.json'), 'utf-8')).toBe('{\n  "n": 3\n}\n');
      expect(readFileSync(join(dir, 'data', 'sessions.json'), 'utf-8')).toBe('{\n  "n": 3\n}\n');
      expect(lstatSync(join(dir, 'shared'), { throwIfNoEntry: false })).toBeUndefined();
      // A loop of links is the path's own error, not taken for a file not there yet.
      symlinkSync(join(dir, 'loop.json'), join(dir, 'loop.json'));
      expect(() => writeJsonAtomic(join(dir, 'loop.json'), { n: 4 }, undefined, { followLink: true })).toThrow(/ELOOP/);
      // (The link texts are literal: path.join would fold the `..` away.) A link's text with `..` after a
      // missing component is the kernel's ENOENT, as opening it would be:
      // folded as text it mapped the link onto itself, and the save never returned (#741 R5-1).
      symlinkSync('missing/../self.json', join(dir, 'self.json'));
      expect(() => writeJsonAtomic(join(dir, 'self.json'), { n: 5 }, undefined, { followLink: true })).toThrow(/ENOENT/);
      symlinkSync('missing/../pair-b.json', join(dir, 'pair-a.json'));
      symlinkSync(join(dir, 'pair-a.json'), join(dir, 'pair-b.json'));
      expect(() => writeJsonAtomic(join(dir, 'pair-a.json'), { n: 6 }, undefined, { followLink: true })).toThrow(/ENOENT/);
      // Two links to each other, both to files not there: the hops are bounded, as the kernel bounds them.
      symlinkSync(join(dir, 'ring-b.json'), join(dir, 'ring-a.json'));
      symlinkSync(join(dir, 'ring-a.json'), join(dir, 'ring-b.json'));
      expect(() => writeJsonAtomic(join(dir, 'ring-a.json'), { n: 7 }, undefined, { followLink: true })).toThrow(/ELOOP/);
      // `..` after a component that is itself a link walks that link first: the file is made where the kernel
      // makes it (beside the link's target), not beside the link's own directory, where it left the link dangling.
      mkdirSync(join(dir, 'd'));
      mkdirSync(join(dir, 'elsewhere', 'deep'), { recursive: true });
      symlinkSync(join(dir, 'elsewhere', 'deep'), join(dir, 'd', 'sub'));
      symlinkSync('sub/../f.json', join(dir, 'd', 'idx.json'));
      writeJsonAtomic(join(dir, 'd', 'idx.json'), { n: 8 }, undefined, { followLink: true });
      expect(readFileSync(join(dir, 'elsewhere', 'f.json'), 'utf-8')).toBe('{\n  "n": 8\n}\n');
      expect(readFileSync(join(dir, 'd', 'idx.json'), 'utf-8')).toBe('{\n  "n": 8\n}\n');
      expect(lstatSync(join(dir, 'd', 'f.json'), { throwIfNoEntry: false })).toBeUndefined();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
