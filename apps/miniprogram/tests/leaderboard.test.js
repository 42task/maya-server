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
      me: async () => ({ user: identity.user, deviceBound: true }),
      personalBest: () => assert.fail("public rankings must not read private score history"),
    },
    "../../utils/session": {
      load() { if (options.preview) assert.fail("the preview must not read a session"); return identity; },
      login: () => assert.fail("opening a ranking must not initiate login"),
    },
    "../../utils/invites": { isPreview: () => !!options.preview },
    ...(options.homeTab ? { "../../utils/home-tab": options.homeTab } : {}),
  }, undefined, "leaderboard");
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
  await api.leaderboard("week", "invites");
  const social = new URL(urls[2], "https://test.invalid");
  assert.equal(social.searchParams.get("period"), "week");
  assert.equal(social.searchParams.get("metric"), "invites");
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

test("selecting invitations clears scores and ignores a score response that finishes later", async () => {
  const { p, pending } = fixture();
  const old = p.loadLeaderboard();
  p.data.items = [{ score: 2000 }]; p.data.me = { score: 2000 }; p.data.boardExpanded = true;
  const current = p.selectBoardMetric(metricChange("invites"));
  assert.equal(p.data.boardMetric, "invites"); assert.equal(p.data.me, null); assert.equal(p.data.rankItems.length, 0);
  assert.equal(p.data.boardExpanded, false);
  assert.deepEqual(pending.map(value => [value.metric, value.period]), [["score", "week"], ["invites", "week"]]);
  pending[0].resolve(response("week", 2000)); await old;
  assert.equal(p.data.boardLoading, true); assert.equal(p.data.items.length, 0);
  pending[1].resolve(socialResponse("invites", "week", 12)); await current;
  assert.equal(p.data.me.count, 12); assert.equal(p.data.items[0].score, undefined); assert.equal(p.data.boardLoading, false);
});

test("rapid metric and period changes keep only the latest board and ignore old failures", async () => {
  const { p, pending } = fixture("all");
  const first = p.selectBoardMetric(metricChange("invites"));
  const second = p.selectBoardPeriod(change("week"));
  const latest = p.selectBoardMetric(metricChange("score"));
  pending[2].resolve(response("week", 3)); await latest;
  pending[1].reject(new Error("old invitation week failed")); pending[0].resolve(socialResponse("invites", "all", 50));
  await Promise.all([first, second]);
  assert.equal(p.data.boardMetric, "score"); assert.equal(p.data.boardPeriod, "week");
  assert.equal(p.data.me.score, 3); assert.equal(p.data.boardError, ""); assert.equal(p.data.boardLoading, false);
});

test("social metrics require an exact metric response while legacy score responses remain supported", async () => {
  for (const result of [response("week", 2000), socialResponse("likes", "week", 7)]) {
    const { p, pending } = fixture(); const request = p.selectBoardMetric(metricChange("invites"));
    pending[0].resolve(result); await request;
    assert.match(p.data.boardError, /响应无效/); assert.equal(p.data.me, null); assert.equal(p.data.items.length, 0);
  }
  const { p, pending } = fixture(); const request = p.loadLeaderboard();
  pending[0].resolve(response("week", 2000)); await request; assert.equal(p.data.me.score, 2000);
});

test("only score and invitations appear, and unsupported metrics cannot trigger a request", () => {
  const template = fs.readFileSync(path.join(__dirname, "../pages/leaderboard/index.wxml"), "utf8");
  assert.deepEqual(Array.from(template.matchAll(/data-metric="([^"]+)"[^>]*>([^<]+)<\/button>/g),
    ([, metric, label]) => [metric, label]), [["score", "冲分"], ["invites", "邀请"]]);
  const { p, pending } = fixture();
  for (const metric of ["score", "likes", "campaign", "invalid"])
    p.selectBoardMetric(metricChange(metric));
  assert.equal(pending.length, 0);
});

test("a hidden page ignores a pending invitation response", async () => {
  const { p, pending } = fixture(); const request = p.selectBoardMetric(metricChange("invites"));
  p.onHide(); pending[0].resolve(socialResponse("invites", "week", 99)); await request;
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
  assert.equal(displayed(p, "my-rank"), "第 1 名");

  const invites = p.selectBoardMetric(metricChange("invites"));
  pending[1].resolve(socialResponse("invites", "week", 8));
  await invites;
  assert.equal(displayed(p, "best-label"), "我的本周邀请");
  assert.equal(displayed(p, "best-score"), 8);
  const all = p.selectBoardPeriod(change("all"));
  pending[2].resolve(socialResponse("invites", "all", 19));
  await all;
  assert.equal(displayed(p, "best-label"), "我的累计邀请");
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
  pending[0].reject(Object.assign(new Error("expired"), { status: 401 }));
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(pending[1].options.auth, "none");
  assert.equal(pending[1].options.includeSelf, undefined);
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
  homeTab.stageBoard("invites");
  const cached = p.onShow();
  assert.equal(pending[1].metric, "invites");
  assert.equal(pending[1].period, "all");
  assert.equal(p.data.boardExpanded, false);
  pending[1].resolve(socialResponse("invites", "all", 9));
  await cached;
  assert.equal(homeTab.takeBoard(), null);
  assert.equal(homeTab.takeAction(), "join");
});
