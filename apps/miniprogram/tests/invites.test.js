const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { load, page } = require("./helpers");

function moduleFixture() {
  const storage = new Map();
  const wx = {
    getStorageSync: key => storage.get(key),
    setStorageSync: (key, value) => storage.set(key, value),
    removeStorageSync: key => storage.delete(key),
  };
  return load("utils/invites.js", { "./config": { APP_ID: "wxnewappid", SESSION_KEY: "NEW_APP_SESSION" } }, { wx });
}

test("eligible sharing uses an allowlisted public query and a static image", () => {
  const invites = moduleFixture();
  const user = { id: "u1", phoneMasked: "138****1234", accessToken: "private-token" };
  const p = page({
    "../../utils/api": {}, "../../utils/session": { load: () => ({ user }) },
    "../../utils/binding-image": { remove() {} }, "../../utils/invites": invites,
  });
  p.syncIdentity();
  p.setBindingStatus(true, "device");
  p.data.inviteCode = "a".repeat(32);
  p.data.qrPath = "/temporary/private-binding.png";
  const friend = p.onShareAppMessage();
  const timeline = p.onShareTimeline();
  assert.equal(friend.path, "/pages/share/index?ref=" + "a".repeat(32) + "&period=week");
  assert.equal(timeline.query, "ref=" + "a".repeat(32) + "&period=week");
  assert.equal(friend.imageUrl, "/assets/maya-programmer.png");
  assert.equal(timeline.imageUrl, friend.imageUrl);
  assert.doesNotMatch(JSON.stringify({ friend, timeline }), /phone|token|ticket|private-binding/);
  const image = fs.readFileSync(path.resolve(__dirname, "..", friend.imageUrl.slice(1)));
  assert.equal(image.readUInt32BE(0), 0x89504e47);
  assert.equal(image.readUInt32BE(16) / image.readUInt32BE(20), 4 / 3);
  assert.equal(image[25], 6);
  assert.match(friend.title, /码鸭制造/);
  assert.doesNotMatch(JSON.stringify({ friend, timeline }), /乐奇|LEQI/);
});

test("fallback share payloads omit invalid query values", () => {
  const invites = moduleFixture();
  assert.equal(invites.appMessage("", "all").path, "/pages/leaderboard/index?period=all");
  const info = invites.timeline("bad&ticket=private", "week&accessToken=private");
  assert.equal(info.query, "period=all");
});

test("invalid referrals are ignored and a logged-in recipient is never reattributed", () => {
  const invites = moduleFixture();
  invites.remember("a".repeat(32) + "&ticket=private", false);
  assert.equal(invites.pending(), "");
  invites.remember("b".repeat(32), true);
  assert.equal(invites.pending(), "");
});

test("sharing entry initializes its period and referral without logging an existing user out", () => {
  const remembered = [], shown = [];
  const p = page({
    "../../utils/api": {},
    "../../utils/session": { load: () => ({ user: { id: "existing-user" } }) },
    "../../utils/binding-image": { remove() {} },
    "../../utils/invites": { remember: (...values) => remembered.push(values) },
  }, { wx: { showShareMenu: options => shown.push(options) } });
  p.onLoad({ ref: "a".repeat(32), period: "week" });
  assert.deepEqual(remembered[remembered.length - 1], ["a".repeat(32), true]);
  assert.equal(shown.length, 0);
});

test("home omits inline share buttons and limits the native menu to a confirmed bound account", () => {
  const actions = [];
  const invites = moduleFixture();
  const user = { id: "u1", phoneVerified: true };
  let identity = null;
  const p = page({
    "../../utils/api": {}, "../../utils/session": { load: () => identity },
    "../../utils/binding-image": { remove() {} }, "../../utils/invites": invites,
  }, { wx: {
    hideShareMenu: options => actions.push(["hide", options.menus.join(",")]),
    showShareMenu: options => actions.push(["show", options.menus.join(",")]),
  } });
  const template = fs.readFileSync(path.resolve(__dirname, "../pages/index/index.wxml"), "utf8");
  assert.doesNotMatch(template, /open-type="share"|我的分享卡片|分享到朋友圈/);
  assert.match(template, /class="invite-summary"/);
  const assertRestricted = () => {
    assert.equal(p.onShareAppMessage(), undefined);
    assert.equal(p.onShareTimeline(), undefined);
    assert.deepEqual(actions.at(-1), ["hide", "shareAppMessage,shareTimeline"]);
  };
  assertRestricted();
  identity = { user };
  p.syncIdentity();
  assertRestricted();
  p.setBindingStatus(false, null);
  assertRestricted();
  p.setBindingStatus(true, "device");
  assert.deepEqual(actions.at(-1), ["show", "shareAppMessage,shareTimeline"]);
  assert.ok(p.onShareAppMessage().path);
  p.setBindingStatus(false, null);
  assertRestricted();
});

test("an obsolete invite response after logout cannot restore another session's share code", async () => {
  const invites = moduleFixture();
  let resolve;
  let identity = { user: { id: "first-user" } };
  const p = page({
    "../../utils/api": { invites: () => new Promise(value => { resolve = value; }) },
    "../../utils/session": { load: () => identity },
    "../../utils/binding-image": { remove() {} }, "../../utils/invites": invites,
  });
  const pending = p.loadInvites();
  identity = null;
  p._inviteRevision++;
  p.data.inviteLoading = false;
  resolve({ inviteCode: "a".repeat(32), invitedCount: 9 });
  await pending;
  assert.equal(p.data.inviteCode, "");
  assert.equal(p.data.invitedCount, 0);
  assert.equal(p.data.inviteLoading, false);
});

test("forwarding a received player's legacy likes link preserves the owner and drops the old rank metric", () => {
  const invites = moduleFixture();
  const p = page({
    "../../utils/api": {}, "../../utils/session": { load: () => ({ user: { id: "u1" } }) },
    "../../utils/binding-image": { remove() {} }, "../../utils/invites": invites,
  });
  p.onLoad({ ref: "b".repeat(32), metric: "likes", period: "week" });
  p._active = true;
  p.syncIdentity();
  p.setBindingStatus(true, "device");
  p.data.inviteCode = "a".repeat(32);
  assert.equal(p.onShareAppMessage().path, "/pages/share/index?ref=" + "b".repeat(32) + "&period=week");
  assert.equal(p.onShareTimeline().query, "ref=" + "b".repeat(32) + "&period=week");
});
