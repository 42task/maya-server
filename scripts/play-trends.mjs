// Compare two adjacent, fully observed seven-day cohorts for each outcome.
import { readFile } from 'node:fs/promises';
import { pathToFileURL } from 'node:url';

const measures = [
  ['首局当天首页覆盖', 'first_run', 'home_observed_d0', 0],
  ['首页到首局', 'new_home', 'first_run_d0_6', 6],
  ['首局到首装', 'new_home', 'build_after_first_run_d0_6', 6],
  ['首页次日回访', 'home_view', 'home_d1', 1],
  ['眼镜次日回玩', 'first_run', 'play_d1', 1],
  ['眼镜第七日回玩', 'first_run', 'play_d7', 7],
  ['活跃后七天未玩', 'active_day', 'inactive_d1_7', 7],
  ['沉默后七天回玩', 'inactive', 'play_d8_14', 14],
  ['看周榜后七天回玩', 'board_view', 'play_d1_7', 7],
  ['设目标后七天回玩', 'goal_set', 'play_d1_7', 7],
];
function day(s) {
  const n = Date.parse(s);
  if (!Number.isFinite(n) || new Date(n).toISOString().slice(0,10) !== s) throw Error('日期无效');
  return n / 86400000;
}
const date = n => new Date(n * 86400000).toISOString().slice(0,10);
export function trends(tsv) {
  const [header, ...lines] = tsv.trim().split(/\r?\n/);
  if (header !== 'observed_from\tuntil_exclusive\td0\tcohort\tmetric\teligible_count\tmatched_count\tpct')
    throw Error('请输入 play-retention.mjs 导出的聚合表');
  if (!lines.length) return '暂无完整样本，无法比较。';
  const seen = new Set();
  const rows = lines.map(line => {
    const fields = line.split('\t');
    const [from, until, d, cohort, metric, n, k] = fields;
    const key = [d, cohort, metric].join('/');
    if (fields.length !== 8 || seen.has(key) || !/^\d+$/.test(n) || !/^\d+$/.test(k) ||
        !Number.isSafeInteger(+n) || +n < 1 || +k > +n || day(d) < day(from) || day(d) >= day(until))
      throw Error('重复行或计数、日期范围无效');
    seen.add(key);
    return { from, until, d: day(d), cohort, metric, n: +n, k: +k };
  });
  const { from, until } = rows[0];
  if (rows.some(r => r.from !== from || r.until !== until)) throw Error('请使用同一份快照');
  const out = ['北京时间，数据截至 ' + date(day(until)-1) + '。按人数或人日加权，差值仅供观察。',
    '| 指标 | 本期起点日范围 | 上期命中/样本 | 本期命中/样本 | 变化（百分点） |',
    '|---|---|---|---|---|'];
  for (const [name, cohort, metric, lag] of measures) {
    const end = day(until) - lag;
    function period(stop) {
      if (stop - 7 < day(from)) return null;
      let n = 0, k = 0;
      for (const r of rows) if (r.cohort === cohort && r.metric === metric && r.d >= stop-7 && r.d < stop) {
        n += r.n; k += r.k;
      }
      return n ? { pct: 100*k/n, label: k+'/'+n+' ('+(100*k/n).toFixed(1)+'%)' } : null;
    }
    const a = period(end-7), b = period(end);
    const delta = a && b ? (b.pct-a.pct).toFixed(1) : '—';
    out.push(['',name,date(end-7)+' 至 '+date(end-1),a?.label ?? '—',b?.label ?? '—',delta,''].join('|'));
  }
  return out.join('\n')+'\n\n— 表示观察期不足或没有样本。活跃和沉默按人日，其余按账号。首页及功能事件来自自愿参与者，不能据此推断因果。';
}
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try { console.log(trends(await readFile(process.argv[2] || 'artifacts/retention.tsv', 'utf8'))); }
  catch (error) { console.error(error.code ? '未读取到本地聚合报告。' : error.message); process.exitCode = 1; }
}
