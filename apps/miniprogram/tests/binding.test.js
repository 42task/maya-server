const test = require("node:test");
const assert = require("node:assert/strict");
const { readFileSync } = require("node:fs");
const { runInNewContext } = require("node:vm");
const { load, page } = require("./helpers");
const ONE_PIXEL_PNG = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+a0uUAAAAASUVORK5CYII=";
const flush = () => new Promise(resolve => setImmediate(resolve));
const deferred = () => { let resolve; const promise = new Promise(done => { resolve = done; }); return { promise, resolve }; };

test("binding images are temporary PNGs with ticket-free filenames", async () => {
  const writes = [], removals = [];
  const image = load("utils/binding-image.js", {}, { wx: {
    env: { USER_DATA_PATH: "/temporary" },
    getFileSystemManager: () => ({
      writeFile(options) { writes.push(options); options.success(); },
      unlink(options) { removals.push(options.filePath); },
    }),
  } });
  const result = await image.create({ qrText: "https://example.test/bind?ticket=secret", expiresAt: new Date(Date.now() + 60000).toISOString(), qrPngBase64: ONE_PIXEL_PNG });
  assert.match(result.path, /^\/temporary\/leqi-binding-\d+-\d+\.png$/);
  assert.equal(writes[0].encoding, "base64");
  image.remove(result.path);
  assert.equal(removals[0], result.path);
  await assert.rejects(image.create({ expiresAt: new Date(0).toISOString(), qrPngBase64: ONE_PIXEL_PNG }), /过期/);
  await assert.rejects(image.create({ expiresAt: new Date(Date.now() + 60000).toISOString(), qrPngBase64: "data:image/png;base64," + ONE_PIXEL_PNG }), /无效/);
  assert.equal(writes.length, 1);
});

function pageFixture(api, image, globals, session) {
  const identity = { accessToken: "mini", user: { id: "u1", nickname: "甲", phoneVerified: true } };
  return page({
    "../../utils/api": Object.assign({ leaderboard: async () => ({ items: [], me: null }),
      bindingRequests: async () => ({ items: [] }) }, api),
    "../../utils/session": {
      load: () => identity,
      updateUser(user) { identity.user = user; },
      ...session,
    },
    "../../utils/binding-image": image || { create: async () => ({ path: "/qr.png", expiresAt: Date.now() + 60000 }), remove() {} },
  }, globals);
}

function showBindingCodePage(p) {
  p.setData({ bindingStatusKnown: true, bindingComicVisible: true, bindingComicPage: 2 });
}

function pollFixture(api, options = {}) {
  let time = 0;
  let interval;
  let modal;
  let images = 0;
  const removed = [];
  const p = pageFixture({ binding: async () => ({}), ...api }, {
    create: async () => ({ path: options.numberedPaths ? `/qr-${++images}.png` : "/qr.png",
      expiresAt: time + (options.validFor ?? 60000) }),
    remove: path => removed.push(path),
  }, {
    Date: { now: () => time, parse: Date.parse },
    setInterval(fn) { interval = fn; return fn; },
    clearInterval(id) { if (id === interval) interval = undefined; },
    wx: { showShareMenu() {}, showModal(value) { modal = value; }, pageScrollTo: options.pageScrollTo },
  }, options.session);
  p.syncIdentity();
  return {
    p, removed, modal: () => modal, hasInterval: () => Boolean(interval),
    async startBinding() {
      showBindingCodePage(p);
      await p.createBinding();
      await new Promise(resolve => setImmediate(resolve));
    },
    async tick(at) {
      time = at;
      await interval?.();
    },
  };
}

const bindingStatus = rokidBound => ({ user: { id: "u1", nickname: "甲", phoneVerified: true }, rokidBound });
const candidate = (id, confirmationCode, kind, expiresAt = 60000) => ({
  requestId: id.repeat(32), confirmationCode, kind, expiresAt: new Date(expiresAt).toISOString(),
});
const selectedCandidate = item => ({ currentTarget: { dataset: { requestId: item.requestId } } });

test("the secure QR gives way to scanned numbers and confirms only the selected request", async () => {
  const template = readFileSync(require.resolve("../pages/index/index.wxml"), "utf8");
  const qrGate = template.match(
    /<block wx:if="{{([^}]+)}}">\s*<block wx:if="{{([^}]+)}}">\s*<view class="comic-copy">.*?<image class="qr-image".*?<button[^>]*bindtap="toggleLegacyBindingCode"[^>]*>.*?<\/button>\s*<\/block>/s
  );
  assert.ok(qrGate, "the scan options and binding QR share a fallback gate");

  const first = candidate("a", "012345", "bind");
  const second = candidate("b", "880055", "bind");
  const ticket = "c".repeat(64);
  const listTickets = [], confirmed = [];
  let scanned = false;
  let bound = false;
  const { p, tick, startBinding } = pollFixture({
    binding: async () => ({ ticket }),
    me: async () => bindingStatus(bound),
    bindingRequests: async activeTicket => {
      listTickets.push(activeTicket);
      return {
        items: scanned ? [first, second, candidate("d", "567890", "bind", 0), candidate("e", "123456", "upgrade")] : []
      };
    },
    confirmBindingRequest: async id => { confirmed.push(id); return { status: "confirmed" }; },
  });
  const showsQr = () => qrGate.slice(1).every(condition => runInNewContext(condition, p.data));
  await startBinding();
  assert.deepEqual(listTickets, [ticket]);
  assert.equal(showsQr(), true);

  scanned = true;
  await tick(2000);
  assert.deepEqual(listTickets, [ticket, ticket]);
  assert.deepEqual(Array.from(p.data.bindingRequests, item => item.code), ["012 345", "880 055"]);
  assert.equal(showsQr(), false);
  await p.toggleLegacyBindingCode();
  assert.equal(p.data.legacyBindingCode, false);
  assert.deepEqual(confirmed, []);
  assert.equal(JSON.stringify(p.data).includes(ticket), false);
  await p.confirmBindingRequest(selectedCandidate(candidate("d", "567890", "bind", 0)));
  await p.confirmBindingRequest(selectedCandidate(second));
  await p.confirmBindingRequest(selectedCandidate(first));
  assert.deepEqual(confirmed, [second.requestId]);
  assert.equal(p.data.glassesBound, false);
  assert.match(p.data.bindingRequestNotice, /等待连接/);
  assert.equal(showsQr(), false);
  bound = true;
  await tick(4000);
  assert.equal(p.data.glassesBound, true);
  assert.equal(p.data.bindingRequestNotice, "");
  p.onHide();
});

test("a failed request poll retains valid scan numbers and clears expired ones", async () => {
  const request = candidate("a", "012345", "bind", 3000);
  let failList = false;
  const { p, tick, startBinding } = pollFixture({
    binding: async () => ({ ticket: "c".repeat(64) }),
    me: async () => bindingStatus(false),
    bindingRequests: async () => {
      if (failList) throw new Error("temporarily unavailable");
      return { items: [request] };
    },
  });
  await startBinding();
  assert.equal(p.data.bindingRequests.length, 1);

  failList = true;
  await tick(2000);
  assert.equal(p.data.bindingRequests.length, 1);
  await tick(4000);
  assert.equal(p.data.bindingRequests.length, 0);
  assert.equal(p.data.qrPath, "/qr.png", "an unexpired QR is available again");
  p.onHide();
});

test("a confirmed scan survives a status error after the QR has expired", async () => {
  const request = candidate("a", "012345", "bind", 4000);
  let binds = 0;
  let failStatus = false;
  let bound = false;
  const { p, tick, startBinding, hasInterval } = pollFixture({
    binding: async () => { binds++; return { ticket: "c".repeat(64) }; },
    me: async () => {
      if (failStatus) throw new Error("temporarily unavailable");
      return bindingStatus(bound);
    },
    bindingRequests: async () => ({ items: [request] }),
    confirmBindingRequest: async () => ({ status: "confirmed" }),
  }, { validFor: 4000 });
  await startBinding();
  await p.confirmBindingRequest(selectedCandidate(request));

  failStatus = true;
  await tick(10000);
  assert.equal(p.data.qrPath, "");
  assert.match(p.data.bindingRequestNotice, /等待连接/);
  assert.equal(p.data.error, "");
  assert.equal(hasInterval(), true);
  assert.equal(binds, 1);

  failStatus = false;
  bound = true;
  await tick(12000);
  assert.equal(p.data.glassesBound, true);
  assert.equal(p.data.bindingRequestNotice, "");
  assert.equal(hasInterval(), false);
  p.onHide();
});

test("a bound player can confirm an upgrade without a QR and page hide discards late candidates", async () => {
  const upgrade = candidate("a", "302810", "upgrade");
  const pending = deferred();
  const confirmed = [];
  let lists = 0;
  const { p, hasInterval } = pollFixture({
    me: async () => ({ ...bindingStatus(false), deviceBound: true }),
    binding: async () => assert.fail("upgrading may not issue a QR"),
    bindingRequests: async () => ++lists === 1 ? { items: [upgrade, candidate("b", "302810", "bind")] } : pending.promise,
    confirmBindingRequest: async id => { confirmed.push(id); return { status: "confirmed" }; },
  });
  await p.refreshIdentity();
  await p.toggleBindingUpgrade();
  assert.equal(p.data.bindingUpgradeOpen, true);
  assert.deepEqual(Array.from(p.data.bindingRequests, item => item.code), ["302 810"]);
  await p.confirmBindingRequest(selectedCandidate(upgrade));
  assert.deepEqual(confirmed, [upgrade.requestId]);
  assert.equal(p.data.glassesBound, true);
  assert.equal(p.data.qrPath, "");
  assert.equal(hasInterval(), false);
  await p.toggleBindingUpgrade();
  const reopen = p.toggleBindingUpgrade();
  p.onHide();
  pending.resolve({ items: [upgrade] });
  await reopen;
  assert.equal(p.data.bindingUpgradeOpen, false);
  assert.equal(p.data.bindingRequests.length, 0);
  assert.equal(hasInterval(), false);
});

test("old glasses get a compatibility QR only after the player selects it", async () => {
  const modes = [];
  const polled = [];
  const { p, startBinding } = pollFixture({
    binding: async legacy => { modes.push(!!legacy); return { ticket: "a".repeat(64) }; },
    me: async () => bindingStatus(false),
    bindingRequests: async ticket => { polled.push(ticket); return { items: [] }; },
  });
  await startBinding();
  assert.deepEqual(modes, [false]);
  await p.toggleLegacyBindingCode();
  assert.equal(p.data.legacyBindingCode, true);
  assert.deepEqual(modes, [false, true]);
  assert.equal(polled.length, 1);
  await p.toggleLegacyBindingCode();
  assert.equal(p.data.legacyBindingCode, false);
  assert.deepEqual(modes, [false, true, false]);
  assert.equal(polled.length, 2);
  p.onHide();
});

test("the mini requests a secure ticket and declines an unsigned QR response from an older backend", async () => {
  const ticket = "c".repeat(64);
  const qrUrl = "https://example.test/bind?ticket=" + ticket;
  let secureMarker = "";
  const requests = [];
  const api = load("utils/api.js", {
    "./request": { post: async (path, body) => {
      requests.push([path, JSON.stringify(body)]);
      return { qrText: qrUrl + secureMarker };
    } },
    "./config": { GAME_ID: "leqi-manufacturing" },
  });
  await assert.rejects(api.binding(), /安全绑定暂不可用/);
  assert.equal((await api.binding(true)).ticket, ticket);
  secureMarker = "&mode=secure";
  await assert.rejects(api.binding(true), /旧版绑定码暂不可用/);
  assert.equal((await api.binding()).ticket, ticket);
  await api.bindingRequests(ticket);
  await api.confirmBindingRequest("d".repeat(32));
  assert.deepEqual(requests, [
    ["/bindings", '{"secure":true}'],
    ["/bindings", '{}'],
    ["/bindings", '{}'],
    ["/bindings", '{"secure":true}'],
    ["/bindings/device/pending/list", JSON.stringify({ ticket })],
    ["/bindings/device/pending/" + "d".repeat(32) + "/confirm", "{}"],
  ]);
});

test("home prioritizes binding and puts device management inside account details", () => {
  const template = readFileSync(require.resolve("../pages/index/index.wxml"), "utf8");
  const summary = template.match(/<view wx:if="{{([^}]+)}}" class="intro">/);
  const comic = template.match(/<view wx:if="{{([^}]+)}}" class="binding-comic\b/);
  const actions = template.match(/<view wx:if="{{([^}]+)}}" class="home-actions">/);
  assert.doesNotMatch(template, /<official-announcements/);
  assert.ok(template.indexOf('class="public-prize"') > comic.index);
  assert.match(template, /class="account-history text-button" url="\/pages\/personal\/index\?period={{boardPeriod}}"/);
  const unlink = template.indexOf('bindtap="confirmUnlink"');
  assert.ok(unlink > summary.index && unlink > template.indexOf('class="binding-panel"'), "device management belongs inside account details");
  const identityCard = template.slice(summary.index, comic.index);
  assert.match(identityCard, /src="{{userAvatarSrc}}"/);
  assert.match(identityCard, /{{user\.nickname \|\| '玩家'}}/);
  assert.doesNotMatch(identityCard, /user\.phoneMasked/);

  const data = { singlePage: false, user: { id: "u1" }, bindingStatusKnown: false,
    glassesBound: false, bindingComicVisible: false, bindingPanelOpen: false };
  const visible = expression => Boolean(runInNewContext(expression, data));
  assert.equal(visible(summary[1]), false);
  assert.equal(visible(comic[1]), false);
  assert.equal(visible(actions[1]), true);
  Object.assign(data, { bindingStatusKnown: true, bindingComicVisible: true });
  assert.equal(visible(comic[1]), true);
  assert.equal(visible(summary[1]), false);
  assert.equal(visible(actions[1]), false);

  data.glassesBound = true;
  assert.equal(visible(summary[1]), true);
  assert.equal(visible(comic[1]), false);
  assert.equal(visible(actions[1]), false);
  data.singlePage = true;
  assert.equal(visible(summary[1]), false);
});

test("the home group entry passes its configured URL to the approved plugin inside the bound account card", () => {
  const template = readFileSync(require.resolve("../pages/index/index.wxml"), "utf8");
  const card = template.match(/<view wx:if="{{([^}]+)}}" class="intro">([\s\S]+?)\n  <view wx:if="{{singlePage}}"/);
  const entry = card[2].match(/<view wx:if="{{([^}]+)}}" class="group-join-row">\s*<wecom-join-group url="{{wecomJoinGroupUrl}}" contact-text="加入群聊"\s*\/>/);
  const { usingComponents } = require("../pages/index/index.json");
  const { plugins } = require("../app.json");
  assert.equal(usingComponents["wecom-join-group"], "plugin://wecomGroup/cell");
  assert.equal(plugins.wecomGroup.provider, "wx4d2deeab3aed6e5a");

  const joinUrl = "https://work.weixin.qq.com/gm/test";
  const p = page({
    "../../utils/config": { WECOM_JOIN_GROUP_URL: joinUrl },
    "../../utils/api": {},
    "../../utils/session": { load: () => null },
    "../../utils/binding-image": {},
  });
  assert.equal(p.data.wecomJoinGroupUrl, joinUrl);
  const visible = () => Boolean(runInNewContext(`(${card[1]}) && (${entry[1]})`, p.data));
  assert.equal(visible(), false);
  p.setData({ user: { id: "u1" }, bindingStatusKnown: true, glassesBound: false });
  assert.equal(visible(), false);
  p.setData({ glassesBound: true });
  assert.equal(visible(), true);
  p.setData({ singlePage: true });
  assert.equal(visible(), false);
  p.setData({ singlePage: false, wecomJoinGroupUrl: "" });
  assert.equal(visible(), false);
});

test("unlink confirmation stays closed until the binding is verified", async () => {
  const { p, modal } = pollFixture({ me: async () => bindingStatus(true) });
  await p.refreshIdentity();
  p.setData({ bindingStatusKnown: false });
  p.confirmUnlink();
  assert.equal(modal(), undefined);
});

test("binding waits for the highlighted option and keeps connection recovery behind help", () => {
  const template = readFileSync(require.resolve("../pages/index/index.wxml"), "utf8");
  const guide = template.slice(template.indexOf('class="comic-series"'), template.indexOf('class="comic-caption comic-scan"'));
  assert.match(guide, /wx:if="{{bindingHelpOpen}}"[^>]*>\s*<view>[^<]+<\/view>\s*<view>[^<]*重试连接/);
  assert.match(guide, /comic-title">等「扫码绑定微信」亮起[\s\S]*单击镜腿触控板[^<]*全屏提示[^<]*双击[\s\S]*允许使用相机/);
});

test("a guest sees the three-page binding comic without generating a code", async () => {
  const template = readFileSync(require.resolve("../pages/index/index.wxml"), "utf8");
  assert.doesNotMatch(template, /closeBindingComic|稍[后候]绑定/);
  assert.doesNotMatch(template, /bindtap="createBinding"/);
  const issueButtons = [...template.matchAll(/<button\b[^>]*bindtap="retryBindingCode"[^>]*>[\s\S]*?<\/button>/g)];
  assert.equal(issueButtons.length, 1);
  assert.match(issueButtons[0][0], /wx:(?:if|elif)="{{[^}]*\berror\b[^}]*}}"/);
  assert.match(issueButtons[0][0], /重试/);
  const p = page({
    "../../utils/api": {
      leaderboard: async () => ({ items: [], me: null }),
      binding() { assert.fail("opening the comic must not generate an eye binding code"); },
    },
    "../../utils/session": { load: () => null },
    "../../utils/binding-image": { remove() {} },
  });
  await p.onShow();
  assert.equal(p.data.bindingComicVisible, true);
  assert.equal(p.data.bindingComicPage, 0);
  p.previousBindingComicPage();
  assert.equal(p.data.bindingComicPage, 0);
  assert.equal(p.data.bindingHelpOpen, false);
  p.toggleBindingHelp();
  assert.equal(p.data.bindingHelpOpen, true);
  p.nextBindingComicPage();
  assert.equal(p.data.bindingHelpOpen, false);
  assert.equal(p.data.bindingComicPage, 1);
  p.nextBindingComicPage();
  p.nextBindingComicPage();
  assert.equal(p.data.bindingComicPage, 2);
  p.toggleBindingPanel();
  assert.equal(p.data.bindingComicVisible, true);
  assert.equal(p.data.bindingComicPage, 2);
  p.onHide();
  await p.onShow();
  assert.equal(p.data.bindingComicVisible, true);
  assert.equal(p.data.bindingComicPage, 2);
});

test("an authenticated homepage waits for binding status before offering the comic", async () => {
  let resolveStatus;
  const p = pageFixture({
    me: () => new Promise(resolve => { resolveStatus = resolve; }),
    invites: async () => ({ inviteCode: "a".repeat(32), invitedCount: 0 }),
  });
  const opening = p.onShow();
  assert.equal(p.data.bindingComicVisible, false);
  resolveStatus(bindingStatus(false));
  await opening;
  assert.equal(p.data.bindingStatusKnown, true);
  assert.equal(p.data.bindingComicVisible, true);
});

test("a returning unbound player sees the comic while fresh binding verification gates the QR request", async () => {
  let refreshStatus;
  let requested = 0;
  const { p } = pollFixture({
    me: async () => refreshStatus || bindingStatus(false),
    binding: async () => { requested++; return {}; },
  });
  await p.refreshIdentity();
  p.setData({ bindingComicPage: 2 });
  p.onHide();

  let confirm;
  refreshStatus = new Promise(resolve => { confirm = resolve; });
  const resuming = p.onShow();
  assert.equal(p.data.bindingComicVisible, true);
  assert.equal(p.data.bindingComicPage, 2);
  assert.equal(p.data.bindingStatusKnown, false);
  assert.equal(requested, 0);
  assert.equal(p.data.qrPath, "");
  refreshStatus = null;
  confirm(bindingStatus(false));
  await resuming;
  assert.equal(requested, 1);
  assert.equal(p.data.qrPath, "/qr.png");
  p.onHide();
});

test("signing in from the final comic page waits for binding status and automatically shows an eligible QR", async () => {
  for (const [bound, phoneVerified] of [[false, true], [false, false], [true, true]]) {
    const status = deferred(), ticket = deferred();
    const saved = { user: { ...bindingStatus(false).user, phoneVerified }, deviceBound: bound };
    let identity = null, reads = 0, issued = 0, signedIn = false;
    const { p } = pollFixture({
      me: () => ++reads === 1 ? status.promise : Promise.resolve(saved),
      binding: () => { issued++; return ticket.promise; },
      invites: async () => ({ inviteCode: "a".repeat(32), invitedCount: 0 }),
    }, { session: {
      load: () => identity,
      login: async () => {
        identity = { accessToken: "mini", user: { ...saved.user, phoneVerified: false } };
        return identity;
      },
      updateUser(user) { identity.user = user; },
    } });
    await p.onShow();
    await p.nextBindingComicPage();
    await p.nextBindingComicPage();
    const signingIn = p.login().then(() => { signedIn = true; });
    try {
      await flush();
      assert.equal(issued, 0);
      assert.equal(p.data.qrPath, "");
      status.resolve(saved);
      await flush();
      const eligible = !bound && phoneVerified;
      assert.equal(issued, eligible ? 1 : 0);
      if (eligible) assert.equal(signedIn, false, "login awaits the QR request");
      ticket.resolve({});
      await signingIn;
      assert.equal(p.data.bindingComicVisible, !bound);
      assert.equal(p.data.bindingComicPage, bound ? 0 : 2);
      assert.equal(p.data.user.id, "u1");
      assert.equal(p.data.qrPath, eligible ? "/qr.png" : "");
    } finally {
      status.resolve(saved);
      ticket.resolve({});
      await signingIn;
      p.onHide();
    }
  }
});

test("entering the last comic page generates a code only after phone verification", async () => {
  for (const phoneVerified of [false, true]) {
    let requested = 0;
    const { p } = pollFixture({
      me: async () => ({ rokidBound: false, user: { ...bindingStatus(false).user, phoneVerified } }),
      binding: async () => { requested++; return {}; },
    });
    await p.refreshIdentity();
    assert.equal(p.data.bindingComicVisible, true);
    p.nextBindingComicPage();
    assert.equal(requested, 0);
    await p.nextBindingComicPage();
    assert.equal(p.data.bindingComicPage, 2);
    assert.equal(requested, phoneVerified ? 1 : 0);
    assert.equal(p.data.qrPath, phoneVerified ? "/qr.png" : "");
    p.onHide();
  }
});

test("entering the last comic page automatically verifies unknown binding status before requesting a code", async () => {
  const status = deferred();
  let reads = 0, issued = 0;
  const { p } = pollFixture({
    me: async () => ++reads === 2 ? status.promise : bindingStatus(false),
    binding: async () => { issued++; return {}; },
  });
  await p.refreshIdentity();
  p.setData({ bindingStatusKnown: false });
  await p.nextBindingComicPage();
  assert.equal(reads, 1);
  const lastStep = p.nextBindingComicPage();
  try {
    await flush();
    assert.equal(p.data.bindingComicPage, 2);
    assert.equal(reads, 2);
    assert.equal(issued, 0);
    status.resolve(bindingStatus(false));
    await lastStep;
    assert.equal(issued, 1);
    assert.equal(p.data.qrPath, "/qr.png");
  } finally {
    status.resolve(bindingStatus(false));
    await lastStep;
    p.onHide();
  }
});

test("switching accounts clears the previously verified binding", async () => {
  let identity = { user: bindingStatus(true).user };
  const p = page({
    "../../utils/api": { me: async () => ({ user: identity.user, rokidBound: identity.user.id === "u1" }) },
    "../../utils/session": { load: () => identity, updateUser() {} },
    "../../utils/binding-image": { remove() {} },
  }, { wx: { showShareMenu() {} } });
  p.syncIdentity();
  await p.refreshIdentity();
  assert.equal(p.data.bindingStatusKnown, true);
  assert.equal(p.data.glassesBound, true);
  assert.equal(p.data.bindingComicVisible, false);
  identity = { user: { id: "new-account" } };
  p.syncIdentity();
  assert.equal(p.data.bindingStatusKnown, false);
  assert.equal(p.data.glassesBound, false);
  assert.equal(p.data.bindingComicVisible, false);
  await p.refreshIdentity();
  assert.equal(p.data.bindingStatusKnown, true);
  assert.equal(p.data.bindingComicVisible, true);
});

test("navigator device binding is recognized, unlinked through its own endpoint, and can be scanned again", async () => {
  let bound = false, deviceUnlinks = 0;
  const { p, tick, startBinding, modal } = pollFixture({
    me: async () => ({ ...bindingStatus(false), deviceBound: bound, bound }),
    unlinkDevice: async () => { deviceUnlinks++; bound = false; },
    unlinkRokid: async () => assert.fail("a device binding does not need a Rokid account"),
  });
  await p.refreshIdentity();
  await startBinding();
  assert.equal(p.data.bindingComicVisible, true);
  bound = true;
  await tick(2000);
  assert.equal(p.data.glassesBound, true);
  assert.equal(p.data.bindingMode, "device");
  assert.equal(p.data.notice, "眼镜绑定成功");
  assert.equal(p.data.qrPath, "");
  assert.equal(p.data.bindingComicVisible, false);
  p.confirmUnlink();
  await modal().success({ confirm: true });
  assert.equal(deviceUnlinks, 1);
  assert.equal(p.data.glassesBound, false);
  assert.equal(p.data.bindingMode, null);
  assert.equal(p.data.bindingComicVisible, true);
  await startBinding();
  assert.equal(p.data.qrPath, "/qr.png");
  p.onHide();
});

test("binding refreshes automatically, allows explicit unlink, and can display a new QR", async () => {
  let bound = false, checks = 0, created = 0, unlinks = 0;
  const { p, tick, startBinding, removed, modal, hasInterval } = pollFixture({
    binding: async () => { created++; return {}; },
    me: async () => { checks++; return bindingStatus(bound); },
    unlinkRokid: async () => { unlinks++; bound = false; },
  });
  await startBinding();
  assert.equal(p.data.qrPath, "/qr.png");
  assert.equal(checks, 1);
  bound = true;
  await tick(2000);
  assert.equal(checks, 2);
  assert.equal(p.data.glassesBound, true);
  assert.equal(p.data.notice, "眼镜绑定成功");
  assert.equal(p.data.qrPath, "");
  assert.deepEqual(removed, ["/qr.png"]);
  assert.equal(hasInterval(), false);

  p.confirmUnlink();
  assert.equal(unlinks, 0);
  await modal().success({ confirm: true });
  assert.equal(unlinks, 1);
  assert.equal(p.data.glassesBound, false);
  await startBinding();
  assert.equal(created, 2);
  assert.equal(p.data.qrPath, "/qr.png");
  p.onHide();
});

test("binding poll never overlaps and ignores a late confirmation after a page hide", async () => {
  let resolve;
  let checks = 0;
  const { p, tick, startBinding, hasInterval } = pollFixture({
    me() { checks++; return new Promise(done => { resolve = done; }); },
  });
  await startBinding();
  await tick(2000);
  assert.equal(checks, 1);
  p.onHide();
  resolve(bindingStatus(true));
  await new Promise(done => setImmediate(done));
  assert.equal(hasInterval(), false);
  assert.equal(p.data.glassesBound, false);
  assert.equal(p.data.qrPath, "");
});

test("an already-claimed QR can become bound just after the on-screen code expires", async () => {
  let bound = false, issued = 0;
  const { p, tick, startBinding, removed, hasInterval } = pollFixture({
    me: async () => bindingStatus(bound),
    binding: async () => { issued++; return {}; },
  }, { validFor: 900 });
  await startBinding();
  await tick(1000);
  assert.equal(p.data.qrExpired, true);
  assert.deepEqual(removed, ["/qr.png"]);
  bound = true;
  await tick(7000);
  assert.equal(p.data.glassesBound, true);
  assert.equal(p.data.qrExpired, false);
  assert.equal(hasInterval(), false);
  assert.equal(issued, 1);
});

test("an expired QR renews once on the final page after a fresh binding-status check", async () => {
  let issued = 0, checks = 0, finishCheck;
  const { p, tick, startBinding, removed } = pollFixture({
    binding: async () => { issued++; return {}; },
    me: async () => {
      if (++checks === 3) return new Promise(resolve => { finishCheck = resolve; });
      return bindingStatus(false);
    },
  }, { validFor: 10000, numberedPaths: true });
  await startBinding();
  assert.equal(p.data.qrPath, "/qr-1.png");
  await tick(10000);
  assert.equal(p.data.qrPath, "");
  assert.equal(p.data.qrExpired, true);
  assert.equal(issued, 1);

  const renewal = tick(16000);
  await tick(18000);
  assert.equal(checks, 3);
  assert.equal(issued, 1);
  finishCheck(bindingStatus(false));
  await renewal;
  await tick(18001);
  assert.equal(issued, 2);
  assert.equal(p.data.qrPath, "/qr-2.png");
  assert.equal(p.data.qrExpired, false);
  assert.deepEqual(removed, ["/qr-1.png"]);
  p.onHide();
});

test("QR renewal waits for the final comic page and a foreground app", async () => {
  let issued = 0;
  const { p, tick, startBinding, hasInterval } = pollFixture({
    binding: async () => { issued++; return {}; },
    me: async () => bindingStatus(false),
    invites: async () => ({ inviteCode: "a".repeat(32), invitedCount: 0 }),
  }, { validFor: 10000, numberedPaths: true });
  await startBinding();
  p.previousBindingComicPage();
  await tick(16000);
  assert.equal(issued, 1);
  assert.equal(p.data.qrPath, "");
  assert.equal(hasInterval(), false);
  await p.nextBindingComicPage();
  assert.equal(p.data.qrPath, "/qr-2.png");
  p.onHide();
  await tick(32000);
  assert.equal(issued, 2);
  assert.equal(p.data.qrPath, "");
  await p.onShow();
  assert.equal(p.data.qrPath, "/qr-3.png");
  assert.equal(issued, 3);
  p.onHide();
});

test("returning to the final comic page resumes automatic QR generation after an obsolete request", async () => {
  for (const requestFailed of [false, true]) {
    let issued = 0;
    let finishOldBinding;
    const { p } = pollFixture({
      binding() {
        if (++issued !== 1) return Promise.resolve({});
        return new Promise((resolve, reject) => {
          finishOldBinding = () => requestFailed ? reject(new Error("旧请求失败")) : resolve({});
        });
      },
      me: async () => bindingStatus(false),
      invites: async () => ({ inviteCode: "a".repeat(32), invitedCount: 0 }),
    }, { numberedPaths: true });
    await p.refreshIdentity();
    p.nextBindingComicPage();
    const oldBinding = p.nextBindingComicPage();
    p.onHide();
    await p.onShow();
    assert.equal(issued, 1);
    assert.equal(p.data.qrPath, "");
    finishOldBinding();
    await oldBinding;
    assert.equal(issued, 2);
    assert.equal(p.data.error, "");
    assert.equal(p.data.qrPath, "/qr-1.png");
    p.onHide();
  }
});

test("a failed QR renewal leaves a manual retry without repeating the request", async () => {
  let issued = 0;
  const { p, tick, startBinding, hasInterval } = pollFixture({
    binding: async () => {
      if (++issued === 2) throw new Error("暂时无法连接");
      return {};
    },
    me: async () => bindingStatus(false),
  }, { validFor: 10000, numberedPaths: true });
  await startBinding();
  await tick(16000);
  assert.equal(p.data.qrPath, "");
  assert.equal(p.data.error, "暂时无法连接");
  assert.equal(hasInterval(), false);
  await tick(60000);
  assert.equal(issued, 2);
  await p.retryBindingCode();
  assert.equal(issued, 3);
  assert.equal(p.data.qrPath, "/qr-2.png");
  p.onHide();
});

test("a hidden page does not create a QR file from an in-flight response", async () => {
  let resolveBinding, creates = 0;
  const p = pageFixture({ binding: () => new Promise(resolve => { resolveBinding = resolve; }) }, {
    create: async () => { creates++; return { path: "/qr.png", expiresAt: Date.now() + 60000 }; }, remove() {},
  });
  p.syncIdentity();
  showBindingCodePage(p);
  const pending = p.createBinding();
  p.onHide();
  resolveBinding({ qrPngBase64: ONE_PIXEL_PNG });
  await pending;
  assert.equal(creates, 0);
  assert.equal(p.data.qrPath, "");
  assert.equal(p.data.busy, false);
});

test("expiry clears the QR image and removes its file", () => {
  const removed = [];
  const p = pageFixture({}, { remove: value => removed.push(value) });
  p._image = { path: "/qr.png", expiresAt: Date.now() - 1 };
  p.data.qrPath = "/qr.png";
  p.updateCountdown();
  assert.equal(p.data.qrPath, "");
  assert.equal(p.data.qrExpired, true);
  assert.deepEqual(removed, ["/qr.png"]);
});

test("only the WeChat authorization code is submitted and a successful final-step verification shows the QR automatically", async () => {
  const codes = [];
  const confirmed = bindingStatus(false).user;
  const original = { ...confirmed, phoneVerified: false };
  const identity = { accessToken: "mini", user: original };
  const verification = deferred(), ticket = deferred(), earlierStatus = deferred();
  let pendingStatus, issued = 0, finished = false;
  const { p } = pollFixture({
    me: async () => {
      const pending = pendingStatus;
      pendingStatus = null;
      return pending || { user: identity.user, rokidBound: false };
    },
    phone: code => { codes.push(code); return verification.promise; },
    binding: () => { issued++; return ticket.promise; },
  }, { session: {
    load: () => identity,
    updateUser(user) { identity.user = user; },
  } });
  await p.onShow();
  await p.nextBindingComicPage();
  await p.nextBindingComicPage();
  await p.authorizePhone({ detail: { phoneNumber: "13800000000" } });
  assert.deepEqual(codes, []);
  assert.equal(issued, 0);

  pendingStatus = earlierStatus.promise;
  const staleCheck = p.refreshIdentity();
  const event = { detail: { code: "authorized-code", phoneNumber: "ignored" } };
  const authorizing = p.authorizePhone(event).then(() => { finished = true; });
  const duplicate = p.authorizePhone(event);
  try {
    await flush();
    assert.deepEqual(codes, ["authorized-code"]);
    assert.equal(issued, 0);
    verification.resolve({ user: confirmed });
    await flush();
    assert.equal(issued, 1);
    assert.equal(finished, false, "authorization awaits the QR request");
    ticket.resolve({});
    await Promise.all([authorizing, duplicate]);
    assert.equal(issued, 1);
    earlierStatus.resolve({ user: original, rokidBound: false });
    await staleCheck;
    assert.equal(p.data.user.phoneVerified, true);
    assert.equal(p.data.qrPath, "/qr.png");
  } finally {
    verification.resolve({ user: confirmed });
    ticket.resolve({});
    earlierStatus.resolve({ user: original, rokidBound: false });
    await Promise.all([authorizing, duplicate, staleCheck]);
    p.onHide();
  }
});

test("a late phone authorization cannot verify or issue a binding code for a different account", async () => {
  const originalUser = { ...bindingStatus(false).user, phoneVerified: false };
  let identity = { accessToken: "original-token", user: originalUser };
  const verification = deferred();
  let issued = 0;
  const { p } = pollFixture({
    me: async () => ({ user: identity.user, rokidBound: false }),
    phone: () => verification.promise,
    binding: async () => { issued++; return {}; },
  }, { session: {
    load: () => identity,
    updateUser(user) { identity.user = user; },
  } });
  await p.onShow();
  await p.nextBindingComicPage();
  await p.nextBindingComicPage();
  const authorizing = p.authorizePhone({ detail: { code: "first-account-code" } });
  identity = { accessToken: "new-token", user: { id: "u2", nickname: "乙", phoneVerified: false } };
  p.syncIdentity();
  await p.refreshIdentity();
  verification.resolve({ user: { ...originalUser, phoneVerified: true } });
  await authorizing;
  assert.equal(p.data.user.id, "u2");
  assert.equal(p.data.user.phoneVerified, false);
  assert.equal(issued, 0);
  assert.equal(p.data.qrPath, "");
  p.onHide();
});

test("an account already linked to Rokid does not generate another QR", async () => {
  let qrRequests = 0;
  const p = pageFixture({
    me: async () => ({ user: { id: "u1", phoneVerified: true }, rokidBound: true }),
    binding: async () => { qrRequests++; },
  });
  await p.refreshIdentity();
  await p.createBinding();
  assert.equal(p.data.glassesBound, true);
  assert.equal(qrRequests, 0);
});

test("unlink awaits an explicit confirmation and keeps the bound state on failure", async () => {
  let modal;
  let attempts = 0;
  const p = pageFixture({
    me: async () => bindingStatus(true),
    unlinkRokid: async () => { if (++attempts === 1) throw new Error("暂时无法连接"); },
  }, undefined, { wx: { showShareMenu() {}, showModal(options) { modal = options; } } });
  await p.refreshIdentity();

  p.confirmUnlink();
  assert.equal(modal.confirmText, "解除绑定");
  await modal.success({ confirm: false });
  assert.equal(attempts, 0);
  assert.equal(p.data.glassesBound, true);
  assert.equal(p.data.bindingComicVisible, false);
  p.confirmUnlink();
  await modal.success({ confirm: true });
  assert.equal(p.data.glassesBound, true);
  assert.equal(p.data.error, "暂时无法连接");
  p.confirmUnlink();
  await modal.success({ confirm: true });
  assert.equal(p.data.glassesBound, false);
  assert.equal(p.data.bindingComicVisible, true);
});

test("a pending unlink cannot turn a different bound account's home card into a binding comic", async () => {
  let identity = { accessToken: "first-token", user: bindingStatus(false).user };
  let modal, finishUnlink;
  const p = page({
    "../../utils/api": {
      me: async () => ({ user: identity.user, deviceBound: true }),
      unlinkDevice: () => new Promise(resolve => { finishUnlink = resolve; }),
    },
    "../../utils/session": { load: () => identity, updateUser() {} },
    "../../utils/binding-image": { remove() {} },
  }, { wx: { showShareMenu() {}, showModal(options) { modal = options; } } });
  p.syncIdentity();
  await p.refreshIdentity();
  await p.openProfile();
  assert.equal(p.data.bindingPanelOpen, true);
  p.confirmUnlink();
  const originalUnlink = modal.success({ confirm: true });

  identity = { accessToken: "second-token", user: { id: "u2", nickname: "乙", phoneVerified: true } };
  p.syncIdentity();
  await p.refreshIdentity();
  finishUnlink();
  await originalUnlink;

  assert.equal(p.data.user.id, "u2");
  assert.equal(p.data.bindingPanelOpen, false);
  assert.equal(p.data.glassesBound, true);
  assert.equal(p.data.bindingComicVisible, false);
  assert.notEqual(p.data.notice, "已解除眼镜绑定");
});

test("a confirmed binding returns to the visible group once, without moving returning players", () => {
  const scrolls = [], rendered = [];
  const p = page({
    "../../utils/api": {}, "../../utils/session": { load: () => null }, "../../utils/binding-image": {},
  }, { wx: { pageScrollTo: opts => scrolls.push({ ...opts }) } });
  p.setData({ user: { id: "u1" }, wecomJoinGroupUrl: "https://work.weixin.qq.com/gm/test" });
  p.setData = (patch, done) => { Object.assign(p.data, patch); if (done) rendered.push(done); };
  const flush = () => rendered.splice(0).forEach(done => done());
  p.setBindingStatus(true, "device");
  flush();
  assert.equal(scrolls.length, 0);
  p.setBindingStatus(false, null);
  p.setBindingStatus(true, "device");
  assert.equal(scrolls.length, 0);
  flush();
  p.setBindingStatus(true, "device");
  flush();
  assert.deepEqual(scrolls, [{ scrollTop: 0, duration: 0 }]);
  p.setBindingStatus(false, null);
  p.setBindingStatus(true, "rokid");
  p._active = false;
  flush();
  assert.equal(scrolls.length, 1);
});

test("binding polling reveals the group above a received card without waiting for another page visit", async () => {
  let bound = false;
  const scrolls = [];
  const { p, startBinding, tick } = pollFixture({
    me: async () => ({ ...bindingStatus(false), deviceBound: bound }),
  }, { pageScrollTo: options => scrolls.push([options.scrollTop, p.data.glassesBound, p.data.bindingComicVisible]) });
  p.setData = (patch, rendered) => { Object.assign(p.data, patch); rendered?.(); };
  p.setData({ wecomJoinGroupUrl: "configured", receivedShareCode: "a".repeat(32) });
  await startBinding();
  assert.deepEqual(scrolls, []);
  bound = true;
  await tick(2000);
  assert.deepEqual(scrolls, [[0, true, false]]);
  await p.refreshIdentity();
  assert.equal(scrolls.length, 1);
  p.onHide();
});

test("a remote unlink returns to binding and the owner can still remove their public outfit", async () => {
  let dialog;
  const writes = [];
  const p = pageFixture({
    me: async () => ({ ...bindingStatus(true), hasPublicOutfit: true }),
    equipTitle: async id => { writes.push(id); return { titleId: null }; },
  }, undefined, { wx: { showModal: opts => { dialog = opts; } } });
  p.syncIdentity();
  await p.refreshIdentity();
  p.workshopUnbound({ detail: { owner: "another-account" } });
  assert.equal(p.data.glassesBound, true);
  p.workshopUnbound({ detail: { owner: "u1" } });
  assert.equal(p.data.glassesBound, false);
  assert.equal(p.data.bindingComicVisible, true);
  assert.equal(p.data.profileStats.hasPublicOutfit, true);
  p.removePublicOutfit();
  await dialog.success({ confirm: false });
  assert.deepEqual(writes, []);
  p.removePublicOutfit();
  await dialog.success({ confirm: true });
  assert.deepEqual(writes, [null]);
  assert.equal(p.data.profileStats.hasPublicOutfit, false);
});
