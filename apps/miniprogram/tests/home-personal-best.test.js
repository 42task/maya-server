const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");
const { load, page } = require("./helpers");

const identity = (id = "admin", token = "mini-" + id) => ({ accessToken: token,
  user: { id, nickname: id, phoneVerified: true } });
const runs = (period, score) => ({ period, items: score === null ? [] : [{ runId: "run-1", score, rank: 1 }] });
const deferred = () => { let resolve, reject; const promise = new Promise((ok, fail) => { resolve = ok; reject = fail; }); return { promise, resolve, reject }; };

function fixture(options = {}) {
  let signedIn = Object.hasOwn(options, "identity") ? options.identity : identity();
  let preview = !!options.preview;
  const personalCalls = [], boardCalls = [];
  const p = page({
    "../../utils/home-tab": options.homeTab || load("utils/home-tab.js"),
    "../../utils/api": {
      me: () => options.me ? options.me(signedIn) : Promise.resolve({ user: signedIn.user, deviceBound: true }),
      invites: async () => ({ inviteCode: "a".repeat(32), invitedCount: 0 }),
      shareCard: async code => ({ shareCode: code, userId: "friend", likeCount: 0, invitedCount: 0 }),
      personalBest(period) {
        personalCalls.push(period);
        return options.personalBest ? options.personalBest(period) : Promise.resolve(runs(period, 42));
      },
      leaderboard(period, metric) {
        boardCalls.push([period, metric]);
        return Promise.resolve({ period, metric, items: [], me: null });
      },
    },
    "../../utils/session": {
      load() { if (preview) throw new Error("Moments preview must not read a session"); return signedIn; },
      login() { assert.fail("the personal score card must never log in automatically"); },
      updateUser(user) { if (signedIn) signedIn = { ...signedIn, user }; },
    },
    "../../utils/invites": { isPreview: () => preview, remember() {}, valid: value => /^[a-f0-9]{32}$/.test(value) },
    "../../utils/binding-image": { remove() {} },
  }, options.wx ? { wx: options.wx } : undefined);
  return { p, personalCalls, boardCalls, setIdentity(value) { signedIn = value; }, setPreview(value) { preview = value; } };
}

// Read the actual score-card bindings so tests cover what the WXML displays,
// including zero, empty and error states, rather than only its backing fields.
const template = fs.readFileSync(path.resolve(__dirname, "../pages/index/index.wxml"), "utf8");
const scoreTemplate = template.slice(template.indexOf('class="best-summary"'), template.indexOf('class="maya-programmer"'));
const showScore = template.match(/<view wx:if="{{([^}]+)}}" class="intro">/)[1];
function card(p) {
  const values = {};
  values["best-label"] = scoreTemplate.match(/class="best-label">([^<{]+)<\/view>/)?.[1];
  for (const [, attributes, field, expression] of scoreTemplate.matchAll(/([^<]*)class="(best-[a-z]+)">{{([\s\S]*?)}}<\/view>/g)) {
    const condition = attributes.match(/wx:if="{{([^}]+)}}"/)?.[1];
    values[field] = condition && !vm.runInNewContext(condition, p.data) ? "" : vm.runInNewContext(expression, p.data);
  }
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

test("admin and root see their private best without querying public rankings", async t => {
  for (const role of ["admin", "root"]) await t.test(role, async () => {
    const f = fixture({ identity: identity(role) }); await f.p.onShow();
    assert.deepEqual(f.personalCalls, ["week"]);
    assert.deepEqual(f.boardCalls, []);
    assert.equal(f.p.data.personalStatus, "loaded");
    const displayed = card(f.p);
    assert.equal(displayed["best-label"], "本周最高单局成绩"); assert.equal(displayed["best-score"], 42);
    assert.equal(displayed["best-detail"], "");
  });
});

test("a ref-bearing link with all-time social context still shows the private weekly score on Home", async () => {
  const f = fixture();
  f.p.onLoad({ ref: "a".repeat(32), metric: "likes", period: "all" });
  await f.p.onShow();
  assert.deepEqual(f.personalCalls, ["week"]);
  assert.deepEqual(f.boardCalls, []);
  const displayed = card(f.p);
  assert.equal(displayed["best-label"], "本周最高单局成绩");
  assert.equal(displayed["best-score"], 42);
  assert.equal(displayed["best-detail"], "");
});

test("the account card labels legacy campaign records as history and shows a valid zero of received likes", async () => {
  let campaignProgress = { loop: 2, chapter: 3, offset: 0 };
  let failure = false;
  const f = fixture({ me: async signedIn => {
    if (failure) throw new Error("账号信息暂时不可用");
    return { user: signedIn.user, deviceBound: true, campaignProgress, likeCount: 0 };
  } });

  const statTemplate = template.match(/<template name="player-stats">([\s\S]+?)<\/template>/)[1];
  const labels = Array.from(statTemplate.matchAll(/class="profile-stat-value">{{([^}]+)}}/g), ([, expression]) => expression);
  const reported = () => labels.map(expression => vm.runInNewContext(expression, { stats: f.p.data.profileStats }));
  await f.p.onShow();
  assert.deepEqual(reported(), ["历史 · 第 2 周目 · 大关 4 · 推进 0 小关", 0]);
  assert.match(statTemplate, /class="profile-stat-label">战役纪录<\/text>/);
  assert.match(template, /<template is="player-stats" data="{{stats: profileStats}}" \/>/);
  assert.doesNotMatch(template, /id="profile-workshop"/);

  campaignProgress = null;
  await f.p.refresh();
  assert.deepEqual(reported(), ["暂无历史记录", 0]);
  failure = true;
  await f.p.refresh();
  assert.deepEqual(reported(), ["—", "—"]);
  assert.match(f.p.data.error, /暂时不可用/);
});

test("a stale account result cannot repopulate personal progress or received likes", async () => {
  const pending = [];
  const f = fixture({ me: signedIn => {
    const request = deferred();
    pending.push({ ...request, user: signedIn.user });
    return request.promise;
  } });
  const old = f.p.refreshIdentity();
  f.setIdentity(identity("second"));
  f.p.syncIdentity();
  const current = f.p.refreshIdentity();
  pending[1].resolve({ user: pending[1].user, campaignProgress: null, likeCount: 4 });
  await current;
  pending[0].resolve({ user: pending[0].user, campaignProgress: { loop: 3, chapter: 2, offset: 8 }, likeCount: 11 });
  await old;
  assert.deepEqual({ ...f.p.data.profileStats }, { campaignLabel: "暂无历史记录", likeCount: 4 });

  const hiding = f.p.refreshIdentity();
  f.p.onHide();
  pending[2].resolve({ user: pending[2].user, campaignProgress: null, likeCount: 99 });
  await hiding;
  assert.equal(f.p.data.profileStats, null);
});

test("fixed campaign records show historical clears without claiming current progress or an unlocked stage", async t => {
  for (const [offset, expected] of [[0, "历史已过0关"], [18, "历史已过18关"], [19, "历史已过19关"], [20, "—"]]) {
    await t.test(String(offset), async () => {
      const f = fixture({ me: async signedIn => ({ user: signedIn.user, deviceBound: true, likeCount: 0,
        campaignProgress: { loop: 1, chapter: 0, offset, route: "fixed-19-v1" } }) });
      await f.p.onShow();
      assert.equal(f.p.data.profileStats.campaignLabel, expected);
      assert.doesNotMatch(f.p.data.profileStats.campaignLabel, /通关|周目|大关|第20关|无限挑战|解锁/);
    });
  }
  const legacy = fixture({ me: async signedIn => ({ user: signedIn.user, deviceBound: true,
    campaignProgress: { loop: 1, chapter: 0, offset: 19 } }) });
  await legacy.p.onShow();
  assert.equal(legacy.p.data.profileStats.campaignLabel, "历史 · 第 1 周目 · 大关 1 · 推进 19 小关");
});

test("synced campaign records show the highest stage without offering to resume a run", async t => {
  for (const maxCleared of [0, 7, 19, 20, 39]) await t.test(String(maxCleared), async () => {
    const f = fixture({ me: async signedIn => ({ user: signedIn.user, deviceBound: true,
      campaignProgress: { loop: 3, chapter: 2, offset: 8 },
      campaignRecord: { maxStageReached: maxCleared + 1, maxCleared, updatedAt: "2026-12-10T00:00:00.000Z" } }) });
    await f.p.onShow();
    assert.equal(f.p.data.profileStats.campaignLabel, `最高到达第${maxCleared + 1}关 · 已过${maxCleared}关`);
    assert.doesNotMatch(f.p.data.profileStats.campaignLabel, /继续|续档|解锁|通关/);
  });
  for (const record of [{ maxCleared: 19, maxStageReached: 21 }, { maxCleared: -1, maxStageReached: 0 },
    { maxCleared: 40, maxStageReached: 41 }, { maxCleared: 1.5, maxStageReached: 2.5 },
    { maxCleared: 7, maxStageReached: "8" }]) await t.test(JSON.stringify(record), async () => {
    const f = fixture({ me: async signedIn => ({ user: signedIn.user, campaignProgress: null, campaignRecord: record }) });
    await f.p.onShow();
    assert.equal(f.p.data.profileStats.campaignLabel, "暂无历史记录");
  });
});

test("a record restored for another account ignores the prior account's delayed record", async () => {
  const pending = [];
  const f = fixture({ me: signedIn => {
    const task = deferred(); pending.push({ ...task, user: signedIn.user }); return task.promise;
  } });
  const old = f.p.refreshIdentity();
  f.setIdentity(identity("second")); f.p.syncIdentity();
  const current = f.p.refreshIdentity();
  pending[1].resolve({ user: pending[1].user, campaignRecord: { maxStageReached: 4, maxCleared: 3 }, likeCount: 0 });
  await current;
  pending[0].resolve({ user: pending[0].user, campaignRecord: { maxStageReached: 20, maxCleared: 19 }, likeCount: 9 });
  await old;
  assert.equal(f.p.data.profileStats.campaignLabel, "最高到达第4关 · 已过3关");
  assert.equal(f.p.data.profileStats.likeCount, 0);
});

test("a valid zero score is displayed, while an empty private history is explicitly unsettled", async t => {
  for (const score of [0, null]) await t.test(String(score), async () => {
    const f = fixture({ personalBest: async period => runs(period, score) }); await f.p.loadPersonalBest();
    const displayed = card(f.p); assert.equal(f.p.data.personalStatus, "loaded");
    assert.equal(displayed["best-score"], score === null ? "—" : 0);
    assert.equal(displayed["best-detail"], score === null ? "暂无已结算成绩" : "");
  });
});

test("repeated private score refreshes always query the current week and ignore earlier responses", async () => {
  const pending = [];
  const f = fixture({ personalBest: period => { const task = deferred(); pending.push({ period, ...task }); return task.promise; } });
  const old = f.p.loadPersonalBest(); const latest = f.p.loadPersonalBest();
  assert.deepEqual(f.personalCalls, ["week", "week"]);
  assert.equal(card(f.p)["best-label"], "本周最高单局成绩"); assert.equal(card(f.p)["best-score"], "…");
  pending[1].resolve(runs("week", 14)); await latest;
  pending[0].resolve(runs("week", 28)); await old;
  assert.equal(f.p.data.personalBest.score, 14); assert.equal(card(f.p)["best-score"], 14);
  assert.deepEqual(f.boardCalls, []);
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

test("overlapping private refreshes ignore old successes and failures", async t => {
  for (const oldFails of [false, true]) await t.test(oldFails ? "failure" : "success", async () => {
    const pending = [];
    const f = fixture({ personalBest: () => { const task = deferred(); pending.push(task); return task.promise; } });
    const first = f.p.loadPersonalBest(), second = f.p.loadPersonalBest();
    const latest = f.p.loadPersonalBest();
    pending[2].resolve(runs("week", 56)); await latest;
    pending[1].resolve(runs("week", 14));
    if (oldFails) pending[0].reject(new Error("obsolete failure")); else pending[0].resolve(runs("week", 28));
    await Promise.all([first, second]);
    assert.equal(f.p.data.personalStatus, "loaded"); assert.equal(f.p.data.personalError, "");
    assert.equal(card(f.p)["best-score"], 56);
  });
});

test("switching accounts isolates the private weekly scores", async () => {
  const personal = [];
  const f = fixture({
    personalBest: () => { const task = deferred(); personal.push(task); return task.promise; },
  });
  const old = f.p.loadPersonalBest();
  f.setIdentity(identity("new-player")); f.p.syncIdentity();
  assert.equal(f.p.data.personalBest, null);
  const latest = f.p.loadPersonalBest();
  personal[1].resolve(runs("week", 7));
  await latest;
  personal[0].resolve(runs("week", 99));
  await old;
  assert.equal(f.p.data.user.id, "new-player"); assert.equal(card(f.p)["best-score"], 7);
  assert.equal(card(f.p)["best-detail"], "");
});

test("a private response cannot expose scores after logout and never logs back in", async () => {
  const pending = deferred(); const f = fixture({ personalBest: () => pending.promise });
  const loading = f.p.loadPersonalBest(); f.setIdentity(null); pending.resolve(runs("week", 99)); await loading;
  assert.equal(f.p.data.user, null); assert.equal(f.p.data.personalBest, null);
  assert.equal(f.p.data.personalStatus, "loggedOut"); assert.deepEqual(f.personalCalls, ["week"]);
});

test("hiding the page clears private scores and prevents a late response from restoring them", async () => {
  const pending = deferred(); const f = fixture({ personalBest: () => pending.promise });
  const loading = f.p.loadPersonalBest(); f.p.onHide(); pending.resolve(runs("week", 99)); await loading;
  assert.equal(f.p.data.personalBest, null); assert.equal(f.p.data.personalStatus, "idle");
});

test("visitors and Moments previews never request a private best or initiate login", async t => {
  for (const preview of [false, true]) await t.test(preview ? "Moments" : "visitor", async () => {
    const f = fixture({ identity: null, preview }); await f.p.onShow(); await f.p.loadPersonalBest();
    assert.equal(f.personalCalls.length, 0); assert.equal(f.p.data.personalBest, null);
    assert.equal(Boolean(vm.runInNewContext(showScore, f.p.data)), false);
  });
});

test("switching into Moments preview invalidates an in-flight private response without reading the session", async () => {
  const pending = deferred(); const f = fixture({ personalBest: () => pending.promise });
  const old = f.p.loadPersonalBest(); f.setPreview(true); await f.p.onShow();
  pending.resolve(runs("week", 99)); await old;
  assert.equal(f.p.data.user, null); assert.equal(f.p.data.personalBest, null);
  assert.equal(f.personalCalls.length, 1);
  assert.equal(Boolean(vm.runInNewContext(showScore, f.p.data)), false);
});

test("an expired private bearer shows a login prompt instead of an empty score or an automatic login", async () => {
  const f = fixture({ personalBest: async () => { throw Object.assign(new Error("expired"), { status: 401 }); } });
  await f.p.loadPersonalBest(); assert.equal(f.p.data.personalStatus, "error");
  assert.equal(card(f.p)["best-score"], "—"); assert.equal(card(f.p)["best-detail"], "请重新登录后查看我的分数");
});

test("private loading and failures do not pretend to be an empty or zero-score history", async () => {
  let pending = null;
  const f = fixture({ personalBest: period => pending ? pending.promise : Promise.resolve(runs(period, 7)) });
  await f.p.loadPersonalBest(); assert.equal(card(f.p)["best-score"], 7);
  pending = deferred(); const refresh = f.p.loadPersonalBest();
  assert.equal(f.p.data.personalBest, null); assert.equal(card(f.p)["best-score"], "…");
  assert.equal(card(f.p)["best-detail"], "正在查询");
  pending.reject(new Error("network unavailable")); await refresh;
  assert.equal(f.p.data.personalStatus, "error"); assert.equal(card(f.p)["best-score"], "—");
  assert.equal(card(f.p)["best-detail"], "暂时无法查询，请下拉刷新");
});

test("malformed private responses are errors", async t => {
  for (const result of [runs("all", 7), runs("week", -1), runs("week", "0"), { period: "week", items: [{ score: 7 }, { score: 8 }] }])
    await t.test(JSON.stringify(result), async () => {
      const f = fixture({ personalBest: async () => result }); await f.p.loadPersonalBest();
      assert.equal(f.p.data.personalStatus, "error"); assert.equal(card(f.p)["best-score"], "—");
      assert.doesNotMatch(card(f.p)["best-detail"], /暂无已结算|最高单局/);
    });
});

test("a stale wardrobe event cannot replace the next owner's mascot or change the profile avatar", async () => {
  const f = fixture();
  await f.p.onShow();
  const avatar = f.p.data.userAvatarSrc;
  const event = { detail: { owner: "admin", id: "builder", unread: 2 } };
  f.p.showOutfit(event);
  assert.equal(f.p.data.outfitImage, "/assets/workshop/duck-builder.png");
  assert.equal(f.p.data.unreadOutfits, 2);
  assert.equal(f.p.data.userAvatarSrc, avatar);
  f.setIdentity(identity("other"));
  await f.p.onShow();
  f.p.showOutfit(event);
  assert.equal(f.p.data.outfitImage, "");
  assert.equal(f.p.data.wardrobeReady, false);
  assert.equal(f.p.data.unreadOutfits, 0);
});

test("forum handoff opens a portrait only after verified binding and guides unbound players to bind", async () => {
  for (const bound of [true, false]) {
    const home = load("utils/home-tab.js");
    const user = { id: "player", nickname: "鸭", phoneVerified: false };
    const opened = [];
    const p = page({
      "../../utils/home-tab": home,
      "../../utils/api": { me: async () => ({ user, deviceBound: bound }), personalBest: async () => runs("week", null),
        invites: async () => ({ inviteCode: "", invitedCount: 0 }) },
      "../../utils/session": { load: () => ({ user, accessToken: "test" }), updateUser() {} },
      "../../utils/binding-image": { remove() {} },
    });
    const event = { detail: { owner: user.id, id: "", unread: 1, firstPlay: true } };
    p.selectComponent = selector => ({ openAlbum(id) {
      opened.push([selector,id]);
      p.showOutfit({ detail: { ...event.detail, unread: 0 } });
    } });
    home.stageAlbum(user.id, "neighbor");
    await p.onShow();
    assert.equal(p.data.glassesBound, bound);
    assert.equal(p.data.bindingComicVisible, !bound);
    if (!bound) {
      assert.equal(p.data.bindingPanelOpen, false);
      assert.match(p.data.notice, /绑定眼镜后/);
    }
    p.showOutfit(event);
    assert.equal(p.data.unreadOutfits, 0);
    assert.deepEqual(opened, bound ? [["#workshop", "neighbor"]] : []);
    p.onHide();
    home.stageAlbum("other", "author");
    await p.onShow();
    p.showOutfit(event);
    assert.equal(opened.length, bound ? 1 : 0);
  }
});

test("new likes compare with the last opened total, across refreshes, failed navigation and account switches", async () => {
  const homeTab = load("utils/home-tab.js");
  const storage = new Map(), switches = [], errors = [];
  let total = 0;
  const f = fixture({ homeTab, wx: {
    getStorageSync: key => storage.get(key), setStorageSync: (key, value) => storage.set(key, value),
    switchTab: opts => switches.push(opts), showToast: opts => errors.push(opts),
  }, me: async ({ user }) => ({ user, deviceBound: true, likeCount: total }) });
  const refresh = async () => { await f.p.refreshIdentity(); return f.p.data.profileStats.newLikes || 0; };
  assert.equal(await refresh(), 0);
  f.p.openLikes();
  assert.equal(switches.length, 0);
  total = 3;
  assert.equal(await refresh(), 3);
  assert.equal(await refresh(), 3);
  f.p.openLikes();
  f.p.openLikes();
  assert.equal(switches.length, 1);
  switches[0].fail();
  assert.equal(errors.length, 1);
  assert.equal(homeTab.takeBoard(), null);
  assert.equal(await refresh(), 3);
  f.p.openLikes();
  assert.equal(switches[1].url, homeTab.BOARD_PATH);
  assert.deepEqual({ ...homeTab.takeBoard() }, { metric: "likes", period: "all" });
  f.p.onHide();
  switches[1].success();
  f.p._active = true;
  // Switching tabs alone does not prove the signed leaderboard loaded.
  assert.equal(await refresh(), 3);
  require("../utils/like-progress").markSeen({ setStorageSync: (k, v) => storage.set(k, v) }, "admin", 3);
  total = 4;
  assert.equal(await refresh(), 1);
  f.setIdentity(identity("other"));
  total = 32;
  assert.equal(await refresh(), 0);
  f.setIdentity(identity());
  total = 4;
  assert.equal(await refresh(), 1);
  total = -1;
  assert.equal(await refresh(), 0);
  total = 4;
  assert.equal(await refresh(), 1);
  total = 2;
  assert.equal(await refresh(), 0);
  total = 3;
  assert.equal(await refresh(), 1);
});

test("unavailable local storage keeps the real total and a late navigation cannot mark another account read", async () => {
  let failStorage = true, opened;
  const stored = new Map();
  const f = fixture({ wx: {
    getStorageSync(key) { if (failStorage) throw new Error("unavailable"); return stored.get(key); },
    setStorageSync: (key, value) => stored.set(key, value), switchTab: opts => { opened = opts; },
  }, me: async ({ user }) => ({ user, deviceBound: true, likeCount: 7 }) });
  await f.p.refreshIdentity();
  assert.equal(f.p.data.profileStats.likeCount, 7);
  assert.equal(f.p.data.profileStats.newLikes, undefined);
  f.p.openLikes();
  f.setIdentity(identity("other"));
  failStorage = false;
  opened.success();
  assert.equal(stored.size, 0);
});
