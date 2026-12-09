const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { runInNewContext } = require("node:vm");
const { load, page } = require("./helpers");
const profile = require("../utils/profile");

function fixture(period, options = {}) {
  const pending = [];
  const modals = [];
  const writes = [];
  let identity = Object.hasOwn(options, "identity") ? options.identity : { accessToken: "signed-in-token", user: { id: "u1", nickname: "玩家" } };
  const p = page({
    "../../utils/api": {
      leaderboard(period, metric, options) {
        return new Promise((resolve, reject) => pending.push({ period, metric, options, resolve, reject }));
      },
      me: async () => ({ user: identity.user, deviceBound: options.deviceBound !== false }),
      setCampaignParticipation(joined) {
        return new Promise((resolve, reject) => writes.push({ joined, identity, resolve, reject }));
      },
      personalBest: () => assert.fail("public rankings must not read private score history"),
    },
    "../../utils/session": {
      load() { if (options.preview) assert.fail("the preview must not read a session"); return identity; },
      login: options.login || (() => assert.fail("opening a ranking must not initiate login")),
    },
    "../../utils/invites": { isPreview: () => !!options.preview },
    ...(options.homeTab ? { "../../utils/home-tab": options.homeTab } : {}),
  }, { wx: { showModal: modal => modals.push(modal), stopPullDownRefresh() {} } }, "leaderboard");
  if (period) p.setData({ boardPeriod: period });
  return { p, pending, modals, writes, changeIdentity(value) { identity = value; } };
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
  assert.equal(displayed(p, "best-label"), "我的本周榜最高分");
  assert.equal(displayed(p, "best-score"), 0);
  assert.match(displayed(p, "best-detail"), /第 1 名/);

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

test("a visitor or Moments viewer reads only the anonymous board without a personal row", async () => {
  for (const preview of [false, true]) {
    const { p, pending } = fixture("all", { identity: null, preview });
    const opening = p.onShow();
    assert.equal(pending.length, 1);
    assert.equal(pending[0].options.auth, "none");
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
  pending[0].reject(Object.assign(new Error("expired"), { status: 401 }));
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(pending[1].options.auth, "none");
  pending[1].resolve(response("week", 66));
  await loading;
  assert.equal(p.data.me, null);
  assert.equal(p.data.selfUserId, "");
  assert.equal(p.data.rankItems[0].score, 66);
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

const campaignResponse = (participating = false, items = [], me = null) => ({
  period: "all", metric: "campaign", items, me, participating,
});
const campaignRow = { rank: 1, userId: "u1", nickname: "玩家", loop: 2, chapter: 3, offset: 0 };
const campaignIdentity = { accessToken: "verified-token", user: { id: "u1", nickname: "玩家", phoneVerified: true } };
const action = name => ({ currentTarget: { dataset: { action: name } } });
const nextTurn = () => new Promise(resolve => setImmediate(resolve));

test("the campaign leaderboard is public and all-time while the previous period remains selected for other metrics", async () => {
  const { p, pending, writes } = fixture("week", { identity: null });
  const opening = p.selectBoardMetric(metricChange("campaign"));
  assert.equal(p.data.boardPeriod, "week");
  assert.deepEqual(pending.map(({ period, metric, options }) => [period, metric, options.auth]), [["all", "campaign", "none"]]);
  pending[0].resolve(campaignResponse(false, [campaignRow]));
  await opening;
  assert.match(p.data.rankItems[0].progressLabel, /第 2 周目 · 大关 4 · 推进 0 小关/);
  assert.equal(p.data.campaignParticipating, null);
  await p.changeCampaignParticipation(action("join"));
  assert.equal(writes.length, 0);

  p.selectBoardPeriod(change("all"));
  assert.equal(pending.length, 1);
  const switching = p.selectBoardMetric(metricChange("likes"));
  assert.equal(pending[1].period, "week");
  pending[1].resolve(socialResponse("likes", "week", 12));
  await switching;
});

test("a verified player can join and withdraw from the campaign board only after each confirmation", async () => {
  const { p, pending, modals, writes } = fixture("week", { identity: campaignIdentity, deviceBound: false });
  p.onLoad({ metric: "campaign" });
  const opening = p.onShow();
  pending[0].resolve(campaignResponse());
  await opening;
  assert.equal(p.data.glassesBound, false);
  assert.equal(p.data.campaignParticipating, false);
  assert.equal(writes.length, 0);

  const cancelled = p.changeCampaignParticipation(action("join"));
  assert.match(modals[0].content, /昵称、头像、游戏内玩家编号和最远战役进度/);
  modals[0].success({ cancel: true });
  await cancelled;
  assert.equal(writes.length, 0);

  const joining = p.changeCampaignParticipation(action("join"));
  await p.changeCampaignParticipation(action("join"));
  assert.equal(modals.length, 2);
  modals[1].success({ confirm: true });
  await nextTurn();
  assert.deepEqual(writes.map(write => write.joined), [true]);
  writes[0].resolve({ joined: true });
  await nextTurn();
  pending[1].resolve(campaignResponse(true));
  await joining;
  assert.equal(p.data.campaignParticipating, true);
  assert.equal(p.data.me, null);

  const leaving = p.changeCampaignParticipation(action("leave"));
  modals[2].success({ confirm: true });
  await nextTurn();
  assert.deepEqual(writes.map(write => write.joined), [true, false]);
  writes[1].resolve({ joined: false });
  await nextTurn();
  pending[2].resolve(campaignResponse());
  await leaving;
  assert.equal(p.data.campaignParticipating, false);
  assert.equal(p.data.campaignBusy, false);
});

test("changing tokens, hiding the page or switching boards invalidates an open campaign confirmation", async () => {
  for (const changeView of [
    ({ changeIdentity }) => changeIdentity({ ...campaignIdentity, accessToken: "renewed-token" }),
    ({ changeIdentity }) => changeIdentity({ accessToken: "other-token", user: { id: "other", phoneVerified: true } }),
    ({ p }) => p.onHide(),
    ({ p, pending }) => {
      const switching = p.selectBoardMetric(metricChange("likes"));
      pending[1].resolve(socialResponse("likes", "week", 2));
      return switching;
    },
  ]) {
    const f = fixture("week", { identity: campaignIdentity });
    f.p.onLoad({ metric: "campaign" });
    const opening = f.p.onShow();
    f.pending[0].resolve(campaignResponse());
    await opening;
    const joining = f.p.changeCampaignParticipation(action("join"));
    assert.equal(f.modals.length, 1);
    await changeView(f);
    f.modals[0].success({ confirm: true });
    await joining;
    assert.equal(f.writes.length, 0);
  }
});

test("an expired campaign withdrawal returns to a public view and requires another explicit login", async () => {
  const { p, pending, modals, writes } = fixture("week", { identity: campaignIdentity });
  p.onLoad({ metric: "campaign" });
  const opening = p.onShow();
  pending[0].resolve(campaignResponse(true, [campaignRow], campaignRow));
  await opening;
  assert.equal(p.data.me.rank, 1);

  const leaving = p.changeCampaignParticipation(action("leave"));
  modals[0].success({ confirm: true });
  await nextTurn();
  const expired = Object.assign(new Error("expired"), { status: 401 });
  writes[0].reject(expired);
  await nextTurn();
  pending[1].reject(expired);
  await nextTurn();
  assert.equal(pending[2].options.auth, "none");
  pending[2].resolve(campaignResponse(false, [campaignRow]));
  await leaving;
  assert.equal(writes.length, 1);
  assert.equal(p.data.me, null);
  assert.equal(p.data.selfUserId, "");
  assert.equal(p.data.campaignParticipating, null);
  assert.match(p.data.campaignError, /请重新登录/);
});

test("the campaign participation transport sends only the requested value without logging in or replaying the write", async () => {
  const calls = [];
  const api = load("utils/api.js", {
    "./request": { request: async (url, options) => calls.push({ url, ...options }) },
    "./config": { GAME_ID: "leqi-manufacturing" },
  });
  await api.setCampaignParticipation(false);
  assert.deepEqual(JSON.parse(JSON.stringify(calls)), [{
    url: "/games/leqi-manufacturing/campaign-leaderboard/participation",
    method: "PUT", data: { joined: false }, auth: "optional", recoverSession: false,
  }]);
});
