import test from 'node:test';
import assert from 'node:assert/strict';
import { metrics, weekWindow } from '../src/domain.ts';
test('China Monday boundary rolls weekly ranking exactly at Sunday 16:00 UTC', () => {
  assert.deepEqual(weekWindow(Date.parse('2026-12-06T15:59:59.999Z')), { start: '2026-11-29T16:00:00.000Z', end: '2026-12-06T16:00:00.000Z' });
  assert.deepEqual(weekWindow(Date.parse('2026-12-06T16:00:00.000Z')), { start: '2026-12-06T16:00:00.000Z', end: '2026-12-13T16:00:00.000Z' });
  assert.deepEqual(weekWindow(Date.parse('2027-01-01T04:00:00.000Z')), { start: '2026-12-27T16:00:00.000Z', end: '2027-01-03T16:00:00.000Z' });
});
test('only bounded twelve-round sprint scores enter this leaderboard', () => {
  const perfect = { score: 2880, attempted: 12, cleared: 12, maxCombo: 12, perfects: 11, durationMs: 60_000 };
  assert.deepEqual(metrics(perfect), perfect);
  for (const bad of [{ ...perfect, attempted: 13 }, { ...perfect, score: 2905 }, { ...perfect, perfects: 12 }, { ...perfect, score: 2879 }]) assert.throws(() => metrics(bad));
});
