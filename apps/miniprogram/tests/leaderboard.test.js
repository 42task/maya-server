const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { runInNewContext } = require("node:vm");
const { load, page } = require("./helpers");
const profile = require("../utils/profile");

function fixture(period, options = {}) {
  const pending = [];
  let identity = Object.hasOwn(options, "identity") ? options.identity : { accessToken: "signed-in-token", user: { id: "u1", nickname: "玩家" } };
  const p = page({
    "../../utils/api": {
      leaderboard(period, metric, options) {
        return new Promise((resolve, reject) => pending.push({ period, metric, options, resolve, reject }));
      },
      me: options.me || (async () => ({ user: identity.user, deviceBound: true })),
      cartridges: options.cartridges,
      leaderboardPlayerPhone: options.playerPhone || (() => assert.fail("unexpected phone lookup")),
      personalBest: () => assert.fail("public rankings must not read private score history"),
    },
    "../../utils/session": {
      load() { if (options.preview) assert.fail("the preview must not read a session"); return identity; },
      login: () => assert.fail("opening a ranking must not initiate login"),
    },
    "../../utils/invites": { isPreview: () => !!options.preview },
    ...(options.homeTab ? { "../../utils/home-tab": options.homeTab } : {}),
  }, options.wx ? { wx: options.wx } : undefined, "leaderboard");
  if (period) p.setData({ boardPeriod: period });
  return { p, pending, changeIdentity(value) { identity = value; } };
}
const change = period => ({ currentTarget: { dataset: { period } } });
const response = (period, score) => ({ period, items: [{ userId: "u1", nickname: "玩家", rank: 1, score }], me: { userId: "u1", rank: 1, score } });

test("the leaderboard API requests an explicit period and defaults to all-time", async () => {
  const urls = [];
  const api = load("utils/api.js", {
    "./request": { get: async (url) => { urls.push(url); } },
    "./config": { GAME_ID: "leqi-manufacturing" },
  });
  await api.leaderboard();
  await api.leaderboard("week");
  const first = new URL(urls[0], "https://test.invalid");
  const second = new URL(urls[1], "https://test.invalid");
  assert.equal(first.searchParams.get("period"), "all");
  assert.equal(first.searchParams.get("metric"), "score");
  assert.equal(second.searchParams.get("period"), "week");
  assert.equal(second.searchParams.get("metric"), "score");
  await api.leaderboard("week", "likes");
  const social = new URL(urls[2], "https://test.invalid");
  assert.equal(social.searchParams.get("period"), "week");
  assert.equal(social.searchParams.get("metric"), "likes");
});

test("the ranking tab requests the weekly board unless a direct link selects all-time", async () => {
  const template = fs.readFileSync(path.join(__dirname, "../pages/leaderboard/index.wxml"), "utf8");
  const periods = Array.from(template.matchAll(/data-period="(week|all)"[^>]*>(本周榜|总榜)<\/button>/g),
    ([, period, label]) => [period, label]);
  assert.deepEqual(periods, [["week", "本周榜"], ["all", "总榜"]]);

  for (const { options, expected } of [{ options: {}, expected: "week" }, { options: { period: "all" }, expected: "all" }]) {
    const { p, pending } = fixture();
    p.onLoad(options);
    const firstLoad = p.onShow();
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(p.data.boardPeriod, expected);
    assert.deepEqual(pending.map(({ period, metric }) => [period, metric]), [[expected, "score"]]);
    pending[0].resolve(response(expected, 1000));
    await firstLoad;
    assert.equal(p.data.me.score, 1000);
  }
});

test("changing period clears the previous best and ignores an older success while loading", async () => {
  const { p, pending } = fixture("all");
  const old = p.loadLeaderboard();
  p.data.items = [{ score: 2000 }];
  p.data.me = { score: 2000 };
  const current = p.selectBoardPeriod(change("week"));
  assert.equal(p.data.boardPeriod, "week");
  assert.equal(p.data.me, null);
  assert.equal(p.data.items.length, 0);
  assert.deepEqual(pending.map(value => value.period), ["all", "week"]);
  pending[0].resolve(response("all", 2000));
  await old;
  assert.equal(p.data.boardLoading, true);
  assert.equal(p.data.items.length, 0);
  pending[1].resolve(response("week", 1000));
  await current;
  assert.equal(p.data.boardLoading, false);
  assert.equal(p.data.items[0].score, 1000);
  assert.equal(p.data.me.score, 1000);
});

test("an obsolete failure does not replace the new board or its loading state", async () => {
  const { p, pending } = fixture("all");
  const old = p.loadLeaderboard();
  const current = p.selectBoardPeriod(change("week"));
  pending[1].resolve(response("week", 1000));
  await current;
  pending[0].reject(new Error("old request failed"));
  await old;
  assert.equal(p.data.boardError, "");
  assert.equal(p.data.boardLoading, false);
  assert.equal(p.data.me.score, 1000);
});

test("switching all to week to all cannot resurrect the first all-time response", async () => {
  const { p, pending } = fixture("all");
  const first = p.loadLeaderboard();
  const second = p.selectBoardPeriod(change("week"));
  const latest = p.selectBoardPeriod(change("all"));
  pending[2].resolve(response("all", 2500));
  await latest;
  pending[1].resolve(response("week", 1000));
  pending[0].resolve(response("all", 2000));
  await Promise.all([first, second]);
  assert.equal(p.data.boardPeriod, "all");
  assert.equal(p.data.me.score, 2500);
  assert.equal(p.data.boardLoading, false);
});

test("a mismatched response period is rejected instead of displayed as the selected board", async () => {
  const { p, pending } = fixture();
  const request = p.loadLeaderboard();
  pending[0].resolve(response("all", 2000));
  await request;
  assert.match(p.data.boardError, /响应无效/);
  assert.equal(p.data.me, null);
  assert.equal(p.data.items.length, 0);
  assert.equal(p.data.boardLoading, false);
});

test("invalid or already selected periods do not send a request", () => {
  const { p, pending } = fixture();
  p.selectBoardPeriod(change("week"));
  p.selectBoardPeriod(change("month"));
  assert.equal(pending.length, 0);
});

const metricChange = metric => ({ currentTarget: { dataset: { metric } } });
const socialResponse = (metric, period, count) => ({ metric, period,
  items: [{ userId: "u1", nickname: "玩家", rank: 1, count }], me: { userId: "u1", rank: 1, count } });

test("selecting a social metric clears scores and ignores a score response that finishes later", async () => {
  const { p, pending } = fixture();
  const old = p.loadLeaderboard();
  p.data.items = [{ score: 2000 }]; p.data.me = { score: 2000 }; p.data.boardExpanded = true;
  const current = p.selectBoardMetric(metricChange("likes"));
  assert.equal(p.data.boardMetric, "likes"); assert.equal(p.data.me, null); assert.equal(p.data.rankItems.length, 0);
  assert.equal(p.data.boardExpanded, false);
  assert.deepEqual(pending.map(value => [value.metric, value.period]), [["score", "week"], ["likes", "week"]]);
  pending[0].resolve(response("week", 2000)); await old;
  assert.equal(p.data.boardLoading, true); assert.equal(p.data.items.length, 0);
  pending[1].resolve(socialResponse("likes", "week", 12)); await current;
  assert.equal(p.data.me.count, 12); assert.equal(p.data.items[0].score, undefined); assert.equal(p.data.boardLoading, false);
});

test("rapid metric and period changes keep only the latest social board and ignore old failures", async () => {
  const { p, pending } = fixture("all");
  const first = p.selectBoardMetric(metricChange("likes"));
  const second = p.selectBoardPeriod(change("week"));
  const latest = p.selectBoardMetric(metricChange("invites"));
  pending[2].resolve(socialResponse("invites", "week", 3)); await latest;
  pending[1].reject(new Error("old like week failed")); pending[0].resolve(socialResponse("likes", "all", 50));
  await Promise.all([first, second]);
  assert.equal(p.data.boardMetric, "invites"); assert.equal(p.data.boardPeriod, "week");
  assert.equal(p.data.me.count, 3); assert.equal(p.data.boardError, ""); assert.equal(p.data.boardLoading, false);
});

test("social metrics require an exact metric response while legacy score responses remain supported", async () => {
  for (const result of [response("week", 2000), socialResponse("invites", "week", 7)]) {
    const { p, pending } = fixture(); const request = p.selectBoardMetric(metricChange("likes"));
    pending[0].resolve(result); await request;
    assert.match(p.data.boardError, /响应无效/); assert.equal(p.data.me, null); assert.equal(p.data.items.length, 0);
  }
  const { p, pending } = fixture(); const request = p.loadLeaderboard();
  pending[0].resolve(response("week", 2000)); await request; assert.equal(p.data.me.score, 2000);
});

test("invalid and already selected metrics cannot trigger a request", () => {
  const { p, pending } = fixture();
  p.selectBoardMetric(metricChange("score")); p.selectBoardMetric(metricChange("invalid"));
  assert.equal(pending.length, 0);
});

test("a hidden page ignores a pending social response", async () => {
  const { p, pending } = fixture(); const request = p.selectBoardMetric(metricChange("likes"));
  p.onHide(); pending[0].resolve(socialResponse("likes", "week", 99)); await request;
  assert.equal(p.data.me, null); assert.equal(p.data.items.length, 0);
});

test("public rank avatars fall back to the static duck when an old avatar stops loading", async () => {
  const avatarUrl = "https://g.4mr.cn/api/v1/avatars/" + "a".repeat(64) + ".webp";
  const { p, pending } = fixture();
  const loading = p.loadLeaderboard();
  const result = response("week", 100);
  result.items[0].avatarUrl = avatarUrl;
  pending[0].resolve(result);
  await loading;
  assert.equal(p.data.rankItems[0].avatarSrc, avatarUrl);
  p.avatarLoadError({ currentTarget: { dataset: { user: "u1", src: avatarUrl } } });
  assert.equal(p.data.rankItems[0].avatarSrc, profile.FALLBACK_AVATAR);
});

test("the ranking summary displays the appropriate public score or social count for the selected period", async () => {
  const template = fs.readFileSync(path.join(__dirname, "../pages/leaderboard/index.wxml"), "utf8");
  const displayed = (p, field) => {
    const expression = template.match(new RegExp(`class="${field}">{{([^}]+)}}`))[1];
    return runInNewContext(expression, p.data);
  };
  const { p, pending } = fixture();
  const score = p.loadLeaderboard();
  pending[0].resolve(response("week", 0));
  await score;
  assert.equal(displayed(p, "best-label"), "我的本周最高分");
  assert.equal(displayed(p, "best-score"), 0);
  assert.equal(displayed(p, "my-rank"), "第 1 名");

  const likes = p.selectBoardMetric(metricChange("likes"));
  pending[1].resolve(socialResponse("likes", "week", 8));
  await likes;
  assert.equal(displayed(p, "best-label"), "我的本周点赞");
  assert.equal(displayed(p, "best-score"), 8);
  const all = p.selectBoardPeriod(change("all"));
  pending[2].resolve(socialResponse("likes", "all", 19));
  await all;
  assert.equal(displayed(p, "best-label"), "我的累计点赞");
  assert.equal(displayed(p, "best-score"), 19);
});

test("the floating rank survives list truncation and only the viewer's visible row is highlighted", async () => {
  const template = fs.readFileSync(path.join(__dirname, "../pages/leaderboard/index.wxml"), "utf8");
  const panelClass = template.match(/class="board-summary {{([^}]+)}}"/)[1];
  const rowClass = template.match(/class="rank-row {{([^}]+)}}"/)[1];
  const { p, pending } = fixture();
  const loading = p.loadLeaderboard();
  assert.equal(runInNewContext(panelClass, p.data), "");
  const top = [1, 2, 3].map(rank => ({ rank, userId: `other-${rank}`, score: 20 - rank }));
  const self = { rank: 4, userId: "u1", score: 11 };
  pending[0].resolve({ period: "week", items: [...top, self], me: self, privateView: true });
  await loading;
  assert.equal(p.data.privateView, true);
  assert.equal(runInNewContext(panelClass, p.data), "my-rank-panel");
  assert.equal(p.data.me.rank, 4);
  assert.equal(p.data.rankItems.length, 3);
  p.toggleBoardExpanded();
  assert.deepEqual(Array.from(p.data.rankItems, item => runInNewContext(rowClass, { ...p.data, item })),
    ["", "", "", "self-row"]);

  const refreshed = p.loadLeaderboard();
  assert.equal(p.data.items.length, 0);
  assert.equal(p.data.privateView, false);
  pending[1].resolve({ period: "week", items: top, me: { ...self, rank: 51 } });
  await refreshed;
  assert.equal(p.data.me.rank, 51);
  assert.equal(runInNewContext(panelClass, p.data), "my-rank-panel");
});

test("hiding the ranking tab discards previously rendered private rows before another viewer opens it", async () => {
  const { p, pending, changeIdentity } = fixture();
  const opening = p.onShow();
  pending[0].resolve({ ...response("week", 20), privateView: true });
  await opening;
  assert.equal(p.data.rankItems[0].userId, "u1");
  p.onHide();
  assert.equal(p.data.items.length, 0);
  assert.equal(p.data.rankItems.length, 0);
  assert.equal(p.data.me, null);
  assert.equal(p.data.privateView, false);

  changeIdentity(null);
  const anonymous = p.onShow();
  pending[1].reject(new Error("unavailable"));
  await anonymous;
  assert.equal(p.data.rankItems.length, 0);
  assert.equal(p.data.me, null);
});

test("a visitor or Moments viewer reads only the anonymous board without a personal row", async () => {
  for (const preview of [false, true]) {
    const { p, pending } = fixture("all", { identity: null, preview });
    const opening = p.onShow();
    assert.equal(pending.length, 1);
    assert.equal(pending[0].options.auth, "none");
    assert.equal(pending[0].options.includeSelf, undefined);
    assert.equal(pending[0].options.includeContacts, undefined);
    pending[0].resolve(response("all", 42));
    await opening;
    assert.equal(p.data.me, null);
    assert.equal(p.data.selfUserId, "");
    assert.equal(p.data.rankItems[0].score, 42);
  }
});

test("an expired bearer falls back to anonymous ranks without exposing the previous identity or logging in", async () => {
  const { p, pending } = fixture();
  const loading = p.loadLeaderboard();
  assert.equal(pending[0].options.auth, "optional");
  assert.equal(pending[0].options.recoverSession, false);
  assert.equal(pending[0].options.includeSelf, true);
  assert.equal(pending[0].options.includeContacts, true);
  pending[0].reject(Object.assign(new Error("expired"), { status: 401 }));
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(pending[1].options.auth, "none");
  assert.equal(pending[1].options.includeSelf, undefined);
  assert.equal(pending[1].options.includeContacts, undefined);
  pending[1].resolve({ ...response("week", 66), canCallPlayers: true,
    items: [{ ...response("week", 66).items[0], phoneNumber: sampleNumber }] });
  await loading;
  assert.equal(p.data.me, null);
  assert.equal(p.data.selfUserId, "");
  assert.equal(p.data.rankItems[0].score, 66);
  assert.equal(p.data.canCallPlayers, false);
  assert.equal(p.data.rankItems[0].phoneNumber, undefined);
});

test("an older token response cannot overwrite a newer view for the same account", async () => {
  const { p, pending, changeIdentity } = fixture();
  const first = p.loadLeaderboard();
  changeIdentity({ accessToken: "renewed-token", user: { id: "u1", nickname: "玩家" } });
  pending[0].resolve(response("week", 999));
  await first;
  assert.equal(p.data.me, null);
  assert.equal(p.data.items.length, 0);
  const renewed = p.loadLeaderboard();
  pending[1].resolve(response("week", 20));
  await renewed;
  assert.equal(p.data.me.score, 20);
});

test("a cached ranking tab consumes only fresh handoffs and a metric-only link preserves its selected period", async () => {
  let now = 0;
  const homeTab = load("utils/home-tab.js", {}, { Date: { now: () => now } });
  const { p, pending } = fixture("all", { homeTab });
  homeTab.stageBoard("invites", "week");
  now += 10001;
  const first = p.onShow();
  assert.equal(pending[0].metric, "score");
  assert.equal(pending[0].period, "all");
  pending[0].resolve(response("all", 100));
  await first;

  p.setData({ boardExpanded: true });
  homeTab.stageAction("join");
  homeTab.stageBoard("likes");
  const cached = p.onShow();
  assert.equal(pending[1].metric, "likes");
  assert.equal(pending[1].period, "all");
  assert.equal(p.data.boardExpanded, false);
  pending[1].resolve(socialResponse("likes", "all", 9));
  await cached;
  assert.equal(homeTab.takeBoard(), null);
  assert.equal(homeTab.takeAction(), "join");
});

test("the private player phone lookup posts the selected ranking filters without recovering login", async () => {
  const calls = [];
  const api = load("utils/api.js", {
    "./request": { post: async (...args) => calls.push(args) },
    "./config": { GAME_ID: "leqi-manufacturing" },
  });
  await api.leaderboardPlayerPhone("id/2", "invites", "week");
  assert.deepEqual(JSON.parse(JSON.stringify(calls)), [[
    "/leaderboard/players/id%2F2/phone", { metric: "invites", period: "week" },
    { auth: "optional", recoverSession: false },
  ]]);
});

const sampleNumber = "+12025550100";
const anotherNumber = "+12025550101";
const rankedPlayer = { userId: "2", nickname: "玩家乙", rank: 1, score: 30, phoneNumber: sampleNumber };
const rankTap = (user = rankedPlayer.userId) => ({ currentTarget: { dataset: { user } } });

function callFixture(options = {}) {
  const modals = [], lookups = [], calls = [], toasts = [];
  const { p, pending, changeIdentity } = fixture("week", {
    ...options,
    playerPhone: (...args) => new Promise((resolve, reject) => lookups.push({ args, resolve, reject })),
    wx: {
      showModal: modal => modals.push(modal),
      makePhoneCall: options => { calls.push(options.phoneNumber); options.success(); },
      showToast: options => toasts.push(options.title),
    },
  });
  return { p, pending, changeIdentity, modals, lookups, calls, toasts };
}

async function showCallBoard(view, result) {
  const opening = view.p.onShow();
  view.pending.at(-1).resolve({ ...response("week", 20), items: [rankedPlayer], ...result });
  await opening;
}

test("Root sees a compact contact action and the verified number only inside confirmation", async () => {
  const template = fs.readFileSync(path.join(__dirname, "../pages/leaderboard/index.wxml"), "utf8");
  const phoneButton = template.match(/<button wx:if="{{([^}]+)}}" class="rank-phone"[\s\S]*?<\/button>/);
  assert.ok(phoneButton);
  assert.match(phoneButton[0], /bindtap="callRankPlayer"[\s\S]*>联系<\/button>/);
  assert.doesNotMatch(template, /<button[^>]*class="rank-row/);
  const view = callFixture();
  await showCallBoard(view, { canCallPlayers: true });
  assert.equal(view.p.data.privateView, false, "Root can call even without a private rank");
  assert.equal(view.p.data.canCallPlayers, true);
  const item = view.p.data.rankItems[0];
  assert.equal(item.canContact, true);
  assert.doesNotMatch(phoneButton[0], /phoneNumber/);
  assert.equal(JSON.stringify(view.p.data).includes(sampleNumber), false);
  assert.equal(runInNewContext(phoneButton[1], { ...view.p.data, item }), true);
  assert.equal(runInNewContext(phoneButton[1], { ...view.p.data, item, canCallPlayers: false }), false);

  const calling = view.p.callRankPlayer(rankTap());
  await view.p.callRankPlayer(rankTap());
  assert.equal(view.modals.length, 1);
  assert.match(view.modals[0].content, /玩家乙/);
  assert.ok(view.modals[0].content.includes(sampleNumber));
  assert.equal(view.lookups.length, 0);
  assert.equal(view.calls.length, 0);
  assert.equal(view.p.data.callingPlayer, true);
  view.modals[0].success({ confirm: true });
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(view.lookups[0].args, ["2", "score", "week"]);
  view.lookups[0].resolve({ phoneNumber: sampleNumber });
  await calling;
  assert.deepEqual(view.calls, [sampleNumber]);
  assert.equal(view.p.data.rankItems[0].canContact, true);
  assert.equal(view.p.data.callingPlayer, false);

  const canceled = view.p.callRankPlayer(rankTap());
  view.modals[1].success({ confirm: false });
  await canceled;
  assert.equal(view.lookups.length, 1);
  assert.equal(view.calls.length, 1);
  assert.equal(view.p.data.callingPlayer, false);
});

test("only Root sees verified numbers and can call visible players other than themselves", async () => {
  for (const [options, board] of [
    [{}, { privateView: true }],
    [{ identity: null }, { canCallPlayers: true }],
    [{ identity: null, preview: true }, { canCallPlayers: true }],
  ]) {
    const view = callFixture(options);
    await showCallBoard(view, board);
    assert.equal(view.p.data.canCallPlayers, false);
    assert.equal(view.p.data.items[0].phoneNumber, undefined);
    assert.equal(view.p.data.rankItems[0].phoneNumber, undefined);
    await view.p.callRankPlayer(rankTap());
    assert.equal(view.modals.length, 0);
  }
  const view = callFixture();
  const self = { ...response("week", 20).items[0], phoneNumber: anotherNumber };
  await showCallBoard(view, { canCallPlayers: true, me: self, items: [
    rankedPlayer, self, { userId: "3", rank: 3, score: 18, phoneNumber: "not-verified" },
    { userId: "4", rank: 4, score: 16, phoneNumber: anotherNumber }
  ] });
  assert.equal(view.p.data.me.phoneNumber, undefined);
  assert.equal(view.p.data.rankItems[1].phoneNumber, undefined);
  assert.equal(view.p.data.rankItems[2].phoneNumber, undefined);
  await view.p.callRankPlayer(rankTap("u1"));
  await view.p.callRankPlayer(rankTap("3"));
  await view.p.callRankPlayer(rankTap("4"));
  assert.equal(view.modals.length, 0);
  view.p.toggleBoardExpanded();
  const call = view.p.callRankPlayer(rankTap("4"));
  assert.ok(view.modals[0].content.includes(anotherNumber));
  view.modals[0].success({ confirm: false });
  await call;
  assert.equal(view.lookups.length, 0);
});

test("a changed ranking, a hidden page or a different session discards a pending call", async () => {
  const changed = callFixture();
  await showCallBoard(changed, { canCallPlayers: true });
  const staleConfirmation = changed.p.callRankPlayer(rankTap());
  const replacement = changed.p.selectBoardPeriod(change("all"));
  assert.equal(changed.p.data.rankItems.length, 0);
  changed.modals[0].success({ confirm: true });
  await staleConfirmation;
  assert.equal(changed.lookups.length, 0);
  changed.pending.at(-1).resolve(response("all", 20));
  await replacement;

  for (const invalidate of [
    view => view.p.onHide(),
    view => view.changeIdentity({ accessToken: "renewed-token", user: { id: "u1" } }),
  ]) {
    const view = callFixture();
    await showCallBoard(view, { canCallPlayers: true });
    const calling = view.p.callRankPlayer(rankTap());
    view.modals[0].success({ confirm: true });
    await new Promise(resolve => setImmediate(resolve));
    invalidate(view);
    view.lookups[0].resolve({ phoneNumber: sampleNumber });
    await calling;
    assert.equal(view.calls.length, 0);
    assert.equal(view.toasts.length, 0);
    assert.equal(JSON.stringify(view.p.data).includes(sampleNumber), false);
  }
});

test("a changed, missing or revoked phone is hidden and never dialed", async () => {
  for (const [status, message] of [
    [200, "号码已变更，请刷新排行榜"],
    [404, "暂无可拨打的已验证手机号"],
    [401, "拨号权限已失效，请刷新排行榜"],
    [403, "拨号权限已失效，请刷新排行榜"],
  ]) {
    const view = callFixture();
    await showCallBoard(view, { canCallPlayers: true, items: [
      rankedPlayer, { userId: "3", rank: 2, score: 18, phoneNumber: anotherNumber }
    ] });
    const calling = view.p.callRankPlayer(rankTap());
    view.modals[0].success({ confirm: true });
    await new Promise(resolve => setImmediate(resolve));
    if (status === 200) view.lookups[0].resolve({ phoneNumber: anotherNumber });
    else view.lookups[0].reject(Object.assign(new Error("details"), { status }));
    await calling;
    assert.equal(view.calls.length, 0);
    assert.equal(view.toasts.at(-1), message);
    assert.equal(view.p.data.rankItems[0].phoneNumber, undefined);
    const stillAuthorized = status === 200 || status === 404;
    assert.equal(view.p.data.canCallPlayers, stillAuthorized);
    assert.equal(view.p.data.rankItems[1].canContact, stillAuthorized);
    await view.p.callRankPlayer(rankTap());
    assert.equal(view.modals.length, 1);
  }
});

test("a score chase uses the full ranking threshold beyond the visible list and resets on metric changes", async () => {
  const { p, pending } = fixture();
  const load = p.loadLeaderboard();
  pending[0].resolve({
    period: "week", metric: "score", privateView: true,
    items: [{ userId: "leader", rank: 1, score: 500 }],
    me: { userId: "u1", rank: 83, score: 12 }, nextHigherScore: 16,
  });
  await load;
  assert.equal(p.data.sprintGoal.target, 16);
  assert.equal(p.data.sprintGoal.progress, 75);
  assert.match(p.data.sprintGoal.title, /追平/);
  assert.match(p.data.sprintGoal.hint, /17 分反超/);
  const social = p.selectBoardMetric(metricChange("likes"));
  assert.equal(p.data.sprintGoal, null);
  pending[1].resolve({ ...socialResponse("likes", "week", 10), nextHigherScore: 16 });
  await social;
  assert.equal(p.data.sprintGoal, null);
});

test("first place, zero score and older servers offer a personal record without guessing the next rival", async () => {
  for (const [rank, score, higher] of [[1, 0, undefined], [1, 10, 30], [50, 12, undefined], [2, 7, 7]]) {
    const { p, pending } = fixture("all");
    const load = p.loadLeaderboard();
    pending[0].resolve({ period: "all", items: [], me: { userId: "u1", rank, score }, nextHigherScore: higher });
    await load;
    assert.equal(p.data.sprintGoal.target, score + 1);
    assert.match(p.data.sprintGoal.title, /刷新历史纪录/);
    p.onHide();
    assert.equal(p.data.sprintGoal, null);
  }
});

test("missing, foreign and anonymous personal results never populate the chase", async () => {
  for (const [options, me] of [[{}, null], [{}, { userId: "foreign", rank: 3, score: 7 }],
    [{ identity: null }, { userId: "u1", rank: 3, score: 7 }]]) {
    const { p, pending } = fixture("week", options);
    const load = p.loadLeaderboard();
    pending[0].resolve({ period: "week", items: [], me, nextHigherScore: 10 });
    await load;
    assert.equal(p.data.sprintGoal, null);
  }
});

test("equipped score titles follow public rows and the pinned viewer without appearing on social boards", async () => {
  const template = fs.readFileSync(path.join(__dirname, "../pages/leaderboard/index.wxml"), "utf8");
  const conditions = Array.from(template.matchAll(/wx:if="{{([^}]+)}}" class="rank-(?:title|costume)"/g), match => match[1]);
  assert.equal(conditions.length, 2);
  const { p, pending } = fixture();
  const loading = p.loadLeaderboard();
  const result = response("week", 20);
  result.items[0].title = "开机新鸭";
  result.me.title = "开机新鸭";
  pending[0].resolve(result);
  await loading;
  for (const condition of conditions) {
    const data = { ...p.data, item: p.data.rankItems[0] };
    assert.equal(runInNewContext(condition, data), "开机新鸭");
    assert.ok(!runInNewContext(condition, { ...data, boardMetric: "likes" }));
    assert.ok(!runInNewContext(condition, { ...data, item: {}, me: {} }));
  }
});

test("the arcade table leads the page, names its metric and exposes the expand state", () => {
  const template = fs.readFileSync(path.join(__dirname, "../pages/leaderboard/index.wxml"), "utf8");
  assert.ok(template.indexOf('class="rank-list"') < template.indexOf('class="next-play"'));
  const heading = template.match(/class="head-player">玩家<\/text>\s*<text>{{([^}]+)}}/)[1];
  for (const [boardMetric, label] of [["score", "最高分"], ["likes", "获赞人数"], ["invites", "邀请人数"]]) {
    assert.equal(runInNewContext(heading, { boardMetric }), label);
  }
  assert.match(template, /aria-expanded="{{boardExpanded}}" bindtap="toggleBoardExpanded"/);
});

test("weekly chase requires explicit confirmation, the original owner and the exact board week", async () => {
  const calls = [], dialogs = [];
  let auth = { user: { id: "u1" }, accessToken: "first" };
  const start = "2026-12-06T16:00:00.000Z";
  const p = page({
    "../../utils/api": {
      leaderboard: async () => ({ ...response("week", 18), window: { start },
        me: { userId: "u1", rank: 4, score: 18 }, nextHigherScore: 22 }),
      setChallenge: async payload => calls.push({ ...payload }),
    },
    "../../utils/session": { load: () => auth },
  }, { Date: class extends Date { static now() { return Date.parse(start); } }, wx: { showModal: options => dialogs.push(options) } }, "leaderboard");
  p.setData({ glassesBound: true });
  await p.loadLeaderboard();
  p.pinScore();
  p.pinScore();
  assert.equal(dialogs.length, 1);
  await dialogs[0].success({ confirm: false });
  assert.equal(calls.length, 0);
  p.pinScore();
  await dialogs[1].success({ confirm: true });
  assert.deepEqual(calls, [{ kind: "score", goal: 22, weekStartsAt: start }]);
  assert.match(p.data.goalNotice, /22/);
  p.pinScore();
  auth = { user: { id: "u2" }, accessToken: "other" };
  await dialogs[2].success({ confirm: true });
  assert.equal(calls.length, 1);
  p.setData({ boardPeriod: "all" });
  p.pinScore();
  assert.equal(dialogs.length, 3);
});

test("equipped sprites use bundled artwork alongside real avatars, including the pinned out-of-list player", async () => {
  const { outfitSrc } = require("../utils/outfits");
  const expected = outfitSrc("debut");
  assert.match(expected, /^\/assets\//);
  const avatarUrl = "https://g.4mr.cn/api/v1/avatars/" + "a".repeat(64) + ".webp";
  const row = { userId: "other", rank: 1, score: 38, title: "开机新鸭", outfit: "debut", avatarUrl };
  const { p, pending } = fixture();
  const loading = p.loadLeaderboard();
  pending[0].resolve({
    period: "week", items: [row, { ...row, userId: "old", outfit: undefined },
      { ...row, userId: "unknown", outfit: "https://invalid.example/icon", outfitSrc: "/unsafe" }],
    me: { ...row, userId: "u1", rank: 54, score: 2 }
  });
  await loading;
  assert.equal(p.data.rankItems[0].avatarSrc, avatarUrl);
  assert.equal(p.data.rankItems[0].outfitSrc, expected);
  assert.equal(p.data.me.outfitSrc, expected);
  assert.equal(p.data.rankItems[1].outfitSrc, "");
  assert.equal(p.data.rankItems[2].outfitSrc, "");
  assert.equal(p.data.rankItems[1].title, row.title);
  p.avatarLoadError({ currentTarget: { dataset: { user: "other", src: avatarUrl } } });
  assert.equal(p.data.rankItems[0].avatarSrc, profile.FALLBACK_AVATAR);
  assert.equal(p.data.rankItems[0].outfitSrc, expected);

  const social = p.selectBoardMetric(metricChange("likes"));
  pending[1].resolve({ metric: "likes", period: "week", items: [row], me: { ...row, userId: "u1" } });
  await social;
  assert.equal(p.data.me.outfitSrc, "");
  assert.equal(p.data.rankItems[0].outfitSrc, "");
});

async function comparisonFixture({ score = 18, history = [], read, save, preview = false, signedIn = true } = {}) {
  const week = "2027-01-03T16:00:00.000Z";
  let now = Date.parse(week);
  let auth = signedIn ? { user: { id: "u1" }, accessToken: "first" } : null;
  const calls = [], dialogs = [], pins = [];
  let timer;
  const p = page({
    "../../utils/api": {
      me: async () => ({ user: auth.user, bound: true }),
      leaderboard: async (period, metric) => ({ period, metric, items: [], window: { start: week },
        me: score === null ? null : { userId: "u1", rank: 1, score } }),
      cartridges: before => { calls.push(before); return read ? read() : { items: history }; },
      setChallenge: save || (async payload => pins.push({ ...payload })),
    },
    "../../utils/session": { load: () => auth },
    "../../utils/invites": { isPreview: () => preview },
  }, {
    Date: class extends Date { static now() { return now; } },
    setTimeout: fn => { timer = fn; return 1; }, clearTimeout: () => { timer = null; },
    wx: { showModal: options => dialogs.push(options) },
  }, "leaderboard");
  p.setData({ glassesBound: true });
  await p.loadLeaderboard();
  return {
    p, calls, dialogs, pins, week,
    swap: () => { auth = { ...auth, accessToken: "replacement" }; },
    rollover: () => { now += 7 * 86400000; if (timer) timer(); },
  };
}

const previousTape = bestScore => ({ monday: "2026-12-28", bestScore });

test("weekly comparison opens privately on demand, handles the year boundary and restores the rank goal", async () => {
  const { p, calls, dialogs, pins, week } = await comparisonFixture({ history: [previousTape(25)] });
  assert.deepEqual(calls, []);
  assert.equal(p.data.sprintGoal.target, 19);
  await p.toggleComparison();
  assert.deepEqual(calls, ["2027-01-04"]);
  assert.equal(p.data.comparison.previous, 25);
  assert.equal(p.data.comparison.current, 18);
  assert.match(p.data.comparison.change, /低 7/);
  assert.equal(p.data.sprintGoal.target, 25);
  p.pinScore();
  await dialogs[0].success({ confirm: true });
  assert.deepEqual(pins, [{ kind: "score", goal: 25, weekStartsAt: week }]);
  await p.toggleComparison();
  assert.equal(p.data.comparison, null);
  assert.equal(p.data.sprintGoal.target, 19);
  assert.equal(p.data.goalNotice, "");
});

test("zero, ties, personal improvement and missing adjacent weeks stay distinct", async () => {
  for (const [score, history, previous, target, change] of [
    [0, [previousTape(0)], 0, 1, /持平/],
    [18, [previousTape(10)], 10, 19, /高 8/],
    [18, [{ monday: "2026-12-21", bestScore: 90 }], null, 19, /上周没有/],
    [null, [previousTape(27)], 27, 27, /本周还没有/],
    [null, [], null, 1, /上周没有/],
  ]) {
    const { p } = await comparisonFixture({ score, history });
    await p.toggleComparison();
    assert.equal(p.data.comparison.previous, previous);
    assert.equal(p.data.comparison.current, score);
    assert.match(p.data.comparison.change, change);
    assert.equal(p.data.sprintGoal.target, target);
  }
});

test("an unranked player can compare private weekly scores, without creating a public row or an oversized goal", async () => {
  const { p, calls, dialogs } = await comparisonFixture({ score: null,
    history: [{ monday: "2027-01-04", bestScore: 99999 }, previousTape(99999)] });
  await p.toggleComparison();
  assert.deepEqual(calls, [undefined]);
  assert.equal(p.data.me, null);
  assert.equal(p.data.comparison.current, 99999);
  assert.match(p.data.sprintGoal.hint, /上限/);
  p.pinScore();
  assert.equal(dialogs.length, 0);
});

test("anonymous and single-page boards never read private cartridges", async () => {
  for (const options of [{ signedIn: false }, { preview: true }]) {
    const { p, calls } = await comparisonFixture(options);
    await p.toggleComparison();
    assert.deepEqual(calls, []);
    assert.equal(p.data.comparison, null);
  }
});

test("failed or malformed private reads do not turn into a zero or a missing week", async () => {
  for (const read of [() => Promise.reject(new Error("offline")), () => ({}), () => ({ items: [previousTape("7")] })]) {
    const { p } = await comparisonFixture({ read });
    await p.toggleComparison();
    assert.match(p.data.comparison.error, /无法比较/);
    assert.equal(p.data.sprintGoal, null);
    await p.toggleComparison();
    assert.equal(p.data.sprintGoal.target, 19);
  }
});

test("late private comparisons cannot survive close, account changes, hide, filters or Monday rollover", async () => {
  for (const interrupt of [
    ({ p }) => p.toggleComparison(), ({ swap }) => swap(), ({ p }) => p.onHide(),
    ({ p }) => p.selectBoardMetric(metricChange("likes")), ({ p }) => p.selectBoardPeriod(change("all")),
    ({ rollover }) => rollover(),
  ]) {
    let resolve;
    const fixture = await comparisonFixture({ read: () => new Promise(done => { resolve = done; }) });
    const loading = fixture.p.toggleComparison();
    await interrupt(fixture);
    resolve({ items: [previousTape(82)] });
    await loading;
    assert.equal(fixture.p.data.comparison, null);
    assert.notEqual(fixture.p.data.sprintGoal?.target, 82);
  }
});

test("an open comparison expires on Monday, including an unconfirmed glasses target", async () => {
  const { p, dialogs, pins, rollover } = await comparisonFixture({ history: [previousTape(18)] });
  await p.toggleComparison();
  p.pinScore();
  rollover();
  await dialogs[0].success({ confirm: true });
  assert.deepEqual(pins, []);
  assert.equal(p.data.comparison, null);
  assert.equal(p.data.me, null);
  assert.match(p.data.boardError, /过期/);
});

test("a trailing player can switch between matching and beating last week using one glasses action", async () => {
  const { p, dialogs, pins } = await comparisonFixture({ history: [previousTape(25)] });
  await p.toggleComparison();
  assert.equal(p.data.comparison.alternative, 26);
  p.swapComparisonTarget();
  assert.equal(p.data.sprintGoal.target, 26);
  assert.equal(p.data.sprintGoal.progress, 69);
  p.pinScore();
  p.swapComparisonTarget();
  assert.equal(p.data.sprintGoal.target, 26);
  await dialogs[0].success({ confirm: true });
  assert.equal(pins[0].goal, 26);
  p.swapComparisonTarget();
  assert.equal(p.data.sprintGoal.target, 25);
  assert.equal(p.data.goalNotice, "");

  const capped = await comparisonFixture({ history: [previousTape(99999)] });
  await capped.p.toggleComparison();
  assert.equal(capped.p.data.comparison.alternative, undefined);
  assert.equal(capped.p.data.sprintGoal.target, 99999);
});

test("weekly prize is provisional, preserves ties and never assigns a private winner", async () => {
  const { p, pending } = fixture("week");
  const top = { userId: "other", rank: 1, score: 30 };
  async function show(me, privateView = false) {
    const read = p.loadLeaderboard();
    pending.at(-1).resolve({ period: "week", items: [top, me], me, privateView });
    await read;
  }
  await show({ userId: "u1", rank: 2, score: 18 });
  assert.equal(p.data.boardMore, false);
  assert.equal(p.data.prize.line, "距榜首 12 分");
  assert.equal(p.data.prize.target, 31);
  p.toggleMore();
  assert.ok(p.data.boardMore);
  p.openFCode();
  assert.ok(p.data.fCodeOpen);
  const tied = { userId: "u1", rank: 1, score: 30 };
  await show(tied);
  assert.match(p.data.prize.line, /暂时并列/);
  await show(tied, true);
  assert.equal(p.data.prize, null);
  assert.equal(boardSectionVisible(p, "private-note"), true);
  p.onHide();
  assert.equal(p.data.boardMore, false);
  assert.equal(p.data.fCodeOpen, false);
});

test("a distant rival starts with a reachable personal best, while More preserves the real score", async () => {
  const { p, pending } = fixture("week");
  const read = p.onShow();
  pending[0].resolve({ period: "week", items: [{ userId: "other", score: 90, rank: 1 }],
    me: { userId: "u1", rank: 2, score: 12 }, nextHigherScore: 90 });
  await read;
  assert.equal(p.data.sprintGoal.target, 14);
  assert.equal(p.data.prize.target, 91);
  p.toggleMore();
  p.swapRival();
  assert.equal(p.data.sprintGoal.target, 90);
  p.toggleMore();
  assert.equal(p.data.sprintGoal.target, 14);
});

test("likes never requests or displays contacts, even if a response includes them", async () => {
  const view = callFixture();
  await showCallBoard(view, { canCallPlayers: true });
  const loading = view.p.selectBoardMetric({ currentTarget: { dataset: { metric: "likes" } } });
  const request = view.pending.at(-1);
  assert.equal(request.options.includeContacts, undefined);
  request.resolve({ ...socialResponse("likes", "week", 2), canCallPlayers: true, items: [rankedPlayer] });
  await loading;
  assert.equal(view.p.data.canCallPlayers, false);
  assert.equal(JSON.stringify(view.p.data).includes(sampleNumber), false);
  await view.p.callRankPlayer(rankTap());
  assert.equal(view.modals.length, 0);
});

test("refresh clears contacts immediately and invalidates a pending phone lookup", async () => {
  const view = callFixture();
  await showCallBoard(view, { canCallPlayers: true });
  const calling = view.p.callRankPlayer(rankTap());
  view.modals[0].success({ confirm: true });
  await new Promise(resolve => setImmediate(resolve));
  const refreshed = view.p.refresh();
  assert.equal(JSON.stringify(view.p.data).includes(sampleNumber), false);
  assert.equal(view.p.data.callingPlayer, false);
  view.pending.at(-1).resolve({ ...response("week", 20), items: [rankedPlayer] });
  await refreshed;
  view.lookups[0].resolve({ phoneNumber: sampleNumber });
  await calling;
  assert.equal(view.calls.length, 0);
  assert.equal(JSON.stringify(view.p.data).includes(sampleNumber), false);
});

test("a permission denial clears even collapsed contacts on the invitation board", async () => {
  const view = callFixture();
  const opening = view.p.selectBoardMetric({ currentTarget: { dataset: { metric: "invites" } } });
  const request = view.pending.at(-1);
  assert.equal(request.options.includeContacts, true);
  request.resolve({ ...socialResponse("invites", "week", 2), canCallPlayers: true,
    items: [rankedPlayer, { userId: "3" }, { userId: "4" }, { userId: "5", phoneNumber: anotherNumber }] });
  await opening;
  view.p.toggleBoardExpanded();
  const calling = view.p.callRankPlayer(rankTap("5"));
  view.modals[0].success({ confirm: true });
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(view.lookups[0].args, ["5", "invites", "week"]);
  view.p.toggleBoardExpanded();
  view.lookups[0].reject({ status: 403 });
  await calling;
  view.p.toggleBoardExpanded();
  assert.equal(view.p.data.canCallPlayers, false);
  assert.equal(view.p.data.items.some(row => row.phoneNumber), false);
  assert.equal(view.calls.length, 0);
});

test("only a loaded personal all-time likes row acknowledges the local new-like hint", async () => {
  const writes = [];
  const { p, pending } = fixture("all", { wx: { setStorageSync: (key, value) => writes.push([key, value]) } });
  async function read(metric, period, me, error) {
    p.setData({ boardMetric: metric, boardPeriod: period });
    const loading = p.loadLeaderboard();
    const req = pending.shift();
    if (error) req.reject(error);
    else req.resolve({ metric, period, items: [], me });
    await loading;
  }
  const mine = { userId: "u1", rank: 7, count: 14 };
  await read("likes", "week", mine);
  await read("invites", "all", mine);
  await read("likes", "all", { ...mine, userId: "other" });
  await read("likes", "all", null);
  await read("likes", "all", mine, new Error("offline"));
  assert.deepEqual(writes, []);
  await read("likes", "all", mine);
  assert.deepEqual(writes, [["maya.likes.seen.v1.u1", 14]]);
});

function boardSectionVisible(p, css) {
  const markup = fs.readFileSync(path.join(__dirname, "../pages/leaderboard/index.wxml"), "utf8");
  const expression = markup.match(new RegExp('<view wx:if="{{([^}]+)}}" class="' + css + '"'))[1];
  return Boolean(runInNewContext(expression, p.data));
}

test("visitors and unbound returning players can read weekly rules and go to binding without growth actions or login", async () => {
  const markup = fs.readFileSync(path.join(__dirname, "../pages/leaderboard/index.wxml"), "utf8");
  assert.match(markup, /bindtap="goBind">去绑定眼镜<\/button>/);
  for (const guest of [true, false]) {
    const homeTab = load("utils/home-tab.js");
    const navigation = [], toasts = [], privateReads = [], dialogs = [];
    const { p, pending } = fixture("week", {
      ...(guest ? { identity: null } : {}), homeTab,
      me: async () => ({ user: { id: "u1" }, bound: false }),
      cartridges: () => privateReads.push("read"),
      wx: { switchTab: o => navigation.push(o), showToast: o => toasts.push(o), showModal: o => dialogs.push(o) },
    });
    const opening = p.onShow();
    pending[0].resolve({ ...response("week", 18), window: { start: "2026-12-06T16:00:00.000Z" } });
    await opening;
    assert.equal(p.data.rankItems[0].score, 18);
    assert.equal(p.data.me?.score, guest ? undefined : 18);
    p.openFCode();
    assert.equal(p.data.fCodeOpen, true);
    p.closeFCode();
    p.toggleMore();
    assert.equal(boardSectionVisible(p, "bind-prompt"), true);
    assert.equal(boardSectionVisible(p, "next-play"), false);
    await p.toggleComparison();
    p.pinScore();
    p.pinChampion();
    assert.deepEqual(privateReads, []);
    assert.deepEqual(dialogs, []);
    p.goBind();
    assert.equal(navigation[0].url, homeTab.HOME_PATH);
    navigation[0].fail();
    assert.equal(homeTab.takeAction(), null);
    assert.equal(toasts.length, 1);
    p.goBind();
    assert.equal(homeTab.takeAction(), "join");
  }
});

test("Moments preview never opens binding and a verified player keeps the weekly controls", async () => {
  for (const preview of [true, false]) {
    const { p, pending } = fixture("week", { preview, wx: { switchTab: () => assert.fail("unexpected binding") } });
    const opening = p.onShow();
    pending[0].resolve(response("week", 22));
    await opening;
    assert.equal(boardSectionVisible(p, "bind-prompt"), false);
    assert.equal(boardSectionVisible(p, "next-play"), !preview);
    p.goBind();
  }
});

test("a binding denial during goal confirmation retires comparison, keeps rank and blocks further writes", async () => {
  const denied = { status: 403, code: "GLASSES_BINDING_REQUIRED" };
  const { p, calls, dialogs } = await comparisonFixture({
    history: [previousTape(25)], save: async () => { throw denied; },
  });
  await p.toggleComparison();
  p.pinScore();
  await dialogs[0].success({ confirm: true });
  assert.equal(p.data.goalBusy, false);
  assert.equal(p.data.glassesBound, false);
  assert.equal(p.data.bindingStatusKnown, true);
  assert.equal(p.data.comparison, null);
  assert.equal(p.data.sprintGoal, null);
  assert.equal(p.data.me.score, 18);
  assert.match(p.data.goalNotice, /绑定眼镜/);
  assert.equal(boardSectionVisible(p, "bind-prompt"), true);
  assert.equal(boardSectionVisible(p, "next-play"), false);
  p.openFCode();
  assert.equal(p.data.fCodeOpen, true);
  p.pinChampion();
  await p.toggleComparison();
  assert.equal(dialogs.length, 1);
  assert.equal(calls.length, 1);
});

test("cartridge binding denial also routes to binding, while an unrelated 403 keeps the verified controls", async () => {
  const denied = await comparisonFixture({ read: async () => { throw { status: 403, code: "GLASSES_BINDING_REQUIRED" }; } });
  await denied.p.toggleComparison();
  assert.equal(boardSectionVisible(denied.p, "bind-prompt"), true);
  const { p, dialogs } = await comparisonFixture({ save: async () => { throw { status: 403, code: "OTHER" }; } });
  p.pinScore();
  await dialogs[0].success({ confirm: true });
  assert.equal(p.data.glassesBound, true);
  assert.equal(boardSectionVisible(p, "next-play"), true);
  assert.match(p.data.goalNotice, /未确认/);
});

test("a late binding denial cannot close the next verified session", async () => {
  let reject;
  const { p, dialogs } = await comparisonFixture({ save: () => new Promise((_, fail) => { reject = fail; }) });
  p.pinScore();
  const saving = dialogs[0].success({ confirm: true });
  p.onHide();
  await p.onShow();
  reject({ status: 403, code: "GLASSES_BINDING_REQUIRED" });
  await saving;
  assert.equal(boardSectionVisible(p, "next-play"), true);
  assert.equal(p.data.goalNotice, "");
});

test("anonymous fallback cannot be reopened by an older successful binding check", async () => {
  let finish;
  const { p, pending } = fixture("week", { me: () => new Promise(resolve => { finish = resolve; }) });
  const opening = p.onShow();
  pending[0].reject({ status: 401 });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(pending[1].options.auth, "none");
  pending[1].resolve(response("week", 22));
  finish({ user: { id: "u1" }, bound: true });
  await opening;
  assert.equal(p.data.glassesBound, false);
  assert.equal(p.data.me, null);
  assert.equal(boardSectionVisible(p, "bind-prompt"), true);
  assert.equal(boardSectionVisible(p, "next-play"), false);
});

test("old boards mask phone-like nicknames on rows and the pinned viewer without altering normal player names", async () => {
  const names = [
    ["小鸭 13800138000", "小鸭 ****8000"],
    ["＋８６（１３８）００１３－８０００", "****8000"],
    ["+1 (202) 555-0123", "****0123"],
    ["玩家138\u200b0013 8000", "玩家****8000"],
    ["编号12345678", "编号12345678"],
    ["星星 2026", "星星 2026"],
    ["鸭****8000", "鸭****8000"],
  ];
  const { p, pending } = fixture();
  const loading = p.onShow();
  const items = names.map(([nickname], i) => ({
    nickname, rank: i + 1, score: 100 - i, userId: i ? "other" + i : "u1",
    phoneNumber: sampleNumber, canContact: true,
  }));
  pending[0].resolve({ period: "week", items, me: items[0] });
  await loading;
  assert.deepEqual(Array.from(p.data.items, item => item.nickname), names.map(pair => pair[1]));
  assert.equal(p.data.me.nickname, names[0][1]);
  assert.ok(p.data.items.every(item => !item.canContact && !item.phoneNumber));
  assert.equal(JSON.stringify(p.data).includes(sampleNumber), false);
});

test("private weekly standings show one status and keep lengthy prize rules off the scoreboard", () => {
  const markup = fs.readFileSync(path.join(__dirname, "../pages/leaderboard/index.wxml"), "utf8");
  assert.equal(markup.match(/我的名次仅自己可见/g)?.length, 1);
  assert.doesNotMatch(markup, /class="week-note"|item\.phoneNumber/);
  assert.match(markup, /class="pixel-cup"/);
  assert.match(markup, /class="rank-self-badge">我<\/text>/);
  const rules = fs.readFileSync(path.join(__dirname, "../components/f-code-campaign/index.wxml"), "utf8");
  assert.match(rules, /单局最高分，同分并列/);
  assert.match(rules, /北京时间周一/);
});
