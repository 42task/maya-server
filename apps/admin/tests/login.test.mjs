import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { setImmediate } from 'node:timers/promises';
import { webcrypto } from 'node:crypto';
import vm from 'node:vm';
import test from 'node:test';

const source = await readFile(new URL('../public/admin.js', import.meta.url), 'utf8');
const challengePath = '/api/v1/admin/auth/challenges';

class Element {
  constructor(tag) { this.tag = tag; this.children = []; this.attributes = {}; this.dataset = {}; this.events = {}; this._text = ''; this.value = ''; }
  set textContent(value) { this.replaceChildren(); this._text = String(value); }
  get textContent() { return this._text + this.children.map(child => child.textContent).join(''); }
  get isConnected() { return this.tag === 'body' || this.parent?.isConnected === true; }
  append(...children) { for (const child of children) child.parent = this; this.children.push(...children); }
  replaceChildren(...children) {
    for (const child of this.children) child.parent = null;
    this._text = ''; this.children = []; this.append(...children);
  }
  remove() {
    if (!this.parent) return;
    this.parent.children = this.parent.children.filter(child => child !== this);
    this.parent = null;
  }
  showModal() { this.open = true; }
  close() { if (this.open) { this.open = false; this.events.close?.(); } }
  focus() {}
  reportValidity() { return true; }
  setCustomValidity(message) { this.validationMessage = message; }
  setAttribute(name, value) { this.attributes[name] = value; }
  removeAttribute(name) { delete this.attributes[name]; }
  addEventListener(name, callback) { this.events[name] = callback; }
  all() { return [this, ...this.children.flatMap(child => child.all())]; }
}

function harness({ manualImages = false } = {}) {
  let now = Date.parse('2026-12-08T03:00:00Z'), timerId = 0;
  const timers = new Map(), requests = [], imageRequests = [], createdUrls = [], revokedUrls = [], documentEvents = {}, windowEvents = {};
  class Clock extends Date { static now() { return now; } }
  class BrowserURL extends URL {
    static createObjectURL(blob) { const url = 'blob:https://g.4mr.cn/qr-' + (createdUrls.length + 1); createdUrls.push({ url, blob }); return url; }
    static revokeObjectURL(url) { revokedUrls.push(url); }
  }
  const body = new Element('body'), app = new Element('div'), notice = new Element('div');
  app.id = 'app'; notice.id = 'notice'; body.append(app, notice);
  const document = {
    body, hidden: false,
    createElement: tag => new Element(tag),
    querySelector: selector => body.all().find(element => element.id === selector.slice(1)),
    querySelectorAll: selector => body.all().filter(element => selector === '[data-page]' ? element.dataset.page : element.tag === selector),
    addEventListener: (name, callback) => { documentEvents[name] = callback; },
  };
  const window = { location: { origin: 'https://g.4mr.cn' }, addEventListener: (name, callback) => { windowEvents[name] = callback; } };
  const context = vm.createContext({
    document, window, Intl, Date: Clock, URL: BrowserURL, AbortController, crypto: webcrypto,
    setTimeout(callback, delay) { const id = ++timerId; timers.set(id, { at: now + delay, callback }); return id; },
    clearTimeout(id) { timers.delete(id); },
    // Deliberately allow an aborted request to resolve, exercising generation guards.
    fetch: (url, options) => new Promise(resolve => {
      const request = {
        url, options,
        respond(data, status = 200) { resolve({ ok: status >= 200 && status < 300, status, json: async () => data }); },
        respondImage(type = 'image/png', blob = new Blob(['image'], { type })) {
          resolve({ ok: true, status: 200, headers: { get: () => type }, blob: async () => blob });
        },
        respondWith(response) { resolve(response); },
      };
      if (url.endsWith('/qrcode')) {
        imageRequests.push(request);
        if (!manualImages) request.respondImage();
      } else requests.push(request);
    }),
  });
  vm.runInContext(source, context);
  const find = className => app.all().find(element => element.className === className);
  return {
    app, document, requests, imageRequests, timers, context, createdUrls, revokedUrls,
    find,
    state: () => find('login-status')?.dataset.state,
    image: () => app.all().find(element => element.tag === 'img'),
    refresh: () => app.all().find(element => element.tag === 'button' && element.textContent === '刷新二维码'),
    async respond(request, data, status) { request.respond(data, status); await setImmediate(); },
    challenge(id = 'first', lifetime = 30000) { return { id, expiresAt: new Date(now + lifetime).toISOString(), confirmationCode: id === 'second' ? '654321' : '012345', qrcodeUrl: challengePath + '/' + id + '/qrcode' }; },
    async boot401() {
      assert.equal(requests[0].url, '/api/v1/admin/session');
      await this.respond(requests[0], { error: { message: '请登录。' } }, 401);
      assert.equal(requests[1].url, challengePath);
      return requests[1];
    },
    async ready(id = 'first', lifetime = 30000) {
      const request = await this.boot401();
      const data = this.challenge(id, lifetime);
      await this.respond(request, data);
      return data;
    },
    async advance(milliseconds) {
      now += milliseconds;
      const due = [...timers].filter(([, timer]) => timer.at <= now).sort((a, b) => a[1].at - b[1].at);
      for (const [id, timer] of due) if (timers.delete(id)) timer.callback();
      await setImmediate();
    },
    hide() { document.hidden = true; documentEvents.visibilitychange(); },
    show() { document.hidden = false; documentEvents.visibilitychange(); },
    pagehide() { windowEvents.pagehide(); },
    signedIn: () => vm.runInContext('signedIn', context),
  };
}

test('401 boot creates a same-origin QR challenge with source and six-digit confirmation code', async () => {
  const h = harness();
  const create = await h.boot401();
  assert.equal(create.options.method, 'POST');
  assert.equal(create.options.body, '{}');
  assert.equal(create.options.credentials, 'same-origin');
  assert.equal(h.refresh().disabled, true);
  h.refresh().events.click();
  assert.equal(h.requests.length, 2, 'creating a challenge cannot create another concurrently');
  await h.respond(create, h.challenge());
  assert.equal(h.state(), 'pending');
  assert.equal(h.imageRequests[0].url, challengePath + '/first/qrcode');
  assert.equal(h.imageRequests[0].options.credentials, 'same-origin');
  assert.equal(h.image().src, h.createdUrls[0].url);
  assert.match(h.app.textContent, /g\.4mr\.cn/);
  assert.equal(h.find('login-code').textContent, '012345');
  assert.match(h.find('login-expiry').textContent, /30 秒/);
  assert.equal(h.app.all().some(element => element.tag === 'input'), false);
  assert.equal(h.timers.size, 2);
});

test('scanned and confirmed states consume once before opening the authenticated shell', async () => {
  const h = harness(), challenge = await h.ready();
  await h.advance(1500);
  assert.equal(h.requests[2].url, challengePath + '/first');
  await h.respond(h.requests[2], { status: 'scanned', expiresAt: challenge.expiresAt });
  assert.equal(h.state(), 'scanned');
  assert.match(h.app.textContent, /小程序中核对并确认/);
  await h.advance(1500);
  await h.respond(h.requests[3], { status: 'confirmed', expiresAt: challenge.expiresAt });
  const consume = h.requests[4];
  assert.equal(consume.url, challengePath + '/first/consume');
  assert.equal(consume.options.method, 'POST');
  assert.equal(consume.options.body, '{}');
  assert.equal(h.state(), 'confirmed');
  assert.equal(h.signedIn(), false);
  h.refresh().events.click();
  assert.equal(h.requests.length, 5);
  await h.respond(consume, { ok: true, canManageAnnouncements: true });
  assert.equal(h.signedIn(), true);
  assert.ok(h.app.all().some(element => element.dataset.page === 'announcements'));
  assert.equal(h.requests[5].url, '/api/v1/admin/overview');
  await h.respond(h.requests[5], { users: 0, verifiedUsers: 0, boundDevices: 0, submittedRuns: 0 });
  assert.equal(h.timers.size, 0);
  assert.deepEqual(h.revokedUrls, h.createdUrls.map(item => item.url));
  assert.match(h.app.textContent, /已绑定账号/);
});

test('expiry clears the old QR and polling until the user explicitly refreshes', async () => {
  const h = harness();
  await h.ready('first', 1000);
  await h.advance(1000);
  assert.equal(h.state(), 'expired');
  assert.equal(h.image(), undefined);
  assert.equal(h.timers.size, 0);
  assert.deepEqual(h.revokedUrls, h.createdUrls.map(item => item.url));
  assert.equal(h.requests.length, 2);
  assert.equal(h.refresh().disabled, false);
  h.refresh().events.click();
  assert.equal(h.requests[2].url, challengePath);
  await h.respond(h.requests[2], h.challenge('second'));
  assert.equal(h.state(), 'pending');
  assert.equal(h.find('login-code').textContent, '654321');
});

test('refresh cancels an outstanding poll and ignores its later confirmed response', async () => {
  const h = harness(), oldChallenge = await h.ready();
  await h.advance(1500);
  const oldPoll = h.requests[2];
  h.refresh().events.click();
  assert.equal(oldPoll.options.signal.aborted, true);
  await h.respond(h.requests[3], h.challenge('second'));
  const image = h.image();
  await h.respond(oldPoll, { status: 'confirmed', expiresAt: oldChallenge.expiresAt });
  assert.equal(h.requests.length, 4, 'an obsolete confirmed poll must not consume');
  assert.equal(h.image(), image);
  assert.equal(h.find('login-code').textContent, '654321');
  assert.equal(h.state(), 'pending');
});

test('a late create response cannot overwrite a new challenge after hiding and refreshing', async () => {
  const h = harness(), oldCreate = await h.boot401();
  h.hide();
  assert.equal(oldCreate.options.signal.aborted, true);
  h.show();
  assert.equal(h.requests.length, 2, 'returning to the page requires an explicit refresh');
  h.refresh().events.click();
  await h.respond(h.requests[2], h.challenge('second'));
  const image = h.image();
  await h.respond(oldCreate, h.challenge('first'));
  assert.equal(h.image(), image);
  assert.equal(h.find('login-code').textContent, '654321');
  assert.equal(h.timers.size, 2);
});

test('pagehide cancels timers and prevents a pending consume from opening the shell', async () => {
  const h = harness(), challenge = await h.ready();
  await h.advance(1500);
  await h.respond(h.requests[2], { status: 'confirmed', expiresAt: challenge.expiresAt });
  const consume = h.requests[3];
  h.pagehide();
  assert.equal(consume.options.signal.aborted, true);
  assert.equal(h.timers.size, 0);
  assert.deepEqual(h.revokedUrls, h.createdUrls.map(item => item.url));
  assert.equal(h.state(), 'paused');
  await h.respond(consume, { ok: true });
  assert.equal(h.signedIn(), false);
  assert.equal(h.requests.length, 4);
  await h.advance(60000);
  assert.equal(h.requests.length, 4);
});

test('hiding clears an outstanding poll and a stale response cannot restart it', async () => {
  const h = harness(), challenge = await h.ready();
  await h.advance(1500);
  const poll = h.requests[2];
  h.hide();
  assert.equal(h.timers.size, 0);
  await h.respond(poll, { status: 'pending', expiresAt: challenge.expiresAt });
  assert.equal(h.timers.size, 0);
  assert.equal(h.state(), 'paused');
  assert.equal(h.image(), undefined);
});

test('server terminal states stop polling and expose an explicit refresh', async t => {
  for (const status of ['cancelled', 'consumed', 'expired']) await t.test(status, async () => {
    const h = harness(), challenge = await h.ready();
    await h.advance(1500);
    await h.respond(h.requests[2], { status, expiresAt: challenge.expiresAt });
    assert.equal(h.state(), status);
    assert.equal(h.timers.size, 0);
    assert.equal(h.image(), undefined);
    assert.equal(h.refresh().disabled, false);
  });
});

test('safe service errors render as text and allow retry without a password fallback', async () => {
  const h = harness(), create = await h.boot401();
  const message = '管理员尚未配置，请联系服务管理员。<b>重试</b>';
  await h.respond(create, { error: { message } }, 503);
  assert.equal(h.state(), 'error');
  assert.equal(h.find('error').textContent, message);
  assert.equal(h.find('error').children.length, 0);
  assert.equal(h.timers.size, 0);
  assert.equal(h.app.all().some(element => element.tag === 'input'), false);
  h.refresh().events.click();
  await h.respond(h.requests[2], h.challenge());
  assert.equal(h.state(), 'pending');
  assert.equal(h.find('error').hidden, true);
});

test('QR image failures stop polling, and old image failures cannot affect a refreshed QR', async () => {
  const h = harness();
  await h.ready();
  const oldImage = h.image();
  h.refresh().events.click();
  await h.respond(h.requests[2], h.challenge('second'));
  oldImage.events.error();
  assert.equal(h.state(), 'pending');
  h.image().events.error();
  assert.equal(h.state(), 'error');
  assert.equal(h.find('error').textContent, '二维码加载失败，请刷新后重试。');
  assert.equal(h.timers.size, 0);
  assert.equal(h.image(), undefined);
});

test('QR sources outside this origin are rejected before creating an image', async () => {
  const h = harness(), create = await h.boot401();
  await h.respond(create, { ...h.challenge(), qrcodeUrl: 'https://other.example/qr.png' });
  assert.equal(h.state(), 'error');
  assert.match(h.find('error').textContent, /二维码地址无效/);
  assert.equal(h.image(), undefined);
  assert.equal(h.timers.size, 0);
});

test('a malformed consume response does not authenticate the browser', async () => {
  const h = harness(), challenge = await h.ready();
  await h.advance(1500);
  await h.respond(h.requests[2], { status: 'confirmed', expiresAt: challenge.expiresAt });
  await h.respond(h.requests[3], { ok: false });
  assert.equal(h.signedIn(), false);
  assert.equal(h.state(), 'error');
  assert.match(h.find('error').textContent, /登录未完成/);
  assert.equal(h.timers.size, 0);
});

test('a hanging create times out, enables refresh, and ignores a late successful response', async () => {
  const h = harness(), create = await h.boot401();
  await h.advance(15000);
  assert.equal(create.options.signal.aborted, true);
  assert.equal(h.state(), 'error');
  assert.match(h.find('error').textContent, /请求超时/);
  assert.equal(h.refresh().disabled, false);
  assert.equal(h.timers.size, 0);
  h.refresh().events.click();
  await h.respond(h.requests[2], h.challenge('second'));
  const image = h.image();
  await h.respond(create, h.challenge('first'));
  assert.equal(h.image(), image);
  assert.equal(h.find('login-code').textContent, '654321');
});

test('the request deadline also covers a stalled JSON response body', async () => {
  const h = harness(), create = await h.boot401();
  create.respondWith({ ok: true, status: 200, json: () => new Promise(() => {}) });
  await setImmediate();
  await h.advance(15000);
  assert.equal(h.state(), 'error');
  assert.match(h.find('error').textContent, /请求超时/);
  assert.equal(h.refresh().disabled, false);
  assert.equal(h.timers.size, 0);
});

test('a hanging status poll times out without retrying or consuming a later confirmation', async () => {
  const h = harness(), challenge = await h.ready();
  await h.advance(1500);
  const poll = h.requests[2];
  await h.advance(15000);
  assert.equal(poll.options.signal.aborted, true);
  assert.equal(h.state(), 'error');
  assert.equal(h.timers.size, 0);
  await h.respond(poll, { status: 'confirmed', expiresAt: challenge.expiresAt });
  await h.advance(60000);
  assert.equal(h.requests.length, 3);
  assert.equal(h.signedIn(), false);
});

test('a hanging consume times out and its late response cannot open the shell', async () => {
  const h = harness(), challenge = await h.ready();
  await h.advance(1500);
  await h.respond(h.requests[2], { status: 'confirmed', expiresAt: challenge.expiresAt });
  const consume = h.requests[3];
  await h.advance(15000);
  assert.equal(consume.options.signal.aborted, true);
  assert.equal(h.state(), 'error');
  assert.equal(h.refresh().disabled, false);
  assert.equal(h.timers.size, 0);
  await h.respond(consume, { ok: true });
  assert.equal(h.signedIn(), false);
  assert.equal(h.requests.length, 4);
});

test('a QR service error displays its safe message as text and waits for an explicit retry', async () => {
  const h = harness({ manualImages: true }), create = await h.boot401();
  await h.respond(create, h.challenge('first', 300000));
  const message = '管理员登录确认页尚未就绪，请检查小程序版本。<b>说明</b>';
  await h.respond(h.imageRequests[0], { error: { code: 'ADMIN_CODE_PAGE_NOT_READY', message } }, 503);
  assert.equal(h.state(), 'error');
  assert.equal(h.find('error').textContent, message);
  assert.equal(h.find('error').children.length, 0);
  assert.equal(h.createdUrls.length, 0);
  assert.equal(h.timers.size, 0);
  await h.advance(60000);
  assert.equal(h.imageRequests.length, 1);
  assert.equal(h.requests.length, 2);
  h.refresh().events.click();
  await h.respond(h.requests[2], h.challenge('second'));
  h.imageRequests[1].respondImage();
  await setImmediate();
  assert.equal(h.state(), 'pending');
});

test('successful QR responses accept only PNG or JPEG with a bounded nonempty body', async t => {
  for (const type of ['image/svg+xml', 'text/html', 'application/json']) await t.test(type, async () => {
    const h = harness({ manualImages: true }), create = await h.boot401();
    await h.respond(create, h.challenge());
    h.imageRequests[0].respondImage(type);
    await setImmediate();
    assert.equal(h.state(), 'error');
    assert.match(h.find('error').textContent, /不是有效图片/);
    assert.equal(h.createdUrls.length, 0);
    assert.equal(h.timers.size, 0);
  });
  for (const [name, blob] of [['empty', new Blob()], ['oversize', new Blob([new Uint8Array(2 * 1024 * 1024 + 1)])]]) await t.test(name, async () => {
    const h = harness({ manualImages: true }), create = await h.boot401();
    await h.respond(create, h.challenge());
    h.imageRequests[0].respondImage('image/png', blob);
    await setImmediate();
    assert.equal(h.state(), 'error');
    assert.match(h.find('error').textContent, /图片无效/);
    assert.equal(h.createdUrls.length, 0);
  });
  await t.test('JPEG', async () => {
    const h = harness({ manualImages: true }), create = await h.boot401();
    await h.respond(create, h.challenge());
    h.imageRequests[0].respondImage('image/jpeg');
    await setImmediate();
    assert.equal(h.state(), 'pending');
    assert.equal(h.createdUrls[0].blob.type, 'image/jpeg');
  });
});

test('QR network and body stalls have deadlines and cannot allocate an image after timing out', async t => {
  for (const phase of ['fetch', 'body']) await t.test(phase, async () => {
    const h = harness({ manualImages: true }), create = await h.boot401();
    await h.respond(create, h.challenge('first', 300000));
    const imageRequest = h.imageRequests[0];
    if (phase === 'body') {
      imageRequest.respondWith({ ok: true, status: 200, headers: { get: () => 'image/png' }, blob: () => new Promise(() => {}) });
      await setImmediate();
    }
    await h.advance(30000);
    assert.equal(imageRequest.options.signal.aborted, true);
    assert.equal(h.state(), 'error');
    assert.match(h.find('error').textContent, /请求超时/);
    assert.equal(h.refresh().disabled, false);
    assert.equal(h.timers.size, 0);
    if (phase === 'fetch') { imageRequest.respondImage(); await setImmediate(); }
    assert.equal(h.createdUrls.length, 0);
    await h.advance(60000);
    assert.equal(h.imageRequests.length, 1);
  });
});

test('a late QR response cannot replace a new image and blob URLs are revoked on refresh and hiding', async () => {
  const h = harness({ manualImages: true }), create = await h.boot401();
  await h.respond(create, h.challenge());
  const oldImage = h.imageRequests[0];
  h.hide(); h.show(); h.refresh().events.click();
  await h.respond(h.requests[2], h.challenge('second'));
  h.imageRequests[1].respondImage();
  await setImmediate();
  const currentImage = h.image();
  oldImage.respondImage();
  await setImmediate();
  assert.equal(h.image(), currentImage);
  assert.equal(h.createdUrls.length, 1);
  h.refresh().events.click();
  assert.deepEqual(h.revokedUrls, [currentImage.src]);
  await h.respond(h.requests[3], h.challenge());
  h.imageRequests[2].respondImage();
  await setImmediate();
  h.hide();
  assert.deepEqual(h.revokedUrls, h.createdUrls.map(item => item.url));
  assert.equal(h.timers.size, 0);
});

test('the Admin image CSP allows QR blobs and the exact avatar bucket', async () => {
  const nginx = await readFile(new URL('../nginx.conf', import.meta.url), 'utf8');
  assert.match(nginx, /img-src 'self' blob: https:\/\/maya-avatars-1251022382\.cos\.ap-nanjing\.myqcloud\.com;/);
});

const feedbackPath = '/api/v1/admin/design-feedback';
const createdAt = '2026-12-08T03:00:00.000Z';
const overview = { users: 0, verifiedUsers: 0, boundDevices: 0, submittedRuns: 0 };

function feedbackRow(id, status, retryable = false) {
  return { id: String(id), nickname: '留言作者', content: '第一行\n第二行', createdAt, status, retryable };
}

function click(root, title) {
  const option = root.all().find(element => element.tag === 'button' && element.textContent === title);
  assert.ok(option, 'button exists: ' + title);
  option.events.click();
}

async function openFeedbackQueue(entries) {
  const h = harness();
  await h.respond(h.requests[0], { ok: true });
  await h.respond(h.requests[1], overview);
  click(h.app, '留言审核');
  assert.equal(h.requests[2].url, feedbackPath);
  assert.equal(h.requests[2].options.credentials, 'same-origin');
  await h.respond(h.requests[2], { items: entries });
  return h;
}

async function openFeedbackBoard(data) {
  const h = harness();
  await h.respond(h.requests[0], { ok: true });
  await h.respond(h.requests[1], overview);
  click(h.app, '设计师留言板');
  assert.equal(h.requests[2].url, feedbackPath + '/board');
  assert.equal(h.requests[2].options.credentials, 'same-origin');
  await h.respond(h.requests[2], data);
  return h;
}

const parentNote = {
  id: 'a'.repeat(32), title: '<b>原留言标题</b>', nickname: '<b>作者</b>', content: '<img>已上墙原文', createdAt,
  replies: [{ id: 'b'.repeat(32), nickname: '回复者', content: '<script>已上墙回复', createdAt }],
};

test('the Admin board renders plain text threads and own statuses without offering an unbound account authoring', async () => {
  const legacyNote = { ...parentNote, id: 'c'.repeat(32), title: null, content: '旧帖第一句。\n还有正文', replies: [] };
  const ownReply = { ...feedbackRow(2, 'review'), title: null, parentId: parentNote.id, content: '我的回复' };
  const h = await openFeedbackBoard({ items: [{ ...parentNote, category: 'idea' }, legacyNote], mine: [feedbackRow(1, 'review'), ownReply], canPost: false });
  assert.match(h.app.textContent, /已绑定眼镜的小程序账号/);
  assert.match(h.app.textContent, /<b>作者<\/b>.*<img>已上墙原文.*<script>已上墙回复/u);
  assert.match(h.app.textContent, /我的投稿第一行待人工复核/);
  assert.deepEqual(h.app.all().filter(element => element.tag === 'h3').map(element => element.textContent), [
    '第一行', '<b>原留言标题</b>', '旧帖第一句。',
  ]);
  assert.deepEqual(h.app.all().filter(element => element.dataset.category).map(element => element.textContent), [
    '综合讨论', '游戏创意', '综合讨论',
  ]);
  assert.equal(h.app.all().some(element => ['img', 'b', 'script'].includes(element.tag)), false);
  assert.equal(h.app.all().some(element => element.tag === 'button' && ['写留言', '回复'].includes(element.textContent)), false);
});

test('bound Admin writes notes and replies with own cookie and reuses uncertain submission identifiers', async () => {
  const boardData = { items: [parentNote], mine: [], canPost: true };
  const h = await openFeedbackBoard(boardData);
  click(h.app, '写留言');
  let dialog = h.document.querySelectorAll('dialog')[0];
  let form = dialog.children[0];
  let field = dialog.all().find(element => element.tag === 'textarea');
  const titleField = dialog.all().find(element => element.tag === 'input');
  assert.ok(titleField);
  assert.equal(dialog.all().find(element => element.tag === 'select').value, 'discussion');
  const event = { preventDefault() {} };
  field.value = '字';
  titleField.value = '初始标题';
  await form.events.submit(event);
  assert.equal(h.requests.length, 3);
  field.value = '  🐤设计建议  ';
  titleField.value = '🐤'.repeat(61);
  await form.events.submit(event);
  assert.equal(h.requests.length, 3, 'titles longer than 60 Unicode characters are rejected');
  const title = '🐤'.repeat(60);
  titleField.value = '  ' + title + '  ';
  const uncertain = form.events.submit(event);
  await form.events.submit(event);
  assert.equal(h.requests.length, 4);
  const first = h.requests[3];
  const body = JSON.parse(first.options.body);
  assert.equal(first.url, feedbackPath);
  assert.equal(first.options.method, 'POST');
  assert.equal(first.options.credentials, 'same-origin');
  assert.deepEqual(body, { title, category: 'discussion', content: '🐤设计建议', submissionId: body.submissionId });
  assert.match(body.submissionId, /^[0-9a-f-]{36}$/);
  await h.respond(first, { error: { message: '结果未确认' } }, 503);
  await uncertain;
  assert.equal(field.value, '  🐤设计建议  ');
  assert.match(dialog.textContent, /结果未确认/);

  const retry = form.events.submit(event);
  assert.deepEqual(JSON.parse(h.requests[4].options.body), body);
  await h.respond(h.requests[4], { error: { message: '结果仍未确认' } }, 503);
  await retry;
  titleField.value = '修改后的标题';
  const edited = form.events.submit(event);
  const updatedBody = JSON.parse(h.requests[5].options.body);
  assert.equal(updatedBody.title, '修改后的标题');
  assert.equal(updatedBody.content, body.content);
  assert.notEqual(updatedBody.submissionId, body.submissionId, 'a title-only edit receives a new submission identifier');
  const item = { ...feedbackRow(1, 'review'), title: updatedBody.title, content: body.content, parentId: null };
  await h.respond(h.requests[5], { item });
  assert.equal(h.requests[6].url, feedbackPath + '/board');
  await h.respond(h.requests[6], { ...boardData, mine: [item] });
  await edited;
  assert.match(h.document.querySelector('#notice').textContent, /等待人工复核/);
  assert.match(h.app.textContent, /我的投稿修改后的标题待人工复核.*🐤设计建议/u);

  click(h.app, '回复');
  dialog = h.document.querySelectorAll('dialog')[0];
  form = dialog.children[0];
  field = dialog.all().find(element => element.tag === 'textarea');
  assert.equal(dialog.all().some(element => ['input', 'select'].includes(element.tag)), false);
  assert.match(dialog.textContent, /原留言 #a+ · <b>原留言标题<\/b> · <img>已上墙原文/);
  field.value = '<b>回复内容';
  const reply = form.events.submit(event);
  const replyBody = JSON.parse(h.requests[7].options.body);
  assert.equal(replyBody.parentId, parentNote.id);
  assert.equal(replyBody.content, '<b>回复内容');
  assert.equal(Object.hasOwn(replyBody, 'title'), false);
  assert.equal(Object.hasOwn(replyBody, 'category'), false);
  assert.notEqual(replyBody.submissionId, body.submissionId);
  await h.respond(h.requests[7], { item: { ...feedbackRow(2, 'approved'), title: null, parentId: parentNote.id } });
  await h.respond(h.requests[8], boardData);
  await reply;
  assert.match(h.document.querySelector('#notice').textContent, /已通过审核并上墙/);
});

test('the Admin composer preserves the selected category on retry and assigns a new ID after a category-only edit', async () => {
  const h = await openFeedbackBoard({ items: [], mine: [], canPost: true });
  click(h.app, '写留言');
  const dialog = h.document.querySelectorAll('dialog')[0];
  const form = dialog.children[0];
  const category = dialog.all().find(element => element.tag === 'select');
  assert.deepEqual(category.children.map(option => option.value), ['discussion', 'gameplay', 'idea', 'bug', 'improvement', 'playtest', 'help']);
  dialog.all().find(element => element.tag === 'input').value = '新关卡';
  dialog.all().find(element => element.tag === 'textarea').value = '尝试让月亮打卡';
  category.value = 'idea';
  const event = { preventDefault() {} };
  const first = form.events.submit(event);
  const initial = JSON.parse(h.requests.at(-1).options.body);
  assert.equal(initial.category, 'idea');
  assert.equal(category.disabled, true);
  await h.respond(h.requests.at(-1), { error: { message: '结果未确认' } }, 503);
  await first;
  assert.equal(category.disabled, false);
  assert.equal(category.value, 'idea');

  category.value = 'gameplay';
  const edited = form.events.submit(event);
  const updated = JSON.parse(h.requests.at(-1).options.body);
  assert.notEqual(updated.submissionId, initial.submissionId);
  assert.deepEqual(updated, { ...initial, category: 'gameplay', submissionId: updated.submissionId });
  await h.respond(h.requests.at(-1), { error: { message: '结果未确认' } }, 503);
  await edited;

  const retry = form.events.submit(event);
  assert.deepEqual(JSON.parse(h.requests.at(-1).options.body), updated);
  await h.respond(h.requests.at(-1), { error: { message: '结果未确认' } }, 503);
  await retry;
});

function searchFeedback(h, value) {
  const form = h.find('feedback-search');
  const input = h.document.querySelector('#feedback-search-query');
  input.value = value;
  form.events.submit({ preventDefault() {} });
  return h.requests.at(-1);
}

test('feedback search uses the same-origin POST body and ignores late responses', async () => {
  const board = { items: [parentNote], mine: [], canPost: false };
  const h = await openFeedbackBoard(board);
  const first = searchFeedback(h, '旧搜索');
  const recent = searchFeedback(h, '  +8613800000000  ');
  assert.equal(recent.url, feedbackPath + '/search');
  assert.equal(recent.options.method, 'POST');
  assert.equal(recent.options.credentials, 'same-origin');
  assert.deepEqual(JSON.parse(recent.options.body), { query: '+8613800000000' });
  assert.equal(h.document.querySelector('#feedback-search-query').autocomplete, 'off');
  assert.doesNotMatch(h.app.textContent, /13800000000/);
  const matched = { ...parentNote, title: '搜索结果标题' };
  await h.respond(recent, { ...board, items: [matched] });
  await h.respond(first, { error: { message: '旧请求已失效' } }, 401);
  assert.equal(h.signedIn(), true);
  assert.match(h.app.textContent, /搜索结果标题/);
  assert.doesNotMatch(h.app.textContent, /旧请求已失效/);

  click(h.app, '刷新');
  const refresh = h.requests.at(-1);
  assert.equal(refresh.url, feedbackPath + '/search');
  assert.equal(refresh.options.body, recent.options.body);
  await h.respond(refresh, { ...board, items: [] });
  assert.match(h.app.textContent, /没有符合条件的留言/);
  click(h.app, '清除搜索');
  const cleared = h.requests.at(-1);
  assert.equal(cleared.url, feedbackPath + '/board');
  assert.equal(cleared.options.method, 'GET');
  assert.equal(h.document.querySelector('#feedback-search-query').value, '');
  await h.respond(cleared, board);
  assert.match(h.app.textContent, /原留言标题/);
});

test('search failure can be retried and changing pages or signing out clears the term', async () => {
  const board = { items: [], mine: [], canPost: false };
  const h = await openFeedbackBoard(board);
  searchFeedback(h, '  ');
  searchFeedback(h, '🐤'.repeat(61));
  assert.equal(h.requests.length, 3);
  const failed = searchFeedback(h, '测试关键词');
  await h.respond(failed, { error: { message: '搜索暂不可用' } }, 503);
  assert.match(h.app.textContent, /搜索暂不可用/);
  assert.equal(h.document.querySelector('#feedback-search-query').value, '测试关键词');
  click(h.app, '刷新');
  const retry = h.requests.at(-1);
  assert.equal(retry.options.body, failed.options.body);
  click(h.app, '玩家');
  await h.respond(h.requests.at(-1), { items: [] });
  await h.respond(retry, { ...board, items: [parentNote] });
  assert.doesNotMatch(h.app.textContent, /原留言标题/);
  click(h.app, '设计师留言板');
  assert.equal(h.requests.at(-1).url, feedbackPath + '/board');
  await h.respond(h.requests.at(-1), board);

  const pending = searchFeedback(h, '13800000000');
  click(h.app, '退出登录');
  await h.respond(h.requests.at(-1), { ok: true });
  await h.respond(pending, { ...board, items: [parentNote] });
  assert.equal(h.signedIn(), false);
  assert.equal(h.document.querySelector('#feedback-search-query'), undefined);
  vm.runInContext('showShell()', h.context);
  assert.equal(h.requests.at(-1).url, feedbackPath + '/board');
  assert.equal(h.document.querySelector('#feedback-search-query').value, '');
});

function feedbackLoadButton(root, label = '加载更多留言') {
  const more = root.all().find(element => element.tag === 'button' && element.textContent === label);
  assert.ok(more);
  return more;
}

test('board pagination appends unique notes and retains the first page and own submissions', async () => {
  const h = await openFeedbackBoard({
    items: [parentNote], mine: [feedbackRow(1, 'review')], canPost: false, nextCursor: 'top+/=1',
  });
  const more = feedbackLoadButton(h.app);
  more.events.click();
  more.events.click();
  assert.equal(h.requests.length, 4, 'a page has only one in-flight request');
  const first = h.requests[3];
  assert.equal(first.url, feedbackPath + '/board?cursor=top%2B%2F%3D1');
  assert.equal(first.options.method, 'GET');
  assert.equal(first.options.credentials, 'same-origin');
  assert.equal(more.disabled, true);
  await h.respond(first, { error: { message: '读取旧留言失败' } }, 503);
  assert.equal(more.disabled, false);
  assert.match(h.app.textContent, /读取旧留言失败/);
  assert.match(h.app.textContent, /原留言标题/);

  more.events.click();
  assert.equal(h.requests[4].url, first.url, 'a failed page retains its cursor');
  const older = { ...parentNote, id: 'c'.repeat(32), title: '更早的留言', replies: [] };
  await h.respond(h.requests[4], { items: [parentNote, older], mine: [], canPost: false, nextCursor: null });
  assert.equal(more.hidden, true);
  assert.match(h.app.textContent, /我的投稿第一行待人工复核/);
  const titles = h.app.all().filter(element => element.tag === 'h3').map(element => element.textContent);
  assert.deepEqual(titles, ['第一行', '<b>原留言标题</b>', '更早的留言']);
});

test('search pagination keeps the keyword in POST and drops stale pages when starting another search', async () => {
  const board = { items: [parentNote], mine: [], canPost: false, nextCursor: 'search-page-two' };
  const h = await openFeedbackBoard(board);
  const first = searchFeedback(h, '+8613800000000');
  await h.respond(first, board);
  feedbackLoadButton(h.app).events.click();
  const next = h.requests.at(-1);
  assert.equal(next.url, feedbackPath + '/search');
  assert.equal(next.options.method, 'POST');
  assert.deepEqual(JSON.parse(next.options.body), { query: '+8613800000000', cursor: 'search-page-two' });
  await h.respond(next, {
    ...board, items: [{ ...parentNote, id: 'd'.repeat(32), title: '同一搜索的更早结果' }], nextCursor: 'search-page-three',
  });
  assert.match(h.app.textContent, /同一搜索的更早结果/);

  feedbackLoadButton(h.app).events.click();
  const stale = h.requests.at(-1);
  assert.deepEqual(JSON.parse(stale.options.body), { query: '+8613800000000', cursor: 'search-page-three' });
  const recent = searchFeedback(h, '另一条搜索');
  assert.deepEqual(JSON.parse(recent.options.body), { query: '另一条搜索' });
  await h.respond(recent, {
    ...board, items: [{ ...parentNote, id: 'f'.repeat(32), title: '新搜索的第一条结果' }], nextCursor: null,
  });
  await h.respond(stale, { error: { message: '旧分页登录错误' } }, 401);
  assert.equal(h.signedIn(), true);
  assert.match(h.app.textContent, /新搜索的第一条结果/);
  assert.doesNotMatch(h.app.textContent, /同一搜索的更早结果|旧分页登录错误|13800000000/);
});

test('reply pagination updates only the requested thread and ignores later responses after a refresh', async () => {
  const other = { ...parentNote, id: 'c'.repeat(32), title: '另一条留言', replies: [], nextReplyCursor: 'other-replies' };
  const board = {
    items: [{ ...parentNote, nextReplyCursor: 'reply+/=2' }, other], mine: [], canPost: false, nextCursor: null,
  };
  const h = await openFeedbackBoard(board);
  const [firstThread, otherThread] = h.app.all().filter(element => element.tag === 'article');
  const firstMore = feedbackLoadButton(firstThread, '加载更多回复');
  const otherMore = feedbackLoadButton(otherThread, '加载更多回复');
  firstMore.events.click();
  otherMore.events.click();
  const [first, second] = h.requests.slice(-2);
  assert.equal(first.url, feedbackPath + '/' + parentNote.id + '/replies?cursor=reply%2B%2F%3D2');
  assert.equal(second.url, feedbackPath + '/' + other.id + '/replies?cursor=other-replies');
  assert.equal(first.options.method, 'GET');
  assert.equal(first.options.credentials, 'same-origin');
  const older = { ...parentNote.replies[0], id: 'e'.repeat(32), content: '较早的回复' };
  await h.respond(first, { items: [...parentNote.replies, older], nextCursor: null });
  assert.equal(firstMore.hidden, true);
  assert.equal(otherMore.disabled, true);
  assert.equal((firstThread.textContent.match(/已上墙回复/g) || []).length, 1);
  assert.match(firstThread.textContent, /较早的回复/);
  assert.doesNotMatch(otherThread.textContent, /较早的回复/);

  click(h.app, '刷新');
  await h.respond(h.requests.at(-1), board);
  await h.respond(second, { items: [{ ...older, content: '已过时的回复' }], nextCursor: null });
  assert.doesNotMatch(h.app.textContent, /较早的回复|已过时的回复/);
  assert.match(h.app.textContent, /另一条留言/);
});

test('the feedback queue renders text literally and uses the server retry flag', async () => {
  const content = '<img src=x onerror=alert(1)>\n第二行';
  const nickname = '<b>昵称</b>';
  const title = '<em>标题</em>';
  const h = await openFeedbackQueue([
    { ...feedbackRow(1, 'review'), title, content, nickname }, feedbackRow(2, 'error', true),
    feedbackRow(3, 'pending'), feedbackRow(4, 'pending', true),
    feedbackRow(5, 'approved', true), feedbackRow(6, 'rejected'),
  ]);
  const rows = h.app.all().find(element => element.tag === 'tbody').children;
  assert.deepEqual(rows.map(row => row.children[3].textContent), ['待人工复核', '审核失败', '审核中', '审核中', '已通过', '已拒绝']);
  assert.deepEqual(rows.map(row => row.all().filter(element => element.tag === 'button').map(element => element.textContent)), [
    ['通过', '拒绝'], ['重新审核'], [], ['重新审核'], [], [],
  ]);
  assert.equal(rows[0].children[0].textContent, nickname);
  assert.equal(rows[0].children[1].children[0].textContent, title);
  assert.equal(rows[0].children[1].children[1].textContent, content);
  assert.equal(h.app.all().some(element => ['img', 'b', 'em'].includes(element.tag)), false);
  click(rows[0], '通过');
  const dialog = h.document.querySelectorAll('dialog')[0];
  assert.ok(dialog.textContent.includes(title + '\n\n' + content));
});

test('the moderation queue filters category views on the server and keeps stale results out', async () => {
  const h = await openFeedbackQueue([feedbackRow(1, 'review'), { ...feedbackRow(2, 'review'), parentId: '1' }]);
  const select = () => h.document.querySelector('#feedback-category-filter');
  const change = category => {
    const field = select();
    field.value = category;
    field.events.change();
    return h.requests.at(-1);
  };
  assert.equal(select().value, '');
  assert.equal(select().children[0].textContent, '待审核');
  assert.deepEqual(h.app.all().filter(element => element.dataset.category).map(element => element.textContent), ['综合讨论']);

  const older = change('bug');
  const latest = change('gameplay');
  assert.equal(older.url, feedbackPath + '?category=bug&limit=100');
  assert.equal(latest.url, feedbackPath + '?category=gameplay&limit=100');
  await h.respond(latest, { items: [{ ...feedbackRow(3, 'approved'), category: 'gameplay' }] });
  await h.respond(older, { items: [{ ...feedbackRow(4, 'review'), category: 'bug' }] });
  assert.equal(select().value, 'gameplay');
  assert.deepEqual(h.app.all().filter(element => element.dataset.category).map(element => element.textContent), ['提交玩法']);
  assert.match(h.app.textContent, /已通过提交玩法/);

  const unfiltered = change('');
  assert.equal(unfiltered.url, feedbackPath);
  await h.respond(unfiltered, { items: [] });
});

test('reply rows and decisions show a bounded literal excerpt of the original note', async () => {
  const parentContent = '<b>原文</b>\n' + '🐤'.repeat(110);
  const h = await openFeedbackQueue([
    feedbackRow(2, 'approved'),
    { ...feedbackRow(3, 'review'), content: '<img>回复正文', parentId: '2', parentTitle: '<b>原标题</b>', parentContent },
    { ...feedbackRow(4, 'pending'), parentId: '1' },
  ]);
  const rows = h.app.all().find(element => element.tag === 'tbody').children;
  assert.equal(rows[0].all().some(element => element.className === 'feedback-parent'), false);
  const context = rows[1].all().find(element => element.className === 'feedback-parent');
  assert.equal(context.children[0].textContent, '回复');
  const excerpt = context.children[1].textContent;
  assert.match(excerpt, /^原留言 #2 · <b>原标题<\/b> · <b>原文<\/b> 🐤/);
  assert.equal(Array.from(excerpt.split(' · ')[2]).length, 101);
  assert.ok(excerpt.endsWith('🐤…'));
  assert.match(rows[2].textContent, /回复原留言 #1/);
  assert.equal(h.app.all().some(element => ['img', 'b'].includes(element.tag)), false);

  click(rows[1], '通过');
  const dialog = h.document.querySelectorAll('dialog')[0];
  assert.match(dialog.textContent, /通过这条回复？/);
  assert.ok(dialog.textContent.includes(excerpt + '\n\n<img>回复正文'));
  assert.equal(dialog.all().some(element => ['img', 'b'].includes(element.tag)), false);
});

test('each feedback action requires confirmation, submits once, and reloads the queue', async t => {
  for (const [action, label, initialStatus, finalStatus] of [
    ['approve', '通过', 'review', 'approved'],
    ['reject', '拒绝', 'review', 'rejected'],
    ['retry', '重新审核', 'error', 'review'],
  ]) await t.test(action, async () => {
    const row = feedbackRow(7, initialStatus, action === 'retry');
    const h = await openFeedbackQueue([row]);
    click(h.app, label);
    let dialog = h.document.querySelectorAll('dialog')[0];
    click(dialog, '取消');
    assert.equal(h.requests.length, 3);

    click(h.app, label);
    dialog = h.document.querySelectorAll('dialog')[0];
    assert.match(dialog.textContent, /第一行\n第二行/);
    const form = dialog.children[0];
    const event = { preventDefault() {} };
    const submitted = form.events.submit(event);
    await form.events.submit(event);
    assert.equal(h.requests.length, 4);
    const mutation = h.requests[3];
    assert.equal(mutation.url, feedbackPath + '/7/' + action);
    assert.equal(mutation.options.method, 'POST');
    assert.equal(mutation.options.body, '{}');
    assert.equal(mutation.options.credentials, 'same-origin');
    await h.respond(mutation, { item: { ...row, status: finalStatus } });
    assert.equal(h.requests[4].url, feedbackPath);
    await h.respond(h.requests[4], { items: [{ ...row, status: finalStatus, retryable: false }] });
    await submitted;
    assert.equal(h.document.querySelectorAll('dialog').length, 0);
  });
});

test('a feedback mutation response from a logged-out session cannot notify or reload a new session', async () => {
  const h = await openFeedbackQueue([feedbackRow(8, 'review')]);
  click(h.app, '通过');
  const dialog = h.document.querySelectorAll('dialog')[0];
  const submitted = dialog.children[0].events.submit({ preventDefault() {} });
  const mutation = h.requests[3];
  click(h.app, '退出登录');
  assert.equal(h.requests[4].url, '/api/v1/admin/logout');
  await h.respond(h.requests[4], { ok: true });
  assert.equal(h.signedIn(), false);
  assert.equal(h.document.querySelectorAll('dialog').length, 0);

  vm.runInContext("currentPage = 'overview'; showShell()", h.context);
  await h.respond(h.requests[6], overview);
  await h.respond(mutation, { item: feedbackRow(8, 'approved') });
  await submitted;
  assert.equal(h.requests.length, 7);
  assert.equal(h.document.querySelector('#notice').hidden, true);
  assert.match(h.app.textContent, /运营总览/);
});

const announcementsPath = '/api/v1/admin/announcements';
const rootSession = { ok: true, canManageAnnouncements: true };

function announcementRow(id, status, retryable = false) {
  return {
    id: String(id).padStart(32, '0'), title: '通告 ' + id, content: '活动第一行\n活动第二行', createdAt,
    publishedAt: status === 'published' ? createdAt : null, status, retryable,
  };
}

async function openAnnouncements(data = { items: [], nextCursor: null }) {
  const h = harness();
  await h.respond(h.requests[0], rootSession);
  await h.respond(h.requests[1], overview);
  click(h.app, '通告');
  assert.equal(h.requests[2].url, announcementsPath);
  await h.respond(h.requests[2], data);
  return h;
}

test('the announcements area requires an explicit Root capability in an admin session', async () => {
  for (const capability of [undefined, false, 'true']) {
    const h = harness();
    await h.respond(h.requests[0], { ok: true, canManageAnnouncements: capability });
    await h.respond(h.requests[1], overview);
    assert.equal(h.app.all().some(element => element.dataset.page === 'announcements'), false);
    await vm.runInContext("loadPage('announcements')", h.context);
    assert.equal(h.requests.length, 2);
  }
  const h = await openAnnouncements();
  assert.match(h.app.textContent, /官方通告|还没有通告/);
  click(h.app, '退出登录');
  await h.respond(h.requests.at(-1), { ok: true });
  vm.runInContext('showShell({ ok: true })', h.context);
  assert.equal(h.requests.at(-1).url, '/api/v1/admin/overview');
  assert.equal(h.app.all().some(element => element.dataset.page === 'announcements'), false);
});

test('announcement pagination keeps the cursor on failure, deduplicates and ignores late pages after refresh', async () => {
  const first = { ...announcementRow(2, 'published'), title: '<i>最新</i>', content: '<img>第一行\n第二行' };
  const older = announcementRow(1, 'published');
  const initial = { items: [first], nextCursor: 'old+/' };
  const h = await openAnnouncements(initial);
  const more = feedbackLoadButton(h.app, '加载更多通告');
  more.events.click();
  more.events.click();
  assert.equal(h.requests.length, 4);
  assert.equal(h.requests[3].url, announcementsPath + '?cursor=old%2B%2F');
  assert.equal(h.requests[3].options.credentials, 'same-origin');
  await h.respond(h.requests[3], { error: { message: '旧通告暂不可读' } }, 503);
  assert.match(h.app.textContent, /旧通告暂不可读/);
  more.events.click();
  assert.equal(h.requests[4].url, h.requests[3].url);
  await h.respond(h.requests[4], { items: [first, older], nextCursor: 'oldest' });
  assert.deepEqual(h.app.all().filter(element => element.tag === 'h3').map(element => element.textContent), [first.title, older.title]);
  assert.ok(h.app.textContent.includes(first.content));
  assert.equal(h.app.all().some(element => ['img', 'i'].includes(element.tag)), false);
  more.events.click();
  const stale = h.requests[5];
  click(h.app, '刷新');
  await h.respond(h.requests[6], initial);
  await h.respond(stale, { error: { message: '过时的授权响应' } }, 401);
  assert.equal(h.signedIn(), true);
  assert.doesNotMatch(h.app.textContent, /过时的授权响应|通告 1/);
});

function announcementDraft(h, title, content) {
  click(h.app, '发布通告');
  const dialog = h.document.querySelectorAll('dialog')[0];
  const input = dialog.all().find(element => element.tag === 'input');
  const textarea = dialog.all().find(element => element.tag === 'textarea');
  input.value = title;
  textarea.value = content;
  return { dialog, input, textarea, submit: () => dialog.children[0].events.submit({ preventDefault() {} }) };
}

test('announcement composition validates Unicode fields and retries an unconfirmed submission with the same ID', async () => {
  const h = await openAnnouncements();
  const title = '🦆'.repeat(60), content = '🦆'.repeat(500);
  let draft = announcementDraft(h, title + '🦆', '有效正文');
  await draft.submit();
  assert.equal(h.requests.length, 3);
  draft.input.value = ' ' + title + ' ';
  draft.textarea.value = content + '🦆';
  await draft.submit();
  assert.equal(h.requests.length, 3);
  draft.textarea.value = ' ' + content + ' ';
  const firstSubmit = draft.submit();
  await draft.submit();
  const first = h.requests[3];
  const submission = JSON.parse(first.options.body);
  assert.equal(h.requests.length, 4);
  assert.equal(first.url, announcementsPath);
  assert.equal(first.options.method, 'POST');
  assert.equal(first.options.credentials, 'same-origin');
  assert.match(submission.submissionId, /^[0-9a-f-]{36}$/);
  assert.deepEqual(submission, { title, content, submissionId: submission.submissionId });
  await h.respond(first, { error: { message: '提交结果不明' } }, 503);
  await firstSubmit;
  assert.match(draft.dialog.textContent, /提交结果不明/);

  click(draft.dialog, '取消');
  draft = announcementDraft(h, title, content);
  const submitted = draft.submit();
  assert.deepEqual(JSON.parse(h.requests[4].options.body), submission);
  const item = { ...announcementRow(1, 'review'), title, content };
  await h.respond(h.requests[4], { item });
  assert.equal(h.requests[5].url, announcementsPath);
  await h.respond(h.requests[5], { items: [item], nextCursor: null });
  await submitted;
  assert.equal(h.document.querySelectorAll('dialog').length, 0);
  assert.match(h.document.querySelector('#notice').textContent, /尚未公开/);
  assert.match(h.app.textContent, /待复核 · 未公开/);
  draft = announcementDraft(h, title, content);
  const next = draft.submit();
  assert.notEqual(JSON.parse(h.requests[6].options.body).submissionId, submission.submissionId);
  await h.respond(h.requests[6], { error: { message: '操作未完成' } }, 503);
  await next;
});

test('announcements show private states and only retry when the backend permits it', async () => {
  const rows = [announcementRow(1, 'pending'), announcementRow(2, 'error', true), announcementRow(3, 'rejected')];
  const h = await openAnnouncements({ items: rows, nextCursor: null });
  const articles = h.app.all().filter(element => element.tag === 'article');
  assert.deepEqual(articles.map(article => article.all().find(element => element.className === 'badge').textContent), [
    '审核中', '审核失败 · 未公开', '未通过 · 未公开',
  ]);
  assert.deepEqual(articles.map(article => article.all().filter(element => element.tag === 'button').map(element => element.textContent)), [
    [], ['重新审核'], [],
  ]);
  click(articles[1], '重新审核');
  const dialog = h.document.querySelectorAll('dialog')[0];
  assert.equal(h.requests.length, 3, 'a retry needs confirmation');
  const submitted = dialog.children[0].events.submit({ preventDefault() {} });
  const retry = h.requests[3];
  assert.equal(retry.url, announcementsPath + '/' + rows[1].id + '/retry');
  assert.equal(retry.options.method, 'POST');
  assert.equal(retry.options.body, '{}');
  assert.equal(retry.options.credentials, 'same-origin');
  const published = announcementRow(2, 'published');
  await h.respond(retry, { item: published });
  await h.respond(h.requests[4], { items: [published], nextCursor: null });
  await submitted;
  assert.match(h.app.textContent, /已发布/);
  assert.equal(h.app.all().some(element => element.tag === 'button' && element.textContent === '重新审核'), false);
});
