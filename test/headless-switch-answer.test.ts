import { expect, test } from 'bun:test';
import { answerToQuiesce, askedChild } from './switch-answer-child.js';

test('a fleet child with nothing in flight answers the switch\'s quiesce drained, with no work in flight beside it', async () => {
  const answer = await answerToQuiesce('quiet');
  expect(answer.ok).toBe(true);
  expect(answer.data).toMatchObject({ drained: true, activeTurnAgents: [], backgroundScripts: 0 });
  expect((answer.data as Record<string, unknown>).inFlight).toBeUndefined();
}, 20_000);

for (const [mode, named] of [
  ['credential', 'a credential action'],
  ['operator', 'an operator\'s work'],
  ['subagents', 'subagent runs'],
  ['switch-begun', 'a session switch'],
] as const) {
  test(`a fleet child with ${named} in flight says so in its answer to the switch's quiesce, beside the framework's drained`, async () => {
    const answer = await answerToQuiesce(mode);
    expect(answer.ok).toBe(true);
    expect(answer.data).toMatchObject({ drained: true, inFlight: [named] });
  }, 20_000);
}

test('a fleet child whose extension reports work names that extension, and since when, in its answer to the switch\'s quiesce', async () => {
  const answer = await answerToQuiesce('extension');
  expect(answer.ok).toBe(true);
  expect(answer.data).toMatchObject({
    drained: true, inFlight: [expect.stringMatching(/^work reported by extension "memory" \(since \d{4}-\S+Z\)$/)],
  });
}, 20_000);

const QUIESCE = { op: 'quiesce', to: '9.9.9', waitMs: 0 };
const HEARS = 'hears of work reported by extension "memory"';
const sinceIn = (answer: Record<string, unknown>): string =>
  /\(since (\S+)\)/.exec(String((answer.data as { inFlight?: string[] }).inFlight?.[0]))![1]!;

test('a fleet child starts "since when" anew, and logs its line again, for an update armed again for the same release, but not for each ask of one arming', async () => {
  const child = await askedChild('extension');
  try {
    const first = { ...QUIESCE, since: '2026-10-26T19:00:00.000Z' };
    const began = sinceIn(await child.ask(first));
    await Bun.sleep(20);
    expect(sinceIn(await child.ask(first))).toBe(began);
    expect(child.log().split(HEARS)).toHaveLength(2);
    await child.ask({ op: 'resume' });
    const again = await child.ask({ ...QUIESCE, since: '2026-10-26T20:00:00.000Z' });
    expect(sinceIn(again) > began).toBe(true);
    expect(child.log().split(HEARS)).toHaveLength(3);
  } finally {
    child.end();
  }
}, 20_000);

for (const [what, env, lines] of [
  ['is logged when it begins, once the log\'s interval has passed', { FIXTURE_WAIT_LOG_MS: '300' }, 2],
  ['soon after the first isn\'t logged at once', {}, 1],
] as const) {
  test(`a second wait for the same extension and the same request ${what}`, async () => {
    const child = await askedChild('extension-until-idle', env);
    try {
      const began = sinceIn(await child.ask(QUIESCE));
      child.extensionIdle(true);
      await Bun.sleep(600);
      expect((await child.ask(QUIESCE)).data).not.toHaveProperty('inFlight');
      child.extensionIdle(false);
      expect(sinceIn(await child.ask(QUIESCE))).toBe(began);
      child.extensionIdle(true);
      for (const wait of [0, 600]) {
        await Bun.sleep(wait);
        expect((await child.ask(QUIESCE)).data).not.toHaveProperty('inFlight');
      }
      child.extensionIdle(false);
      const again = sinceIn(await child.ask(QUIESCE));
      expect(again > began).toBe(true);
      await child.ask(QUIESCE);
      expect(child.log().split(HEARS)).toHaveLength(lines + 1);
      expect(child.log().includes(`${HEARS} (since ${again})`)).toBe(lines === 2);
    } finally {
      child.end();
    }
  }, 20_000);
}

test('a fleet child whose parent doesn\'t say when the update was armed, as an older one doesn\'t, still answers, and goes by the release', async () => {
  const child = await askedChild('extension');
  try {
    const began = sinceIn(await child.ask(QUIESCE));
    await Bun.sleep(20);
    expect(sinceIn(await child.ask(QUIESCE))).toBe(began);
    expect(sinceIn(await child.ask({ ...QUIESCE, since: 7 }))).toBe(began);
    expect(sinceIn(await child.ask({ ...QUIESCE, to: '9.9.10' })) > began).toBe(true);
  } finally {
    child.end();
  }
}, 20_000);

test('a fleet child whose extension\'s count can\'t be read answers the switch\'s quiesce as one with nothing in flight', async () => {
  const answer = await answerToQuiesce('extension-unreadable');
  expect(answer.ok).toBe(true);
  expect(answer.data).toMatchObject({ drained: true });
  expect((answer.data as Record<string, unknown>).inFlight).toBeUndefined();
}, 20_000);

test('a fleet child holding a text its framework refused says turn work is in flight in its answer to the switch\'s quiesce, though the framework reads drained', async () => {
  const answer = await answerToQuiesce('refused-text', [{ type: 'text', content: 'hello while the framework takes none' }]);
  expect(answer.ok).toBe(true);
  expect(answer.data).toMatchObject({ drained: true, inFlight: ['turn work'] });
}, 20_000);

test('a fleet child mid-turn answers the switch\'s quiesce undrained, naming the agent in its turn, and names no turn work beside it', async () => {
  const answer = await answerToQuiesce('mid-turn');
  expect(answer.ok).toBe(true);
  expect(answer.data).toMatchObject({ drained: false, activeTurnAgents: ['fixture'] });
  expect((answer.data as Record<string, unknown>).inFlight).toBeUndefined();
}, 20_000);
