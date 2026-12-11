'use strict';

const API_BASE = '/api/v1';
const AVATAR_COS_ORIGIN = 'https://maya-avatars-1251022382.cos.ap-nanjing.myqcloud.com';
const GAME_ID = 'leqi-manufacturing';
const DESIGN_FEEDBACK_PATH = '/admin/design-feedback';
const DEFAULT_FEEDBACK_CATEGORY = 'discussion';
const feedbackCategories = {
  discussion: '综合讨论',
  gameplay: '提交玩法',
  idea: '游戏创意',
  bug: 'BUG 提交',
  improvement: '改进建议',
  playtest: '试玩反馈',
  help: '操作求助',
};
const ANNOUNCEMENTS_PATH = '/admin/announcements';
const app = document.querySelector('#app');
const notice = document.querySelector('#notice');
const pageInfo = {
  overview: ['运营总览', '查看玩家、身份绑定与成绩提交情况。'],
  statistics: ['数据统计', '仅汇总服务端业务记录，排除管理员。按北京时间统计，含起止日。今天的数据仍在更新。'],
  users: ['玩家', '展示最近 100 位玩家及已收集小游戏的独立纪录；手机号仅显示脱敏结果。'],
  runs: ['成绩', '展示最近 100 条已提交成绩；作废会重新计算玩家最佳成绩。'],
  leaderboard: ['排行榜', '按玩家最佳成绩排序，分数相同的玩家共享名次。'],
  feedbackBoard: ['设计师留言板', '查看已上墙的留言与回复，提交新的设计建议。'],
  designFeedback: ['留言审核', '查看设计留言板的留言与回复，处理待复核或审核失败的内容。'],
  announcements: ['通告', '管理小程序首页的官方通告。'],
};
const feedbackStatuses = {
  pending: '审核中',
  review: '待人工复核',
  error: '审核失败',
  approved: '已通过',
  rejected: '已拒绝',
};
const feedbackDecisions = {
  approve: { label: '通过', description: '通过后，这条内容将对小程序留言板的访客可见。', success: '已通过审核。' },
  reject: { label: '拒绝', description: '拒绝后，这条内容不会在小程序留言板展示。', success: '已拒绝。', className: 'danger' },
  retry: { label: '重新审核', description: '将这条内容重新提交给微信内容安全服务。', success: '已重新提交审核。' },
};
const feedbackSubmissionMessages = {
  pending: '已提交，可在「我的投稿」查看审核进度。',
  review: '已提交，等待人工复核。',
  error: '内容已保存，审核暂缓。',
  approved: '内容已通过审核并上墙。',
  rejected: '内容未通过审核，可在「我的投稿」查看。',
};
const announcementStatuses = {
  pending: ['审核中', '通告已保存，等待审核通过后发布。'],
  published: ['已发布', '通告已发布。'],
  review: ['待复核 · 未公开', '微信建议复核，通告尚未公开。'],
  rejected: ['未通过 · 未公开', '通告未通过审核，尚未公开。'],
  error: ['审核失败 · 未公开', '通告已保存，审核暂不可用。可在列表中重新审核。'],
};
let currentPage = 'overview';
let leaderboardPeriod = 'all';
let leaderboardMetric = 'score';
let feedbackQuery = '';
let feedbackCategoryFilter = '';
const leaderboardMetrics = {
  score: { label: '成绩榜', column: '最佳成绩', empty: '排行榜暂无成绩。',
    all: '按玩家历史最佳成绩排序，分数相同的玩家共享名次。',
    week: '北京时间周一 00:00 至下周一，每位玩家取本周最高分，并列共享名次。' },
  likes: { label: '点赞榜', column: '点赞人数', empty: '还没有好友点赞。',
    all: '按累计好友点赞人数排序，每位已登录好友对同一玩家只计一次，不能给自己点赞。',
    week: '北京时间周一 00:00 至下周一，统计本周新增好友点赞人数；同一好友对同一玩家只计一次，不能给自己点赞。' },
  invites: { label: '邀请榜', column: '有效邀请人数', empty: '还没有有效邀请。',
    all: '按累计有效邀请人数排序，受邀新玩家需验证手机号并首次成功绑定眼镜。',
    week: '北京时间周一 00:00 至下周一，统计本周首次完成手机号验证和眼镜绑定的受邀新玩家人数。' },
};
let generation = 0;
let signedIn = false;
let canManageAnnouncements = false;
let pendingAnnouncement = null;
let noticeTimer;
let loginFlow = null;
let loginView = null;
const LOGIN_CHALLENGES = '/admin/auth/challenges';
const REQUEST_TIMEOUT_MS = 15_000;
const QR_TIMEOUT_MS = 30_000;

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
async function boundedRequest(url, { method = 'GET', body, signal, timeout = REQUEST_TIMEOUT_MS, accept = 'application/json' } = {}, read) {
  if (signal?.aborted) throw new Error('请求已取消。');
  const controller = typeof AbortController === 'function' ? new AbortController() : null;
  let timer, cancel;
  const cancelled = new Promise((_resolve, reject) => {
    cancel = () => { clearTimeout(timer); reject(new Error('请求已取消。')); controller?.abort(); };
    signal?.addEventListener('abort', cancel, { once: true });
    timer = setTimeout(() => { reject(new Error('请求超时，请刷新后重试。')); controller?.abort(); }, timeout);
  });
  const operation = async () => {
    let response;
    try { response = await fetch(url, {
      method,
      credentials: 'same-origin',
      cache: 'no-store',
      redirect: 'error',
      signal: controller?.signal || signal,
      headers: { Accept: accept, ...(body === undefined ? {} : { 'Content-Type': 'application/json' }) },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    }); } catch { throw new Error('网络连接失败，请稍后重试。'); }
    return read(response);
  };
  try { return await Promise.race([operation(), cancelled]); }
  finally { clearTimeout(timer); signal?.removeEventListener('abort', cancel); }
}
async function request(path, { method = 'GET', body, signal, timeout } = {}) {
  const requestGeneration = generation, wasSignedIn = signedIn;
  const { response, data } = await boundedRequest(API_BASE + path, { method, body, signal, timeout }, async response => {
    let data;
    try { data = await response.json(); } catch { throw new Error('服务响应异常，请稍后重试。'); }
    return { response, data };
  });
  if (!response.ok) {
    const error = new Error(data?.error?.message || '操作未完成，请稍后重试。');
    error.status = response.status;
    error.code = data?.error?.code;
    if (response.status === 401 && wasSignedIn && signedIn && requestGeneration === generation) showLogin('登录已过期，请重新扫码登录。');
    throw error;
  }
  return data;
}
function stopLogin() {
  if (!loginFlow) return;
  clearTimeout(loginFlow.pollTimer);
  clearTimeout(loginFlow.clockTimer);
  loginFlow.controller?.abort();
  if (loginFlow.imageUrl) URL.revokeObjectURL(loginFlow.imageUrl);
  loginFlow.view.busy = false;
  loginFlow = null;
}
function currentLogin(flow) {
  return loginFlow === flow && flow.epoch === generation && !signedIn && !document.hidden;
}
function loginStatus(view, state, message) {
  view.status.dataset.state = state;
  view.status.textContent = message;
}
function finishLogin(flow, state, message) {
  if (!currentLogin(flow)) return;
  const view = flow.view;
  stopLogin(); generation++;
  view.qr.replaceChildren(node('p', 'muted', '请刷新二维码继续登录'));
  view.verification.hidden = true;
  view.expiry.textContent = '';
  view.refresh.disabled = false;
  loginStatus(view, state, message);
}
function failLogin(flow, message) {
  if (!currentLogin(flow)) return;
  const view = flow.view;
  finishLogin(flow, 'error', '二维码暂不可用');
  view.error.textContent = message;
  view.error.hidden = false;
}
function updateLoginClock(flow) {
  if (!currentLogin(flow)) return false;
  const seconds = Math.max(0, Math.ceil((flow.expiresAt - Date.now()) / 1000));
  if (!seconds) { finishLogin(flow, 'expired', '二维码已过期，请刷新后重新扫码。'); return false; }
  flow.view.expiry.textContent = '二维码将在 ' + seconds + ' 秒后失效';
  return true;
}
function loginClock(flow) {
  if (updateLoginClock(flow)) flow.clockTimer = setTimeout(() => loginClock(flow), 1000);
}
function qrSource(value) {
  if (typeof value !== 'string' || !value) throw new Error('二维码地址无效，请刷新后重试。');
  let url;
  try { url = new URL(value, window.location.origin); }
  catch { throw new Error('二维码地址无效，请刷新后重试。'); }
  if (url.origin !== window.location.origin || url.username || url.password || !['https:', 'http:'].includes(url.protocol)) throw new Error('二维码地址无效，请刷新后重试。');
  return url.pathname + url.search;
}
async function qrImage(source, signal) {
  return boundedRequest(source, { signal, timeout: QR_TIMEOUT_MS, accept: 'image/png, image/jpeg, application/json' }, async response => {
    if (!response.ok) {
      let data;
      try { data = await response.json(); } catch { throw new Error('二维码服务响应异常，请刷新后重试。'); }
      throw new Error(typeof data?.error?.message === 'string' ? data.error.message : '二维码暂不可用，请刷新后重试。');
    }
    const type = (response.headers.get('Content-Type') || '').split(';')[0].trim().toLowerCase();
    if (!['image/png', 'image/jpeg'].includes(type)) throw new Error('二维码响应不是有效图片，请刷新后重试。');
    let blob;
    try { blob = await response.blob(); } catch { throw new Error('二维码图片读取失败，请刷新后重试。'); }
    if (!blob.size || blob.size > 2 * 1024 * 1024) throw new Error('二维码图片无效，请刷新后重试。');
    return blob;
  });
}
async function pollLogin(flow) {
  if (!updateLoginClock(flow)) return;
  try {
    const data = await request(LOGIN_CHALLENGES + '/' + encodeURIComponent(flow.id), { signal: flow.controller?.signal });
    if (!currentLogin(flow)) return;
    const expiresAt = Date.parse(data?.expiresAt);
    if (!Number.isFinite(expiresAt)) throw new Error('登录状态无效，请刷新二维码重试。');
    flow.expiresAt = Math.min(flow.expiresAt, expiresAt);
    if (!updateLoginClock(flow)) return;
    if (data.status === 'confirmed') {
      flow.view.busy = true; flow.view.refresh.disabled = true;
      loginStatus(flow.view, 'confirmed', '手机已确认，正在登录…');
      const result = await request(LOGIN_CHALLENGES + '/' + encodeURIComponent(flow.id) + '/consume', { method: 'POST', body: {}, signal: flow.controller?.signal });
      if (!currentLogin(flow)) return;
      if (result?.ok !== true) throw new Error('登录未完成，请刷新二维码重试。');
      showShell(result);
      return;
    }
    const terminal = {
      expired: '二维码已过期，请刷新后重新扫码。',
      cancelled: '本次登录已取消，可刷新二维码重新登录。',
      consumed: '此二维码已使用，请刷新后重新登录。',
    };
    if (Object.hasOwn(terminal, data.status)) { finishLogin(flow, data.status, terminal[data.status]); return; }
    if (!['pending', 'scanned'].includes(data.status)) throw new Error('登录状态无效，请刷新二维码重试。');
    loginStatus(flow.view, data.status, data.status === 'scanned' ? '已扫码，请在小程序中核对并确认登录。' : '等待小程序扫码');
    flow.pollTimer = setTimeout(() => pollLogin(flow), 1500);
  } catch (failure) { failLogin(flow, failure.message); }
}
async function startLogin(view, message = '') {
  if (signedIn || loginView !== view || view.busy || document.hidden) return;
  stopLogin();
  const flow = { view, epoch: ++generation, controller: typeof AbortController === 'function' ? new AbortController() : null };
  loginFlow = flow;
  view.busy = true; view.refresh.disabled = true;
  view.verification.hidden = true; view.expiry.textContent = '';
  view.error.textContent = message; view.error.hidden = !message;
  view.qr.replaceChildren(node('p', 'muted', '正在生成二维码…'));
  loginStatus(view, 'creating', '正在准备小程序扫码登录');
  try {
    const data = await request(LOGIN_CHALLENGES, { method: 'POST', body: {}, signal: flow.controller?.signal });
    if (!currentLogin(flow)) return;
    if (typeof data?.id !== 'string' || !/^[a-zA-Z0-9_-]{1,128}$/.test(data.id) || !/^\d{6}$/.test(data.confirmationCode || '')) throw new Error('登录二维码信息无效，请刷新后重试。');
    flow.id = data.id; flow.expiresAt = Date.parse(data.expiresAt);
    if (!Number.isFinite(flow.expiresAt)) throw new Error('登录二维码有效期无效，请刷新后重试。');
    const source = qrSource(data.qrcodeUrl);
    if (!updateLoginClock(flow)) return;
    loginClock(flow);
    const blob = await qrImage(source, flow.controller?.signal);
    if (!currentLogin(flow) || !updateLoginClock(flow)) return;
    try { flow.imageUrl = URL.createObjectURL(blob); }
    catch { throw new Error('二维码图片无法显示，请刷新后重试。'); }
    const image = node('img'); image.alt = '使用码鸭制造小程序扫描的管理后台登录二维码'; image.width = 260; image.height = 260; image.referrerPolicy = 'no-referrer';
    image.addEventListener('error', () => failLogin(flow, '二维码加载失败，请刷新后重试。'));
    image.src = flow.imageUrl;
    view.qr.replaceChildren(image);
    view.code.textContent = data.confirmationCode;
    view.verification.hidden = false;
    view.busy = false; view.refresh.disabled = false;
    loginStatus(view, 'pending', '等待小程序扫码');
    flow.pollTimer = setTimeout(() => pollLogin(flow), 1500);
  } catch (failure) { failLogin(flow, failure.message); }
}
function showLogin(message = '') {
  stopLogin(); signedIn = false; generation++;
  feedbackQuery = '';
  feedbackCategoryFilter = '';
  canManageAnnouncements = false;
  pendingAnnouncement = null;
  clearTimeout(noticeTimer); notice.hidden = true;
  document.querySelectorAll('dialog').forEach(dialog => dialog.close());
  const main = node('main', 'login'), card = node('section', 'login-card');
  const title = node('h1', '', '管理后台'); title.id = 'admin-login-title'; card.setAttribute('aria-labelledby', title.id);
  card.append(node('p', 'eyebrow', '码鸭制造'), title, node('p', 'muted', '使用码鸭制造小程序扫码，在手机上核对来源和确认码后登录。'));
  const qr = node('div', 'login-qr');
  const source = node('p', 'login-source'); source.append(node('span', '', '登录来源'), node('strong', '', 'g.4mr.cn'));
  const verification = node('div', 'login-verification');
  const code = node('strong', 'login-code'); code.setAttribute('aria-label', '六位确认码');
  verification.append(node('span', 'muted', '请核对手机上的确认码'), code); verification.hidden = true;
  const status = node('p', 'login-status'); status.setAttribute('role', 'status');
  const expiry = node('p', 'login-expiry');
  const error = node('div', 'error'); error.hidden = true; error.setAttribute('role', 'alert');
  const view = { card, qr, verification, code, status, expiry, error, busy: false };
  const refresh = button('刷新二维码', () => startLogin(view), 'primary'); view.refresh = refresh;
  card.append(qr, source, verification, status, expiry, error, refresh, node('p', 'footnote', '仅已授权的管理员可确认登录。请勿确认并非本人发起的登录。'));
  main.append(card); app.replaceChildren(main); loginView = view;
  if (document.hidden) loginStatus(view, 'paused', '页面已暂停，请返回后刷新二维码。');
  else startLogin(view, message);
}
function pauseLogin() {
  if (signedIn) return;
  const view = loginView;
  stopLogin(); generation++;
  if (!view) return;
  view.qr.replaceChildren(node('p', 'muted', '请刷新二维码继续登录'));
  view.verification.hidden = true; view.expiry.textContent = '';
  view.refresh.disabled = false;
  loginStatus(view, 'paused', '页面已暂停，请返回后刷新二维码。');
}
document.addEventListener?.('visibilitychange', () => {
  if (document.hidden) pauseLogin();
  else if (!signedIn && !loginView) boot();
});
if (typeof window !== 'undefined') window.addEventListener?.('pagehide', pauseLogin);
function showShell(session) {
  stopLogin(); loginView = null; generation++;
  signedIn = true;
  canManageAnnouncements = session?.canManageAnnouncements === true;
  if (!canManageAnnouncements && currentPage === 'announcements') currentPage = 'overview';
  const layout = node('main', 'layout');
  const header = node('header', 'header');
  const copy = node('div', 'header-copy'); copy.append(node('p', 'eyebrow', 'MAYA MANUFACTURING'), node('h1', '', '码鸭制造 · 管理后台'), node('small', '', '玩家身份、游戏成绩与留言管理'));
  const logout = button('退出登录', async () => {
    logout.disabled = true;
    try { await request('/admin/logout', { method: 'POST', body: {} }); showLogin(); }
    catch (failure) { notify(failure.message); }
    finally { logout.disabled = false; }
  });
  header.append(copy, logout);
  const tabs = node('nav', 'tabs'); tabs.setAttribute('aria-label', '管理页面');
  for (const [key, [title]] of Object.entries(pageInfo)) {
    if (key === 'announcements' && !canManageAnnouncements) continue;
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
function playerCell(player) {
  const result = cell('', 'wrap'), identity = node('span', 'player-identity');
  if (typeof player.avatarUrl === 'string') {
    try {
      const url = new URL(player.avatarUrl, location.origin);
      const ownerId = String(player.id ?? player.userId ?? '');
      const ownCosPath = /^[1-9][0-9]{0,19}$/.test(ownerId) && new RegExp('^/avatars/' + ownerId + '/[a-f0-9]{64}\\.webp$').test(url.pathname);
      const approvedSource = (url.origin === AVATAR_COS_ORIGIN && ownCosPath) ||
        (url.origin === location.origin && /^\/api\/v1\/avatars\/[a-f0-9]{64}\.webp$/.test(url.pathname));
      if (approvedSource && !url.username && !url.password && !url.search && !url.hash) {
        const image = node('img', 'player-avatar'); image.src = url.href; image.alt = '';
        image.width = 32; image.height = 32; image.loading = 'lazy'; image.decoding = 'async'; image.referrerPolicy = 'no-referrer';
        image.addEventListener('error', () => { image.hidden = true; }, { once: true }); identity.append(image);
      }
    } catch { /* Missing or malformed optional avatars keep the player's name visible. */ }
  }
  identity.append(node('span', '', player.nickname || '未设置昵称')); result.append(identity); return result;
}
function minigameRecordsCell(records) {
  const result = cell('', 'minigame-records-cell');
  if (!Array.isArray(records)) {
    result.append(node('span', 'muted', '—'));
    return result;
  }
  const unlocked = records.filter(record => record && record.unlocked === true);
  if (!unlocked.length) {
    result.append(node('span', 'muted', '未解锁小游戏'));
    return result;
  }
  const list = node('ul', 'minigame-records');
  for (const record of unlocked) {
    const item = node('li', 'minigame-record');
    const title = typeof record.title === 'string' && record.title.trim() ? record.title.trim() : '未命名小游戏';
    const unit = typeof record.scoreUnit === 'string' && record.scoreUnit.trim()
      ? record.scoreUnit.trim() : record.id === 'endless-descent' ? '层' : record.id === 'endless-flight' ? '秒' : '分';
    const best = Number.isSafeInteger(record.bestScore) && record.bestScore >= 0
      ? `最高 ${record.bestScore.toLocaleString('zh-CN')} ${unit}` : '暂无纪录';
    item.append(node('span', 'minigame-record-title', title), node('span', 'minigame-record-best', best));
    list.append(item);
  }
  result.append(list);
  return result;
}
function cursorQuery(cursor) {
  return cursor ? '?cursor=' + encodeURIComponent(cursor) : '';
}
function requestFeedbackBoard(query, cursor) {
  if (!query) return request(DESIGN_FEEDBACK_PATH + '/board' + cursorQuery(cursor));
  return request(DESIGN_FEEDBACK_PATH + '/search', { method: 'POST', body: cursor ? { query, cursor } : { query } });
}
async function loadPage(page = currentPage) {
  if (!signedIn || !Object.hasOwn(pageInfo, page) || (page === 'announcements' && !canManageAnnouncements)) return;
  currentPage = page;
  if (page !== 'feedbackBoard') feedbackQuery = '';
  const requestedQuery = feedbackQuery;
  const requestedCategory = feedbackCategoryFilter;
  const epoch = ++generation;
  const requestedPeriod = leaderboardPeriod;
  const requestedMetric = leaderboardMetric;
  for (const tab of document.querySelectorAll('[data-page]')) {
    if (tab.dataset.page === page) tab.setAttribute('aria-current', 'page'); else tab.removeAttribute('aria-current');
  }
  const content = document.querySelector('#content');
  if (!content) return;
  const head = node('div', 'page-head'), title = node('div');
  const description = page === 'leaderboard'
    ? leaderboardMetrics[requestedMetric][requestedPeriod]
    : pageInfo[page][1];
  title.append(node('h2', '', pageInfo[page][0]), node('p', 'muted', description));
  if (page === 'statistics') {
    head.append(title);
    return showStatistics(content, head);
  }
  if (page === 'leaderboard') {
    const metrics = node('div', 'metric-tabs'); metrics.setAttribute('role', 'group'); metrics.setAttribute('aria-label', '排行榜类型');
    for (const [metric, { label }] of Object.entries(leaderboardMetrics)) {
      const option = button(label, () => { if (leaderboardMetric !== metric) { leaderboardMetric = metric; loadPage('leaderboard'); } });
      option.setAttribute('aria-pressed', String(requestedMetric === metric)); metrics.append(option);
    }
    const periods = node('div', 'period-tabs'); periods.setAttribute('role', 'group'); periods.setAttribute('aria-label', '排行榜周期');
    for (const [period, label] of [['all', '总榜'], ['week', '本周榜']]) {
      const option = button(label, () => { if (leaderboardPeriod !== period) { leaderboardPeriod = period; loadPage('leaderboard'); } });
      option.setAttribute('aria-pressed', String(requestedPeriod === period)); periods.append(option);
    }
    title.append(metrics, periods, node('p', 'footnote', '管理员和 root 不参与排名；相同分数或人数共享名次。'));
  }
  if (page === 'designFeedback') {
    const filter = node('label', 'feedback-category-filter', '按分类查看');
    const select = feedbackCategorySelect(requestedCategory, '待审核');
    select.id = 'feedback-category-filter';
    select.addEventListener('change', () => {
      if (epoch !== generation || !signedIn) return;
      feedbackCategoryFilter = select.value;
      loadPage(page);
      document.querySelector('#feedback-category-filter')?.focus();
    });
    filter.append(select);
    title.append(filter);
  }
  const refresh = button('刷新', () => loadPage(page)); refresh.disabled = true;
  head.append(title, refresh);
  const result = node('div'); result.append(node('p', 'empty', '正在加载…')); result.setAttribute('aria-busy', 'true');
  if (page === 'feedbackBoard') content.replaceChildren(head, feedbackSearchForm(requestedQuery), result);
  else content.replaceChildren(head, result);
  try {
    const paths = {
      overview: '/admin/overview',
      users: '/admin/users?limit=100',
      runs: '/admin/runs?limit=100',
      leaderboard: '/leaderboard?gameId=' + GAME_ID + '&metric=' + requestedMetric + '&period=' + requestedPeriod + '&limit=100',
      designFeedback: DESIGN_FEEDBACK_PATH + (requestedCategory ? '?category=' + encodeURIComponent(requestedCategory) + '&limit=100' : ''),
      announcements: ANNOUNCEMENTS_PATH,
    };
    const data = page === 'feedbackBoard' ? await requestFeedbackBoard(requestedQuery) : await request(paths[page]);
    if (epoch !== generation || !signedIn) return;
    if (page === 'leaderboard' && ((data.metric !== undefined && data.metric !== requestedMetric) || (data.period !== undefined && data.period !== requestedPeriod))) throw new Error('服务返回的排行榜类型或周期不匹配，请刷新后重试。');
    result.replaceChildren(renderPage(page, data, requestedMetric, requestedQuery));
  } catch (failure) {
    if (epoch !== generation || !signedIn) return;
    const error = node('div', 'error', failure.message); error.setAttribute('role', 'alert'); result.replaceChildren(error);
  } finally { refresh.disabled = false; result.setAttribute('aria-busy', 'false'); }
}
function renderPage(page, data, metric = 'score', query = '') {
  if (page === 'overview') {
    const cards = node('div', 'cards');
    for (const [key, title] of [['users', '玩家总数'], ['verifiedUsers', '已验证手机号'], ['boundDevices', '已绑定账号'], ['submittedRuns', '已提交成绩']]) {
      const value = data[key];
      if (!Number.isSafeInteger(value) || value < 0) throw new Error('服务返回的统计格式异常。');
      const card = node('article', 'stat'); card.append(node('p', 'muted', title), node('strong', '', value.toLocaleString('zh-CN'))); cards.append(card);
    }
    return cards;
  }
  if (page === 'users') return table(['玩家 ID', '昵称', '手机号', '验证状态', '邀请人数', '小游戏纪录', '注册时间', '眼镜会话'], items(data).map(user => {
    const row = node('tr');
    const action = cell('');
    action.append(button('撤销会话', () => revokeUser(user), 'danger'));
    row.append(cell(user.id, 'wrap'), playerCell(user), cell(user.phoneMasked || '—'), cell(user.phoneVerified ? '已验证' : '未验证'), cell(user.invitedCount ?? 0, 'num'), minigameRecordsCell(user.minigameRecords), cell(date(user.createdAt)), action);
    return row;
  }), '还没有玩家。');
  if (page === 'runs') return table(['成绩 ID', '玩家', '得分', '状态', '提交时间', '操作'], items(data).map(run => {
    const row = node('tr'), status = cell(''), action = cell('');
    status.append(node('span', run.status === 'void' ? 'badge void' : 'badge', run.status === 'void' ? '已作废' : '有效'));
    if (run.status === 'finished') action.append(button('作废成绩', () => voidRun(run), 'danger')); else action.textContent = '—';
    row.append(cell(run.id, 'wrap'), cell((run.nickname || '未设置昵称') + ' · ' + run.userId, 'wrap'), cell(run.score, 'num'), status, cell(date(run.createdAt)), action);
    return row;
  }), '还没有已提交的成绩。');
  if (page === 'feedbackBoard') return renderFeedbackBoard(data, query);
  if (page === 'designFeedback') return renderDesignFeedback(data);
  if (page === 'announcements') return renderAnnouncements(data);
  const board = leaderboardMetrics[metric];
  return table(['名次', '玩家 ID', '昵称', board.column], items(data).map(entry => {
    const row = node('tr'); row.append(cell(entry.rank, 'num'), cell(entry.userId, 'wrap'), playerCell(entry), cell(metric === 'score' ? entry.score : entry.count, 'num')); return row;
  }), board.empty);
}
function feedbackSearchForm(query) {
  const form = node('form', 'feedback-search');
  form.setAttribute('role', 'search');
  const label = node('label', 'sr-only', '标题、昵称或完整手机号');
  const input = node('input');
  input.id = 'feedback-search-query';
  input.type = 'search';
  input.required = true;
  input.autocomplete = 'off';
  input.spellcheck = false;
  input.placeholder = '标题、昵称或完整手机号';
  input.value = query;
  label.htmlFor = input.id;
  const search = button('搜索');
  search.type = 'submit';
  form.append(label, input, search);
  function refreshSearch(value) {
    feedbackQuery = value;
    loadPage('feedbackBoard');
    document.querySelector('#feedback-search-query')?.focus();
  }
  form.addEventListener('submit', event => {
    event.preventDefault();
    const value = input.value.trim();
    const error = shortTextError(value, '搜索词');
    if (error) { input.setCustomValidity(error); input.reportValidity(); input.setCustomValidity(''); return; }
    refreshSearch(value);
  });
  if (query) form.append(button('清除搜索', () => refreshSearch('')));
  return form;
}
function feedbackExcerpt(text, limit) {
  const characters = Array.from(text.trim().replace(/\s+/g, ' '));
  return characters.length > limit ? characters.slice(0, limit).join('') + '…' : characters.join('');
}
function feedbackTitle(item) {
  if (item.title) return item.title;
  const content = typeof item.content === 'string' ? item.content.trim() : '';
  const firstLine = content.split('\n', 1)[0].trim();
  return Array.from(firstLine).slice(0, 60).join('');
}
function feedbackParentContext(feedback) {
  if (typeof feedback.parentId !== 'string' || !feedback.parentId) return '';
  const reference = '原留言 #' + feedback.parentId;
  const parentContent = typeof feedback.parentContent === 'string' ? feedback.parentContent.trim() : '';
  return [reference, feedback.parentTitle, feedbackExcerpt(parentContent, 100)].filter(Boolean).join(' · ');
}
function feedbackStatusBadge(status) {
  const known = Object.hasOwn(feedbackStatuses, status);
  const badge = node('span', 'badge', known ? feedbackStatuses[status] : '未知状态');
  if (known) badge.dataset.status = status;
  return badge;
}
function feedbackCategoryBadge(category) {
  const key = Object.hasOwn(feedbackCategories, category) ? category : DEFAULT_FEEDBACK_CATEGORY;
  const badge = node('span', 'badge', feedbackCategories[key]);
  badge.dataset.category = key;
  return badge;
}
function feedbackCategorySelect(value, unfilteredLabel = '') {
  const select = node('select', 'feedback-category-select');
  const choices = Object.entries(feedbackCategories);
  if (unfilteredLabel) choices.unshift(['', unfilteredLabel]);
  for (const [key, label] of choices) {
    const option = node('option', '', label);
    option.value = key;
    select.append(option);
  }
  select.value = value;
  return select;
}
function renderDesignFeedback(data) {
  const rows = items(data).map(feedback => {
    const row = node('tr');
    const status = cell('');
    status.append(feedbackStatusBadge(feedback.status));

    const actions = node('div', 'feedback-actions');
    if (feedback.status === 'review') {
      for (const decision of ['approve', 'reject']) {
        const { label, className } = feedbackDecisions[decision];
        actions.append(button(label, () => decideDesignFeedback(feedback, decision), className));
      }
    } else if (feedback.retryable === true && ['error', 'pending'].includes(feedback.status)) {
      actions.append(button(feedbackDecisions.retry.label, () => decideDesignFeedback(feedback, 'retry')));
    }
    const actionCell = cell('—');
    if (actions.children.length) actionCell.replaceChildren(actions);
    const content = cell('', 'feedback-content');
    const parentContext = feedbackParentContext(feedback);
    const category = cell(parentContext ? '—' : '');
    if (!parentContext) category.append(feedbackCategoryBadge(feedback.category));
    if (parentContext) {
      const context = node('div', 'feedback-parent');
      context.append(node('span', 'badge', '回复'), node('small', '', parentContext));
      content.append(context);
    } else if (feedback.title) {
      content.append(node('strong', 'feedback-title', feedback.title));
    }
    content.append(node('p', '', feedback.content));
    row.append(cell(feedback.nickname || '未设置昵称', 'wrap'), content, cell(date(feedback.createdAt)), status, category, actionCell);
    return row;
  });
  return table(['昵称', '留言内容', '提交时间', '审核状态', '分类', '操作'], rows, '还没有留言。');
}
function feedbackEntry(item, { privateEntry = false, reply = false } = {}) {
  const entry = node('div', 'feedback-board-entry');
  const meta = node('div', 'feedback-board-meta');
  if (privateEntry) {
    meta.append(feedbackStatusBadge(item.status));
    const parent = feedbackParentContext(item);
    if (parent) meta.append(node('small', '', '回复 · ' + parent));
  } else {
    meta.append(node('strong', '', item.nickname || '未设置昵称'));
  }
  if (!reply) meta.append(feedbackCategoryBadge(item.category));
  meta.append(node('small', '', date(item.createdAt)));
  if (!reply) entry.append(node('h3', 'feedback-title', feedbackTitle(item)));
  entry.append(meta, node('p', 'feedback-board-text', item.content));
  return entry;
}
function nextPageCursor(value) {
  if (value == null) return null;
  if (typeof value !== 'string' || !value) throw new Error('服务返回的分页数据格式异常。');
  return value;
}
function pageControls(initialCursor, label, load, append) {
  let cursor = nextPageCursor(initialCursor);
  if (cursor === null) return null;

  const epoch = generation;
  const isCurrentPage = () => signedIn && generation === epoch;
  const controls = node('div', 'pagination');
  const status = node('p', 'muted');
  status.setAttribute('role', 'status');
  const more = button(label, async () => {
    if (more.disabled || cursor === null || !isCurrentPage()) return;
    more.disabled = true;
    more.textContent = '加载中…';
    status.textContent = '';
    try {
      const data = await load(cursor);
      if (!isCurrentPage()) return;
      const next = nextPageCursor(data?.nextCursor);
      if (next === cursor) throw new Error('分页未更新，请重试。');
      append(items(data));
      cursor = next;
      if (cursor === null) {
        more.hidden = true;
        status.textContent = '已全部加载。';
      }
    } catch (failure) {
      if (isCurrentPage()) status.textContent = failure.message;
    } finally {
      more.disabled = false;
      more.textContent = label;
    }
  });
  controls.append(more, status);
  return controls;
}
function appendUniqueItems(list, seen, entries, render) {
  for (const item of entries) {
    if (seen.has(item.id)) continue;
    list.append(render(item));
    seen.add(item.id);
  }
}
function renderFeedbackThread(item, canPost) {
  const thread = node('article', 'panel feedback-thread');
  thread.append(feedbackEntry(item));
  if (canPost) thread.append(button('回复', () => composeFeedback(item)));
  const visibleReplies = Array.isArray(item.replies) ? item.replies : [];
  const group = node('div', 'feedback-replies'), replies = node('div');
  const seen = new Set();
  group.setAttribute('aria-label', '已上墙的回复');
  const append = entries => appendUniqueItems(replies, seen, entries, reply => feedbackEntry(reply, { reply: true }));
  append(visibleReplies);
  const load = cursor => request(DESIGN_FEEDBACK_PATH + '/' + encodeURIComponent(item.id) + '/replies' + cursorQuery(cursor));
  const pager = pageControls(item.nextReplyCursor, '加载更多回复', load, append);
  if (visibleReplies.length || pager) {
    group.append(replies);
    if (pager) group.append(pager);
    thread.append(group);
  }
  return thread;
}
function renderFeedbackBoard(data, query) {
  const board = node('div', 'feedback-board');
  const canPost = data.canPost === true;
  if (canPost) {
    const controls = node('div');
    controls.append(button('写留言', () => composeFeedback(), 'primary'));
    board.append(controls);
  } else {
    board.append(node('p', 'muted', '使用已绑定眼镜的小程序账号登录后，可以留言和回复。'));
  }
  const mine = node('details', 'panel feedback-thread');
  mine.append(node('summary', '', '我的投稿'));
  if (Array.isArray(data.mine) && data.mine.length) {
    for (const item of data.mine) mine.append(feedbackEntry(item, { privateEntry: true, reply: Boolean(item.parentId) }));
  } else {
    mine.append(node('p', 'muted feedback-board-entry', '还没有投稿。'));
  }
  board.append(mine);

  const approved = items(data);
  if (!approved.length) {
    const empty = node('div', 'panel');
    empty.append(node('p', 'empty', query ? '没有符合条件的留言。' : '还没有已上墙的留言。'));
    board.append(empty);
    return board;
  }
  const threads = node('div', 'feedback-board'), seen = new Set();
  const append = entries => appendUniqueItems(threads, seen, entries, item => renderFeedbackThread(item, canPost));
  append(approved);
  board.append(threads);
  const pager = pageControls(data.nextCursor, '加载更多留言', cursor => requestFeedbackBoard(query, cursor), append);
  if (pager) board.append(pager);
  return board;
}
function bodyTextError(text, minimum) {
  const length = Array.from(text).length;
  return length < minimum || length > 500 || /[\p{Cc}\p{Cs}]/u.test(text.replace(/[\r\n\t]/g, ''))
    ? '请输入 ' + minimum + '–500 个有效字符。' : '';
}
function shortTextError(text, label) {
  return !text || Array.from(text).length > 60 || /[\p{Cc}\p{Cs}]/u.test(text)
    ? '请输入 1–60 个有效字符作为' + label + '。' : '';
}
function composeFeedback(parent) {
  const parentId = parent?.id;
  const parentContext = feedbackParentContext({ parentId, parentTitle: parent?.title, parentContent: parent?.content });
  const titleField = { label: '留言标题', placeholder: '输入 1–60 个字符', singleLine: true, error: text => shortTextError(text, '标题') };
  const contentField = { label: parent ? '回复内容' : '留言正文', placeholder: '输入 3–500 个字符', error: text => bodyTextError(text, 3) };
  let draft;
  mutationDialog({
    title: parent ? '回复留言' : '写留言',
    description: ['内容通过审核后会显示在设计师留言板。', parentContext].filter(Boolean).join('\n\n'),
    submitText: '提交审核',
    submitClass: 'primary',
    fields: parent ? [contentField] : [titleField, {
      label: '留言分类', input: feedbackCategorySelect(DEFAULT_FEEDBACK_CATEGORY),
      error: category => Object.hasOwn(feedbackCategories, category) ? '' : '请选择留言分类。',
    }, contentField],
    async action(...values) {
      const [title, category, content] = parent ? [undefined, undefined, values[0]] : values;
      if (!draft || draft.content !== content || draft.title !== title || draft.category !== category) {
        const submissionId = crypto.randomUUID();
        draft = parent ? { content, submissionId, parentId } : { title, category, content, submissionId };
      }
      try {
        const response = await request(DESIGN_FEEDBACK_PATH, { method: 'POST', body: draft });
        const status = response?.item?.status;
        if (!Object.hasOwn(feedbackSubmissionMessages, status)) throw new Error('提交结果未确认，请重试。');
        return feedbackSubmissionMessages[status];
      } catch (failure) {
        if (failure.code === 'DESIGN_FEEDBACK_SUBMISSION_CONFLICT') draft = null;
        throw failure;
      }
    },
  });
}
function announcementOutcome(response) {
  const status = response?.item?.status;
  if (!Object.hasOwn(announcementStatuses, status)) throw new Error('通告提交结果未确认，请重试。');
  return announcementStatuses[status][1];
}
function renderAnnouncement(item) {
  const article = node('article', 'panel announcement');
  const status = node('span', 'badge', Object.hasOwn(announcementStatuses, item.status) ? announcementStatuses[item.status][0] : '未知状态');
  status.dataset.status = item.status;
  const meta = node('div', 'announcement-meta');
  meta.append(status, node('small', '', '提交于 ' + date(item.createdAt)));
  if (item.status === 'published' && item.publishedAt) meta.append(node('small', '', '发布于 ' + date(item.publishedAt)));
  article.append(node('h3', '', item.title), meta, node('p', 'announcement-content', item.content));
  if (item.retryable === true) article.append(button('重新审核', () => retryAnnouncement(item)));
  return article;
}
function renderAnnouncements(data) {
  const board = node('div', 'announcement-list');
  const actions = node('div');
  actions.append(button('发布通告', composeAnnouncement, 'primary'));
  board.append(actions);
  const firstPage = items(data);
  if (!firstPage.length) {
    const empty = node('div', 'panel');
    empty.append(node('p', 'empty', '还没有通告。'));
    board.append(empty);
  }
  const entries = node('div', 'announcement-list');
  const seen = new Set();
  const append = page => appendUniqueItems(entries, seen, page, renderAnnouncement);
  append(firstPage);
  board.append(entries);
  const pager = pageControls(data.nextCursor, '加载更多通告', cursor => request(ANNOUNCEMENTS_PATH + cursorQuery(cursor)), append);
  if (pager) board.append(pager);
  return board;
}
function composeAnnouncement() {
  mutationDialog({
    title: '发布官方通告',
    description: '标题和正文通过微信审核后，通告将显示在小程序首页。',
    submitText: '提交审核',
    submitClass: 'primary',
    fields: [
      { label: '通告标题', placeholder: '输入 1–60 个字符', singleLine: true, error: text => shortTextError(text, '标题') },
      { label: '通告正文', placeholder: '输入 1–500 个字符', error: text => bodyTextError(text, 1) },
    ],
    async action(title, body) {
      const content = body.replace(/\r\n?/g, '\n');
      if (!pendingAnnouncement || pendingAnnouncement.title !== title || pendingAnnouncement.content !== content) {
        pendingAnnouncement = { title, content, submissionId: crypto.randomUUID() };
      }
      const draft = pendingAnnouncement;
      try {
        const outcome = announcementOutcome(await request(ANNOUNCEMENTS_PATH, { method: 'POST', body: draft }));
        if (pendingAnnouncement === draft) pendingAnnouncement = null;
        return outcome;
      } catch (failure) {
        if (failure.code === 'ANNOUNCEMENT_SUBMISSION_CONFLICT' && pendingAnnouncement === draft) pendingAnnouncement = null;
        throw failure;
      }
    },
  });
}
function retryAnnouncement(item) {
  mutationDialog({
    title: '重新审核这条通告？',
    description: '将「' + item.title + '」重新提交给微信内容安全服务。',
    submitText: '确认重新审核',
    submitClass: 'primary',
    action: async () => announcementOutcome(await request(ANNOUNCEMENTS_PATH + '/' + encodeURIComponent(item.id) + '/retry', {
      method: 'POST', body: {},
    })),
  });
}
function mutationDialog({ title, description, submitText, fields = [], action, successText, submitClass = 'danger' }) {
  const epoch = generation;
  const isCurrentPage = () => signedIn && epoch === generation;
  const dialog = node('dialog');
  const form = node('form');
  const heading = node('h2', '', title); heading.id = 'mutation-title'; dialog.setAttribute('aria-labelledby', heading.id);
  form.append(heading, node('p', 'muted', description));
  const inputs = fields.map(field => {
    const label = node('label', 'field', field.label);
    const input = field.input || node(field.singleLine ? 'input' : 'textarea');
    input.required = true;
    if (field.maxLength) input.maxLength = field.maxLength;
    if (field.placeholder) input.placeholder = field.placeholder;
    label.append(input);
    form.append(label);
    return { input, validate: field.error };
  });
  const error = node('div', 'error'); error.hidden = true; error.setAttribute('role', 'alert');
  const controls = node('div', 'dialog-actions'), cancel = button('取消', () => dialog.close()), submit = button(submitText, null, submitClass); submit.type = 'submit';
  controls.append(cancel, submit); form.append(error, controls); dialog.append(form); document.body.append(dialog);
  let pending = false;
  dialog.addEventListener('cancel', event => { if (pending) event.preventDefault(); });
  dialog.addEventListener('close', () => dialog.remove(), { once: true });
  form.addEventListener('submit', async event => {
    event.preventDefault();
    if (pending || !isCurrentPage() || !form.reportValidity()) return;
    const values = [];
    for (const { input, validate } of inputs) {
      const value = input.value.trim();
      const inputError = validate(value);
      if (inputError) { input.setCustomValidity(inputError); input.reportValidity(); input.setCustomValidity(''); return; }
      values.push(value);
    }
    pending = true; cancel.disabled = true; submit.disabled = true; error.hidden = true;
    for (const { input } of inputs) input.disabled = true;
    try {
      const outcome = await action(...values);
      dialog.close();
      if (isCurrentPage()) { notify(successText ?? outcome); await loadPage(); }
    }
    catch (failure) { if (isCurrentPage() && dialog.isConnected) { error.textContent = failure.message; error.hidden = false; } }
    finally {
      pending = false; cancel.disabled = false; submit.disabled = false;
      for (const { input } of inputs) input.disabled = false;
    }
  });
  dialog.showModal();
  (inputs[0]?.input || cancel).focus();
}
function voidRun(run) {
  mutationDialog({ title: '作废这条成绩？', description: '成绩 ' + run.id + '，得分 ' + run.score + '。原始记录会保留，排行榜将重新计算。', submitText: '确认作废',
    fields: [{ label: '作废理由', placeholder: '填写可供追溯的理由', maxLength: 256, error: text => text ? '' : '请填写作废理由。' }],
    action: reason => request('/admin/runs/' + encodeURIComponent(run.id) + '/void', { method: 'POST', body: { reason } }), successText: '成绩已作废，排行榜已更新。' });
}
function revokeUser(user) {
  mutationDialog({ title: '撤销玩家的眼镜会话？', description: (user.nickname || '未设置昵称') + '（' + user.id + '）的所有眼镜会话将失效，需要重新绑定后继续提交成绩。微信小程序登录和历史成绩会保留。', submitText: '确认撤销',
    action: () => request('/admin/sessions/revoke-user', { method: 'POST', body: { userId: user.id } }), successText: '该玩家的眼镜会话已撤销。' });
}
function decideDesignFeedback(feedback, decision) {
  const { label, description, success, className } = feedbackDecisions[decision];
  const parentContext = feedbackParentContext(feedback);
  mutationDialog({
    title: label + (parentContext ? '这条回复？' : '这条留言？'),
    description: [description, parentContext, feedback.title, feedback.content].filter(Boolean).join('\n\n'),
    submitText: '确认' + label,
    submitClass: className || 'primary',
    action: () => request(DESIGN_FEEDBACK_PATH + '/' + encodeURIComponent(feedback.id) + '/' + decision, {
      method: 'POST', body: {},
    }),
    successText: success,
  });
}
async function boot() {
  const epoch = ++generation;
  try {
    const session = await request('/admin/session');
    if (epoch === generation && !document.hidden) showShell(session);
  }
  catch (failure) { if (epoch === generation && !document.hidden) showLogin(failure.status === 401 ? '' : failure.message); }
}
boot();
