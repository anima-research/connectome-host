import { expect, test } from 'bun:test';
import { AnswerQuotaMeter } from '../src/answer-quota-meter.js';
import { buildQuotaSnapshot, type PanelAppRef } from '../src/web/panel-data.js';

const app = (extra: Partial<PanelAppRef>): PanelAppRef =>
  ({ framework: {} as PanelAppRef['framework'], recipe: { agent: {} } as PanelAppRef['recipe'], ...extra });

test('no meter on a pay-per-token host: not a subscription', async () => {
  expect(await buildQuotaSnapshot(app({}))).toEqual({ subscription: false, windows: [] });
});

test('no meter on a gateway-held subscription: still a subscription, no windows', async () => {
  expect(await buildQuotaSnapshot(app({ quotaMeter: null, subscriptionUnmetered: true }))).toEqual({ subscription: true, windows: [] });
});

test('a read that failed with no message still answers with its error', async () => {
  const meter = (error: string | undefined) => ({
    provider: 'anthropic',
    refresh: async () => ({ provider: 'anthropic', windows: [], fetchedAt: 0, ...(error !== undefined ? { error } : {}) }),
    blockedUntil: () => null,
  }) as unknown as NonNullable<PanelAppRef['quotaMeter']>;
  expect(await buildQuotaSnapshot(app({ quotaMeter: meter('') }))).toMatchObject({ subscription: true, error: '' });
  expect(await buildQuotaSnapshot(app({ quotaMeter: meter(undefined) }))).not.toHaveProperty('error');
});

test('a meter fed by model answers says so, with the host clock its ages are counted from', async () => {
  const meter = new AnswerQuotaMeter({ credentialTag: () => '0', now: () => Date.now() - 60_000 });
  const none = await buildQuotaSnapshot(app({ quotaMeter: meter }));
  expect(none).toMatchObject({ subscription: true, windows: [], fromAnswers: true, missing: 'no-answer' });
  meter.observe([{ key: '5h', label: '5h', utilization: 12 }], '0');
  const read = await buildQuotaSnapshot(app({ quotaMeter: meter })) as { now: number; windows: Array<{ readAt: number }> };
  expect(read).not.toHaveProperty('missing');
  expect(Math.round((read.now - read.windows[0]!.readAt) / 1000)).toBe(60);
  meter.dispose();
});
