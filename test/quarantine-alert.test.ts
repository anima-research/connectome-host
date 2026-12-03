import { readFileSync } from 'node:fs';
import { describe, expect, test } from 'bun:test';
import { quarantineAlarm, quarantineHeld, quarantineSpans, type QuarantineStatus } from '../src/web/quarantine-alert.js';

const WAIVER_REQUESTED = 'compression quarantine EMPTY; an operator\'s waiver was requested during this episode, which ' +
  'says neither that it emptied the quarantine nor that anything was compressed; alarm stands down.';

function span(n: number, records: number) {
  return {
    chunkSourceHash: `hash-${n}`,
    firstMessageId: `m${n}a`,
    lastMessageId: `m${n}z`,
    closedAgeMs: 60_000 * n,
    quarantinedAt: 1_760_000_000_000 + n,
    records,
    answeredAttempts: records,
    latestOutcome: 'refused',
  };
}

describe('quarantineHeld', () => {
  test('a status that lists spans is counted in spans, with its records beside them', () => {
    expect(quarantineHeld({ count: 6, spans: [span(1, 4), span(2, 2)] }))
      .toBe('2 span(s) in compression quarantine (6 record(s))');
  });

  test("a status without spans, from a context-manager that doesn't list them, is counted in records", () => {
    expect(quarantineHeld({ count: 6 })).toBe('6 quarantine record(s) in compression quarantine (one span can hold several)');
  });

  test('a spans value that is not a list is ignored, so the records are named', () => {
    for (const spans of [2, 'two', { length: 2 }, null]) {
      const q = { count: 3, spans } as unknown as { count: number; spans: unknown[] };
      expect(quarantineSpans(q)).toBeUndefined();
      expect(quarantineHeld(q)).toStartWith('3 quarantine record(s)');
    }
  });

  test("a list whose length can't fit the records is ignored, so the records are named", () => {
    for (const spans of [[], [span(1, 1), span(2, 1), span(3, 1), span(4, 1)]]) {
      expect(quarantineSpans({ count: 3, spans })).toBeUndefined();
      expect(quarantineHeld({ count: 3, spans })).toStartWith('3 quarantine record(s)');
    }
    expect(quarantineSpans({ count: 3, spans: [span(1, 3)] })).toBe(1);
    expect(quarantineSpans({ count: 3, spans: [span(1, 1), span(2, 1), span(3, 1)] })).toBe(3);
    expect(quarantineSpans({ count: 0, spans: [] })).toBe(0);
    expect(quarantineSpans({ count: 0, spans: [span(1, 1)] })).toBeUndefined();
  });
});

describe('quarantineAlarm', () => {
  const keys = ['k1', 'k2', 'k3'];
  const tail = ' — held spans stay whole and take room in the context budget. The host\'s health report lists them for this agent under compressionQuarantine. docs/DEPLOYMENTS.md, "Compression quarantine", says how to read it and what the host offers.';

  test('records held, with spans listed: the alarm counts the spans, and its data is the count and keys', () => {
    expect(quarantineAlarm({ count: 3, keys, spans: [span(1, 2), span(2, 1)] })).toEqual({
      kind: 'compression-quarantine',
      message: `2 span(s) in compression quarantine (3 record(s))${tail}`,
      data: { count: 3, keys },
    });
  });

  test('records held, without spans: the alarm counts the records', () => {
    expect(quarantineAlarm({ count: 3, keys })).toEqual({
      kind: 'compression-quarantine',
      message: `3 quarantine record(s) in compression quarantine (one span can hold several)${tail}`,
      data: { count: 3, keys },
    });
  });

  // agent-framework bounds each alert data field to 2,000 characters of JSON.
  test("the data never carries context-manager's spans, whatever they hold", () => {
    const lists = [[span(1, 2), span(2, 1)], [], [span(1, 1), span(2, 1), span(3, 1), span(4, 1)], null, 'two'];
    for (const spans of lists) {
      const alert = quarantineAlarm({ count: 3, keys, spans } as unknown as QuarantineStatus);
      expect(alert.data).toEqual({ count: 3, keys });
    }
  });

  test('none held: the all-clear, under its own kind', () => {
    expect(quarantineAlarm({ count: 0, keys: [] })).toEqual({
      kind: 'compression-quarantine-clear',
      message: 'compression quarantine EMPTY; alarm stands down.',
      data: { count: 0 },
    });
    expect(quarantineAlarm({ count: 0, keys: [], spans: [] }).kind).toBe('compression-quarantine-clear');
  });

  test("the all-clear passes on only the clearReasons context-manager names, and doesn't call a waiver request a release", () => {
    expect(quarantineAlarm({ count: 0, keys: [], clearReason: 'quarantine-empty' })).toEqual({
      kind: 'compression-quarantine-clear',
      message: 'compression quarantine EMPTY; alarm stands down.',
      data: { count: 0, clearReason: 'quarantine-empty' },
    });
    expect(quarantineAlarm({ count: 0, keys: [], clearReason: 'operator-waiver-requested' })).toEqual({
      kind: 'compression-quarantine-clear',
      message: WAIVER_REQUESTED,
      data: { count: 0, clearReason: 'operator-waiver-requested' },
    });
    for (const clearReason of ['debt-paid', 1, null]) {
      expect(quarantineAlarm({ count: 0, keys: [], clearReason } as unknown as QuarantineStatus)).toEqual({
        kind: 'compression-quarantine-clear',
        message: 'compression quarantine EMPTY; alarm stands down.',
        data: { count: 0 },
      });
    }
  });
});

describe('the words of a held span', () => {
  test('name no act for the operator: no inspect, branch, pin, clear or required', () => {
    const message = quarantineAlarm({ count: 3, keys: ['k1'], spans: [span(1, 3)] }).message;
    expect(message).not.toMatch(/inspect|branch|pin|clear|required/i);
  });

  test('send the reader to the guide section, which docs/DEPLOYMENTS.md holds, and the guides it names hold the headings it gives', () => {
    const message = quarantineAlarm({ count: 1, keys: ['k1'] }).message;
    expect(message).toContain('docs/DEPLOYMENTS.md, "Compression quarantine"');
    const docs = (name: string) => readFileSync(new URL(`../docs/${name}`, import.meta.url), 'utf8');
    expect(docs('DEPLOYMENTS.md')).toMatch(/^### Compression quarantine$/m);
    const section = docs('DEPLOYMENTS.md').split(/^### Compression quarantine$/m)[1]!.split(/^#{2,3} /m)[0]!;
    expect(section).toContain('claude-code-ingest.md, "5.2 Mitigations that are already built (recipe-level)"');
    expect(docs('claude-code-ingest.md')).toMatch(/^### 5\.2 Mitigations that are already built \(recipe-level\)$/m);
    expect(section).toContain('webui-live-surgery.md, "Rollback to a message"');
    expect(docs('webui-live-surgery.md')).toMatch(/^## Rollback to a message$/m);
  });
});
