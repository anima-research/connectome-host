import { describe, test, expect } from 'bun:test';
import { callerFrames, consoleAdapter, watchConsole, type ConsoleAdapter, type ConsoleSaid } from '../src/headless-console.js';

const ADAPTER_FILE = new URL('../src/headless-console.ts', import.meta.url).pathname;
const custom = Symbol.for('nodejs.util.inspect.custom');

function recorder(): { say: ConsoleAdapter; out: { stream: string; text: string }[]; all: () => string } {
  const out: { stream: string; text: string }[] = [];
  const say = consoleAdapter((stream, said) => { out.push({ stream, text: Buffer.from(said).toString('utf8') }); });
  return { say, out, all: () => out.map((o) => o.text).join('') };
}

describe('the headless console', () => {
  test("renders each call once, with Node's default limits as headless.log had them: a plain string argument is whole, what sits deeper in an object is cut (R1-1)", () => {
    const { say, all } = recorder();
    let deep: Record<string, unknown> = { bottom: 'reached' };
    for (let i = 0; i < 8; i++) deep = { down: deep };
    say.log!('long', 'a'.repeat(50_000), { text: 'x'.repeat(12_000), list: Array.from({ length: 150 }, (_, i) => i), deep });
    say.log!('%s', 'b'.repeat(20_000));
    const text = all();
    expect(text).toContain(` ${'a'.repeat(50_000)} `);
    expect(text).toContain(`${'b'.repeat(20_000)}\n`);
    expect(text).toContain(`'${'x'.repeat(10_000)}'... 2000 more characters`);
    expect(text).not.toContain('x'.repeat(10_001));
    expect(text).toContain('... 50 more items');
    expect(text).not.toContain(' 100,');
    expect(text).toContain('deep: { down: { down: [Object] } }');
    expect(text).not.toContain('reached');
  });

  test("an error that carries the request it failed on, as a provider's error does, is printed by its message and stack, not the request's conversation (R1-1)", () => {
    const { say, all } = recorder();
    const marker = 'CONVERSATION_TEXT_MARKER';
    const err = Object.assign(new Error('400 Bad Request: prompt is invalid'), {
      rawRequest: {
        model: 'a-model',
        messages: Array.from({ length: 2_000 }, (_, i) => ({ role: i % 2 ? 'assistant' : 'user', content: [{ type: 'text', text: `${marker} ${i}` }] })),
        system: [{ type: 'text', text: `${marker} system` }],
      },
    });
    say.error!('RetrievalModule: retrieval failed:', err);
    const text = all();
    expect(text).toContain('RetrievalModule: retrieval failed: Error: 400 Bad Request: prompt is invalid');
    expect(text).toContain('rawRequest: {');
    expect(text).not.toContain(marker);
    expect(text.length).toBeLessThan(10_000);
  });

  test('says each method on the stream Bun says it on', () => {
    const { say, out } = recorder();
    say.log!('l'); say.info!('i'); say.debug!('d'); say.dirxml!('x'); say.dir!({ a: 1 }); say.table!([{ a: 1 }]);
    say.count!(); say.trace!('t'); say.group!('g'); say.groupEnd!();
    say.warn!('w'); say.error!('e'); say.assert!(false, 'a'); say.time!('t'); say.timeLog!('t'); say.timeEnd!('t');
    expect(out.map((o) => o.stream)).toEqual([
      ...Array(9).fill('stdout'),
      ...Array(5).fill('stderr'),
    ]);
  });

  test('a method\'s layout: format directives, group indentation of every line, counts, assertions, timers, dir options and console.write', () => {
    const { say, out, all } = recorder();
    say.log!('%s=%d %j', 'key', 3, { z: 1 });
    say.group!('a group');
    say.error!('inside\nand its second line');
    say.group!();
    say.log!('deeper');
    say.groupEnd!();
    say.groupEnd!();
    say.groupEnd!();
    say.log!('out');
    say.count!('c'); say.count!('c'); say.countReset!('c'); say.count!('c'); say.count!(); say.countReset!('never');
    say.assert!(true, 'kept quiet'); say.assert!(false, 'failed %s', 'here'); say.assert!(false);
    say.dir!({ a: { b: { c: 1 } } }, { depth: 0 });
    say.dir!({ [custom]: () => 'its own inspect' });
    say.time!('t'); say.time!('t'); say.timeLog!('t', 'extra', 1); say.timeEnd!('t'); say.timeEnd!('t'); say.timeLog!('none');
    expect(say.write!('raw ', new Uint8Array([0x62, 0x0a]))).toBe(6);
    expect(() => say.write!(5)).toThrow('write() expects a string, ArrayBufferView, or ArrayBuffer');
    expect(() => say.write!()).toThrow(TypeError);
    const text = all().replace(/\[\d+\.\d{2}ms\]/g, '[N.NNms]');
    expect(text).toBe([
      'key=3 {"z":1}',
      'a group',
      '  inside',
      '  and its second line',
      '    deeper',
      'out',
      'c: 1', 'c: 2', 'c: 1', 'default: 1',
      'failed here', 'Assertion failed',
      '{ a: [Object] }',
      'its own inspect',
      '[N.NNms] t extra 1', '[N.NNms] t',
      'raw b',
      '',
    ].join('\n'));
    expect(out.at(-1)!.stream).toBe('stdout');
  });

  test('a table, laid out as Bun lays it out', () => {
    const { say, all } = recorder();
    say.table!([{ a: 1, b: 'two' }, 3, { a: { n: [1, 2] } }]);
    say.table!({ r1: { a: 1, b: 2 }, r2: { b: 'x' } }, ['b']);
    say.table!(new Map([['k', 1]]));
    say.table!(new Set(['s']));
    say.table!([]);
    say.table!('not tabular');
    expect(all()).toBe([
      '┌───┬─────────────────┬─────┬────────┐',
      '│   │ a               │ b   │ Values │',
      '├───┼─────────────────┼─────┼────────┤',
      '│ 0 │ 1               │ two │        │',
      '│ 1 │                 │     │ 3      │',
      '│ 2 │ { n: [ 1, 2 ] } │     │        │',
      '└───┴─────────────────┴─────┴────────┘',
      '┌────┬───┐',
      '│    │ b │',
      '├────┼───┤',
      '│ r1 │ 2 │',
      '│ r2 │ x │',
      '└────┴───┘',
      '┌───┬─────┬────────┐',
      '│   │ Key │ Values │',
      '├───┼─────┼────────┤',
      '│ 0 │ k   │ 1      │',
      '└───┴─────┴────────┘',
      '┌───┬────────┐',
      '│   │ Values │',
      '├───┼────────┤',
      '│ 0 │ s      │',
      '└───┴────────┘',
      '┌───┐',
      '│   │',
      '├───┤',
      '└───┘',
      'not tabular',
      '',
    ].join('\n'));
  });

  test('a table keeps its own Key and Values columns apart from properties of the same name', () => {
    const { say, all } = recorder();
    say.table!([{ Values: 'OBJECT_VALUE' }, 'PRIMITIVE_VALUE']);
    say.table!([{ Values: 'O' }, 'P'], ['Values']);
    say.table!(new Map([['k', 1]]), ['Key', 'Values']);
    expect(all()).toBe([
      '┌───┬──────────────┬─────────────────┐',
      '│   │ Values       │ Values          │',
      '├───┼──────────────┼─────────────────┤',
      '│ 0 │ OBJECT_VALUE │                 │',
      '│ 1 │              │ PRIMITIVE_VALUE │',
      '└───┴──────────────┴─────────────────┘',
      '┌───┬────────┐',
      '│   │ Values │',
      '├───┼────────┤',
      '│ 0 │ O      │',
      '│ 1 │        │',
      '└───┴────────┘',
      '┌───┬─────┬─────┬────────┬────────┐',
      '│   │ Key │ Key │ Values │ Values │',
      '├───┼─────┼─────┼────────┼────────┤',
      '│ 0 │ k   │     │        │ 1      │',
      '└───┴─────┴─────┴────────┴────────┘',
      '',
    ].join('\n'));
  });

  test('an empty Map\'s table has a Key column and no Values column, as Bun lays it out', () => {
    const { say, all } = recorder();
    say.table!(new Map());
    say.table!(new Map(), ['Key', 'Values']);
    say.table!(new Map(), ['a']);
    expect(all()).toBe([
      '┌───┬─────┐',
      '│   │ Key │',
      '├───┼─────┤',
      '└───┴─────┘',
      '┌───┬─────┬─────┬────────┐',
      '│   │ Key │ Key │ Values │',
      '├───┼─────┼─────┼────────┤',
      '└───┴─────┴─────┴────────┘',
      '┌───┬─────┬───┐',
      '│   │ Key │ a │',
      '├───┼─────┼───┤',
      '└───┴─────┴───┘',
      '',
    ].join('\n'));
  });

  test('empty and single-entry tables match Bun\'s own console.table', () => {
    const datas = `[
      [], {}, new Set(), new Map(),
      [1], [{ a: 1 }], [{}], { x: 1 }, { x: { a: 1 } },
      new Set([1]), new Set([{ a: 1 }]), new Map([['k', 1]]), new Map([['k', { a: 1 }]]),
    ]`;
    const lists: (unknown[] | undefined)[] = [undefined, [], ['a'], ['Key', 'Values'], ['Values']];
    const script = `for (const data of ${datas}) for (const only of ${JSON.stringify(lists.map((l) => l ?? null))}) `
      + 'only === null ? console.table(data) : console.table(data, only);';
    const bun = Bun.spawnSync([process.execPath, '-e', script], { env: { ...process.env, NO_COLOR: '1', FORCE_COLOR: '0' } });
    expect(bun.exitCode).toBe(0);
    const { say, all } = recorder();
    for (const data of eval(datas) as object[]) for (const only of lists) say.table!(data, only);
    expect(all()).toBe(bun.stdout.toString());
  });

  test('trace shows the caller\'s frames and none of its own, also when called from an inspect hook of a call it is rendering', () => {
    const { say, all } = recorder();
    function directCaller(): void { say.trace!('direct'); }
    function hookCaller(): void { say.log!({ [custom]: () => { say.trace!('nested'); return 'hooked'; } }); }
    directCaller();
    hookCaller();
    const text = all();
    expect(text).not.toContain(ADAPTER_FILE);
    expect(text).not.toContain('internal:util');
    const lines = text.split('\n');
    const direct = lines.indexOf('direct');
    expect(lines[direct + 1]).toMatch(/^ {6}at directCaller \(.*headless-console\.test\.ts:\d+:\d+\)$/);
    const nested = lines.indexOf('nested');
    expect(lines[nested + 1]).toMatch(/^ {6}at \[nodejs\.util\.inspect\.custom\] \(.*headless-console\.test\.ts:\d+:\d+\)$/);
    expect(lines[nested + 2]).toMatch(/^ {6}at hookCaller \(.*headless-console\.test\.ts:\d+:\d+\)$/);
    expect(lines.indexOf('hooked')).toBeGreaterThan(nested);
  });

  test('the frame filter drops the adapter\'s frames with the runtime frames that called into them from it, keeps other runtime frames, and keeps the stack limit', () => {
    const stack = [
      'Error',
      '    at hook (/app/a.ts:1:1)',
      '    at formatValue (internal:util/inspect:813:167)',
      '    at formatWithOptionsInternal (internal:util/inspect:1734:60)',
      `    at log (${ADAPTER_FILE}:120:5)`,
      '    at map (native:1:11)',
      '    at caller (/app/b.ts:2:2)',
      `    at ${ADAPTER_FILE}:9:9`,
      '    at outer (/app/c.ts:3:3)',
      '    at processTicksAndRejections (native:7:39)',
    ].join('\n');
    expect(callerFrames(stack, 10)).toEqual([
      '      at hook (/app/a.ts:1:1)',
      '      at map (native:1:11)',
      '      at caller (/app/b.ts:2:2)',
      '      at outer (/app/c.ts:3:3)',
    ]);
    expect(callerFrames(stack, 2)).toHaveLength(2);
    expect(callerFrames(stack, 0)).toEqual([]);
  });

  test('a call said from an inspect hook of another call is said first, as it would be with Bun\'s console', () => {
    const { say, out } = recorder();
    say.log!({ [custom]: () => { say.error!('first'); return 'second'; } });
    expect(out).toEqual([{ stream: 'stderr', text: 'first\n' }, { stream: 'stdout', text: 'second\n' }]);
  });

  test('what a watcher hears is the text that was printed, rendered once, with the time it was printed at, and console.write as a write that continues a line', () => {
    const printed: { text: string; at: string }[] = [];
    const say = consoleAdapter((_stream, said, at) => { printed.push({ text: String(said), at }); return printed.length * 100; });
    const heard: ConsoleSaid[] = [];
    const stop = watchConsole((said) => heard.push(said));
    let renders = 0;
    try {
      say.group!('g');
      say.error!('rendered', { [custom]: () => `${++renders}` });
      say.groupEnd!();
      say.write!('written ', new Uint8Array([0x6f, 0x6b, 0x0a]));
    } finally {
      stop();
    }
    say.warn!('after the watcher stopped');
    expect(renders).toBe(1);
    expect(heard).toEqual([
      { method: 'group', stream: 'stdout', text: 'g\n', at: printed[0]!.at, printed: 100, whole: true },
      { method: 'error', stream: 'stderr', text: '  rendered 1\n', at: printed[1]!.at, printed: 200, whole: true },
      { method: 'write', stream: 'stdout', text: 'written ok\n', at: printed[2]!.at, printed: 300, whole: false },
    ]);
    expect(printed.map((p) => p.text)).toEqual(['g\n', '  rendered 1\n', 'written ok\n', 'after the watcher stopped\n']);
  });

  test('a character console.write splits across writes reaches a watcher whole, even one that starts watching between them', () => {
    const say = consoleAdapter(() => {});
    say.write!(new Uint8Array([0xe2]));
    const heard: string[] = [];
    const stop = watchConsole(({ text }) => heard.push(text));
    try {
      say.write!(new Uint8Array([0x82, 0xac, 0x0a]));
      say.write!('plain\n');
    } finally {
      stop();
    }
    expect(heard).toEqual(['\u20ac\n', 'plain\n']);
  });
});
