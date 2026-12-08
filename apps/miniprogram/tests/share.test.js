const test = require("node:test");
const assert = require("node:assert/strict");
const { load } = require("./helpers");
const REF = "a".repeat(32);
const card = extra => Object.assign({ shareCode: REF, userId: "owner", nickname: "卡片主人", likeCount: 3, invitedCount: 2, likedByMe: false }, extra);
const identity = userId => ({ accessToken: "private-session-token", user: { id: userId || "friend", phoneVerified: false } });
const deferred = () => { let resolve, reject; const promise = new Promise((ok, no) => { resolve = ok; reject = no; }); return { promise, resolve, reject }; };

function fixture(options) {
  const opts = options || {}, calls = { cards: [], likes: [], logins: [], remember: [], navigation: [], shareMenu: [], mine: 0 };
  let scene = opts.scene || 1001;
  let definition, current = opts.identity || null;
  const api = Object.assign({
    shareCard: async (ref, options) => { calls.cards.push({ ref, options }); return card(); },
    likeShare: async (ref, options) => { calls.likes.push({ ref, options }); return card({ likedByMe: true, likeCount: 4 }); },
    ownShareCard: async () => { calls.mine++; return card({ shareCode: "b".repeat(32), userId: "friend" }); },
  }, opts.api);
  const session = Object.assign({ load: () => current, login: async force => { calls.logins.push(force); current = identity(); return current; } }, opts.session);
  load("pages/share/index.js", {
    "../../utils/api": api,
    "../../utils/session": session,
    "../../utils/profile": require("../utils/profile"),
    "../../utils/invites": { valid: value => typeof value === "string" && /^[a-f0-9]{32}$/i.test(value), remember: (ref, existing) => { calls.remember.push({ ref, existing }); } },
  }, {
    Page(value) { definition = value; },
    wx: {
      getEnterOptionsSync: () => ({ scene }),
      hideShareMenu: () => calls.shareMenu.push("hide"),
      showShareMenu: value => calls.shareMenu.push(value),
      navigateTo: value => calls.navigation.push(value),
    },
  });
  const p = Object.assign({}, definition, { data: JSON.parse(JSON.stringify(definition.data)),
    setData(values) { assert.equal(this.closed, undefined, "must not update an unloaded page"); Object.assign(this.data, values); } });
  return { p, calls, setScene(value) { scene = value; }, close() { p.onUnload(); p.closed = true; } };
}

test("the homepage's no-ref visitor entry creates one's own card only after an explicit login click", async () => {
  const { p, calls } = fixture();
  await p.onLoad({ period: "week", metric: "likes" });
  assert.equal(p.data.canCreate, true); assert.equal(p.data.card, null); assert.equal(p.data.error, "");
  assert.equal(calls.logins.length, 0); assert.equal(calls.mine, 0); assert.equal(calls.cards.length, 0);
  await p.onCreateMine();
  assert.equal(calls.logins.length, 1); assert.equal(calls.mine, 1);
  assert.equal(p.data.owner, true); assert.equal(p.data.canCreate, false);
  assert.equal(p.onShareAppMessage().path, "/pages/share/index?ref=" + "b".repeat(32));
  assert.equal(p.onShareTimeline().query, "ref=" + "b".repeat(32));
  await p.onLike(); assert.equal(calls.likes.length, 0);
});

test("own-card generation rejects a failed login or network request and remains retryable", async () => {
  let attempts = 0;
  const f = fixture({ api: { async ownShareCard() { if (++attempts === 1) throw new Error("网络失败"); return card({ shareCode: "b".repeat(32), userId: "friend" }); } } });
  await f.p.onLoad({}); await f.p.onCreateMine();
  assert.match(f.p.data.error, /网络失败/); assert.equal(f.p.data.busy, false); assert.equal(f.p.data.canCreate, true);
  await f.p.onCreateMine(); assert.equal(f.p.data.card.userId, "friend"); assert.equal(f.p.data.canCreate, false);
  const login = fixture({ session: { login: async () => { throw new Error("微信登录失败"); } } });
  await login.p.onLoad({}); await login.p.onCreateMine();
  assert.equal(login.calls.mine, 0); assert.equal(login.p.data.canCreate, true); assert.match(login.p.data.error, /微信登录失败/);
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
});

test("a share card displays only the public avatar and falls back when an old avatar URL stops loading", async () => {
  const avatar = "https://g.4mr.cn/api/v1/avatars/" + "a".repeat(64) + ".webp";
  const { p } = fixture({ api: { shareCard: async () => card({ avatarUrl: avatar }) } });
  await p.onLoad({ ref: REF }); assert.equal(p.data.card.avatarSrc, avatar);
  p.avatarLoadError({ currentTarget: { dataset: { src: avatar } } });
  assert.equal(p.data.card.avatarSrc, "/assets/maya-programmer.png");
});

test("timeline single-page preview uses no session, storage, login, or navigation, including direct button calls", async () => {
  const { p, calls } = fixture({ scene: 1154, session: {
    load() { assert.fail("single-page preview must not load a stored session"); },
    login() { assert.fail("single-page preview must not log in"); },
  } });
  await p.onLoad({ ref: REF });
  assert.equal(p.data.singlePage, true); assert.equal(calls.cards[0].options.auth, "none");
  assert.equal(calls.remember.length, 0); assert.equal(calls.shareMenu.length, 0);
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

test("sharing a friend's card keeps the original ref and uses only static art and public parameters", async () => {
  const { p } = fixture({ identity: identity("some-other-player") });
  await p.onLoad({ ref: REF, token: "secret", inviteCode: "b".repeat(32), phone: "13800000000" });
  const friend = p.onShareAppMessage(), timeline = p.onShareTimeline();
  assert.equal(friend.path, "/pages/share/index?ref=" + REF);
  assert.equal(timeline.query, "ref=" + REF); assert.equal(timeline.path, undefined);
  assert.equal(friend.imageUrl, "/assets/maya-programmer.png"); assert.equal(timeline.imageUrl, friend.imageUrl);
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

test("join logs in explicitly and opens binding; board links carry their metric without login", async () => {
  const { p, calls } = fixture(); await p.onLoad({ ref: REF });
  p.onViewBoard({ currentTarget: { dataset: { metric: "likes" } } });
  p.onViewBoard({ currentTarget: { dataset: { metric: "invites" } } });
  assert.equal(calls.logins.length, 0);
  assert.deepEqual(calls.navigation.map(value => value.url), ["/pages/index/index?metric=likes", "/pages/index/index?metric=invites"]);
  await p.onJoin(); assert.equal(calls.logins.length, 1); assert.equal(calls.navigation[2].url, "/pages/index/index?join=1");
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
  for (const action of ["onLike", "onJoin", "onCreateMine"]) {
    const loggingIn = deferred(), f = fixture({ session: { login: () => loggingIn.promise } });
    await f.p.onLoad(action === "onCreateMine" ? {} : { ref: REF });
    const old = f.p[action](); f.p.onHide(); await f.p.onShow();
    loggingIn.resolve(identity()); await old;
    assert.equal(f.calls.likes.length, 0); assert.equal(f.calls.mine, 0); assert.equal(f.calls.navigation.length, 0);
    assert.equal(f.p.data.busy, false);
  }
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
