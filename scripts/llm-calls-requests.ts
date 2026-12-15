#!/usr/bin/env bun
// Prints an llm-calls log with each record's request put back together as
// `rawRequest`, one record a line:
//   bun scripts/llm-calls-requests.ts <llm-calls.….jsonl> | jq 'select(.requestId == "…")'
import { createReadStream } from 'node:fs';
import { createInterface } from 'node:readline';
import { requestReader } from '../src/logging-request-parts.js';

const path = process.argv[2];
if (!path) {
  console.error('usage: bun scripts/llm-calls-requests.ts <llm-calls.….jsonl>');
  process.exit(2);
}
const read = requestReader();
for await (const line of createInterface({ input: createReadStream(path), crlfDelay: Infinity })) {
  if (line) console.log(JSON.stringify(read(line)));
}
