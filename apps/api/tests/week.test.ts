import test from 'node:test';
import assert from 'node:assert/strict';
import { metrics, weekWindow } from '../src/domain.ts';
test('China Monday boundary rolls weekly ranking exactly at Sunday 16:00 UTC', () => {
  assert.deepEqual(weekWindow(Date.parse('2026-12-06T15:59:59.999Z')), { start: '2026-11-29T16:00:00.000Z', end: '2026-12-06T16:00:00.000Z' });
  assert.deepEqual(weekWindow(Date.parse('2026-12-06T16:00:00.000Z')), { start: '2026-12-06T16:00:00.000Z', end: '2026-12-13T16:00:00.000Z' });
  assert.deepEqual(weekWindow(Date.parse('2027-01-01T04:00:00.000Z')), { start: '2026-12-27T16:00:00.000Z', end: '2027-01-03T16:00:00.000Z' });
});
test('whole-run totals can continue beyond the original twelve-round opening', () => {
  const perfect = { score: 14, attempted: 12, cleared: 12, bossCleared: 1, maxCombo: 12, perfects: 11, durationMs: 60_000 };
  assert.deepEqual(metrics(perfect), perfect);
  const continued = { score: 106, attempted: 120, cleared: 90, bossCleared: 8, maxCombo: 24, perfects: 20, durationMs: 8 * 86_400_000 };
  assert.deepEqual(metrics(continued), continued);
  for (const bad of [{ ...perfect, attempted: 11 }, { ...perfect, cleared: 13 }, { ...perfect, perfects: 13 }, { ...perfect, score: 2880 }]) assert.throws(() => metrics(bad));
});
