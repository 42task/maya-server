const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { load, page } = require("./helpers");

function fixture() {
  const removed = [];
  const p = page({
    "../../utils/api": {},
    "../../utils/session": { load: () => null },
    "../../utils/binding-image": { remove: file => removed.push(file) },
  });
  return { p, removed };
}

test("leaving the home page invalidates a pending binding QR and removes the file", () => {
  const { p, removed } = fixture();
  assert.equal(p.data.bindingComicVisible, false);
  p.toggleBindingPanel();
  assert.equal(p.data.bindingComicVisible, true);
  p._image = { path: "/temporary/qr.png", expiresAt: Date.now() + 60000 };
  p.data.qrPath = "/temporary/qr.png";
  const revision = p._revision;
  p.onHide();
  assert.equal(p.data.bindingComicVisible, false);
  assert.equal(p.data.qrPath, "");
  assert.equal(p._revision, revision + 1);
  assert.deepEqual(removed, ["/temporary/qr.png"]);
});

test("the F-code offer opens and closes on Home and cannot open in Moments preview", () => {
  const { p } = fixture();
  p.openFCode();
  assert.equal(p.data.fCodeOpen, true);
  p.closeFCode();
  assert.equal(p.data.fCodeOpen, false);
  p.openFCode();
  p.onHide();
  assert.equal(p.data.fCodeOpen, false);

  p._active = true;
  p.data.singlePage = true;
  p.openFCode();
  assert.equal(p.data.fCodeOpen, false);
});

test("the ranking tab keeps three real ranks while the full leaderboard remains accessible", () => {
  const p = page({ "../../utils/api": {}, "../../utils/session": { load: () => null } }, undefined, "leaderboard");
  p.data.items = Array.from({ length: 10 }, (_, index) => ({ userId: String(index), rank: index + 1, score: 1000 - index }));
  p.data.rankItems = p.data.items.slice(0, 3);
  p.toggleBoardExpanded();
  assert.equal(p.data.rankItems.length, 10);
  p.toggleBoardExpanded();
  assert.equal(p.data.rankItems.length, 3);
  assert.equal(p.data.items.length, 10);
});

test("an unbound guest can follow a received share card and sees the binding guide", async () => {
  const navigated = [];
  const p = page({
    "../../utils/api": {
      shareCard: async () => ({ shareCode: "a".repeat(32), userId: "owner", likeCount: 0, invitedCount: 0 }),
    }, "../../utils/session": { load: () => null },
    "../../utils/binding-image": { remove() {} },
  }, { wx: { showShareMenu() {}, navigateTo: value => navigated.push(value.url),
    switchTab: value => navigated.push(value.url) } });
  const ref = "a".repeat(32);
  p.onLoad({ ref, join: "1", period: "week", metric: "invites" });
  await p.onShow();
  assert.equal(p.data.bindingComicVisible, true);
  p.openReceivedShare();
  assert.deepEqual(navigated, ["/pages/share/index?ref=" + ref + "&period=week&metric=invites"]);
});

test("home Moments preview reads only the anonymous card and never inspects a login session", async () => {
  const calls = [];
  const fail = () => { throw new Error("preview cannot use identity or mutation"); };
  const ref = "b".repeat(32);
  const p = page({
    "../../utils/api": {
      shareCard: async (code, options) => { calls.push(["card", code, options.auth]); return { shareCode: code, userId: "owner", nickname: "朋友", likeCount: 8, invitedCount: 2 }; },
      leaderboard: async () => { calls.push(["leaderboard"]); return { items: [] }; },
      me: fail, invites: fail, personalBest: fail,
    },
    "../../utils/session": { load: fail, login: fail },
    "../../utils/invites": { isPreview: () => true, remember: fail },
    "../../utils/binding-image": { remove: fail },
  }, { wx: { showShareMenu: fail, navigateTo: fail, switchTab: fail } });
  p.onLoad({ ref, join: "1", period: "week", metric: "likes" }); p._active = true;
  await p.refresh(); await p.login(); await p.loadInvites(); p.toggleBindingPanel(); p.openReceivedShare();
  assert.equal(p.data.singlePage, true); assert.equal(p.data.user, null); assert.equal(p.data.bindingPanelOpen, false);
  assert.equal(p.data.bindingComicVisible, false);
  assert.deepEqual(calls, [["card", ref, "none"]]);
  assert.equal(p.data.receivedCard.likeCount, 8);
  const markup = fs.readFileSync(path.join(__dirname, "../pages/index/index.wxml"), "utf8");
  assert.match(markup, /前往小程序/);
  assert.doesNotMatch(markup, /bindtap="selectBoardMetric"|class="leaderboard"/);
});

test("a late received share response cannot update a hidden homepage", async () => {
  let resolve;
  const p = page({
    "../../utils/api": { shareCard: () => new Promise(value => { resolve = value; }) },
    "../../utils/session": { load: () => null }, "../../utils/binding-image": { remove() {} },
  });
  const ref = "c".repeat(32); p.onLoad({ ref }); p._active = true;
  const pending = p.loadReceivedShare(); p.onHide();
  resolve({ shareCode: ref, userId: "owner", likeCount: 3, invitedCount: 1 }); await pending;
  assert.equal(p.data.receivedCard, null);
});

test("returning from Moments preview on the same homepage enables normal actions and remembers the original ref", async () => {
  let preview = true, reads = 0;
  const remembered = [], shown = [], calls = [];
  const identity = null;
  const ref = "d".repeat(32);
  const p = page({
    "../../utils/api": {
      shareCard: async (code, options) => { calls.push(options?.auth || "optional"); return { shareCode: code, userId: "owner", likeCount: 5, invitedCount: 2 }; },
      leaderboard: () => assert.fail("the home page must not load public rankings"),
      me: async () => { throw new Error("a visitor must not request an identity"); },
      invites: async () => ({ inviteCode: "e".repeat(32), invitedCount: 0 }),
    },
    "../../utils/session": {
      load: () => { if (preview) throw new Error("preview cannot read a session"); reads++; return identity; },
      updateUser() {},
    },
    "../../utils/invites": { isPreview: () => preview, remember: (...values) => remembered.push(values), valid: value => /^[a-f0-9]{32}$/.test(value) },
    "../../utils/binding-image": { remove() {} },
  }, { wx: { showShareMenu: options => shown.push(options) } });
  p.onLoad({ ref, metric: "likes" });
  await p.onShow();
  assert.equal(p.data.singlePage, true); assert.equal(p.data.user, null);
  assert.equal(reads, 0); assert.equal(remembered.length, 0); assert.equal(shown.length, 0);
  preview = false;
  await p.onShow();
  assert.equal(p.data.singlePage, false); assert.equal(p.data.user, null);
  assert.ok(reads > 0);
  assert.deepEqual(remembered, [[ref, false]]);
  assert.deepEqual(calls, ["none", "optional"]);
  assert.equal(shown.length, 0);
  assert.equal(p.data.bindingComicVisible, true);
});

test("the native tab bar has three labeled tabs with local icons and the design tab hosts the board", async () => {
  const app = require("../app.json");
  assert.equal(app.tabBar.custom, undefined);
  assert.deepEqual(app.tabBar.list.map(({ pagePath, text }) => [pagePath, text]), [
    ["pages/index/index", "首页"], ["pages/leaderboard/index", "排行"], ["pages/design-feedback/index", "讨论"],
  ]);
  for (const tab of app.tabBar.list) {
    assert.ok(app.pages.includes(tab.pagePath));
    for (const name of [tab.iconPath, tab.selectedIconPath]) {
      const png = fs.readFileSync(path.join(__dirname, "..", name));
      assert.equal(png.subarray(1, 4).toString(), "PNG");
      assert.equal(png.readUInt32BE(16), 81);
      assert.equal(png.readUInt32BE(20), 81);
      assert.ok(png.length < 40 * 1024);
    }
  }
  const config = require("../pages/design-feedback/index.json");
  assert.equal(config.usingComponents["design-feedback"], "/components/design-feedback/index");
  const markup = fs.readFileSync(path.join(__dirname, "../pages/design-feedback/index.wxml"), "utf8");
  assert.match(markup, /<design-feedback id="designer-feedback" active="{{true}}" bind:returnhome="returnHome" bind:composer="scrollToComposer"/);

  let host;
  const calls = [];
  load("pages/design-feedback/index.js", { "../../utils/home-tab": load("utils/home-tab.js") }, {
    Page: value => { host = value; },
    wx: {
      stopPullDownRefresh: () => calls.push("stop"),
      switchTab: options => calls.push(options.url),
      pageScrollTo: options => calls.push([options.scrollTop, options.duration]),
    },
  });
  host.selectComponent = id => {
    assert.equal(id, "#designer-feedback");
    return { async refreshBoard() { calls.push("reload"); } };
  };
  await host.onPullDownRefresh();
  host.returnHome();
  host.scrollToComposer();
  host.scrollToComposer({ detail: { scrollTop: 248 } });
  assert.deepEqual(calls, ["reload", "stop", "/pages/index/index", [0, 0], [248, 0]]);
});

test("a cached Home consumes only a fresh join handoff and leaves the ranking handoff for its tab", async () => {
  let now = 0;
  const homeTab = load("utils/home-tab.js", {}, { Date: { now: () => now } });
  const p = page({
    "../../utils/api": {},
    "../../utils/session": { load: () => null },
    "../../utils/binding-image": { remove() {} },
    "../../utils/home-tab": homeTab,
  });
  await p.onShow();
  p.nextBindingComicPage();
  assert.equal(p.data.bindingComicPage, 1);
  const stale = homeTab.stageAction("join");
  now += 10001;
  await p.onShow();
  assert.equal(stale(), false);
  assert.equal(p.data.bindingComicPage, 1);

  homeTab.stageBoard("invites", "all");
  homeTab.stageAction("join");
  await p.onShow();
  assert.equal(p.data.bindingComicVisible, true);
  assert.equal(p.data.bindingComicPage, 0);
  assert.equal(homeTab.takeAction(), null);
  assert.deepEqual({ ...homeTab.takeBoard() }, { metric: "invites", period: "all" });
  assert.equal(homeTab.takeBoard(), null);
  p.nextBindingComicPage();
  await p.onShow();
  assert.equal(p.data.bindingComicPage, 1);
});

test("a legacy rank link previews three anonymous ranks before opening the ranking tab once in the full mini program", async () => {
  let preview = true;
  const navigation = [];
  const reads = [];
  const items = Array.from({ length: 5 }, (_, index) => ({ userId: `player-${index}`, rank: index + 1, count: 15 - index }));
  items[0].nickname = "阿鸭１３８ ００１３ ８０００";
  items[0].phoneNumber = "+12025550123";
  const homeTab = load("utils/home-tab.js");
  const p = page({
    "../../utils/api": {
      leaderboard: async (period, metric, { auth }) => { reads.push([period, metric, auth]); return { period, metric, items }; },
    },
    "../../utils/session": { load: () => { if (preview) assert.fail("preview read a session"); return null; } },
    "../../utils/invites": { isPreview: () => preview, remember() {} },
    "../../utils/binding-image": { remove() {} },
    "../../utils/home-tab": homeTab,
  }, { wx: { switchTab: options => navigation.push(options.url) } });
  p.onLoad({ metric: "invites", period: "all" });
  await p.onShow();
  assert.deepEqual(reads, [["all", "invites", "none"]]);
  assert.deepEqual(Array.from(p.data.rankPreview.items, row => row.rank), [1, 2, 3]);
  assert.equal(p.data.rankPreview.items[0].nickname, "阿鸭****8000");
  assert.equal(p.data.rankPreview.items[0].phoneNumber, undefined);
  assert.deepEqual(navigation, []);
  assert.equal(homeTab.takeBoard(), null);

  preview = false;
  await p.onShow();
  assert.deepEqual(navigation, ["/pages/leaderboard/index"]);
  assert.deepEqual({ ...homeTab.takeBoard() }, { metric: "invites", period: "all" });
  await p.onShow();
  assert.deepEqual(navigation, ["/pages/leaderboard/index"]);
  assert.equal(homeTab.takeBoard(), null);
  assert.equal(p.data.rankPreview, null);
  assert.equal(reads.length, 1);
});

test("a guest opens the score week directly and a failed tab switch cancels that request", () => {
  const home = load("utils/home-tab.js");
  const tabs = [];
  const p = page({
    "../../utils/api": {}, "../../utils/session": { load: () => null },
    "../../utils/home-tab": home, "../../utils/binding-image": {},
  }, { wx: { switchTab: opts => tabs.push(opts), showToast() {} } });
  p.openWeeklyBoard();
  assert.equal(tabs[0].url, home.BOARD_PATH);
  assert.deepEqual({ ...home.takeBoard() }, { metric: "score", period: "week" });
  p.openWeeklyBoard();
  tabs[1].fail();
  assert.equal(home.takeBoard(), null);
  p.setData({ singlePage: true });
  p.openWeeklyBoard();
  assert.equal(tabs.length, 2);
});

test("signed-in readers can use ranking controls and prize rules entirely offline", () => {
  const calls = [];
  const identity = { accessToken: "token", user: { id: "player" } };
  const dependencies = {
    "../../utils/session": { load: () => identity },
    "../../utils/api": new Proxy({}, { get: (_, name) => () => calls.push(name) }),
    "../../utils/binding-image": { remove() {} }
  };
  const wx = { request: () => calls.push("request"), uploadFile: () => calls.push("upload") };
  const home = page(dependencies, { wx });
  home.setData({ user: identity.user });
  home.openFCode();
  assert.equal(home.data.fCodeOpen, true);
  home.closeFCode();
  const board = page(dependencies, { wx }, "leaderboard");
  board.setData({ selfUserId: identity.user.id, boardMetric: "score", boardPeriod: "week" });
  board.toggleMore();
  board.openFCode();
  assert.equal(board.data.boardMore, true);
  assert.equal(board.data.fCodeOpen, true);
  board.closeFCode();
  board.toggleMore();
  assert.deepEqual(calls, []);
});
