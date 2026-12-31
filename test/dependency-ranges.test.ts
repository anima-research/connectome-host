/**
 * The ranges the host declares for the stack's release set (#291).
 *
 * agent-framework's range takes a later release of the presentation code: main published
 * 0.30.0 (Dendrite) without the presentation index and the exports the host
 * imports from it. context-manager's range takes only a release with the
 * window APIs agent-framework's presentation index calls. Main published
 * context-manager 0.23.0, then 0.24.0 (Dendrite's derive), without them, so
 * the presentation release is 0.25.0, and a range that admitted 0.24.0 would
 * install a context-manager the host fails to load on. chronicle's range takes
 * only a release with the identity-stamped batched append context-manager
 * writes a window with: the published 0.5.0 (Dendrite's branch views) has none
 * of the batched calls, so the presentation release is 0.6.0, and
 * agent-framework's create() refuses a store from 0.5.0. Each @animalabs
 * package agent-framework or context-manager depends on too is declared
 * within their range, so an install takes one copy of each: two membrane
 * copies make the host's `Membrane` a type agent-framework's and
 * context-manager's refuse, and hand context-manager's formatter to a
 * membrane none of the stack's suites run; two chronicle copies give
 * context-manager a store handle from a chronicle it doesn't load.
 *
 * Whether a range admits the installed version is asked only of a package
 * installed from the registry. A sibling tree linked into node_modules (a
 * presentation branch built beside this one) keeps its main's version number
 * until its release is cut, so for context-manager and chronicle the calls
 * their presentation releases added are checked instead, the ones
 * agent-framework's create() doesn't check itself. An agent-framework without
 * the exports the host imports fails the host's load, and membrane's range
 * starts at 0.11.0, the release the stack's lockfiles and suites run on, within
 * what agent-framework and context-manager admit. Each range is also asked to
 * admit the release the host needs first (agent-framework 0.39.0; chronicle
 * 0.9.0; context-manager 0.31.0; membrane 0.11.0), which no install layout
 * changes. context-manager's floor is above its presentation release, 0.25.0:
 * 0.31.0 is the release the stack's lockfiles and suites run on, the one
 * agent-framework 0.39.0 takes, and the first that admits membrane 0.11.0, so a
 * lower one would be a second copy, with a membrane 0.10 nested under it.
 * 0.30.2 was the first that admits chronicle 0.9.0, 0.30.0 the first that
 * handles a provider's policy block of a compression request as a refusal,
 * 0.29.0 the first that admits chronicle 0.8.0, and 0.28.0 the first with what
 * a recipe's `compressionFallbackModel` and `carryStrandedSummaries` set.
 * agent-framework's floor is above its presentation release, 0.33.0. 0.34.0 is
 * the first release with `inference:held`, `inference:hold_ended` and the
 * failed ephemeral turn's framework-written rejection with its original failure
 * on `cause`; 0.35.0 is the first with `sendSilencing` and
 * `primaryWaitsForAuxiliary`, which a recipe's keys of those names set, and the
 * first without the `gate:wake-line-omitted` trace the host's table no longer
 * names; 0.35.2 is the first whose `listMcplServers()` rows carry the
 * `serverInfo` that `about--versions` and `mcpl_list` read; 0.35.3 is the first
 * whose workspace takes `outsideMounts`, which a recipe's key of that name
 * sets; 0.36.0 is the first that takes context-manager 0.29.0 and admits
 * chronicle 0.8.0, so a lower one would be a second copy of each beside the
 * host's; 0.37.2 is the first published 0.37 release that admits
 * context-manager 0.30.0 (0.37.0 was tagged and never published, and 0.37.1
 * takes only 0.29, so beside the host's 0.30.0 npm nests a 0.29.0 under it);
 * 0.38.0 is the first that takes context-manager 0.30.2 and admits chronicle
 * 0.9.0; 0.39.0 is the first that takes context-manager 0.31.0 and admits
 * membrane 0.11.0, so a lower one would nest a context-manager 0.30 and a
 * membrane 0.10 beside the host's. chronicle's floor is above its presentation
 * release, 0.6.0: 0.8.0 was the first whose write retries a failed fsync of the
 * log on the same open store, whose branch call undoes its change when its
 * checkpoint fails, and whose open refuses a used store that has lost its log;
 * 0.9.0 is the first whose field index file names the registered fields without
 * their values, whose open reads the log through a buffer, and with
 * `getBlobLen`. It opens a store 0.8 wrote, and 0.8 opens a store it wrote.
 */
import { describe, test, expect } from 'bun:test';
import { lstatSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { JsStore } from '@animalabs/chronicle';
import { ContextManager } from '@animalabs/context-manager';

type Manifest = { name: string; version: string; dependencies?: Record<string, string> };

const ROOT = join(import.meta.dir, '..');
const manifest = (path: string): Manifest => JSON.parse(readFileSync(path, 'utf-8')) as Manifest;
const ours = manifest(join(ROOT, 'package.json'));
/** The release the host's tree resolves the package to, as its tests run. */
const installed = (name: string): Manifest => manifest(join(ROOT, 'node_modules', name, 'package.json'));
/** Whether `name` is a sibling tree linked into node_modules, which keeps its main's version until its release is cut. */
const linked = (name: string): boolean => lstatSync(join(ROOT, 'node_modules', name)).isSymbolicLink();
/** That `range` admits `release`, the release of `name` the host needs first, whatever the install layout. */
function admitsRelease(name: string, range: string, release: string): void {
  expect(Bun.semver.satisfies(release, range), `${range} admits ${name} ${release}, the release the host needs first`).toBe(true);
}
/** That `range` admits the installed `name`, asked only of a package installed from the registry (not `linked`). */
function admitsInstalled(name: string, range: string): void {
  if (linked(name)) return;
  const version = installed(name).version;
  expect(Bun.semver.satisfies(version, range), `${range} admits the ${name} the suite runs on (${version})`).toBe(true);
}

/** A caret range's floor (`^M.m.p`), the one form the release set declares. */
function floorOf(range: string): string {
  const parts = /^\^(\d+\.\d+\.\d+)$/.exec(range);
  if (!parts) throw new Error(`${range} is not a caret range on a release`);
  return parts[1]!;
}

/** The highest release the caret range admits, as far as a range check
 *  needs: `^0.0.p` admits 0.0.p alone, `^0.m.p` the 0.m line, `^M.m.p` the M
 *  line. */
function topOf(range: string): string {
  const [major, minor, patch] = floorOf(range).split('.').map(Number) as [number, number, number];
  if (major > 0) return `${major}.999999.999999`;
  if (minor > 0) return `0.${minor}.999999`;
  return `0.0.${patch}`;
}

/** Whether every release the caret range `inner` admits, `outer` admits,
 *  for an `outer` of carets, a union of them, or an exact release (no gap
 *  inside one caret's line): whether `outer` takes `inner`'s floor and its
 *  top. */
const within = (inner: string, outer: string): boolean =>
  Bun.semver.satisfies(floorOf(inner), outer) && Bun.semver.satisfies(topOf(inner), outer);

describe("the host's dependency ranges (#291's release set)", () => {
  test("takes agent-framework from 0.39.0, the first that takes context-manager 0.31.0 and admits membrane 0.11.0: not 0.38.0, the first that takes context-manager 0.30.2 and admits chronicle 0.9.0, nor 0.37.2, the first that admits context-manager 0.30.0, nor 0.37.1, which takes only 0.29, nor 0.36.0, the first that takes context-manager 0.29.0 and admits chronicle 0.8.0, nor 0.35.4, nor 0.35.3, the first whose workspace takes outsideMounts, nor 0.35.2, the first whose listMcplServers rows carry each server's serverInfo, nor 0.35.1, the first whose sameRoundSkipReplyTextPolicy 'ask' holds text on the XML tool path and which agent_settings switches, nor 0.35.0, the first with sendSilencing and primaryWaitsForAuxiliary", () => {
    const range = ours.dependencies?.['@animalabs/agent-framework'];
    for (const published of ['0.29.0', '0.30.0', '0.31.0', '0.32.0', '0.33.0', '0.33.1', '0.33.2', '0.33.3', '0.34.0', '0.35.0', '0.35.1', '0.35.2', '0.35.3', '0.35.4', '0.36.0', '0.37.1', '0.37.2', '0.38.0']) expect(Bun.semver.satisfies(published, range!)).toBe(false);
    expect(floorOf(range!)).toBe('0.39.0');
    admitsRelease('@animalabs/agent-framework', range!, '0.39.0');
    admitsInstalled('@animalabs/agent-framework', range!);
  });

  test("takes context-manager from 0.31.0, the release agent-framework 0.39.0 takes and the first that admits membrane 0.11.0: not main's 0.23.0 or 0.24.0, which have no window APIs, nor 0.25.0 to 0.30.2, which would be a second copy beside the framework's", () => {
    const range = ours.dependencies?.['@animalabs/context-manager'];
    for (const published of ['0.23.0', '0.24.0', '0.25.0', '0.25.1', '0.25.2', '0.25.3', '0.26.0', '0.27.0', '0.28.0', '0.29.0', '0.30.0', '0.30.1', '0.30.2']) expect(Bun.semver.satisfies(published, range!)).toBe(false);
    expect(floorOf(range!)).toBe('0.31.0');
    admitsRelease('@animalabs/context-manager', range!, '0.31.0');
    // agent-framework's create() refuses a ContextManager without presentRows.
    const proto = ContextManager.prototype as unknown as Record<string, unknown>;
    for (const method of ['windowStatusOf', 'retractRows', 'getPresentedMessages']) {
      expect(typeof proto[method], method).toBe('function');
    }
    admitsInstalled('@animalabs/context-manager', range!);
  });

  test('takes chronicle from 0.9.0, the release the stack runs on, which agent-framework 0.39.0 and context-manager 0.31.0 admit: not 0.4.0, or the published 0.5.0, which have no batched append, nor 0.6.0 to 0.8.1, the releases before it', () => {
    const range = ours.dependencies?.['@animalabs/chronicle'];
    for (const published of ['0.4.0', '0.5.0', '0.6.0', '0.7.0', '0.7.1', '0.8.0', '0.8.1']) expect(Bun.semver.satisfies(published, range!)).toBe(false);
    admitsRelease('@animalabs/chronicle', range!, '0.9.0');
    // agent-framework's create() refuses a store without appendManyToStateJsonWithIdentity.
    const proto = JsStore.prototype as unknown as Record<string, unknown>;
    for (const method of ['appendManyToStateJson', 'getStateItemsJson', 'getRecords']) {
      expect(typeof proto[method], method).toBe('function');
    }
    admitsInstalled('@animalabs/chronicle', range!);
  });

  test('declares each @animalabs package agent-framework and context-manager depend on within their range, so an install takes one copy of each', () => {
    const apart: string[] = [];
    const shared = { '@animalabs/membrane': 0, '@animalabs/chronicle': 0 } as Record<string, number>;
    for (const dependency of ['@animalabs/agent-framework', '@animalabs/context-manager']) {
      for (const [name, theirs] of Object.entries(installed(dependency).dependencies ?? {})) {
        const range = ours.dependencies?.[name];
        if (!name.startsWith('@animalabs/') || range === undefined) continue;
        if (Object.hasOwn(shared, name)) shared[name]!++;
        if (!within(range, theirs)) apart.push(`${name}: ours ${range}, ${dependency}'s ${theirs}`);
      }
    }
    expect(shared).toEqual({ '@animalabs/membrane': 2, '@animalabs/chronicle': 2 });
    expect(apart).toEqual([]);
  });

  // Host #485 bot review wave 3, finding 34: the check asked only whether our
  // floor satisfies their range, so an upstream that pinned 0.8.0 passed our
  // ^0.8.0, which admits the 0.8.x it doesn't.
  test("the containment check takes our range within theirs only when theirs admits our range's top too", () => {
    expect(within('^0.8.0', '^0.8.0 || ^0.9.0')).toBe(true);
    expect(within('^0.8.2', '^0.8.0')).toBe(true);
    expect(within('^1.2.0', '^1.0.0')).toBe(true);
    expect(within('^0.8.0', '0.8.0')).toBe(false);
    expect(within('^0.8.0', '>=0.8.0 <0.8.5')).toBe(false);
    expect(within('^1.2.0', '~1.2.0')).toBe(false);
    expect(within('^0.7.0', '^0.8.0')).toBe(false);
  });

  test('takes membrane from 0.11.0, the release the stack runs on, which agent-framework 0.39.0 and context-manager 0.31.0 admit: not 0.10.4, the release before it', () => {
    const range = ours.dependencies?.['@animalabs/membrane'];
    expect(Bun.semver.satisfies('0.10.4', range!)).toBe(false);
    expect(floorOf(range!)).toBe('0.11.0');
    admitsRelease('@animalabs/membrane', range!, '0.11.0');
    admitsInstalled('@animalabs/membrane', range!);
  });
});
