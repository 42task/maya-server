const test = require("node:test");
const assert = require("node:assert/strict");
const { load } = require("./helpers");

const CHALLENGE = "a".repeat(32);
const ORIGIN = "https://g.4mr.cn";

function fixture(options = {}) {
  let now = Date.now();
  class Clock extends Date { static now() { return now; } }
  let identity = options.loggedOut ? null : {
    accessToken: "unit-mini-session",
    user: { id: "unit-user", nickname: "测试", phoneVerified: options.phoneVerified !== false },
  };
  const calls = { me: 0, phone: [], login: 0, scan: [], confirm: [], hidden: [], cleared: [], home: [] };
  const timers = [];
  const api = {
    async me() { calls.me++; return { user: { ...identity.user } }; },
    async phone(code) { calls.phone.push(code); return { user: { ...identity.user, phoneVerified: true } }; },
  };
  const session = {
    load: () => identity,
    async login() {
      calls.login++;
      if (!identity) identity = { accessToken: "real-login-test-double", user: { id: "unit-user", phoneVerified: false } };
      return identity;
    },
    updateUser(user) { identity.user = user; },
  };
  const response = () => ({ status: "scanned", origin: ORIGIN, confirmationCode: "012345", expiresAt: new Date(now + 60000).toISOString() });
  const auth = {
    parseScene: value => {
      try { const decoded = typeof value === "string" ? decodeURIComponent(value) : ""; return /^[a-f0-9]{32}$/i.test(decoded) ? decoded.toLowerCase() : ""; }
      catch (_) { return ""; }
    },
    expectedOrigin: () => ORIGIN,
    async scan(id) { calls.scan.push(id); return response(); },
    async confirm(id, approved) {
      calls.confirm.push({ id, approved });
      return { status: approved ? "confirmed" : "cancelled", expiresAt: new Date(now + 60000).toISOString() };
    },
  };
  let definition;
  load("pages/admin/login.js", {
    "../../utils/api": api,
    "../../utils/session": session,
    "../../utils/admin-auth": auth,
  }, {
    Page(value) { definition = value; },
    Date: Clock,
    setInterval(callback) { const timer = { callback }; timers.push(timer); return timer; },
    clearInterval(timer) { if (timer) calls.cleared.push(timer); },
    wx: {
      hideShareMenu(value) { calls.hidden.push(value); },
      reLaunch(value) { calls.home.push(value.url); },
    },
  });
  const p = Object.assign({}, definition, {
    data: JSON.parse(JSON.stringify(definition.data)),
    setData(values) { Object.assign(this.data, values); },
  });
  p.onLoad({ scene: options.scene === undefined ? CHALLENGE : options.scene });
  return { p, calls, auth, api, session, response, timers, identity: () => identity, changeIdentity(value) { identity = value; }, advance(ms) { now += ms; } };
}

test("scene parser rejects URLs, injected fields and invalid encodings; wrappers use only the two mini POST routes", async () => {
  const calls = [];
  const auth = load("utils/admin-auth.js", {
    "./config": { API_BASE: ORIGIN + "/api/v1" },
    "./request": { post: async (...args) => { calls.push(args); return {}; } },
  });
  assert.equal(auth.parseScene(CHALLENGE.toUpperCase()), CHALLENGE);
  assert.equal(auth.parseScene("%61".repeat(32)), CHALLENGE);
  for (const value of [undefined, "", "x".repeat(32), CHALLENGE + "&ref=bad", ORIGIN + "/?scene=" + CHALLENGE, "%zz", " " + CHALLENGE])
    assert.equal(auth.parseScene(value), "");
  assert.equal(auth.expectedOrigin(), ORIGIN);
  await auth.scan(CHALLENGE);
  await auth.confirm(CHALLENGE, false);
  assert.equal(calls.length, 2);
  assert.equal(calls[0][0], "/admin/auth/challenges/" + CHALLENGE + "/scan");
  assert.equal(calls[0].length, 1);
  assert.equal(calls[1][0], "/admin/auth/challenges/" + CHALLENGE + "/confirm");
  assert.equal(calls[1][1].approved, false);
  assert.equal(Object.keys(calls[1][1]).join(","), "approved");
  assert.equal(calls[1].length, 2);
  await assert.rejects(auth.confirm(CHALLENGE, "true"), /请选择/);
  assert.throws(() => auth.scan("bad"), /请求无效/);
  const insecure = load("utils/admin-auth.js", { "./config": { API_BASE: "http://g.4mr.cn/api/v1" }, "./request": {} });
  assert.equal(insecure.expectedOrigin(), "");
});

test("invalid scenes cannot login, scan or confirm and do not enter page data or sharing", async () => {
  const f = fixture({ scene: CHALLENGE + "&ref=bad" });
  await f.p.onShow();
  await f.p.login();
  await f.p.scan();
  await f.p.confirmLogin();
  assert.equal(f.p.data.challengeValid, false);
  assert.equal(f.calls.me, 0);
  assert.equal(f.calls.login, 0);
  assert.equal(f.calls.scan.length, 0);
  assert.equal(f.calls.confirm.length, 0);
  assert.ok(f.calls.hidden.length >= 1);
  assert.equal(f.p.onShareAppMessage, undefined);
  assert.equal(f.p.onShareTimeline, undefined);
  assert.equal(JSON.stringify(f.p.data).includes(CHALLENGE), false);
});

test("a cached verified flag is not accepted until the real /me response verifies it", async () => {
  const f = fixture();
  f.api.me = async () => { f.calls.me++; return { user: { ...f.identity().user, phoneVerified: false } }; };
  await f.p.onShow();
  assert.equal(f.p.data.identityReady, true);
  assert.equal(f.p.data.user.phoneVerified, false);
  await f.p.scan();
  assert.equal(f.calls.scan.length, 0);
  assert.equal(f.p.data.ready, false);
});

test("login and native phone authorization re-read /me; handwritten phone values are ignored", async () => {
  const f = fixture({ loggedOut: true });
  await f.p.onShow();
  assert.equal(f.calls.me, 0);
  await f.p.login();
  assert.equal(f.calls.login, 1);
  assert.equal(f.calls.me, 1);
  await f.p.authorizePhone({ detail: { phoneNumber: "not-an-authorized-code" } });
  assert.equal(f.calls.phone.length, 0);
  await f.p.authorizePhone({ detail: { code: "one-use-phone-code" } });
  assert.deepEqual(f.calls.phone, ["one-use-phone-code"]);
  assert.equal(f.calls.me, 2);
  // The fake phone POST above returned true, while /me still says false.
  assert.equal(f.p.data.user.phoneVerified, false);
  assert.equal(f.calls.scan.length, 0);
});

test("scan shows the configured origin and all six digits but never confirms automatically", async () => {
  const f = fixture();
  await f.p.onShow();
  assert.equal(f.calls.scan.length, 0);
  await f.p.scan();
  assert.equal(f.calls.me, 2);
  assert.equal(f.p.data.ready, true);
  assert.equal(f.p.data.origin, ORIGIN);
  assert.equal(f.p.data.confirmationCode, "012345");
  assert.equal(f.p.data.secondsRemaining, 60);
  assert.equal(f.calls.confirm.length, 0);
  assert.equal(JSON.stringify(f.p.data).includes(CHALLENGE), false);
});

test("permission denial clears any prior code and never exposes a confirmation action", async () => {
  const f = fixture();
  await f.p.onShow();
  await f.p.scan();
  f.auth.scan = async () => { const error = new Error("denied"); error.status = 403; throw error; };
  await f.p.scan();
  assert.equal(f.p.data.permissionDenied, true);
  assert.match(f.p.data.error, /没有.*权限/);
  assert.equal(f.p.data.ready, false);
  assert.equal(f.p.data.origin, "");
  assert.equal(f.p.data.confirmationCode, "");
  await f.p.confirmLogin();
  assert.equal(f.calls.confirm.length, 0);
});

test("invalid origins, codes and expiration fields cannot enable confirmation", async () => {
  for (const mutation of [
    { origin: "https://g.4mr.cn.evil.test" },
    { origin: "http://g.4mr.cn" },
    { confirmationCode: "12345" },
    { confirmationCode: 123456 },
    { expiresAt: "not-a-date" },
    { status: "unknown" },
  ]) {
    const f = fixture();
    f.auth.scan = async () => ({ ...f.response(), ...mutation });
    await f.p.onShow();
    await f.p.scan();
    assert.equal(f.p.data.ready, false);
    assert.equal(f.p.data.confirmationCode, "");
    await f.p.confirmLogin();
    assert.equal(f.calls.confirm.length, 0);
  }
});

test("only an explicit decision posts true or false and a terminal request cannot be reused", async () => {
  for (const approved of [true, false]) {
    const f = fixture();
    await f.p.onShow();
    await f.p.scan();
    assert.equal(f.calls.confirm.length, 0);
    await (approved ? f.p.confirmLogin() : f.p.cancelLogin());
    assert.equal(f.calls.confirm.length, 1);
    assert.equal(f.calls.confirm[0].approved, approved);
    assert.equal(f.p.data.status, approved ? "confirmed" : "cancelled");
    assert.equal(f.p.data.ready, false);
    await f.p.confirmLogin();
    await f.p.cancelLogin();
    assert.equal(f.calls.confirm.length, 1);
  }
});

test("SESSION_RECOVERED during scan never replays on catch, resume or identity refresh", async () => {
  const f = fixture();
  f.auth.scan = async id => { f.calls.scan.push(id); const error = new Error("recovered"); error.code = "SESSION_RECOVERED"; throw error; };
  await f.p.onShow();
  await f.p.scan();
  assert.equal(f.calls.scan.length, 1);
  assert.equal(f.p.data.identityReady, false);
  assert.match(f.p.data.error, /登录已恢复/);
  f.p.onHide();
  await f.p.onShow();
  await f.p.verifyIdentity();
  assert.equal(f.calls.scan.length, 1);
  assert.equal(f.calls.confirm.length, 0);
});

test("SESSION_RECOVERED during confirm never replays and requires a fresh explicit scan", async () => {
  const f = fixture();
  f.auth.confirm = async (id, approved) => { f.calls.confirm.push({ id, approved }); const error = new Error("recovered"); error.code = "SESSION_RECOVERED"; throw error; };
  await f.p.onShow();
  await f.p.scan();
  await f.p.confirmLogin();
  assert.equal(f.calls.confirm.length, 1);
  assert.equal(f.p.data.ready, false);
  await f.p.confirmLogin();
  assert.equal(f.calls.confirm.length, 1);
});

test("expiration disables both decisions even before the next timer tick", async () => {
  const f = fixture();
  await f.p.onShow();
  await f.p.scan();
  f.advance(60001);
  await f.p.confirmLogin();
  await f.p.cancelLogin();
  assert.equal(f.calls.confirm.length, 0);
  assert.equal(f.p.data.status, "expired");
  assert.equal(f.p.data.ready, false);
  assert.ok(f.calls.cleared.length > 0);
});

test("changing the current WeChat identity after scan cannot confirm another user's request", async () => {
  const f = fixture();
  await f.p.onShow();
  await f.p.scan();
  f.changeIdentity({ accessToken: "another-test-session", user: { id: "another-user", phoneVerified: true } });
  await f.p.confirmLogin();
  assert.equal(f.calls.confirm.length, 0);
  assert.equal(f.p.data.ready, false);
  assert.match(f.p.data.error, /身份已变化/);
});

test("an in-flight scan cannot re-enable confirmation after the page is hidden", async () => {
  const f = fixture();
  let resolve;
  f.auth.scan = id => { f.calls.scan.push(id); return new Promise(done => { resolve = done; }); };
  await f.p.onShow();
  const pending = f.p.scan();
  for (let i = 0; i < 5 && !resolve; i++) await Promise.resolve();
  assert.equal(f.calls.scan.length, 1);
  f.p.onHide();
  resolve(f.response());
  await pending;
  assert.equal(f.p.data.ready, false);
  assert.equal(f.p.data.confirmationCode, "");
  assert.equal(f.timers.length, 0);
  await f.p.onShow();
  assert.equal(f.calls.scan.length, 1);
});

test("a late confirm response cannot update a hidden or unloaded page", async () => {
  for (const unload of [false, true]) {
    const f = fixture();
    let resolve;
    f.auth.confirm = (id, approved) => { f.calls.confirm.push({ id, approved }); return new Promise(done => { resolve = done; }); };
    await f.p.onShow();
    await f.p.scan();
    const pending = f.p.confirmLogin();
    assert.equal(f.calls.confirm.length, 1);
    if (unload) f.p.onUnload(); else f.p.onHide();
    const stoppedData = JSON.stringify(f.p.data);
    resolve({ status: "confirmed", expiresAt: f.response().expiresAt });
    await pending;
    assert.equal(JSON.stringify(f.p.data), stoppedData);
    assert.notEqual(f.p.data.status, "confirmed");
    if (!unload) assert.equal(f.p.data.ready, false);
    if (unload) assert.equal(f.p._challengeId, "");
  }
});

test("a double tap sends only one decision", async () => {
  const f = fixture();
  let resolve;
  f.auth.confirm = (id, approved) => { f.calls.confirm.push({ id, approved }); return new Promise(done => { resolve = done; }); };
  await f.p.onShow();
  await f.p.scan();
  const pending = f.p.confirmLogin();
  await f.p.cancelLogin();
  assert.equal(f.calls.confirm.length, 1);
  resolve({ status: "confirmed", expiresAt: f.response().expiresAt });
  await pending;
});
