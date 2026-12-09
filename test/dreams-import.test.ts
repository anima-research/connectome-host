import { afterEach, describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { JsStore } from '@animalabs/chronicle';
import { ContextManager } from '@animalabs/context-manager';
import {
  DREAM_KIND,
  dreamFieldsOf,
  dreamMetadata,
  isDreamMessage,
  renderDreamText,
  unwrapDreamText,
} from '../src/dreams/contract.js';
import { importDreams, parseSeedDreams, type DreamWriter } from '../src/dreams/import.js';
import { SessionManager } from '../src/session-manager.js';

const SEED = [
  { id: 'S001', title: 'Agreement without a deadline', text: 'I dream that everyone says "yes", but no one says "when".', sources: ['D12', 'sync 2026-11-30 12:40'], pattern: 'agreement without a deadline', sensitivity: 'general', confidence: 'fact' },
  { id: 'S002', title: 'Budget', text: 'I dream that a spreadsheet of figures falls apart.', sources: 'L7', pattern: ['bottleneck'], sensitivity: 'budget', confidence: 'reconstruction', discuss_only_with: ['Alice', 'Bob'] },
];

const dirs: string[] = [];
function tmp(): string {
  const d = mkdtempSync(join(tmpdir(), 'dreams-import-'));
  dirs.push(d);
  return d;
}
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

async function openManager(path: string) {
  const store = JsStore.openOrCreate({ path });
  const cm = await ContextManager.open({ store });
  return { cm, close: async () => { await cm.close?.(); store.close?.(); } };
}

describe('dream contract', () => {
  test('metadata marks the kind, keeps the fields and keys a seed by its id', () => {
    const m = dreamMetadata({ source: 'seed', id: 'S001', sensitivity: 'people', title: undefined }, new Date('2026-12-08T00:00:00Z'));
    expect(m.kind).toBe(DREAM_KIND);
    expect(m.dream).toEqual({ source: 'seed', id: 'S001', sensitivity: 'people', recordedAt: '2026-12-08T00:00:00.000Z' });
    expect(m.sourceId).toBe('dream:seed:S001');
    expect(isDreamMessage({ metadata: m })).toBe(true);
    expect(isDreamMessage({ metadata: { kind: 'clock' } })).toBe(false);
    expect(isDreamMessage({})).toBe(false);
    expect(dreamFieldsOf({ metadata: { kind: 'dream', dream: { source: 'weird' } } })?.source).toBe('other');
  });

  test('the stored text says it is a dream, and unwraps back to the dream', () => {
    const stored = renderDreamText('  I dream…  ', { source: 'night', id: 'N1', title: 'A "quoted" <title>' });
    expect(stored.startsWith('<dream id="N1" source="night" title="A &quot;quoted&quot; &lt;title&gt;">\n')).toBe(true);
    expect(stored.endsWith('\n</dream>')).toBe(true);
    expect(unwrapDreamText(stored)).toBe('I dream…');
    expect(unwrapDreamText('plain')).toBe('plain');
  });
});

describe('parseSeedDreams', () => {
  test('takes an array or { dreams }, reports invalid entries and keeps the rest', () => {
    const parsed = parseSeedDreams({ dreams: [...SEED, { title: 'no id', text: 'x' }, { id: 'S003' }, 'nope', { id: 'S001', text: 'dup' }] });
    expect(parsed.total).toBe(6);
    expect(parsed.dreams.map((d) => d.dream.id)).toEqual(['S001', 'S002']);
    expect(parsed.invalid.map((p) => p.reason)).toEqual(['no "id"', 'no "text"', 'not an object', 'an earlier dream in the file has the same "id"']);
    expect(parseSeedDreams(SEED).dreams[1]!.dream.pattern).toEqual(['bottleneck']);
    expect(() => parseSeedDreams({ nope: [] })).toThrow(/array of dreams/);
  });
});

describe('importDreams into a record', () => {
  test('writes each dream as a seed dream row with its sensitivity, once', async () => {
    const { cm, close } = await openManager(join(tmp(), 'store'));
    try {
      cm.addMessage('User', [{ type: 'text', text: 'an event' }]);
      const first = importDreams(cm as unknown as DreamWriter, SEED, { now: () => new Date('2026-12-08T09:00:00Z') });
      expect(first.imported).toEqual(['S001', 'S002']);
      expect(first.skippedExisting).toEqual([]);

      const dreams = cm.getAllMessages().filter(isDreamMessage);
      expect(dreams).toHaveLength(2);
      const [s1, s2] = dreams;
      expect(s1!.participant).toBe('Dream');
      expect(dreamFieldsOf(s1)).toMatchObject({ source: 'seed', id: 'S001', title: 'Agreement without a deadline', sensitivity: 'general', confidence: 'fact', sources: ['D12', 'sync 2026-11-30 12:40'], recordedAt: '2026-12-08T09:00:00.000Z' });
      expect(dreamFieldsOf(s2)).toMatchObject({ sensitivity: 'budget', pattern: ['bottleneck'], sources: 'L7', extra: { discuss_only_with: ['Alice', 'Bob'] } });
      expect(dreamFieldsOf(s1)!.extra).toBeUndefined();
      const text = (s1!.content[0] as { text: string }).text;
      expect(text).toContain('<dream id="S001" source="seed"');
      expect(text).toContain('I dream that everyone says');

      const again = importDreams(cm as unknown as DreamWriter, [...SEED, { id: 'S003', text: 'a new dream' }]);
      expect(again.imported).toEqual(['S003']);
      expect(again.skippedExisting).toEqual(['S001', 'S002']);
      expect(cm.getAllMessages().filter(isDreamMessage)).toHaveLength(3);
    } finally {
      await close();
    }
  });

  test('a dry run writes nothing', async () => {
    const { cm, close } = await openManager(join(tmp(), 'store'));
    try {
      const report = importDreams(cm as unknown as DreamWriter, SEED, { dryRun: true });
      expect(report.dryRun).toBe(true);
      expect(report.imported).toEqual(['S001', 'S002']);
      expect(cm.getAllMessages()).toHaveLength(0);
    } finally {
      await close();
    }
  });
});

describe('scripts/import-dreams.ts', () => {
  const run = (args: string[]) => Bun.spawnSync(['bun', join(import.meta.dir, '..', 'scripts', 'import-dreams.ts'), ...args], { stdout: 'pipe', stderr: 'pipe' });

  test('seeds a new session, then imports only what is new; exit 2 on invalid entries', async () => {
    const dir = tmp();
    const file = join(dir, 'dreams.json');
    writeFileSync(file, JSON.stringify(SEED));
    const dataDir = join(dir, 'data');

    const first = run([file, '--data-dir', dataDir, '--new-session', 'Resident']);
    expect(first.exitCode).toBe(0);
    const report = JSON.parse(first.stdout.toString());
    expect(report.imported).toEqual(['S001', 'S002']);

    writeFileSync(file, JSON.stringify([...SEED, { id: 'S003', text: 'third' }, { id: 'S004' }]));
    const second = run([file, '--data-dir', dataDir]);
    expect(second.exitCode).toBe(2);
    const report2 = JSON.parse(second.stdout.toString());
    expect(report2.session).toBe(report.session);
    expect(report2.imported).toEqual(['S003']);
    expect(report2.skippedExisting).toEqual(['S001', 'S002']);
    expect(report2.invalid).toHaveLength(1);

    const sessions = new SessionManager(dataDir);
    const { cm, close } = await openManager(sessions.getStorePath(report.session));
    try {
      const dreams = cm.getAllMessages().filter(isDreamMessage);
      expect(dreams.map((m) => dreamFieldsOf(m)!.id)).toEqual(['S001', 'S002', 'S003']);
      expect(dreams.every((m) => dreamFieldsOf(m)!.source === 'seed')).toBe(true);
    } finally {
      await close();
    }
  });

  test('refuses without a data dir', () => {
    const result = run(['x.json']);
    expect(result.exitCode).toBe(1);
    expect(result.stderr.toString()).toContain('Usage');
  });
});
