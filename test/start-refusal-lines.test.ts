import { describe, expect, test } from 'bun:test';
import { StartRefusal, isFrameworkStartRefusal, refusalLines } from '../src/update/host.js';

/** What a refused start prints, decided without a host: the framework's refusals are known by name, and a cause the
 *  sentence doesn't carry is printed on one further line (#809). */
describe('a refused start', () => {
  test("the framework's refusal is known by its name, whatever class or copy of the package it came from", () => {
    const refusal = Object.assign(new Error('the agent registry (x) can\'t be read.'), { name: 'FrameworkStartRefusal' });
    expect(isFrameworkStartRefusal(refusal)).toBe(true);
    expect(isFrameworkStartRefusal(new Error('the agent registry (x) can\'t be read.'))).toBe(false);
    expect(isFrameworkStartRefusal(new TypeError('x'))).toBe(false);
    expect(isFrameworkStartRefusal('FrameworkStartRefusal')).toBe(false);
    expect(isFrameworkStartRefusal(new StartRefusal('[mcpl] x'))).toBe(false);
  });

  test("the lines printed: the sentence, and the cause's words where the sentence doesn't carry them", () => {
    const sentence = 'the agent registry (/d/dendrite-registry.json) can\'t be read. The framework doesn\'t start without it.';
    // The cause alone holds the reason: a second line, in parentheses, no stack.
    const bare = new Error(sentence, { cause: new SyntaxError('JSON Parse error: Unexpected EOF') });
    expect(refusalLines(bare)).toEqual([sentence, '(JSON Parse error: Unexpected EOF)']);
    // The sentence already carries it: one line.
    const carried = new Error(`the agent registry (/d/dendrite-registry.json) can't be read: EACCES: permission denied, open '/d/dendrite-registry.json'. The framework doesn't start without it.`, { cause: new Error("EACCES: permission denied, open '/d/dendrite-registry.json'") });
    expect(refusalLines(carried)).toEqual([carried.message]);
    // No cause, or a cause with nothing to say: one line.
    expect(refusalLines(new StartRefusal('[mcpl] the servers file x isn\'t valid JSON'))).toEqual(['[mcpl] the servers file x isn\'t valid JSON']);
    expect(refusalLines(new Error(sentence, { cause: new Error('') }))).toEqual([sentence]);
    expect(refusalLines(new Error(sentence, { cause: null }))).toEqual([sentence]);
    // A cause that isn't an Error is printed as text.
    expect(refusalLines(new Error(sentence, { cause: 'EISDIR' }))).toEqual([sentence, '(EISDIR)']);
  });
});
