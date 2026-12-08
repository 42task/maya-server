const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");
const { load, page } = require("./helpers");

const identity = (id = "admin", token = "mini-" + id) => ({ accessToken: token,
  user: { id, nickname: id, phoneVerified: true } });
const runs = (period, score) => ({ period, items: score === null ? [] : [{ runId: "run-1", score, rank: 1 }] });
const changePeriod = period => ({ currentTarget: { dataset: { period } } });
const changeMetric = metric => ({ currentTarget: { dataset: { metric } } });
const deferred = () => { let resolve, reject; const promise = new Promise((ok, fail) => { resolve = ok; reject = fail; }); return { promise, resolve, reject }; };

function fixture(options = {}) {
  let signedIn = Object.hasOwn(options, "identity") ? options.identity : identity();
  let preview = !!options.preview;
  const personalCalls = [], boardCalls = [];
  const p = page({
    "../../utils/api": {
      me: async () => ({ user: signedIn.user, deviceBound: true }),
      invites: async () => ({ inviteCode: "a".repeat(32), invitedCount: 0 }),
      personalBest(period) {
        personalCalls.push(period);
        return options.personalBest ? options.personalBest(period) : Promise.resolve(runs(period, 42));
      },
      leaderboard(period, metric) {
        boardCalls.push([period, metric]);
        return options.leaderboard ? options.leaderboard(period, metric) : Promise.resolve({ period, metric,
          items: [{ userId: "other", rank: 1, score: 100 }], me: null });
      },
    },
    "../../utils/session": {
      load() { if (preview) throw new Error("Moments preview must not read a session"); return signedIn; },
      login() { assert.fail("the personal score card must never log in automatically"); },
      updateUser(user) { if (signedIn) signedIn = { ...signedIn, user }; },
    },
    "../../utils/invites": { isPreview: () => preview, remember() {}, valid: value => /^[a-f0-9]{32}$/.test(value) },
    "../../utils/binding-image": { remove() {} },
  });
  return { p, personalCalls, boardCalls, setIdentity(value) { signedIn = value; }, setPreview(value) { preview = value; } };
}

// Read the actual score-card bindings so tests cover what the WXML displays,
// including zero, empty and error states, rather than only its backing fields.
const template = fs.readFileSync(path.resolve(__dirname, "../pages/index/index.wxml"), "utf8");
const scoreTemplate = template.match(/<block wx:if="{{boardMetric === 'score'}}">([\s\S]*?)<\/block>/)[1];
function card(p) {
  const values = {};
  values["best-label"] = scoreTemplate.match(/class="best-label">([^<{]+)<\/view>/)?.[1];
  for (const match of scoreTemplate.matchAll(/class="(best-[a-z]+)">{{([\s\S]*?)}}<\/view>/g))
    values[match[1]] = vm.runInNewContext(match[2], p.data);
  return values;
}

test("the private best API reads one all/week run with the existing bearer and no implicit login recovery", async () => {
  const calls = [];
  const api = load("utils/api.js", {
    "./request": { get: async (url, options) => { calls.push({ url: new URL(url, "https://test.invalid"), options }); } },
    "./config": { GAME_ID: "leqi-manufacturing" },
  });
  await api.personalBest(); await api.personalBest("week");
  assert.equal(calls.length, 2);
  for (const [index, call] of calls.entries()) {
    assert.equal(call.url.pathname, "/games/leqi-manufacturing/runs");
    assert.equal(call.url.searchParams.get("period"), index ? "week" : "all");
    assert.equal(call.url.searchParams.get("limit"), "1");
    assert.equal(call.url.searchParams.has("userId"), false);
    assert.equal(call.options.auth, "optional"); assert.equal(call.options.recoverSession, false);
  }
});

test("admin and root see their private best when the public leaderboard has no personal row", async t => {
  for (const role of ["admin", "root"]) await t.test(role, async () => {
    const f = fixture({ identity: identity(role) }); await f.p.onShow();
    assert.deepEqual(f.personalCalls, ["week"]); assert.equal(f.p.data.me, null);
    assert.equal(f.p.data.personalStatus, "loaded");
    const displayed = card(f.p);
    assert.equal(displayed["best-label"], "本周最高单局成绩"); assert.equal(displayed["best-score"], 42);
    assert.equal(displayed["best-detail"], "最高单局成绩");
    assert.equal(f.p.data.items[0].score, 100);
  });
});

test("the weekly card uses the private best and adds only the same user's weekly public rank", async () => {
  const f = fixture({ leaderboard: async (period, metric) => ({ period, metric, items: [],
    me: { userId: "admin", rank: 3, score: 999 } }) });
  await f.p.loadLeaderboard(); const displayed = card(f.p);
  assert.equal(f.p.data.me.score, 999); assert.equal(displayed["best-score"], 42);
  assert.equal(displayed["best-detail"], "最高单局成绩", "an all-time rank must not describe a weekly score");
  await f.p.selectBoardPeriod(changePeriod("week"));
  assert.equal(card(f.p)["best-detail"], "公开榜第 3 名 · 最高单局成绩");
  f.p.setData({ me: { userId: "another-user", rank: 1, score: 999 } });
  assert.equal(card(f.p)["best-detail"], "最高单局成绩", "another user's rank must never be shown");
});

test("a valid zero score is displayed, while an empty private history is explicitly unsettled", async t => {
  for (const score of [0, null]) await t.test(String(score), async () => {
    const f = fixture({ personalBest: async period => runs(period, score) }); await f.p.loadLeaderboard();
    const displayed = card(f.p); assert.equal(f.p.data.personalStatus, "loaded");
    assert.equal(displayed["best-score"], score === null ? "—" : 0);
    assert.equal(displayed["best-detail"], score === null ? "暂无已结算成绩" : "最高单局成绩");
  });
});

test("all/week public switching always queries the weekly private best and ignores earlier responses", async () => {
  const pending = [];
  const f = fixture({ personalBest: period => { const task = deferred(); pending.push({ period, ...task }); return task.promise; } });
  const old = f.p.loadLeaderboard(); const latest = f.p.selectBoardPeriod(changePeriod("week"));
  assert.deepEqual(f.personalCalls, ["week", "week"]);
  assert.equal(card(f.p)["best-label"], "本周最高单局成绩"); assert.equal(card(f.p)["best-score"], "…");
  pending[1].resolve(runs("week", 14)); await latest;
  pending[0].resolve(runs("week", 28)); await old;
  assert.equal(f.p.data.personalBest.score, 14); assert.equal(card(f.p)["best-score"], 14);
  const all = f.p.selectBoardPeriod(changePeriod("all")); pending[2].resolve(runs("week", 14)); await all;
  assert.deepEqual(f.personalCalls, ["week", "week", "week"]);
  assert.deepEqual(f.boardCalls, [["all", "score"], ["week", "score"], ["all", "score"]]);
  assert.equal(card(f.p)["best-label"], "本周最高单局成绩"); assert.equal(card(f.p)["best-score"], 14);
});

test("showing and pull-down refresh query the current week's score again without retaining a previous week's record", async () => {
  let score = 25;
  const f = fixture({ personalBest: async period => runs(period, score) });
  await f.p.onShow(); assert.equal(card(f.p)["best-score"], 25);
  score = 0;
  await f.p.onPullDownRefresh(); assert.equal(card(f.p)["best-score"], 0);
  f.p.onHide(); score = null;
  await f.p.onShow();
  assert.deepEqual(f.personalCalls, ["week", "week", "week"]);
  assert.equal(card(f.p)["best-score"], "—");
  assert.equal(card(f.p)["best-label"], "本周最高单局成绩");
  assert.equal(card(f.p)["best-detail"], "暂无已结算成绩");
});

test("all-week-all races ignore old private successes and failures", async t => {
  for (const oldFails of [false, true]) await t.test(oldFails ? "failure" : "success", async () => {
    const pending = [];
    const f = fixture({ personalBest: () => { const task = deferred(); pending.push(task); return task.promise; } });
    const first = f.p.loadLeaderboard(), second = f.p.selectBoardPeriod(changePeriod("week"));
    const latest = f.p.selectBoardPeriod(changePeriod("all"));
    pending[2].resolve(runs("week", 56)); await latest;
    pending[1].resolve(runs("week", 14));
    if (oldFails) pending[0].reject(new Error("obsolete failure")); else pending[0].resolve(runs("week", 28));
    await Promise.all([first, second]);
    assert.equal(f.p.data.personalStatus, "loaded"); assert.equal(f.p.data.personalError, "");
    assert.equal(card(f.p)["best-score"], 56);
  });
});

test("switching accounts isolates both private scores and their optional public ranks", async () => {
  const personal = [], boards = [];
  const f = fixture({
    personalBest: () => { const task = deferred(); personal.push(task); return task.promise; },
    leaderboard: () => { const task = deferred(); boards.push(task); return task.promise; },
  });
  f.p.setData({ boardPeriod: "week" });
  const old = f.p.loadLeaderboard();
  f.setIdentity(identity("new-player")); f.p.syncIdentity();
  assert.equal(f.p.data.personalBest, null);
  const latest = f.p.loadLeaderboard();
  personal[1].resolve(runs("week", 7)); boards[1].resolve({ period: "week", items: [], me: { userId: "new-player", rank: 4, score: 7 } });
  await latest;
  personal[0].resolve(runs("week", 99)); boards[0].resolve({ period: "week", items: [], me: { userId: "admin", rank: 1, score: 99 } });
  await old;
  assert.equal(f.p.data.user.id, "new-player"); assert.equal(card(f.p)["best-score"], 7);
  assert.equal(card(f.p)["best-detail"], "公开榜第 4 名 · 最高单局成绩");
});

test("a private response cannot expose scores after logout and never logs back in", async () => {
  const pending = deferred(); const f = fixture({ personalBest: () => pending.promise });
  const loading = f.p.loadPersonalBest(); f.setIdentity(null); pending.resolve(runs("week", 99)); await loading;
  assert.equal(f.p.data.user, null); assert.equal(f.p.data.personalBest, null);
  assert.equal(f.p.data.personalStatus, "loggedOut"); assert.deepEqual(f.personalCalls, ["week"]);
});

test("hiding the page clears private scores and prevents a late response from restoring them", async () => {
  const pending = deferred(); const f = fixture({ personalBest: () => pending.promise });
  const loading = f.p.loadLeaderboard(); f.p.onHide(); pending.resolve(runs("week", 99)); await loading;
  assert.equal(f.p.data.personalBest, null); assert.equal(f.p.data.personalStatus, "idle");
});

test("visitors and Moments previews never request a private best or initiate login", async t => {
  for (const preview of [false, true]) await t.test(preview ? "Moments" : "visitor", async () => {
    const f = fixture({ identity: null, preview }); await f.p.onShow(); await f.p.loadPersonalBest();
    assert.equal(f.personalCalls.length, 0); assert.equal(f.p.data.personalBest, null);
    assert.match(card(f.p)["best-detail"], preview ? /进入小程序/ : /登录后/);
  });
});

test("switching into Moments preview invalidates an in-flight private response without reading the session", async () => {
  const pending = deferred(); const f = fixture({ personalBest: () => pending.promise });
  const old = f.p.loadLeaderboard(); f.setPreview(true); await f.p.onShow();
  pending.resolve(runs("week", 99)); await old;
  assert.equal(f.p.data.user, null); assert.equal(f.p.data.personalBest, null);
  assert.equal(f.personalCalls.length, 1); assert.match(card(f.p)["best-detail"], /进入小程序/);
});

test("an expired private bearer shows a login prompt instead of an empty score or an automatic login", async () => {
  const f = fixture({ personalBest: async () => { throw Object.assign(new Error("expired"), { status: 401 }); } });
  await f.p.loadLeaderboard(); assert.equal(f.p.data.personalStatus, "error");
  assert.equal(card(f.p)["best-score"], "—"); assert.equal(card(f.p)["best-detail"], "请重新登录后查看我的分数");
});

test("social metrics keep their public counts and do not request private score history", async () => {
  const f = fixture({ leaderboard: async (period, metric) => ({ period, metric, items: [], me: { rank: 2, count: 8 } }) });
  await f.p.selectBoardMetric(changeMetric("likes")); await f.p.selectBoardPeriod(changePeriod("week"));
  assert.equal(f.personalCalls.length, 0); assert.equal(f.p.data.me.count, 8);
  assert.equal(f.p.data.personalBest, null);
});

test("private loading and failures do not pretend to be an empty or zero-score history", async () => {
  let pending = null;
  const f = fixture({ personalBest: period => pending ? pending.promise : Promise.resolve(runs(period, 7)) });
  await f.p.loadLeaderboard(); assert.equal(card(f.p)["best-score"], 7);
  pending = deferred(); const refresh = f.p.loadLeaderboard();
  assert.equal(f.p.data.personalBest, null); assert.equal(card(f.p)["best-score"], "…");
  assert.equal(card(f.p)["best-detail"], "正在查询我的分数");
  pending.reject(new Error("network unavailable")); await refresh;
  assert.equal(f.p.data.personalStatus, "error"); assert.equal(card(f.p)["best-score"], "—");
  assert.equal(card(f.p)["best-detail"], "暂时无法查询，请下拉刷新");
});

test("an unavailable public board cannot hide a valid private score", async () => {
  const f = fixture({ leaderboard: async () => { throw new Error("public board unavailable"); } });
  await f.p.loadLeaderboard(); assert.match(f.p.data.boardError, /unavailable/);
  assert.equal(card(f.p)["best-score"], 42); assert.equal(card(f.p)["best-detail"], "最高单局成绩");
});

test("malformed private responses are errors and never fall back to a public score", async t => {
  for (const result of [runs("all", 7), runs("week", -1), runs("week", "0"), { period: "week", items: [{ score: 7 }, { score: 8 }] }])
    await t.test(JSON.stringify(result), async () => {
      const f = fixture({ personalBest: async () => result }); await f.p.loadLeaderboard();
      assert.equal(f.p.data.personalStatus, "error"); assert.equal(card(f.p)["best-score"], "—");
      assert.doesNotMatch(card(f.p)["best-detail"], /暂无已结算|最高单局/);
    });
});
