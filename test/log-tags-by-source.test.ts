/**
 * The log tags a bug report counts by name come from the host and the
 * packages it depends on. `bug-report.test.ts` holds HOST_LOG_TAGS to the
 * host's own source; this holds it to the packages. It reads each
 * `@animalabs` dependency's source — `src/`, which the packages export for
 * Bun and the host runs (`exports["."].bun`); the package root where there is
 * no `src/` — for a string literal that begins with a bracketed tag in one of
 * three places: the first argument of a logging call (console.* or a helper
 * named log / warn / error / info / debug), the right side of an assignment,
 * or a `return`. The tag's characters and length are the report's TAG regex's,
 * lowercased as it does; the assignment and return forms also need a space or a closing
 * quote after `]`, so a bracketed host name or a character class isn't read
 * as a tag. A tag the list lacks fails with its name and package, so a tag a
 * package release adds is named in a report rather than counted as "other";
 * a dependency whose source is missing fails too. What a static scan can't
 * see — a tag built by interpolation, or one that starts a later line of one
 * string — is counted by the report at runtime but not here, and goes on the list by
 * hand. A `*.test.*` file beside a package's source is skipped: it is not
 * what the host runs.
 */
import { describe, expect, test } from 'bun:test';
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { HOST_LOG_TAGS, frameScope, parseErrorLog } from '../src/bug-report.js';

const ROOT = join(import.meta.dir, '..');
const packageJson = JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf8')) as { dependencies?: Record<string, string> };
/** The first-party packages the host depends on, from package.json: not a list kept here. */
const PACKAGES = Object.keys(packageJson.dependencies ?? {}).filter((name) => name.startsWith('@animalabs/'));
const TAG = '\\[([A-Za-z0-9:_./-]{1,40})\\]';
/** A logging call whose first argument is a string literal that begins with a bracketed tag. */
const CALL_FORM = new RegExp(String.raw`\b(?:console\.(?:log|error|warn|info|debug)|log|warn|error|info|debug)\(\s*[\x60'"]` + TAG, 'g');
/** A string literal that begins with a bracketed tag, assigned to a name (`const line = \`[tag] …\``, logged later). */
const ASSIGN_FORM = new RegExp(String.raw`(?<![=!<>+])=\s*[\x60'"]` + TAG + String.raw`[ \x60'"]`, 'g');
/** A string literal that begins with a bracketed tag, returned from a helper (`return \`[tag] …\``, logged by the caller). */
const RETURN_FORM = new RegExp(String.raw`\breturn\s+[\x60'"]` + TAG + String.raw`[ \x60'"]`, 'g');
const SOURCE = /\.(?:ts|js|mjs|cjs)$/;
const TEST_FILE = /\.test\.(?:ts|js|mjs|cjs)$/;

/** Tags a package writes that the report counts as "other" on purpose, each with its reason. */
const OTHER_BY_CHOICE: Record<string, string> = {
  cm: "context-manager's recall headers inside the conversation ('[CM] The conversation resumes.', '[CM] Recall memory <id>.'): text sent to the model, not a log line (src/strategies/autobiographical.ts, RECALL_RESUME_TEXT)",
  document: "agent-framework's reply judge: a content placeholder in a message, not a log line (src/gate/reply-judge.ts)",
  audio: 'as document',
  video: 'as document',
  unprintable: "agent-framework's mcpl log-value: a placeholder for a value it can't print, inside a line, not its tag (src/mcpl/log-value.ts)",
};

function tagsIn(dir: string, out: Map<string, Set<string>>, pkg: string): void {
  for (const name of readdirSync(dir)) {
    const path = join(dir, name);
    if (statSync(path).isDirectory()) { if (name !== 'node_modules') tagsIn(path, out, pkg); continue; }
    if (!SOURCE.test(name) || name.endsWith('.d.ts') || TEST_FILE.test(name)) continue;
    const text = readFileSync(path, 'utf8');
    for (const form of [CALL_FORM, ASSIGN_FORM, RETURN_FORM]) {
      for (const m of text.matchAll(form)) {
        const tag = m[1]!.toLowerCase();
        if (!out.has(tag)) out.set(tag, new Set());
        out.get(tag)!.add(pkg);
      }
    }
  }
}

const emitted = new Map<string, Set<string>>();
const unscanned: string[] = [];
for (const pkg of PACKAGES) {
  const dir = join(ROOT, 'node_modules', pkg);
  const src = join(dir, 'src');
  const scanned = existsSync(src) && statSync(src).isDirectory() ? src : dir;
  if (existsSync(scanned) && statSync(scanned).isDirectory()) tagsIn(scanned, emitted, pkg); else unscanned.push(pkg);
}

describe('the log tags a bug report names, against the tags the packages write', () => {
  test("every @animalabs dependency's source is there to scan", () => {
    expect(PACKAGES.length).toBeGreaterThan(0);
    expect(unscanned).toEqual([]);
  });

  test('the scan reads the packages: it finds tags the report has always named, in each of the three forms', () => {
    for (const tag of ['mcpl', 'membrane:cost', 'framework', 'plan-vs-actual', 'inference-timeout']) expect(emitted.has(tag), tag).toBe(true);
    expect(emitted.size).toBeGreaterThan(50);
  });

  test('every tag a package writes is named in HOST_LOG_TAGS, or listed as other by choice', () => {
    const other = [...emitted].filter(([tag]) => !HOST_LOG_TAGS.has(tag) && !Object.hasOwn(OTHER_BY_CHOICE, tag))
      .map(([tag, pkgs]) => `${tag} (${[...pkgs].join(', ')})`).sort();
    expect(other).toEqual([]);
  });

  test('a tag listed as other by choice is still written by a package, and is not also named', () => {
    const stale = Object.keys(OTHER_BY_CHOICE).filter((tag) => !emitted.has(tag));
    expect(stale).toEqual([]);
    expect(Object.keys(OTHER_BY_CHOICE).filter((tag) => HOST_LOG_TAGS.has(tag))).toEqual([]);
  });

  test('the report counts by name the tags the assignment and return forms find, as it does the call form\'s', () => {
    const parsed = parseErrorLog([
      '[plan-vs-actual] planned=1 actual=2 delta=+1',
      '[inference-timeout] agent=a attempt 1 of 3',
      '[budget-hold] x',
      '[zz-not-a-tag] y',
    ].join('\n'), frameScope(ROOT));
    const tags = new Map(parsed.tags);
    expect(tags.get('plan-vs-actual')).toBe(1);
    expect(tags.get('inference-timeout')).toBe(1);
    expect(tags.get('budget-hold')).toBe(1);
    expect(parsed.otherTags).toBe(1);
  });
});
