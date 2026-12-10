'use strict';

// Uses the same admin session, request generation and text-only DOM helpers as admin.js.
function showStatistics(content, head) {
  const dayMs = 86400000;
  const isoDay = time => new Date(time).toISOString().slice(0, 10);
  const today = () => isoDay(Date.now() + 8 * 3600000);
  const offset = (day, days) => isoDay(Date.parse(day) + days * dayMs);
  const isDay = value => /^\d{4}-\d{2}-\d{2}$/.test(value) && Number.isFinite(Date.parse(value)) && isoDay(value) === value;
  const eventNames = {
    home_view: '打开首页', board_view: '查看成绩周榜', board_more: '展开排行选项', prize_rules: '查看冠军规则',
    calendar_open: '打开打卡日历', album_open: '打开图鉴', first_build: '首次安装', goal_set: '设置目标',
  };
  const modeNames = ['战役', '挑战', '收藏'];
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
  const panel = (title, note, body) => {
    const section = node('section', 'stats-section');
    const scroll = body.children[0];
    if (scroll?.className === 'table-wrap') {
      scroll.tabIndex = 0;
      scroll.setAttribute('role', 'region');
      scroll.setAttribute('aria-label', title);
    }
    section.append(node('h3', '', title), node('p', 'muted', note), body);
    return section;
  };
  function cards(entries) {
    const grid = node('div', 'cards');
    for (const [label, value, note] of entries) {
      const card = node('article', 'stat');
      card.append(node('p', 'muted', label), node('strong', '', value));
      if (note) card.append(node('small', '', note));
      grid.append(card);
    }
    return grid;
  }

  // Native progress bars use numeric properties and work under the admin's no-inline-style CSP.
  function trend(days, daily, series, cutoff) {
    const records = new Map(daily.map(entry => [entry.day, entry]));
    const peaks = new Map(series.map(([key]) => [key, Math.max(1, ...daily.map(entry => count(entry[key])))]));
    const rows = days.map(day => {
      const values = series.map(([key]) => {
        if (cutoff && day < cutoff) return '已过保存期';
        const value = records.has(day) ? count(records.get(day)[key]) : 0;
        const td = cell(''), pair = node('div', 'stats-bar');
        const bar = node('progress');
        bar.max = peaks.get(key); bar.value = value; bar.setAttribute('aria-hidden', 'true');
        pair.append(bar, node('span', '', number(value))); td.append(pair);
        return td;
      });
      return row([day, ...values]);
    });
    const chart = table(['日期', ...series.map(([, label]) => label)], rows, '暂无记录。');
    chart.className += ' stats-trend';
    return chart;
  }
  function glassesView(data, days, end) {
    const view = node('div', 'stats-view'), cutoff = offset(end, -30);
    if (days[0] < cutoff) {
      view.append(node('p', 'panel empty', '所选日期已过眼镜记录的 30 天保存期。请选择更近的日期，或切换到小程序与回玩。'));
      return view;
    }
    const totals = key => data.truncated && data.modes.length >= 500 ? '—' : number(data.modes.reduce((sum, entry) => sum + count(entry[key]), 0));
    const mode = entry => modeNames[entry.mode] ?? '其他';
    view.append(node('p', 'muted', '来自自愿上报的眼镜玩法记录。按收到开局或尝试的日期归组，后续结果可补入。仅保存滚动 30 天，边界日可能不完整。'),
      cards([['开局', number(data.plays)], ['关卡尝试', number(data.attempts)], ['自然结束', totals('naturalEnd')], ['主动退出', totals('quit')]]));
    if (days.at(-1) < cutoff) view.append(node('p', 'stats-warning', '部分日期已过保存期，眼镜汇总只包含仍可查询的记录。'));
    if (!data.plays && !data.attempts) {
      view.append(node('p', 'panel empty', '所选日期没有可用的眼镜记录。请检查保存期或调整日期。'));
      return view;
    }
    if (data.truncated) view.append(node('p', 'stats-warning', '游玩进程和关卡明细各显示最多 500 项。请缩短日期范围查看，进程不完整时不汇总结束和退出局数。'));
    view.append(panel('每日玩法', '离线补传可能延后。条形按各列峰值缩放，可在表内滚动查看。', trend(days, data.daily, [['plays', '开局'], ['attempts', '关卡尝试']], cutoff)),
      panel('游玩进程', '按版本和模式统计局数。尚未收到结束记录的局列为未知。',
        table(['版本', '模式', '开局', '开始首关', '首关有结果', '自然结束', '主动退出', '结束未知'],
          data.modes.map(entry => row([entry.build, mode(entry), ...['started', 'firstAttempt', 'firstResult', 'naturalEnd', 'quit', 'unknown'].map(key => number(entry[key]))])), '未收到开局记录。')));
    const stages = data.stages.map(entry => {
      const settled = count(entry.passed) + count(entry.failed) + count(entry.timedOut);
      const endless = ['endless-descent', 'endless-flight'].includes(entry.gameKey);
      return row([entry.gameKey, entry.stage, entry.tier, mode(entry), entry.build, number(entry.attempts),
        endless ? '—' : percent(entry.passed, settled),
        ...['passed', 'failed', 'timedOut', 'abandoned', 'unknown', 'helped', 'replayed'].map(key => number(entry[key]))]);
    });
    view.append(panel('关卡明细', '通过率按通过、失败和超时计算。无尽玩法或没有有效结果时显示横线。帮助和回看按尝试计数。',
      table(['玩法', '关位', '难度', '模式', '版本', '尝试', '通过率', '通过', '失败', '超时', '退出', '结果未知', '帮助', '回看'], stages, '未收到关卡尝试。')));
    return view;
  }
  function miniView(data, days) {
    const view = node('div', 'stats-view');
    function retentionCard(key, label) {
      let total = 0, matched = 0;
      for (const cohort of data.retention) {
        if (cohort[key] === null) continue;
        total += count(cohort.players); matched += count(cohort[key]);
      }
      return [label, percent(matched, total), total ? number(matched) + ' / ' + number(total) + ' 人' : '暂无完整观察日'];
    }
    view.append(node('p', 'muted', '排除管理员。小程序事件仅覆盖自愿开启统计且上报成功的玩家。眼镜回玩单独按有效联网结算统计。'),
      cards([['上报玩家', number(data.users), '区间内去重'], ['小程序事件', number(data.events), '同人同日同类计一次'],
        retentionCard('d1', '眼镜次日回玩'), retentionCard('d7', '眼镜第 7 日回玩')]));
    if (data.events) {
      view.append(panel('每日上报', '同一玩家可跨日出现。条形按各列峰值缩放，可在表内滚动查看。', trend(days, data.daily, [['users', '上报玩家'], ['events', '事件条数']])),
        panel('小程序事件', '不同事件的玩家可以重叠。', table(['事件', '上报玩家', '事件条数'], data.byEvent.map(entry =>
          row([Object.hasOwn(eventNames, entry.event) ? eventNames[entry.event] : entry.event, number(entry.users), number(entry.events)])), '没有上报事件。')));
    } else view.append(node('p', 'panel empty', '未收到小程序事件，仍可查看眼镜回玩。'));
    const cohorts = [...data.retention].sort((a, b) => b.day.localeCompare(a.day)).map(entry => row([entry.day, number(entry.players), rate(entry.d1, entry.players), rate(entry.d7, entry.players)]));
    view.append(panel('首局后的眼镜回玩', '按首次有效结算日分组。显示指定日期再次结算人数、首局人数和比例。汇总只计已完整观察的组，人数较少时请谨慎解读。',
      table(['首局日期', '首局人数', '次日回玩', '第 7 日回玩'], cohorts, '所选日期没有首次有效结算的玩家。')));
    return view;
  }

  let epoch = generation, source = 'glasses', views = null;
  const form = node('form', 'stats-filter'), feedback = node('p', 'error'), tabs = node('div', 'metric-tabs');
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
  tabs.setAttribute('role', 'group'); tabs.setAttribute('aria-label', '统计来源');
  const choices = [['glasses', '眼镜玩法'], ['mini', '小程序与回玩']].map(([id, label]) => {
    const option = button(label, () => { source = id; display(); });
    tabs.append(option);
    return { id, option };
  });
  function display() {
    for (const { id, option } of choices) option.setAttribute('aria-pressed', String(source === id));
    if (views) result.replaceChildren(views[source]);
  }
  const range = node('p', 'footnote');
  const controls = node('div', 'stats-controls');
  controls.append(form, node('p', 'footnote', '可查最近 90 天，每次最多 31 天。'), feedback, tabs, range);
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
    views = null;
    range.textContent = first + ' 至 ' + last;
    result.setAttribute('aria-busy', 'true');
    result.replaceChildren(node('p', 'empty', '正在统计…'));
    try {
      const data = await request('/admin/statistics?from=' + first + '&to=' + last, { timeout: 30000 });
      if (!signedIn || query !== generation) return;
      if (data?.from !== first || data?.to !== last || !Array.isArray(data.glasses?.daily) ||
          !Array.isArray(data.glasses.modes) || !Array.isArray(data.glasses.stages) ||
          !Array.isArray(data.mini?.daily) || !Array.isArray(data.mini.byEvent) || !Array.isArray(data.mini.retention)) invalid();
      const days = [];
      for (let day = last; day >= first; day = offset(day, -1)) days.push(day);
      views = { glasses: glassesView(data.glasses, days, end), mini: miniView(data.mini, days) };
      display();
    } catch (failure) {
      if (!signedIn || query !== generation) return;
      const error = node('p', 'error', failure.message); error.setAttribute('role', 'alert');
      result.replaceChildren(error, button('重试', load));
    } finally {
      if (query === generation) result.setAttribute('aria-busy', 'false');
    }
  }

  recent(14);
  display();
  return load();
}
