import test from 'node:test';
import assert from 'node:assert/strict';
import { install, workshop } from '../src/workshop.ts';

function state(cleared: number, activeDays = 0, builds = '') {
  const all = { cleared, activeDays, runs: activeDays, bossCleared: 0, perfects: 0, maxCombo: 0, bestScore: 0 };
  return workshop({ all }, builds);
}

test('first daily settlement gives a choice even at zero, without awarding per attempt', () => {
  assert.equal(state(0).earned, 0);
  assert.equal(state(0, 1).earned, 1);
  assert.equal(state(0, 1).level, 2);
  assert.equal(state(8, 2).earned, 2);
});

test('part thresholds never double-spend and the level continues after all nine upgrades', () => {
  for (const [i, n] of [5, 18, 45, 85, 145, 230, 350, 520, 750].entries()) {
    assert.equal(state(n - 1).earned, i);
    assert.equal(state(n).earned, i + 1);
  }
  assert.throws(() => install(state(750, 0, 'LLL'), 'LLL', 'L'), { status: 409 });
  const complete = state(750, 0, 'LLLSSSPPP');
  assert.equal(complete.nextAt, null);
  assert.ok(state(1000).level > complete.level);
});
