'use strict';

const API_BASE = '/api/v1';
const GAME_ID = 'leqi-manufacturing';
const app = document.querySelector('#app');
const notice = document.querySelector('#notice');
const pageInfo = {
  overview: ['运营总览', '查看玩家、身份绑定与成绩提交情况。'],
  users: ['玩家', '展示最近 100 位玩家；手机号仅显示脱敏结果。'],
  runs: ['成绩', '展示最近 100 条已提交成绩；作废会重新计算玩家最佳成绩。'],
  leaderboard: ['排行榜', '按玩家最佳成绩排序，分数相同的玩家共享名次。'],
};
let currentPage = 'overview';
let leaderboardPeriod = 'all';
let generation = 0;
let signedIn = false;
let noticeTimer;

function node(tag, className = '', text) {
  const element = document.createElement(tag);
  if (className) element.className = className;
  if (text !== undefined) element.textContent = String(text);
  return element;
}
function button(text, handler, className = '') {
  const element = node('button', className, text);
  element.type = 'button';
  if (handler) element.addEventListener('click', handler);
  return element;
}
function notify(message) {
  clearTimeout(noticeTimer);
  notice.textContent = message;
  notice.hidden = false;
  noticeTimer = setTimeout(() => { notice.hidden = true; }, 4500);
}
async function request(path, { method = 'GET', body } = {}) {
  let response;
  try {
    response = await fetch(API_BASE + path, {
      method,
      credentials: 'same-origin',
      cache: 'no-store',
      headers: { Accept: 'application/json', ...(body === undefined ? {} : { 'Content-Type': 'application/json' }) },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
  } catch { throw new Error('网络连接失败，请稍后重试。'); }
  let data;
  try { data = await response.json(); } catch { throw new Error('服务响应异常，请稍后重试。'); }
  if (!response.ok) {
    const error = new Error(data?.error?.message || '操作未完成，请稍后重试。');
    error.status = response.status;
    if (response.status === 401 && signedIn) showLogin('登录已过期，请重新登录。');
    throw error;
  }
  return data;
}
function showLogin(message = '') {
  signedIn = false;
  generation++;
  document.querySelectorAll('dialog').forEach(dialog => dialog.close());
  const main = node('main', 'login');
  const form = node('form', 'login-card');
  form.append(node('p', 'eyebrow', '码鸭制造'), node('h1', '', '管理后台'), node('p', 'muted', '登录后管理玩家、查看成绩与排行榜。'));
  const label = node('label', 'field', '管理密码');
  const password = node('input');
  password.type = 'password'; password.name = 'password'; password.autocomplete = 'current-password'; password.required = true; password.minLength = 16;
  label.append(password);
  const error = node('div', 'error', message); error.hidden = !message; error.setAttribute('role', 'alert');
  const submit = button('登录', null, 'primary'); submit.type = 'submit';
  form.append(label, error, submit);
  let pending = false;
  form.addEventListener('submit', async event => {
    event.preventDefault();
    if (pending || !form.reportValidity()) return;
    pending = true; submit.disabled = true; password.disabled = true; error.hidden = true;
    const value = password.value; password.value = '';
    try { await request('/admin/login', { method: 'POST', body: { password: value } }); showShell(); }
    catch (failure) { error.textContent = failure.message; error.hidden = false; }
    finally { pending = false; submit.disabled = false; password.disabled = false; if (form.isConnected) password.focus(); }
  });
  main.append(form); app.replaceChildren(main); password.focus();
}
function showShell() {
  signedIn = true;
  const layout = node('main', 'layout');
  const header = node('header', 'header');
  const copy = node('div', 'header-copy'); copy.append(node('p', 'eyebrow', 'MAYA MANUFACTURING'), node('h1', '', '码鸭制造 · 管理后台'), node('small', '', '玩家身份与游戏成绩管理'));
  const logout = button('退出登录', async () => {
    logout.disabled = true;
    try { await request('/admin/logout', { method: 'POST', body: {} }); showLogin(); }
    catch (failure) { notify(failure.message); }
    finally { logout.disabled = false; }
  });
  header.append(copy, logout);
  const tabs = node('nav', 'tabs'); tabs.setAttribute('aria-label', '管理页面');
  for (const [key, [title]] of Object.entries(pageInfo)) {
    const tab = button(title, () => loadPage(key)); tab.dataset.page = key; tabs.append(tab);
  }
  const content = node('section'); content.id = 'content'; content.setAttribute('aria-live', 'polite');
  layout.append(header, tabs, content); app.replaceChildren(layout);
  loadPage(currentPage);
}
function cell(value, className = '') { return node('td', className, value ?? '—'); }
function date(value) {
  if (!value) return '—';
  const timestamp = new Date(value);
  return Number.isNaN(timestamp.valueOf()) ? '—' : new Intl.DateTimeFormat('zh-CN', { dateStyle: 'short', timeStyle: 'short', timeZone: 'Asia/Shanghai' }).format(timestamp);
}
function table(headers, rows, emptyText) {
  const panel = node('div', 'panel');
  if (!rows.length) { panel.append(node('p', 'empty', emptyText)); return panel; }
  const wrap = node('div', 'table-wrap');
  const element = node('table');
  const head = node('thead'), tr = node('tr');
  headers.forEach(title => { const th = node('th', '', title); th.scope = 'col'; tr.append(th); });
  head.append(tr);
  const body = node('tbody'); rows.forEach(row => body.append(row));
  element.append(head, body); wrap.append(element); panel.append(wrap); return panel;
}
function items(data) { if (!Array.isArray(data?.items)) throw new Error('服务返回的数据格式异常。'); return data.items; }
async function loadPage(page = currentPage) {
  if (!signedIn || !Object.hasOwn(pageInfo, page)) return;
  currentPage = page;
  const epoch = ++generation;
  const requestedPeriod = leaderboardPeriod;
  for (const tab of document.querySelectorAll('[data-page]')) {
    if (tab.dataset.page === page) tab.setAttribute('aria-current', 'page'); else tab.removeAttribute('aria-current');
  }
  const content = document.querySelector('#content');
  if (!content) return;
  const head = node('div', 'page-head'), title = node('div');
  const description = page === 'leaderboard'
    ? requestedPeriod === 'week' ? '北京时间周一 00:00 至下周一，每位玩家取本周最高分，并列共享名次。' : '按玩家历史最佳成绩排序，分数相同的玩家共享名次。'
    : pageInfo[page][1];
  title.append(node('h2', '', pageInfo[page][0]), node('p', 'muted', description));
  if (page === 'leaderboard') {
    const periods = node('div', 'period-tabs'); periods.setAttribute('role', 'group'); periods.setAttribute('aria-label', '排行榜周期');
    for (const [period, label] of [['all', '总榜'], ['week', '本周榜']]) {
      const option = button(label, () => { if (leaderboardPeriod !== period) { leaderboardPeriod = period; loadPage('leaderboard'); } });
      option.setAttribute('aria-pressed', String(requestedPeriod === period)); periods.append(option);
    }
    title.append(periods);
  }
  const refresh = button('刷新', () => loadPage(page)); refresh.disabled = true;
  head.append(title, refresh);
  const result = node('div'); result.append(node('p', 'empty', '正在加载…')); result.setAttribute('aria-busy', 'true');
  content.replaceChildren(head, result);
  try {
    const paths = { overview: '/admin/overview', users: '/admin/users?limit=100', runs: '/admin/runs?limit=100', leaderboard: '/leaderboard?gameId=' + GAME_ID + '&period=' + requestedPeriod + '&limit=100' };
    const data = await request(paths[page]);
    if (epoch !== generation || !signedIn) return;
    result.replaceChildren(renderPage(page, data));
  } catch (failure) {
    if (epoch !== generation || !signedIn) return;
    const error = node('div', 'error', failure.message); error.setAttribute('role', 'alert'); result.replaceChildren(error);
  } finally { refresh.disabled = false; result.setAttribute('aria-busy', 'false'); }
}
function renderPage(page, data) {
  if (page === 'overview') {
    const cards = node('div', 'cards');
    for (const [key, title] of [['users', '玩家总数'], ['verifiedUsers', '已验证手机号'], ['boundDevices', '已绑定眼镜'], ['submittedRuns', '已提交成绩']]) {
      const value = data[key];
      if (!Number.isSafeInteger(value) || value < 0) throw new Error('服务返回的统计格式异常。');
      const card = node('article', 'stat'); card.append(node('p', 'muted', title), node('strong', '', value.toLocaleString('zh-CN'))); cards.append(card);
    }
    return cards;
  }
  if (page === 'users') return table(['玩家 ID', '昵称', '手机号', '验证状态', '邀请人数', '注册时间', '眼镜会话'], items(data).map(user => {
    const row = node('tr');
    const action = cell('');
    action.append(button('撤销会话', () => revokeUser(user), 'danger'));
    row.append(cell(user.id, 'wrap'), cell(user.nickname || '未设置昵称', 'wrap'), cell(user.phoneMasked || '—'), cell(user.phoneVerified ? '已验证' : '未验证'), cell(user.invitedCount ?? 0, 'num'), cell(date(user.createdAt)), action);
    return row;
  }), '还没有玩家。');
  if (page === 'runs') return table(['成绩 ID', '玩家', '得分', '状态', '提交时间', '操作'], items(data).map(run => {
    const row = node('tr'), status = cell(''), action = cell('');
    status.append(node('span', run.status === 'void' ? 'badge void' : 'badge', run.status === 'void' ? '已作废' : '有效'));
    if (run.status === 'finished') action.append(button('作废成绩', () => voidRun(run), 'danger')); else action.textContent = '—';
    row.append(cell(run.id, 'wrap'), cell((run.nickname || '未设置昵称') + ' · ' + run.userId, 'wrap'), cell(run.score, 'num'), status, cell(date(run.createdAt)), action);
    return row;
  }), '还没有已提交的成绩。');
  return table(['名次', '玩家 ID', '昵称', '最佳成绩'], items(data).map(entry => {
    const row = node('tr'); row.append(cell(entry.rank, 'num'), cell(entry.userId, 'wrap'), cell(entry.nickname || '未设置昵称', 'wrap'), cell(entry.score, 'num')); return row;
  }), '排行榜暂无成绩。');
}
function mutationDialog({ title, description, submitText, reasonRequired, action, successText }) {
  const dialog = node('dialog');
  const form = node('form');
  const heading = node('h2', '', title); heading.id = 'mutation-title'; dialog.setAttribute('aria-labelledby', heading.id);
  form.append(heading, node('p', 'muted', description));
  let reason;
  if (reasonRequired) {
    const label = node('label', 'field', '作废理由'); reason = node('textarea'); reason.required = true; reason.maxLength = 256; reason.placeholder = '填写可供追溯的理由'; label.append(reason); form.append(label);
  }
  const error = node('div', 'error'); error.hidden = true; error.setAttribute('role', 'alert');
  const controls = node('div', 'dialog-actions'), cancel = button('取消', () => dialog.close()), submit = button(submitText, null, 'danger'); submit.type = 'submit';
  controls.append(cancel, submit); form.append(error, controls); dialog.append(form); document.body.append(dialog);
  let pending = false;
  dialog.addEventListener('cancel', event => { if (pending) event.preventDefault(); });
  dialog.addEventListener('close', () => dialog.remove(), { once: true });
  form.addEventListener('submit', async event => {
    event.preventDefault();
    if (pending || !form.reportValidity()) return;
    const text = reason?.value.trim();
    if (reason && !text) { reason.setCustomValidity('请填写作废理由。'); reason.reportValidity(); reason.setCustomValidity(''); return; }
    pending = true; cancel.disabled = true; submit.disabled = true; if (reason) reason.disabled = true; error.hidden = true;
    try { await action(text); dialog.close(); if (signedIn) { notify(successText); await loadPage(); } }
    catch (failure) { if (dialog.isConnected) { error.textContent = failure.message; error.hidden = false; } }
    finally { pending = false; cancel.disabled = false; submit.disabled = false; if (reason) reason.disabled = false; }
  });
  dialog.showModal();
  (reason || cancel).focus();
}
function voidRun(run) {
  mutationDialog({ title: '作废这条成绩？', description: '成绩 ' + run.id + '，得分 ' + run.score + '。原始记录会保留，排行榜将重新计算。', submitText: '确认作废', reasonRequired: true,
    action: reason => request('/admin/runs/' + encodeURIComponent(run.id) + '/void', { method: 'POST', body: { reason } }), successText: '成绩已作废，排行榜已更新。' });
}
function revokeUser(user) {
  mutationDialog({ title: '撤销玩家的眼镜会话？', description: (user.nickname || '未设置昵称') + '（' + user.id + '）的所有眼镜会话将失效，需要重新绑定后继续提交成绩。微信小程序登录和历史成绩会保留。', submitText: '确认撤销', reasonRequired: false,
    action: () => request('/admin/sessions/revoke-user', { method: 'POST', body: { userId: user.id } }), successText: '该玩家的眼镜会话已撤销。' });
}
async function boot() {
  try { await request('/admin/session'); showShell(); }
  catch (failure) { showLogin(failure.status === 401 ? '' : failure.message); }
}
boot();
