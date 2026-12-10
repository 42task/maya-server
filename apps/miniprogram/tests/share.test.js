const test = require("node:test");
const assert = require("node:assert/strict");
const { load } = require("./helpers");
const invites = require("../utils/invites");
const desk = require("../utils/desk-share");
const REF = "a".repeat(32);
const card = extra => Object.assign({ shareCode: REF, userId: "owner", nickname: "卡片主人", likeCount: 3, invitedCount: 2, likedByMe: false }, extra);
const identity = userId => ({ accessToken: "private-session-token", user: { id: userId || "friend", phoneVerified: false } });
const deferred = () => { let resolve, reject; const promise = new Promise((ok, no) => { resolve = ok; reject = no; }); return { promise, resolve, reject }; };

function fixture(options) {
  const opts = options || {}, calls = { cards: [], likes: [], logins: [], remember: [], navigation: [], shareMenu: [], hiddenMenus: [], binding: [], mine: 0 };
  const homeTab = load("utils/home-tab.js");
  let scene = opts.scene || 1001;
  let definition, current = opts.identity || null, bound = opts.bound === true;
  const api = Object.assign({
    me: async options => { calls.binding.push(options); return { user: current?.user, deviceBound: bound }; },
    shareCard: async (ref, options) => { calls.cards.push({ ref, options }); return card(); },
    likeShare: async (ref, options) => { calls.likes.push({ ref, options }); return card({ likedByMe: true, likeCount: 4 }); },
    ownShareCard: async () => { calls.mine++; return card({ shareCode: "b".repeat(32), userId: "friend" }); },
  }, opts.api);
  const session = Object.assign({ load: () => current, login: async force => { calls.logins.push(force); current = identity(); return current; } }, opts.session);
  load("pages/share/index.js", {
    "../../utils/api": api,
    "../../utils/session": session,
    "../../utils/profile": require("../utils/profile"),
    "../../utils/home-tab": homeTab,
    "../../utils/desk-share": desk,
    "../../utils/invites": { ...invites, remember: (ref, existing) => { calls.remember.push({ ref, existing }); } },
  }, {
    Page(value) { definition = value; },
    wx: {
      getEnterOptionsSync: () => ({ scene }),
      hideShareMenu: options => { calls.shareMenu.push("hide"); calls.hiddenMenus.push(Array.from(options.menus)); },
      showShareMenu: value => calls.shareMenu.push(value),
      switchTab: value => calls.navigation.push(value),
    },
  });
  const p = Object.assign({}, definition, { data: JSON.parse(JSON.stringify(definition.data)),
    setData(values) { assert.equal(this.closed, undefined, "must not update an unloaded page"); Object.assign(this.data, values); } });
  return { p, calls, homeTab, setScene(value) { scene = value; }, setBound(value) { bound = value; },
    setIdentity(value) { current = value; }, close() { p.onUnload(); p.closed = true; } };
}

test("a guest or an unbound account cannot create a card or initiate sharing", async () => {
  for (const viewer of [null, identity()]) {
    const { p, calls } = fixture({ identity: viewer });
    await p.onLoad({}); await p.onCreateMine();
    assert.equal(p.data.canCreate, false); assert.equal(p.data.canShare, false);
    assert.equal(p.onShareAppMessage(), undefined); assert.equal(p.onShareTimeline(), undefined);
    assert.equal(calls.logins.length, 0); assert.equal(calls.mine, 0);
    assert.equal(calls.binding.length, viewer ? 1 : 0);
    assert.deepEqual(calls.shareMenu, ["hide"]);
    assert.deepEqual(calls.hiddenMenus, [["shareAppMessage", "shareTimeline"]]);
  }
});

test("an account confirmed bound can create its own card without another login", async () => {
  const { p, calls } = fixture({ identity: identity(), bound: true });
  await p.onLoad({ period: "week", metric: "likes" });
  assert.equal(p.data.canCreate, true); assert.equal(p.data.card, null); assert.equal(p.data.error, "");
  assert.equal(calls.logins.length, 0); assert.equal(calls.mine, 0); assert.equal(calls.cards.length, 0);
  assert.deepEqual(calls.shareMenu, ["hide"]);
  await p.onCreateMine();
  assert.equal(calls.logins.length, 0); assert.equal(calls.mine, 1);
  assert.equal(p.data.owner, true); assert.equal(p.data.canCreate, false);
  assert.deepEqual(Array.from(calls.shareMenu[1].menus), ["shareAppMessage", "shareTimeline"]);
  assert.equal(p.onShareAppMessage().path, invites.appMessage("b".repeat(32), "week", "likes").path);
  assert.equal(p.onShareTimeline().query, invites.timeline("b".repeat(32), "week", "likes").query);
  await p.onLike(); assert.equal(calls.likes.length, 0);
});

test("own-card generation remains retryable after a network failure and blocks an expired session", async () => {
  let attempts = 0;
  const f = fixture({ identity: identity(), bound: true, api: { async ownShareCard() { if (++attempts === 1) throw new Error("网络失败"); return card({ shareCode: "b".repeat(32), userId: "friend" }); } } });
  await f.p.onLoad({}); await f.p.onCreateMine();
  assert.match(f.p.data.error, /网络失败/); assert.equal(f.p.data.busy, false); assert.equal(f.p.data.canCreate, true);
  await f.p.onCreateMine(); assert.equal(f.p.data.card.userId, "friend"); assert.equal(f.p.data.canCreate, false);
  const login = fixture({ identity: identity(), api: { async me() { throw Object.assign(new Error("登录已过期"), { status: 401 }); } } });
  await login.p.onLoad({}); await login.p.onCreateMine();
  assert.equal(login.calls.mine, 0); assert.equal(login.p.data.canCreate, false); assert.equal(login.calls.logins.length, 0);
  assert.deepEqual(login.calls.shareMenu, ["hide"]);
});

test("viewing a received card remembers attribution but never logs in or counts a like", async () => {
  const { p, calls } = fixture();
  await p.onLoad({ ref: REF.toUpperCase(), accessToken: "never-forward-this" });
  assert.equal(p.data.card.likeCount, 3);
  assert.equal(calls.cards[0].ref, REF);
  assert.equal(calls.cards[0].options.auth, "optional");
  assert.equal(calls.cards[0].options.recoverSession, false);
  assert.equal(calls.logins.length, 0); assert.equal(calls.likes.length, 0);
  assert.deepEqual(calls.remember, [{ ref: REF, existing: false }]);
  assert.equal(p.data.canShare, false); assert.equal(p.onShareAppMessage(), undefined);
  assert.deepEqual(calls.shareMenu, ["hide"]);
});

test("a share card displays only the public avatar and falls back when an old avatar URL stops loading", async () => {
  const avatar = "https://g.4mr.cn/api/v1/avatars/" + "a".repeat(64) + ".webp";
  const { p } = fixture({ api: { shareCard: async () => card({ avatarUrl: avatar }) } });
  await p.onLoad({ ref: REF }); assert.equal(p.data.card.avatarSrc, avatar);
  p.avatarLoadError({ currentTarget: { dataset: { src: avatar } } });
  assert.equal(p.data.card.avatarSrc, "/assets/workshop/maya-programmer.png");
});

test("timeline single-page preview uses no session, storage, login, or navigation, including direct button calls", async () => {
  const { p, calls } = fixture({ scene: 1154, session: {
    load() { assert.fail("single-page preview must not load a stored session"); },
    login() { assert.fail("single-page preview must not log in"); },
  } });
  await p.onLoad({ ref: REF });
  assert.equal(p.data.singlePage, true); assert.equal(calls.cards[0].options.auth, "none");
  assert.equal(calls.remember.length, 0); assert.equal(calls.binding.length, 0);
  assert.deepEqual(calls.shareMenu, ["hide"]);
  assert.equal(p.onShareAppMessage(), undefined); assert.equal(p.onShareTimeline(), undefined);
  await p.onLike(); await p.onJoin(); p.onViewBoard({ currentTarget: { dataset: { metric: "likes" } } });
  assert.equal(calls.likes.length, 0); assert.equal(calls.navigation.length, 0);
  assert.match(p.data.notice, /微信底部“前往小程序”/);
});

test("a no-ref timeline preview cannot create one's own card or touch session storage", async () => {
  const { p, calls } = fixture({ scene: 1154, session: {
    load() { assert.fail("single-page preview must not load a session"); },
    login() { assert.fail("single-page preview must not log in"); },
  } });
  await p.onLoad({}); await p.onCreateMine();
  assert.equal(p.data.canCreate, false); assert.equal(calls.mine, 0); assert.equal(calls.cards.length, 0);
});

test("a reused page transitions from timeline preview to the full mini program and refreshes authenticated state", async () => {
  const f = fixture({ scene: 1154, identity: identity("owner") });
  await f.p.onLoad({ ref: REF }); assert.equal(f.p.data.singlePage, true); assert.equal(f.p.data.owner, false);
  f.p.onHide(); f.setScene(1155); await f.p.onShow();
  assert.equal(f.p.data.singlePage, false); assert.equal(f.p.data.owner, true);
  assert.deepEqual(f.calls.cards.map(value => value.options.auth), ["none", "optional"]);
  assert.deepEqual(f.calls.remember, [{ ref: REF, existing: true }]);
  assert.equal(f.calls.logins.length, 0);
});

test("expired optional auth falls back to public preview without starting a login", async () => {
  const requests = [];
  const { p, calls } = fixture({ api: { async shareCard(ref, options) {
    requests.push(options); if (requests.length === 1) throw Object.assign(new Error("expired"), { status: 401 }); return card();
  } } });
  await p.onLoad({ ref: REF });
  assert.deepEqual(requests.map(value => value.auth), ["optional", "none"]);
  assert.equal(calls.logins.length, 0); assert.equal(p.data.error, "");
});

test("a bound user sharing a friend's card keeps the original ref and uses only static art and public parameters", async () => {
  const { p, calls } = fixture({ identity: identity("some-other-player"), bound: true });
  await p.onLoad({ ref: REF, token: "secret", inviteCode: "b".repeat(32), phone: "13800000000" });
  const friend = p.onShareAppMessage(), timeline = p.onShareTimeline();
  assert.equal(calls.binding[0].auth, "optional"); assert.equal(calls.binding[0].recoverSession, false);
  assert.equal(friend.path, invites.appMessage(REF, "all", "score").path);
  assert.equal(timeline.query, invites.timeline(REF, "all", "score").query); assert.equal(timeline.path, undefined);
  assert.equal(friend.imageUrl, "/assets/workshop/maya-programmer.png"); assert.equal(timeline.imageUrl, friend.imageUrl);
  assert.doesNotMatch(JSON.stringify({ friend, timeline }), /secret|private-session-token|13800000000/);
});

test("own and already-liked cards do not log in or post another like", async () => {
  for (const opts of [{ identity: identity("owner") }, { api: { shareCard: async () => card({ likedByMe: true }) } }]) {
    const { p, calls } = fixture(opts); await p.onLoad({ ref: REF }); await p.onLike();
    assert.equal(calls.logins.length, 0); assert.equal(calls.likes.length, 0);
  }
});

test("liking is explicit, prevents duplicate taps, and uses the server count before disabling the button", async () => {
  const pending = deferred(); let postCount = 0;
  const { p, calls } = fixture({ api: { likeShare() { postCount++; return pending.promise; } } });
  await p.onLoad({ ref: REF });
  const first = p.onLike(); const second = p.onLike(); await new Promise(resolve => setImmediate(resolve));
  assert.equal(calls.logins.length, 1); assert.equal(postCount, 1); assert.equal(p.data.busy, true);
  assert.equal(p.data.card.likeCount, 3);
  pending.resolve(card({ likedByMe: true, likeCount: 4 })); await Promise.all([first, second]);
  assert.equal(p.data.busy, false); assert.equal(p.data.card.likedByMe, true); assert.equal(p.data.card.likeCount, 4);
  await p.onLike(); assert.equal(postCount, 1);
});

test("a failed like preserves counts and can be retried without an optimistic increment", async () => {
  let attempts = 0;
  const { p } = fixture({ api: { async likeShare() { if (++attempts === 1) throw new Error("网络连接失败"); return card({ likedByMe: true, likeCount: 4 }); } } });
  await p.onLoad({ ref: REF }); await p.onLike();
  assert.equal(p.data.card.likeCount, 3); assert.equal(p.data.card.likedByMe, false); assert.equal(p.data.busy, false); assert.match(p.data.error, /网络连接失败/);
  await p.onLike(); assert.equal(p.data.card.likeCount, 4); assert.equal(p.data.card.likedByMe, true);
});

test("SESSION_RECOVERED preserves counts and requires a second explicit click before another like POST", async () => {
  const options = [];
  const { p } = fixture({ api: { async likeShare(ref, opts) { options.push(opts); if (options.length === 1) throw Object.assign(new Error("login recovered"), { code: "SESSION_RECOVERED" }); return card({ likedByMe: true, likeCount: 4 }); } } });
  await p.onLoad({ ref: REF }); await p.onLike();
  assert.equal(options.length, 1); assert.equal(p.data.card.likeCount, 3); assert.equal(p.data.card.likedByMe, false);
  assert.equal(p.data.error, "登录已恢复，请再次点击点赞"); assert.equal(p.data.busy, false);
  await p.onLike();
  assert.equal(options.length, 2); assert.equal(p.data.card.likeCount, 4); assert.equal(p.data.card.likedByMe, true);
  assert.equal(p.data.error, "");
});

test("a later explicit click rechecks the recovered identity and never posts a self-like", async () => {
  for (const recoveredUser of ["another-friend", "owner"]) {
    let current = identity(), posts = 0;
    const loginUsers = [], postUsers = [];
    const { p } = fixture({
      session: { load: () => current, login: async () => { loginUsers.push(current.user.id); return current; } },
      api: { async likeShare() {
        posts++; postUsers.push(current.user.id);
        if (posts === 1) {
          current = identity(recoveredUser);
          throw Object.assign(new Error("login recovered"), { code: "SESSION_RECOVERED" });
        }
        return card({ likedByMe: true, likeCount: 4 });
      } },
    });
    await p.onLoad({ ref: REF }); await p.onLike();
    assert.deepEqual(postUsers, ["friend"]); assert.equal(p.data.card.likeCount, 3);
    assert.equal(p.data.card.likedByMe, false); assert.equal(p.data.error, "登录已恢复，请再次点击点赞");
    await p.onLike();
    assert.deepEqual(loginUsers, ["friend", recoveredUser]);
    if (recoveredUser === "owner") {
      assert.deepEqual(postUsers, ["friend"]); assert.equal(p.data.owner, true);
      assert.match(p.data.notice, /不能给自己点赞/); assert.equal(p.data.card.likeCount, 3);
    } else {
      assert.deepEqual(postUsers, ["friend", recoveredUser]); assert.equal(p.data.card.likedByMe, true);
    }
  }
});

test("discovering one's own identity after explicit login prevents a self-like", async () => {
  const { p, calls } = fixture({ session: { login: async () => identity("owner") } });
  await p.onLoad({ ref: REF }); assert.equal(p.data.owner, false);
  await p.onLike(); assert.equal(p.data.owner, true); assert.equal(calls.likes.length, 0); assert.match(p.data.notice, /不能给自己点赞/);
});

test("join opens Home after explicit login and social links open the ranking tab without login", async () => {
  const { p, calls, homeTab } = fixture(); await p.onLoad({ ref: REF });
  p.onViewBoard({ currentTarget: { dataset: { metric: "likes" } } });
  assert.equal(homeTab.takeBoard()?.metric, "likes");
  assert.equal(homeTab.takeBoard(), null);
  p.onViewBoard({ currentTarget: { dataset: { metric: "invites" } } });
  assert.equal(homeTab.takeBoard()?.metric, "invites");
  p.onViewBoard({ currentTarget: { dataset: { metric: "not-a-metric" } } });
  assert.equal(calls.logins.length, 0);
  assert.deepEqual(calls.navigation.map(value => value.url), ["/pages/leaderboard/index", "/pages/leaderboard/index"]);
  await p.onJoin(); assert.equal(calls.logins.length, 1); assert.equal(calls.navigation[2].url, "/pages/index/index");
  assert.equal(homeTab.takeAction(), "join");
  assert.deepEqual(calls.remember, [{ ref: REF, existing: false }]);
});

test("failed native tab navigation clears only its own handoff", async () => {
  const { p, calls, homeTab } = fixture(); await p.onLoad({ ref: REF });
  p.onViewBoard({ currentTarget: { dataset: { metric: "likes" } } });
  p.onViewBoard({ currentTarget: { dataset: { metric: "invites" } } });
  calls.navigation[0].fail();
  assert.equal(p.data.error, "");
  assert.equal(homeTab.takeBoard()?.metric, "invites");
  p.onViewBoard({ currentTarget: { dataset: { metric: "likes" } } });
  calls.navigation[2].fail();
  assert.equal(homeTab.takeBoard(), null);
  assert.match(p.data.error, /暂时无法打开排行榜/);
});

test("unloading during preview or login suppresses late state updates, posts and navigation", async () => {
  const cardRequest = deferred(), first = fixture({ api: { shareCard: () => cardRequest.promise } });
  const opening = first.p.onLoad({ ref: REF }); first.close(); cardRequest.resolve(card()); await opening;
  assert.equal(first.p.data.card, null);
  for (const action of ["onLike", "onJoin"]) {
    const loggingIn = deferred(), f = fixture({ session: { login: () => loggingIn.promise } });
    await f.p.onLoad({ ref: REF }); const operation = f.p[action](); f.close(); loggingIn.resolve(identity()); await operation;
    assert.equal(f.calls.likes.length, 0); assert.equal(f.calls.navigation.length, 0);
  }
});

test("hiding and resuming cannot let old login callbacks post a like, create a card, or navigate", async () => {
  for (const action of ["onLike", "onJoin"]) {
    const loggingIn = deferred(), f = fixture({ session: { login: () => loggingIn.promise } });
    await f.p.onLoad({ ref: REF });
    const old = f.p[action](); f.p.onHide(); await f.p.onShow();
    loggingIn.resolve(identity()); await old;
    assert.equal(f.calls.likes.length, 0); assert.equal(f.calls.mine, 0); assert.equal(f.calls.navigation.length, 0);
    assert.equal(f.p.data.busy, false);
  }
  const pendingCard = deferred();
  const f = fixture({ identity: identity(), bound: true, api: { ownShareCard: () => pendingCard.promise } });
  await f.p.onLoad({}); const old = f.p.onCreateMine(); f.p.onHide(); await f.p.onShow();
  pendingCard.resolve(card({ userId: "friend" })); await old;
  assert.equal(f.p.data.card, null); assert.equal(f.p.data.busy, false);
});

test("returning after unlinking disables both sharing menus without hiding a received card", async () => {
  const f = fixture({ identity: identity(), bound: true });
  await f.p.onLoad({ ref: REF });
  assert.equal(f.p.data.canShare, true);
  assert.deepEqual(Array.from(f.calls.shareMenu.at(-1).menus), ["shareAppMessage", "shareTimeline"]);
  f.p.onHide(); f.setBound(false); await f.p.onShow();
  assert.equal(f.p.data.card.shareCode, REF); assert.equal(f.p.data.canShare, false);
  assert.equal(f.calls.shareMenu.at(-1), "hide");
  assert.equal(f.p.onShareAppMessage(), undefined); assert.equal(f.p.onShareTimeline(), undefined);
});

test("an old binding result cannot enable sharing for a different current account", async () => {
  const binding = deferred();
  const f = fixture({ identity: identity(), api: { me: () => binding.promise } });
  const loading = f.p.onLoad({ ref: REF });
  f.setIdentity(identity("another-account"));
  binding.resolve({ user: identity().user, bound: true }); await loading;
  assert.equal(f.p.data.card.shareCode, REF); assert.equal(f.p.data.canShare, false);
  assert.deepEqual(f.calls.shareMenu, ["hide"]);
});

test("a response from before hide cannot overwrite the refreshed card after resume", async () => {
  const requests = [];
  const f = fixture({ api: { shareCard() { const request = deferred(); requests.push(request); return request.promise; } } });
  const old = f.p.onLoad({ ref: REF }); f.p.onHide(); const current = f.p.onShow();
  assert.equal(requests.length, 2);
  requests[1].resolve(card({ likeCount: 10 })); await current;
  requests[0].resolve(card({ likeCount: 3 })); await old;
  assert.equal(f.p.data.card.likeCount, 10); assert.equal(f.p.data.loading, false);
});

test("invalid refs make no requests, network card errors retry, and missing cards do not offer repeated reload", async () => {
  const bad = fixture(); await bad.p.onLoad({ ref: "not-a-code" }); assert.equal(bad.calls.cards.length, 0); assert.match(bad.p.data.error, /链接无效/);
  let attempts = 0;
  const f = fixture({ api: { async shareCard() { if (++attempts === 1) throw new Error("网络失败"); return card(); } } });
  await f.p.onLoad({ ref: REF }); assert.equal(f.p.data.canRetry, true); await f.p.loadCard(); assert.equal(f.p.data.card.likeCount, 3); assert.equal(f.p.data.canRetry, false);
  const missing = fixture({ api: { async shareCard() { throw Object.assign(new Error("卡片不存在"), { status: 404 }); } } });
  await missing.p.onLoad({ ref: REF }); assert.equal(missing.p.data.canRetry, false); assert.match(missing.p.data.error, /卡片不存在/);
});

const scene = { room: "reef", lamp: 1, screen: 2, plant: 0, outfit: "debut" };
const encoded = () => desk.encodeDesk(scene);

test("a desk appears only after the original card is verified, including anonymous Moments preview", async () => {
  const request = deferred();
  let preview = true;
  const f = fixture({ scene: 1154, session: { load() { if (preview) assert.fail("no session in preview"); return null; } },
    api: { shareCard: () => request.promise } });
  const loading = f.p.onLoad({ ref: REF, desk: encoded() });
  assert.equal(f.p.data.shareDesk, null);
  request.resolve(card());
  await loading;
  assert.deepEqual(f.p.data.shareDesk, scene);
  assert.equal(f.p.onShareTimeline(), undefined);
  await f.p.onLike();
  assert.equal(f.calls.likes.length, 0);
  f.p.onHide();
  preview = false;
  f.setScene(1155);
  await f.p.onShow();
  assert.deepEqual(f.p.data.shareDesk, scene);
  await f.p.onLike();
  assert.equal(f.calls.likes[0].ref, REF);
  assert.equal(f.p.data.card.likedByMe, true);
  assert.deepEqual(f.p.data.shareDesk, scene);
});

test("missing, mismatched and malformed links never attach a desk to another card", async () => {
  for (const ref of [undefined, "bad"]) {
    const f = fixture({ bound: true, identity: identity() });
    await f.p.onLoad({ ref, desk: encoded() });
    await f.p.onCreateMine();
    assert.equal(f.p.data.shareDesk, null);
    assert.ok(!f.p.onShareAppMessage()?.path.includes("desk="));
  }
  const mismatch = fixture({ api: { shareCard: async () => card({ shareCode: "c".repeat(32) }) } });
  await mismatch.p.onLoad({ ref: REF, desk: encoded() });
  assert.equal(mismatch.p.data.shareDesk, null);
  assert.equal(mismatch.p.data.card, null);
  const old = fixture({ bound: true, identity: identity() });
  await old.p.onLoad({ ref: REF, desk: "https://invalid.test/private.png" });
  assert.equal(old.p.data.card.shareCode, REF);
  assert.equal(old.p.data.shareDesk, null);
  assert.doesNotMatch(JSON.stringify(old.p.onShareAppMessage()), /invalid.test|desk=/);
});

test("forwarding keeps the original ref and snapshot, accepts only matching covers and falls back on reentry", async () => {
  const f = fixture({ bound: true, identity: identity() });
  await f.p.onLoad({ ref: REF, desk: encoded(), period: "week", metric: "invites", token: "secret" });
  const fallback = f.p.onShareAppMessage().imageUrl;
  const detail = { scene, friend: "wxfile://friend.png", timeline: "wxfile://timeline.png" };
  f.p.coverReady({ detail: { ...detail, scene: { ...scene, room: "day" } } });
  assert.equal(f.p.onShareAppMessage().imageUrl, fallback);
  f.p.coverReady({ detail: { ...detail, timeline: "" } });
  assert.equal(f.p.onShareAppMessage().imageUrl, detail.friend);
  assert.equal(f.p.onShareTimeline().imageUrl, fallback);
  f.p.coverReady({ detail });
  const friend = f.p.onShareAppMessage(), timeline = f.p.onShareTimeline();
  assert.equal(friend.imageUrl, detail.friend);
  assert.equal(timeline.imageUrl, detail.timeline);
  for (const query of [friend.path.split("?")[1], timeline.query]) {
    const params = new URLSearchParams(query);
    assert.equal(params.get("ref"), REF);
    assert.equal(params.get("period"), "week");
    assert.equal(params.get("metric"), "invites");
    assert.equal(params.get("desk"), encoded());
    assert.ok(!params.has("token"));
  }
  f.p.onHide();
  f.p.coverReady({ detail });
  await f.p.onShow();
  assert.equal(f.p.onShareAppMessage().imageUrl, fallback);
  f.setIdentity(identity("changed"));
  f.p.coverReady({ detail });
  assert.equal(f.p.onShareAppMessage(), undefined);
});

test("the reusable desk renders only bundled room, installed items and duck, then clears on removal", () => {
  let definition;
  load("components/shared-desk/index.js", { "../../utils/desk-share": desk },
    { Component(value) { definition = value; } });
  const view = { setData(values) { this.images = values.images; } };
  const update = definition.properties.scene.observer.bind(view);
  update(scene);
  assert.match(view.images.room, /room-reef\.png$/);
  assert.match(view.images.lamp, /lamp-1\.png$/);
  assert.match(view.images.screen, /screen-2\.png$/);
  assert.ok(!view.images.plant);
  assert.match(view.images.duck, /duck-debut\.png$/);
  update({ ...scene, room: "../bad" });
  assert.equal(view.images, null);
  update(null);
  assert.equal(view.images, null);
});
