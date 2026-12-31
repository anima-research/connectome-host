// Opens the Chronicle store at argv[2] and holds it until killed: the other process a start finds the store locked by.
import { JsStore } from '@animalabs/chronicle';
JsStore.openOrCreate({ path: process.argv[2] });
process.stdout.write('held\n');
setInterval(() => {}, 1000);
