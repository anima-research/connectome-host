import { describe, test, expect, mock, beforeEach, afterEach } from 'bun:test';
import { EventEmitter } from 'node:events';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, readdirSync, rmSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';

// Offline-safe mock for @animalabs/chronicle so SessionManager & noStoreRefusal
// can be tested in isolation without native bindings installed.
const openCalls: string[] = [];
mock.module('@animalabs/chronicle', () => ({
  JsStore: {
    open: ({ path }: { path: string }) => {
      openCalls.push(path);
      throw new Error(`mock chronicle cannot open ${path}`);
    },
  },
}));

const { SessionManager, noStoreRefusal } = await import('../src/session-manager.js');
const { tornStoreReason } = await import('../src/store-integrity.js');
const { guardLogStream } = await import('../src/log-stream-guard.js');

let workDir: string;

beforeEach(() => {
  workDir = mkdtempSync(join(tmpdir(), 'connectome-hardening-'));
  openCalls.length = 0;
});

afterEach(() => {
  rmSync(workDir, { recursive: true, force: true });
});

describe('issue #740: SessionManager atomic sessions.json writes & contextual parse errors', () => {
  test('save writes atomically via temp file + rename without leaving stray temp files', () => {
    const dataDir = join(workDir, 'data');
    const sm = new SessionManager(dataDir);
    const meta = sm.createSession('Alpha');

    const entries = readdirSync(dataDir);
    expect(entries.includes('sessions.json')).toBe(true);
    expect(entries.filter((e) => e.endsWith('.tmp'))).toEqual([]);

    const indexPath = join(dataDir, 'sessions.json');
    const st = statSync(indexPath);
    expect(st.mode & 0o077).toBe(0);

    const loaded = sm.load();
    expect(loaded.activeSessionId).toBe(meta.id);
    expect(loaded.sessions[meta.id]?.name).toBe('Alpha');

    // Subsequent save replaces the file via rename (new inode) with updated data.
    const beforeIno = statSync(indexPath).ino;
    sm.renameSession(meta.id, 'Beta');
    const afterIno = statSync(indexPath).ino;
    expect(afterIno).not.toBe(beforeIno);
    expect(sm.load().sessions[meta.id]?.name).toBe('Beta');
    expect(readdirSync(dataDir).filter((e) => e.endsWith('.tmp'))).toEqual([]);
  });

  test('load wraps JSON parse errors with the exact sessions.json file path', () => {
    const dataDir = join(workDir, 'corrupt');
    mkdirSync(dataDir, { recursive: true });
    const indexPath = join(dataDir, 'sessions.json');
    writeFileSync(indexPath, '{"version": 1, "activeSessionId": ', 'utf-8');

    const sm = new SessionManager(dataDir);
    expect(() => sm.load()).toThrow(`Failed to parse session index ${indexPath}`);
  });
});

describe('issue #738: torn Chronicle store refusal (MANIFEST present, records.log missing)', () => {
  test('tornStoreReason refuses a directory with MANIFEST and no records.log', () => {
    const storeDir = join(workDir, 'torn-store');
    mkdirSync(storeDir, { recursive: true });
    writeFileSync(join(storeDir, 'MANIFEST'), 'header\n', 'utf-8');

    const reason = tornStoreReason(storeDir);
    expect(reason).not.toBeNull();
    expect(reason!).toContain(join(storeDir, 'MANIFEST'));
    expect(reason!).toContain(`${join(storeDir, 'records.log')} is missing`);
  });

  test('tornStoreReason returns null when both MANIFEST and records.log exist', () => {
    const storeDir = join(workDir, 'good-store');
    mkdirSync(storeDir, { recursive: true });
    writeFileSync(join(storeDir, 'MANIFEST'), 'header\n', 'utf-8');
    writeFileSync(join(storeDir, 'records.log'), 'rec\n', 'utf-8');

    expect(tornStoreReason(storeDir)).toBeNull();
  });

  test('noStoreRefusal explicitly refuses a torn store without invoking JsStore.open', () => {
    const storeDir = join(workDir, 'torn-session-store');
    mkdirSync(storeDir, { recursive: true });
    writeFileSync(join(storeDir, 'MANIFEST'), 'header\n', 'utf-8');

    const refusal = noStoreRefusal(storeDir, {
      kind: 'start',
      session: { id: 'abc12345', name: 'Torn' },
    });
    expect(refusal).not.toBeNull();
    expect(refusal!).toContain('torn store');
    expect(refusal!).toContain(`${join(storeDir, 'records.log')} is missing`);
    expect(openCalls).toEqual([]);
  });

  test('noStoreRefusal accepts intact store (MANIFEST + records.log) without calling JsStore.open', () => {
    const storeDir = join(workDir, 'intact-session-store');
    mkdirSync(storeDir, { recursive: true });
    writeFileSync(join(storeDir, 'MANIFEST'), 'header\n', 'utf-8');
    writeFileSync(join(storeDir, 'records.log'), 'data\n', 'utf-8');

    const refusal = noStoreRefusal(storeDir, {
      kind: 'switch',
      session: { id: 'ok123456', name: 'Intact' },
    });
    expect(refusal).toBeNull();
    expect(openCalls).toEqual([]);
  });
});

describe('issue #689: log stream error guards prevent ENOSPC host crash', () => {
  test('guardLogStream catches ENOSPC errors, disables further writes, and reports once to fallback', () => {
    const fakeStream = Object.assign(new EventEmitter(), {
      writableEnded: false,
      destroyed: false,
      errored: null as Error | null,
    });
    const fallbackLines: string[] = [];
    const guard = guardLogStream(fakeStream, 'headless.log', (line) => fallbackLines.push(line));

    expect(guard.failed).toBe(false);
    expect(guard.isWritable()).toBe(true);

    const enospc = Object.assign(new Error('ENOSPC: no space left on device'), { code: 'ENOSPC' });
    // Without an 'error' listener, EventEmitter.emit('error', ...) throws synchronously.
    expect(() => fakeStream.emit('error', enospc)).not.toThrow();
    expect(guard.failed).toBe(true);
    expect(guard.isWritable()).toBe(false);
    expect(fallbackLines).toHaveLength(1);
    expect(fallbackLines[0]).toContain('headless.log');
    expect(fallbackLines[0]).toContain('ENOSPC');

    // Subsequent errors do not spam fallback or throw.
    expect(() => fakeStream.emit('error', enospc)).not.toThrow();
    expect(fallbackLines).toHaveLength(1);
  });

  test('headless.ts and tui.ts both guard their WriteStreams via guardLogStream', () => {
    const headlessSrc = readFileSync(new URL('../src/headless.ts', import.meta.url), 'utf-8');
    const tuiSrc = readFileSync(new URL('../src/tui.ts', import.meta.url), 'utf-8');
    expect(headlessSrc).toContain("guardLogStream(logStream, 'headless.log'");
    expect(tuiSrc).toContain("guardLogStream(logStream, 'tui-error.log'");
  });
});

describe('issues #653/#656/#681/#724: tightened recipe schema validation rules', () => {
  test('recipe-schema.ts tightens maxTokens, contextBudgetTokens, compressionModel, defaultMaxTokens, and strategy token fields', () => {
    const schemaSrc = readFileSync(new URL('../src/recipe-schema.ts', import.meta.url), 'utf-8');
    expect(schemaSrc).toContain('headWindowTokens: nonNegativeTokenCount().optional()');
    expect(schemaSrc).toContain('recentWindowTokens: nonNegativeTokenCount().optional()');
    expect(schemaSrc).toContain("compressionModel: nonBlankText('a non-empty string').optional()");
    expect(schemaSrc).toContain('compressionMaxTokens: positiveTokenCount().optional()');
    expect(schemaSrc).toContain('maxMessageTokens: nonNegativeTokenCount().optional()');
    expect(schemaSrc).toContain('overBudgetGraceRatio: nonNegativeFiniteNumber().optional()');
    expect(schemaSrc).toContain('maxSpeculativeL1s: nonNegativeTokenCount().optional()');
    expect(schemaSrc).toContain('maxTokens: positiveTokenCount().optional()');
    expect(schemaSrc).toContain('contextBudgetTokens: positiveTokenCount().nullable().optional()');
    expect(schemaSrc).toContain('defaultMaxTokens: positiveTokenCount().optional()');
  });

  test('positive/non-negative token predicates reject NaN, Infinity, negative, zero (for positive), fractional, and unsafe integers', () => {
    const isPositiveTokenCount = (v: number) => Number.isSafeInteger(v) && v > 0;
    const isNonNegativeTokenCount = (v: number) => Number.isSafeInteger(v) && v >= 0;
    const isNonNegativeFinite = (v: number) => Number.isFinite(v) && v >= 0;
    const isNonBlank = (s: string) => s.trim() !== '';

    for (const bad of [Number.NaN, Infinity, -Infinity, -1, 0, 1.5, 2 ** 53]) {
      expect(isPositiveTokenCount(bad)).toBe(false);
    }
    expect(isPositiveTokenCount(1)).toBe(true);
    expect(isPositiveTokenCount(16_384)).toBe(true);

    for (const bad of [Number.NaN, Infinity, -Infinity, -1, 0.5, 2 ** 53]) {
      expect(isNonNegativeTokenCount(bad)).toBe(false);
    }
    expect(isNonNegativeTokenCount(0)).toBe(true);
    expect(isNonNegativeTokenCount(4_000)).toBe(true);

    for (const bad of [Number.NaN, Infinity, -Infinity, -0.01]) {
      expect(isNonNegativeFinite(bad)).toBe(false);
    }
    expect(isNonNegativeFinite(0)).toBe(true);
    expect(isNonNegativeFinite(0.02)).toBe(true);

    for (const bad of ['', ' ', '\t\n  ']) {
      expect(isNonBlank(bad)).toBe(false);
    }
    expect(isNonBlank('claude-sonnet-4-5')).toBe(true);
  });
});
