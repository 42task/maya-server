'use strict';

// Uses the same admin session, request generation and text-only DOM helpers as admin.js.
function showStatistics(content, head) {
  const dayMs = 86400000;
  const isoDay = time => new Date(time).toISOString().slice(0, 10);
  const today = () => isoDay(Date.now() + 8 * 3600000);
  const offset = (day, days) => isoDay(Date.parse(day) + days * dayMs);
  const isDay = value => /^\d{4}-\d{2}-\d{2}$/.test(value) && Number.isFinite(Date.parse(value)) && isoDay(value) === value;
  const invalid = () => { throw new Error('统计数据格式异常，请重试。'); };
  const count = value => Number.isSafeInteger(value) && value >= 0 ? value : invalid();
  const number = value => count(value).toLocaleString('zh-CN');
  const percent = (part, total) => total ? (100 * part / total).toFixed(1) + '%' : '—';
  const rate = (part, total) => part === null ? '待观察' : number(part) + ' / ' + number(total) + ' · ' + percent(part, total);
  const row = values => {
    const tr = node('tr');
    tr.append(...values.map(value => typeof value === 'object' && value !== null ? value : cell(value)));
    return tr;
  };
  const panel = (title, note, body, summary) => {
    const section = node('section', 'stats-section');
    const scroll = body.children[0];
    if (scroll?.className === 'table-wrap') {
      scroll.tabIndex = 0;
      scroll.setAttribute('role', 'region');
      scroll.setAttribute('aria-label', title);
    }
    section.append(node('h3', '', title), node('p', 'muted', note));
    if (summary) section.append(summary);
    section.append(body);
    return section;
  };
  function cards(entries) {
    const grid = node('div', entries.length === 3 ? 'cards stats-three' : 'cards');
    for (const [label, value, note] of entries) {
      const card = node('article', 'stat');
      card.append(node('p', 'muted', label), node('strong', '', value));
      if (note) card.append(node('small', '', note));
      grid.append(card);
    }
    return grid;
  }

  const activity = [
    ['earners', '获成就人数'], ['achievements', '解锁成就数'], ['posts', '公开主题'], ['replies', '公开回复'], ['likes', '新增好友赞'],
  ];
  const followUps = [['d1', '次日回玩'], ['d7', '第 7 日回玩'], ['inactive7', '7 天未回玩']];

  function dayMap(entries, days) {
    if (!Array.isArray(entries)) invalid();
    const records = new Map();
    for (const entry of entries) {
      if (!days.includes(entry?.day) || records.has(entry.day)) invalid();
      records.set(entry.day, entry);
    }
    return records;
  }

  // Use interval totals for distinct players. Summing daily player counts would count returning players twice.
  function dailyPlay(days, daily, cohorts) {
    const series = [['players', '活跃人数'], ['runs', '有效局数'], ['first', '首局人数']];
    const entries = days.map(day => {
      const record = daily.get(day), first = cohorts.get(day);
      return { day, players: record ? count(record.players) : 0, runs: record ? count(record.runs) : 0,
        first: first ? count(first.players) : 0 };
    });
    const peaks = new Map(series.map(([key]) => [key, Math.max(1, ...entries.map(entry => entry[key]))]));
    const rows = entries.map(entry => row([entry.day, ...series.map(([key]) => {
      const td = cell(''), pair = node('div', 'stats-bar'), bar = node('progress');
      bar.max = peaks.get(key); bar.value = entry[key]; bar.setAttribute('aria-hidden', 'true');
      pair.append(bar, node('span', '', number(entry[key]))); td.append(pair);
      return td;
    })]));
    const chart = table(['日期', ...series.map(([, label]) => label)], rows, '区间内暂无有效结算。');
    chart.className += ' stats-trend';
    return chart;
  }

  function retention(cohorts) {
    const entries = [...cohorts.values()].sort((a, b) => b.day.localeCompare(a.day));
    const summary = followUps.map(([key, label]) => {
      let total = 0, matched = 0;
      for (const entry of entries) {
        if (entry[key] === null) continue;
        if (count(entry[key]) > count(entry.players)) invalid();
        total += entry.players; matched += entry[key];
      }
      return [label, percent(matched, total), total ? number(matched) + ' / ' + number(total) + ' 人' : '暂无完整观察日'];
    });
    const rows = entries.map(entry => row([entry.day, number(entry.players), ...followUps.map(([key]) => rate(entry[key], entry.players))]));
    return panel('首局后回玩', '按历史首次有效结算日分组。次日和第 7 日看当天是否再玩，7 天未回玩指随后七天均无有效结算。比例只计观察期已结束的组。',
      table(['首局日期', '首局人数', ...followUps.map(([, label]) => label)], rows, '区间内没有首次有效结算的玩家。'), cards(summary));
  }

  function report(data, days) {
    const daily = dayMap(data.daily, days), cohorts = dayMap(data.retention, days), actions = dayMap(data.activityDaily, days);
    const first = [...cohorts.values()].reduce((sum, entry) => sum + count(entry.players), 0);
    const view = node('div', 'stats-view');
    const totals = activity.map(([key, label]) => [label, number(data.activity?.[key])]);
    if (!count(data.players) && !count(data.runs) && !first && !activity.some(([key]) => data.activity[key])) {
      view.append(node('p', 'panel empty', '所选日期暂无有效结算、成就或社区记录。可调整日期后重新查询。'));
      return view;
    }
    view.append(panel('联网冲分', '按有效结算日统计，活跃人数在区间内去重。条形按各列峰值缩放。表内可滚动查看。',
      dailyPlay(days, daily, cohorts), cards([['活跃人数', number(data.players)], ['有效局数', number(data.runs)], ['首局人数', number(first)]])),
      retention(cohorts));
    const rows = days.map(day => row([day, ...activity.map(([key]) => number(actions.has(day) ? actions.get(day)[key] : 0))]));
    view.append(panel('养成与社区', '按解锁、发表和点赞日期统计。获成就人数在区间内去重。主题和回复只计当前公开内容。',
      table(['日期', ...activity.map(([, label]) => label)], rows, '区间内暂无记录。'), cards(totals)));
    return view;
  }

  let epoch = generation;
  const form = node('form', 'stats-filter'), feedback = node('p', 'error');
  const result = node('div', 'stats-result');
  feedback.hidden = true; feedback.setAttribute('role', 'alert');
  function dateInput(label) {
    const field = node('label', 'field', label), input = node('input');
    input.type = 'date'; input.required = true;
    field.append(input); form.append(field);
    return input;
  }
  const from = dateInput('开始日期'), to = dateInput('结束日期');
  function limits() {
    const end = today(), start = offset(end, -89);
    from.min = to.min = start; from.max = to.max = end;
    return { start, end };
  }
  function recent(length) {
    to.value = today(); from.value = offset(to.value, 1 - length);
  }
  const submit = button('查询', null, 'primary'); submit.type = 'submit';
  form.append(submit);
  for (const length of [7, 14, 30]) form.append(button('近 ' + length + ' 天', () => { recent(length); load(); }));
  form.addEventListener('submit', event => { event.preventDefault(); load(); });
  const range = node('p', 'footnote');
  const controls = node('div', 'stats-controls');
  controls.append(form, node('p', 'footnote', '可查最近 90 天，每次最多 31 天。'), feedback, range);
  content.replaceChildren(head, controls, result);
  async function load() {
    if (!signedIn || epoch !== generation) return;
    const { start, end } = limits(), first = from.value, last = to.value;
    if (!isDay(first) || !isDay(last) || first < start || last > end || first > last || last > offset(first, 30)) {
      feedback.textContent = '请选择最近 90 天内连续的 1 至 31 天，结束日期不能早于开始日期。';
      feedback.hidden = false;
      return;
    }
    feedback.hidden = true;
    const query = ++generation;
    epoch = query;
    range.textContent = first + ' 至 ' + last;
    result.setAttribute('aria-busy', 'true');
    result.replaceChildren(node('p', 'empty', '正在统计…'));
    try {
      const data = await request('/admin/statistics?from=' + first + '&to=' + last, { timeout: 30000 });
      if (!signedIn || query !== generation) return;
      if (data?.from !== first || data?.to !== last) invalid();
      const days = [];
      for (let day = last; day >= first; day = offset(day, -1)) days.push(day);
      result.replaceChildren(report(data, days));
    } catch (failure) {
      if (!signedIn || query !== generation) return;
      const error = node('p', 'error', failure.message); error.setAttribute('role', 'alert');
      result.replaceChildren(error, button('重试', load));
    } finally {
      if (query === generation) result.setAttribute('aria-busy', 'false');
    }
  }

  recent(14);
  return load();
}
