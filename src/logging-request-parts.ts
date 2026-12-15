// What the model was sent, on every llm-calls record, with each repeated part
// written once a file. A part is one message, tool or system block, or a long
// string. Parts are numbered in the order a file holds them, and a record has:
//   request:   the request, each list in it as { parts: [[first, last], …] }
//              and each long string as { part: number };
//   partsFrom: the number of the first part this record adds;
//   parts:     the parts no earlier record of the file holds.
// So a file is read alone, from its start (requestReader). Base64 data is
// written as its size and the SHA-256 of its bytes: the media is in the
// session's store, where that hash is the id of a blob made from it.

import { createHash } from 'node:crypto';

const LONG_STRING = 1_000;

/** Each log file's parts: hash to number. */
const files = new Map<string, Map<string, number>>();

/** The file is new, or a record of it was lost: its next record holds its whole request. */
export function forgetParts(path: string): void {
  files.delete(path);
}

function withoutMedia(this: unknown, key: string, value: unknown): unknown {
  if (typeof value !== 'string' || value.length < LONG_STRING) return value;
  const base64 = key === 'data' && (this as { type?: unknown }).type === 'base64' ? value
    : /^data:[^,]{0,200};base64,/.test(value) ? value.slice(value.indexOf(',') + 1) : undefined;
  if (base64 === undefined) return value;
  const bytes = Buffer.from(base64, 'base64');
  return { sha256: createHash('sha256').update(bytes).digest('hex'), bytes: bytes.length };
}

export function inParts(path: string, request: object): { request: Record<string, unknown>; partsFrom: number; parts: unknown[] } {
  const numbers = files.get(path) ?? new Map<string, number>();
  files.set(path, numbers);
  const partsFrom = numbers.size;
  const parts: unknown[] = [];
  const numberOf = (value: unknown): number => {
    const text = JSON.stringify(value, withoutMedia) ?? 'null';
    const hash = createHash('sha256').update(text).digest('base64');
    const known = numbers.get(hash);
    if (known !== undefined) return known;
    parts.push(JSON.parse(text));
    numbers.set(hash, numbers.size);
    return numbers.size - 1;
  };
  const listed = (value: unknown): unknown => {
    if (typeof value === 'string' && value.length >= LONG_STRING) return { part: numberOf(value) };
    if (!Array.isArray(value)) return value;
    const ranges: Array<[number, number]> = [];
    for (const item of value) {
      const number = numberOf(item);
      const last = ranges.at(-1);
      if (last && last[1] === number - 1) last[1] = number;
      else ranges.push([number, number]);
    }
    return { parts: ranges };
  };
  return { request: Object.fromEntries(Object.entries(request).map(([key, value]) => [key, listed(value)])), partsFrom, parts };
}

/** Reads a log file's lines, given in order from its first: each gives its
 *  record, with a request listed in parts put back together as `rawRequest`. */
export function requestReader(): (line: string) => Record<string, unknown> {
  const held: unknown[] = [];
  const whole = (value: unknown): unknown => {
    const listed = value as Partial<{ parts: Array<[number, number]>; part: number }> | null | undefined;
    if (listed?.part !== undefined) return held[listed.part];
    return listed?.parts ? listed.parts.flatMap(([first, last]) => held.slice(first, last + 1)) : value;
  };
  return (line) => {
    const { request, partsFrom, parts, ...record } = JSON.parse(line) as Record<string, unknown>;
    if (!request) return record;
    held.length = partsFrom as number;
    held.push(...parts as unknown[]);
    return { ...record, rawRequest: Object.fromEntries(Object.entries(request).map(([key, value]) => [key, whole(value)])) };
  };
}
