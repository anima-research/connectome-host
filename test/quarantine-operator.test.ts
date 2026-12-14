import { afterEach, expect, test } from 'bun:test';
import type { CompressionQuarantineInspection } from '@animalabs/context-manager';
import { answerQuarantineRequest, releasesSettled, type QuarantineAnswer } from '../src/quarantine-operator.js';
import { operatorWorkRunning, sessionChangesRunning } from '../src/session-switch.js';
import { SWITCH_QUIESCE_PREFIX } from '../src/update/contract.js';
import { quarantineAlarm, type QuarantineStatus } from '../src/web/quarantine-alert.js';
import { quarantinedFramework } from './quarantine-fixture.js';

const WAIVER_REQUESTED = 'compression quarantine EMPTY; an operator\'s waiver was requested during this episode, which ' +
  'says neither that it emptied the quarantine nor that anything was compressed; alarm stands down.';

type Fixture = Awaited<ReturnType<typeof quarantinedFramework>>;
const open: Fixture[] = [];
afterEach(async () => {
  for (const fx of open.splice(0)) await fx.close();
});

async function held(): Promise<{ fx: Fixture; app: { framework: Fixture['framework']; stopping?: boolean; switching?: boolean };
  view: Extract<CompressionQuarantineInspection, { status: 'ok' }>; key: string; generation: string }> {
  const fx = await quarantinedFramework();
  open.push(fx);
  const app = { framework: fx.framework };
  const view = await answerQuarantineRequest(app, { op: 'inspect', agent: 'resident' }) as QuarantineAnswer &
    Extract<CompressionQuarantineInspection, { status: 'ok' }>;
  expect(view.status).toBe('ok');
  expect(view.records).toHaveLength(1);
  const record = view.records[0]!;
  expect(record.selectable).toBe(true);
  return { fx, app, view, key: record.key, generation: record.generation! };
}

const release = (agent: string, key: string, generation: string, binding: unknown) =>
  ({ op: 'release', agent, key, expectedGeneration: generation, expectedBinding: binding });

test('inspect answers the named agent\'s strategy\'s own view, and writes nothing', async () => {
  const { fx, app, view } = await held();
  expect(view).toEqual(fx.strategy.inspectCompressionRefusalQuarantine() as never);
  const one = await answerQuarantineRequest(app, { op: 'inspect', agent: 'resident', key: view.records[0]!.key, limit: 1 });
  expect(one).toMatchObject({ status: 'ok', totalRecords: 1, complete: true });
  // context-manager's own checks: no host-side key grammar.
  for (const asked of [{ key: 'all' }, { key: '*' }, { key: view.records[0]!.key.slice(0, 12) }, { limit: 0 }]) {
    expect(await answerQuarantineRequest(app, { op: 'inspect', agent: 'resident', ...asked })).toEqual({ status: 'invalidSelection' });
  }
  expect(fx.strategy.inspectCompressionRefusalQuarantine()).toMatchObject({ totalRecords: 1 });
});

test('only the named, loaded agent with a keyed strategy is asked: never the recipe\'s agent in its place', async () => {
  const { app } = await held();
  for (const agent of ['plain', 'missing', '', undefined]) {
    for (const op of ['inspect', 'release']) {
      const answer = await answerQuarantineRequest(app, { op, agent });
      expect(answer.status).toBe('refused');
    }
  }
  expect((await answerQuarantineRequest(app, { op: 'inspect', agent: 'plain' })).reason)
    .toBe("plain's strategy keeps no keyed compression quarantine");
  expect((await answerQuarantineRequest(app, { op: 'clear', agent: 'resident' })).status).toBe('refused');
  expect((await answerQuarantineRequest(app, null)).status).toBe('refused');
});

test('a release clears that one generation through the strategy, with no provider call, and only once', async () => {
  const { fx, app, view, key, generation } = await held();
  const calls = fx.calls();
  let working: boolean | undefined;
  const native = fx.strategy.releaseCompressionRefusalQuarantine.bind(fx.strategy);
  let dispatched = 0;
  fx.strategy.releaseCompressionRefusalQuarantine = async (selection) => {
    dispatched++;
    working = operatorWorkRunning(app);
    return native(selection);
  };
  expect(await answerQuarantineRequest(app, release('resident', key, generation, view.binding)))
    .toEqual({ status: 'released', key, generation, remainingRecords: 0 });
  expect(working).toBe(true);
  expect(operatorWorkRunning(app)).toBe(false);
  expect(fx.calls()).toBe(calls);
  expect(fx.strategy.inspectCompressionRefusalQuarantine()).toMatchObject({ status: 'ok', totalRecords: 0, records: [] });
  // The same release again finds nothing to clear: the strategy compares, the host keeps no receipt.
  expect(await answerQuarantineRequest(app, release('resident', key, generation, view.binding))).toEqual({ status: 'not-held' });
  expect(dispatched).toBe(2);
  // A release compresses nothing: the strategy's next tick asks the provider again.
  await fx.framework.getAgent('resident')!.getContextManager().tick();
  expect(fx.calls()).toBeGreaterThan(calls);
});

test('a release for another generation, another load or a malformed selection clears nothing', async () => {
  const { fx, app, view, key, generation } = await held();
  const asks = [
    release('resident', key, 'not-the-generation', view.binding),
    release('resident', key, generation, { ...view.binding, loadId: crypto.randomUUID() }),
    release('resident', key, generation, { ...view.binding, branch: 'elsewhere' }),
  ];
  for (const asked of asks) expect(await answerQuarantineRequest(app, asked)).toEqual({ status: 'stale' });
  for (const asked of [
    release('resident', 'all', generation, view.binding), release('resident', key, '', view.binding),
    release('resident', key, generation, null), release('resident', key, generation, 'binding'),
  ]) {
    expect(await answerQuarantineRequest(app, asked)).toEqual({ status: 'invalidSelection' });
  }
  expect(fx.strategy.inspectCompressionRefusalQuarantine()).toMatchObject({ totalRecords: 1 });
});

test('a release is refused while the host stops, switches sessions or is quiesced for a release switch, and the strategy isn\'t asked', async () => {
  const { fx, app, view, key, generation } = await held();
  let dispatched = 0;
  fx.strategy.releaseCompressionRefusalQuarantine = async () => { dispatched++; return { status: 'not-held' }; };
  const stopping = await answerQuarantineRequest({ ...app, stopping: true }, release('resident', key, generation, view.binding));
  expect(stopping).toEqual({ status: 'refused', reason: "resident's quarantine release refused: the host is stopping. Nothing changed." });
  const switching = await answerQuarantineRequest({ ...app, switching: true }, release('resident', key, generation, view.binding));
  expect(switching.status).toBe('refused');
  expect(switching.reason).toStartWith("resident's quarantine release refused: a session switch is under way.");
  const quiesced = { framework: new Proxy(app.framework, {
    get: (target, property) => property === 'getHostModeStatus'
      ? () => ({ ...target.getHostModeStatus(), quiesced: true, reason: `${SWITCH_QUIESCE_PREFIX}0.30.0` })
      : Reflect.get(target, property, target),
  }) };
  const whileQuiesced = await answerQuarantineRequest(quiesced, release('resident', key, generation, view.binding));
  expect(whileQuiesced.status).toBe('refused');
  expect(whileQuiesced.reason).toStartWith("resident's quarantine release refused: this host is quiesced for a release switch.");
  expect(dispatched).toBe(0);
  // Reads go on.
  expect((await answerQuarantineRequest({ ...app, switching: true }, { op: 'inspect', agent: 'resident' })).status).toBe('ok');
});

test('a release under way holds off a session switch, and a stop can wait for it to answer', async () => {
  const { fx, app, view, key, generation } = await held();
  const native = fx.strategy.releaseCompressionRefusalQuarantine.bind(fx.strategy);
  let unblock!: () => void;
  const blocked = new Promise<void>((resolve) => { unblock = resolve; });
  // As if waiting on its compression-state lock.
  fx.strategy.releaseCompressionRefusalQuarantine = async (selection) => { await blocked; return native(selection); };
  expect(releasesSettled(app)).toBeNull();
  const answering = answerQuarantineRequest(app, release('resident', key, generation, view.binding));
  // What /session switch reads before it starts one.
  expect(sessionChangesRunning(app)).toEqual(['quarantine release resident']);
  const stopWaits = releasesSettled(app);
  expect(stopWaits).not.toBeNull();
  let joined = false;
  void stopWaits!.then(() => { joined = true; });
  await new Promise((resolve) => setTimeout(resolve, 20));
  expect(joined).toBe(false);
  unblock();
  await stopWaits;
  expect(joined).toBe(true);
  expect(await answering).toMatchObject({ status: 'released', key, generation });
  expect(sessionChangesRunning(app)).toEqual([]);
  expect(releasesSettled(app)).toBeNull();
});

test('a release that throws is uncertain, keeps its error text in the log, and is never retried', async () => {
  const { fx, app, view, key, generation } = await held();
  let dispatched = 0;
  const failing = [
    async () => { dispatched++; throw new Error('write failed at /private/store/path'); },
    // One that throws before it returns a promise still ends the operator's work.
    () => { dispatched++; throw new Error('write failed at /private/store/path'); },
  ];
  for (const fail of failing) {
    fx.strategy.releaseCompressionRefusalQuarantine = fail as never;
    const logged: string[] = [];
    const answer = await answerQuarantineRequest(app, release('resident', key, generation, view.binding), (line) => logged.push(line));
    expect(answer.status).toBe('uncertain');
    expect(String(answer.reason)).not.toContain('/private/store/path');
    expect(logged).toEqual(["resident's quarantine release failed after it may have written: write failed at /private/store/path"]);
    expect(operatorWorkRunning(app)).toBe(false);
  }
  expect(dispatched).toBe(2);
});

test('the all-clear after a release says a waiver was requested, as context-manager does', async () => {
  const { fx, app, view, key, generation } = await held();
  const statuses: QuarantineStatus[] = [];
  (fx.strategy as unknown as { setQuarantineAlarmHandler(fn: (s: QuarantineStatus) => void): void })
    .setQuarantineAlarmHandler((status) => statuses.push(status));
  const manager = fx.framework.getAgent('resident')!.getContextManager();
  fx.answer('end_turn');
  // The alarm sounds for the record held: the record keeps the span from another attempt,
  // though the model would now answer.
  await manager.tick();
  expect(statuses.at(-1)?.count).toBe(1);
  expect((await answerQuarantineRequest(app, release('resident', key, generation, view.binding))).status).toBe('released');
  await manager.tick();
  const clear = statuses.find((status) => status.count === 0);
  expect(clear?.clearReason).toBe('operator-waiver-requested');
  expect(quarantineAlarm(clear!)).toEqual({
    kind: 'compression-quarantine-clear',
    message: WAIVER_REQUESTED,
    data: { count: 0, clearReason: 'operator-waiver-requested' },
  });
});

test('after a release whose write failed and a clear of another\'s, the all-clear claims no operator\'s release', async () => {
  const { fx, app, view, key, generation } = await held();
  const statuses: QuarantineStatus[] = [];
  (fx.strategy as unknown as { setQuarantineAlarmHandler(fn: (s: QuarantineStatus) => void): void })
    .setQuarantineAlarmHandler((status) => statuses.push(status));
  const manager = fx.framework.getAgent('resident')!.getContextManager();
  fx.answer('end_turn');
  await manager.tick();
  expect(statuses.at(-1)?.count).toBe(1);
  // The release's own write fails before its tombstone lands (a private method, patched only here).
  const writer = fx.strategy as unknown as { appendCompressionQuarantineEvent: (...args: unknown[]) => unknown };
  const append = writer.appendCompressionQuarantineEvent;
  writer.appendCompressionQuarantineEvent = () => { throw new Error('disk full'); };
  expect((await answerQuarantineRequest(app, release('resident', key, generation, view.binding))).status).toBe('uncertain');
  writer.appendCompressionQuarantineEvent = append;
  expect(fx.strategy.inspectCompressionRefusalQuarantine()).toMatchObject({ totalRecords: 1 });
  // Something else empties it: context-manager's own clear, not the operator's release.
  await fx.strategy.clearCompressionRefusalQuarantine(key);
  await manager.tick();
  const clear = statuses.find((status) => status.count === 0);
  expect(clear?.clearReason).toBe('operator-waiver-requested');
  const alert = quarantineAlarm(clear!);
  expect(alert.message).toBe(WAIVER_REQUESTED);
  expect(alert.message).not.toContain('after an operator\'s release');
});

test('a release sent again after an uncertain one is a new release, and can answer released', async () => {
  const { fx, app, view, key, generation } = await held();
  const native = fx.strategy.releaseCompressionRefusalQuarantine.bind(fx.strategy);
  fx.strategy.releaseCompressionRefusalQuarantine = async () => { throw new Error('connection to the store lost'); };
  expect((await answerQuarantineRequest(app, release('resident', key, generation, view.binding))).status).toBe('uncertain');
  fx.strategy.releaseCompressionRefusalQuarantine = native;
  expect(await answerQuarantineRequest(app, release('resident', key, generation, view.binding)))
    .toEqual({ status: 'released', key, generation, remainingRecords: 0 });
});

test('two agents whose managers share one strategy are refused before it is asked: its binding names no agent', async () => {
  const fx = await quarantinedFramework({ shared: true });
  open.push(fx);
  const app = { framework: fx.framework };
  // The strategy reads whichever manager initialized it last, and says so only by namespace.
  const own = fx.strategy.inspectCompressionRefusalQuarantine();
  expect(own.status).toBe('ok');
  const binding = (own as Extract<CompressionQuarantineInspection, { status: 'ok' }>).binding;
  expect(binding.namespace).toBe('agents/plain');
  let dispatched = 0;
  const native = fx.strategy.releaseCompressionRefusalQuarantine.bind(fx.strategy);
  fx.strategy.releaseCompressionRefusalQuarantine = async (selection) => { dispatched++; return native(selection); };
  for (const agent of ['resident', 'plain']) {
    const inspected = await answerQuarantineRequest(app, { op: 'inspect', agent });
    expect(inspected).toEqual({
      status: 'refused',
      reason: `${agent}'s strategy is also another agent's, so whose quarantine it reads can't be told. Nothing was asked of it.`,
    });
    const released = await answerQuarantineRequest(app, release(agent, 'c'.repeat(64), '83', binding));
    expect(released.status).toBe('refused');
  }
  expect(dispatched).toBe(0);
});

test('a binding naming another namespace than the agent\'s is refused, on inspect and on release', async () => {
  const { fx, app, view, key, generation } = await held();
  let dispatched = 0;
  fx.strategy.releaseCompressionRefusalQuarantine = async () => { dispatched++; return { status: 'not-held' }; };
  const elsewhere = { ...view.binding, namespace: 'agents/plain' };
  expect(await answerQuarantineRequest(app, release('resident', key, generation, elsewhere))).toEqual({
    status: 'refused',
    reason: 'resident\'s strategy reads "agents/plain", not resident\'s namespace "agents/resident". Nothing was released.',
  });
  expect(dispatched).toBe(0);
  const native = fx.strategy.inspectCompressionRefusalQuarantine.bind(fx.strategy);
  fx.strategy.inspectCompressionRefusalQuarantine = (options) => {
    const read = native(options);
    return read.status === 'ok' ? { ...read, binding: elsewhere } : read;
  };
  expect(await answerQuarantineRequest(app, { op: 'inspect', agent: 'resident' })).toEqual({
    status: 'refused',
    reason: 'resident\'s strategy reads "agents/plain", not resident\'s namespace "agents/resident". Its records aren\'t shown.',
  });
});

test('a read that throws is answered failed, with its text in the log only', async () => {
  const { fx, app } = await held();
  fx.strategy.inspectCompressionRefusalQuarantine = () => { throw new Error('read failed at /private/store/path'); };
  const logged: string[] = [];
  const answer = await answerQuarantineRequest(app, { op: 'inspect', agent: 'resident' }, (line) => logged.push(line));
  expect(answer).toEqual({ status: 'failed', reason: "resident's strategy couldn't be read; the host's log says why. Nothing was released." });
  expect(logged).toEqual(["resident's quarantine inspect failed before any release: read failed at /private/store/path"]);
});
