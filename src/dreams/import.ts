/**
 * Seeding an agent's record with dreams (scripts/import-dreams.ts).
 *
 * The input is a seeding file's JSON: an array of dreams, or an object with
 * one under `dreams`, each `{ id, title, text, sources, pattern, sensitivity,
 * confidence }`. `id` and `text` are required; the rest is kept as given.
 * Each valid dream becomes one dream row (contract.ts) with source `seed`,
 * its sensitivity in `metadata.dream.sensitivity`. A dream whose id the
 * record already holds as a seeded dream is skipped, so importing the same
 * file again adds nothing.
 */
import type { ContentBlock } from '@animalabs/membrane';
import {
  DEFAULT_DREAM_PARTICIPANT,
  DREAM_KIND,
  dreamContent,
  dreamFieldsOf,
  dreamMetadata,
  type DreamMetadata,
} from './contract.js';

/** What an import needs of a ContextManager (or an agent-framework module context). */
export interface DreamWriter {
  addMessage(participant: string, content: ContentBlock[], metadata?: Record<string, unknown>): string;
  queryMessages(filter: { metadata?: Record<string, unknown> }): { messages: Array<{ metadata?: unknown }> };
}

export interface SeedDream {
  id: string;
  title?: string;
  text: string;
  sources?: unknown;
  pattern?: string | string[];
  sensitivity?: string;
  confidence?: string;
  /** Fields the format doesn't name, kept as given. */
  extra?: Record<string, unknown>;
}

const NAMED = new Set(['id', 'title', 'text', 'sources', 'pattern', 'sensitivity', 'confidence']);

export interface ImportProblem {
  index: number;
  id?: string;
  reason: string;
}

export interface ImportReport {
  total: number;
  imported: string[];
  skippedExisting: string[];
  invalid: ImportProblem[];
  dryRun: boolean;
}

export interface ImportOptions {
  participant?: string;
  dryRun?: boolean;
  now?: () => Date;
}

/** The dreams of a seeding file's parsed JSON, each checked. */
export function parseSeedDreams(input: unknown): { dreams: Array<{ index: number; dream: SeedDream }>; invalid: ImportProblem[]; total: number } {
  const list = Array.isArray(input)
    ? input
    : input && typeof input === 'object' && Array.isArray((input as { dreams?: unknown }).dreams)
      ? (input as { dreams: unknown[] }).dreams
      : null;
  if (!list) throw new Error('A seeding file holds an array of dreams, or an object with one under "dreams".');
  const dreams: Array<{ index: number; dream: SeedDream }> = [];
  const invalid: ImportProblem[] = [];
  const seen = new Set<string>();
  list.forEach((raw, index) => {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
      invalid.push({ index, reason: 'not an object' });
      return;
    }
    const r = raw as Record<string, unknown>;
    const id = typeof r.id === 'string' ? r.id.trim() : typeof r.id === 'number' ? String(r.id) : '';
    if (!id) {
      invalid.push({ index, reason: 'no "id"' });
      return;
    }
    if (typeof r.text !== 'string' || !r.text.trim()) {
      invalid.push({ index, id, reason: 'no "text"' });
      return;
    }
    if (seen.has(id)) {
      invalid.push({ index, id, reason: 'an earlier dream in the file has the same "id"' });
      return;
    }
    const optionalString = (key: string): string | undefined => {
      const v = r[key];
      if (v === undefined || v === null) return undefined;
      return typeof v === 'string' ? v : String(v);
    };
    const pattern = Array.isArray(r.pattern) ? r.pattern.map(String) : optionalString('pattern');
    seen.add(id);
    const extraEntries = Object.entries(r).filter(([k, v]) => !NAMED.has(k) && v !== undefined);
    dreams.push({
      index,
      dream: {
        id,
        text: r.text,
        title: optionalString('title'),
        sources: r.sources,
        pattern,
        sensitivity: optionalString('sensitivity'),
        confidence: optionalString('confidence'),
        ...(extraEntries.length ? { extra: Object.fromEntries(extraEntries) } : {}),
      },
    });
  });
  return { dreams, invalid, total: list.length };
}

/** Ids of the seeded dreams a record already holds. */
export function seededDreamIds(writer: DreamWriter): Set<string> {
  const ids = new Set<string>();
  for (const message of writer.queryMessages({ metadata: { kind: DREAM_KIND } }).messages) {
    const fields = dreamFieldsOf(message);
    if (fields?.source === 'seed' && fields.id) ids.add(fields.id);
  }
  return ids;
}

export function importDreams(writer: DreamWriter, input: unknown, opts: ImportOptions = {}): ImportReport {
  const { dreams, invalid, total } = parseSeedDreams(input);
  const existing = seededDreamIds(writer);
  const participant = opts.participant ?? DEFAULT_DREAM_PARTICIPANT;
  const now = opts.now ?? (() => new Date());
  const report: ImportReport = { total, imported: [], skippedExisting: [], invalid, dryRun: opts.dryRun === true };
  for (const { dream } of dreams) {
    if (existing.has(dream.id)) {
      report.skippedExisting.push(dream.id);
      continue;
    }
    const metadata: DreamMetadata = dreamMetadata({
      source: 'seed',
      id: dream.id,
      title: dream.title,
      pattern: dream.pattern,
      sensitivity: dream.sensitivity,
      confidence: dream.confidence,
      sources: dream.sources,
      extra: dream.extra,
    }, now());
    if (!report.dryRun) writer.addMessage(participant, dreamContent(dream.text, { source: 'seed', id: dream.id, title: dream.title }), metadata);
    report.imported.push(dream.id);
  }
  return report;
}
