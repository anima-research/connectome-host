import { writeFileSync } from 'node:fs';
import { stampHeadlessOutput } from '../src/headless-stamp.js';

stampHeadlessOutput();
let fired = false;
setTimeout(() => { fired = true; }, 1);
const before = performance.now();
console.log(`long ${'z'.repeat(200_000)}`);
const took = performance.now() - before;
console.log('after the stall');
await new Promise((resolve) => setTimeout(resolve, 20));
writeFileSync(process.argv[2]!, JSON.stringify({ took, fired }));
setTimeout(() => process.exit(0), 15_000);
