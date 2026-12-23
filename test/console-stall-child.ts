import { writeFileSync } from 'node:fs';
import { stampHeadlessOutput } from '../src/headless-stamp.js';

stampHeadlessOutput();
const before = performance.now();
console.log(`long ${'z'.repeat(200_000)}`);
for (let i = 1; i <= 90; i++) console.log(`line ${i}`);
writeFileSync(process.argv[2]!, JSON.stringify({ took: performance.now() - before }));
