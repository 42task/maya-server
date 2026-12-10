import assert from 'node:assert/strict';
import test from 'node:test';
import { trends } from './play-trends.mjs';
const head = 'observed_from\tuntil_exclusive\td0\tcohort\tmetric\teligible_count\tmatched_count\tpct';
const row = (d,n,k) => ['2026-01-01','2026-01-22','2026-01-'+d,'first_run','play_d7',n,k,0].join('\t');
test('D7 weights counts, compares mature windows only and never fills missing baselines with zero', () => {
  const report = trends([head,row('01',10,5),row('08',1,1),row('14',99,0)].join('\n'));
  assert.match(report,/2026-01-08 至 2026-01-14\|5\/10 \(50.0%\)\|1\/100 \(1.0%\)\|-49.0/);
  assert.match(report,/沉默后七天回玩.*—\|—\|—/);
});
test('empty data, duplicate days and mixed snapshots cannot imply a change', () => {
  assert.match(trends(head),/暂无/);
  const r = row('01',1,1);
  assert.throws(() => trends([head,r,r].join('\n')));
  assert.throws(() => trends([head,r,row('02',1,0).replace('01-22','01-23')].join('\n')));
});
test('first-week returns and exact seventh-day returns use separate numerators', () => {
  const report = trends([head,row('01',10,2),row('01',10,7).replace('play_d7','play_d1_7')].join('\n'));
  assert.match(report,/眼镜第七日回玩.*2\/10 \(20.0%\)/);
  assert.match(report,/首局后七天内回玩.*7\/10 \(70.0%\)/);
  assert.equal(report.split('\n').filter(line => line.startsWith('|')).length, 7);
});
