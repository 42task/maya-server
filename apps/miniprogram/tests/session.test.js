const test = require("node:test");
const assert = require("node:assert/strict");
const { load } = require("./helpers");

function fixture(appId = "wxnewappid") {
  const storage = new Map();
  const calls = [];
  const config = { APP_ID: appId, SESSION_KEY: "NEW_APP_SESSION" };
  const wx = {
    getAccountInfoSync: () => ({ miniProgram: { appId } }),
    getStorageSync: key => storage.get(key),
    setStorageSync: (key, value) => storage.set(key, value),
    removeStorageSync: key => storage.delete(key),
    login(options) { calls.push("wx.login"); options.success({ code: "wechat-one-use-code" }); },
  };
  const transport = { async send(path, options) {
    calls.push({ path, data: options.data });
    return { accessToken: "mini-session", user: { id: "42", nickname: "玩家", phoneVerified: false } };
  } };
  const invites = load("utils/invites.js", { "./config": config }, { wx });
  const session = load("utils/session.js", { "./config": config, "./transport": transport, "./invites": invites }, { wx });
  return { session, calls, storage, config, invites, transport };
}

test("concurrent requests share one real WeChat code exchange", async () => {
  const f = fixture();
  const [a, b] = await Promise.all([f.session.login(false), f.session.login(false)]);
  assert.equal(a.accessToken, b.accessToken);
  assert.equal(f.calls.filter(x => x === "wx.login").length, 1);
  assert.equal(f.calls[1].path, "/auth/wechat");
  assert.equal(f.calls[1].data.code, "wechat-one-use-code");
});

test("the placeholder AppID cannot be used for mock or real login", async () => {
  const f = fixture("touristappid");
  await assert.rejects(f.session.login(false), /AppID/);
  assert.equal(f.calls.length, 0);
});

test("a cached login from another AppID is rejected", () => {
  const f = fixture();
  f.storage.set(f.config.SESSION_KEY, { appId: "wxoldappid", accessToken: "old", user: { id: "42", phoneVerified: true } });
  assert.equal(f.session.load(), null);
});

test("the first valid invitation persists until successful WeChat login", async () => {
  const f = fixture();
  const first = "a".repeat(32);
  f.invites.remember(first, false);
  f.invites.remember("b".repeat(32), false);
  assert.equal(f.invites.pending(), first);
  await f.session.login(false);
  assert.equal(f.calls[1].data.inviteCode, first);
  assert.equal(f.invites.pending(), "");
});

test("a failed code exchange preserves attribution for the next real login", async () => {
  const f = fixture();
  f.invites.remember("a".repeat(32), false);
  f.transport.send = async () => { throw new Error("network unavailable"); };
  await assert.rejects(f.session.login(false), /unavailable/);
  assert.equal(f.invites.pending(), "a".repeat(32));
});

test("opening an invitation never replaces an existing identity or reattributes a refresh", async () => {
  const f = fixture();
  await f.session.login(false);
  f.invites.remember("a".repeat(32), !!f.session.load());
  assert.equal(f.invites.pending(), "");
  const before = f.calls.length;
  await f.session.login(false);
  assert.equal(f.calls.length, before);
  await f.session.login(true);
  assert.equal(f.calls[f.calls.length - 1].data.inviteCode, undefined);
});
