const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { inflateSync } = require("node:zlib");
const { runInNewContext } = require("node:vm");
const { load, page } = require("./helpers");

// The top-left pixel is the transparent margin. Every PNG row filter uses
// zero predictors at the first pixel, so no full image decoder is needed.
function cornerAlpha(png) {
  const data = [];
  let paletteAlpha;
  for (let offset = 8; offset < png.length;) {
    const size = png.readUInt32BE(offset);
    const type = png.toString("ascii", offset + 4, offset + 8);
    const bytes = png.subarray(offset + 8, offset + 8 + size);
    if (type === "IDAT") data.push(bytes);
    if (type === "tRNS") paletteAlpha = bytes;
    offset += size + 12;
  }
  const pixels = inflateSync(Buffer.concat(data));
  const depth = png[24], color = png[25];
  if (color === 6) return depth === 16 ? pixels.readUInt16BE(7) : pixels[4];
  if (color === 3) return paletteAlpha?.[pixels[1] >>> (8 - depth)] ?? 255;
  throw new Error("Expected an RGBA or indexed share image");
}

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
  assert.equal(friend.imageUrl, "/assets/workshop/maya-programmer.png");
  assert.equal(timeline.imageUrl, friend.imageUrl);
  assert.doesNotMatch(JSON.stringify({ friend, timeline }), /phone|token|ticket|private-binding/);
  const image = fs.readFileSync(path.resolve(__dirname, "..", friend.imageUrl.slice(1)));
  assert.equal(image.readUInt32BE(0), 0x89504e47);
  assert.equal(image.readUInt32BE(16) / image.readUInt32BE(20), 4 / 3);
  assert.equal(cornerAlpha(image), 0, "the share illustration must retain its transparent margin");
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

test("home only exposes sharing for the current confirmed bound account", () => {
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
  const card = template.match(/<view wx:if="{{([^}]+)}}" class="intro">/);
  const footer = template.match(/<view class="share-footer">([\s\S]*?)<\/view>/);
  assert.equal(footer[1].match(/<button\b/g)?.length, 1);
  assert.ok(footer.index > card.index && footer.index < template.indexOf('preview-note'));
  assert.match(footer[1], /class="home-share" open-type="share"/);
  assert.match(footer[1], /src="\/assets\/share-up\.png"/);
  assert.equal([...template.matchAll(/open-type="share"/g)].length, 1);
  const footerVisible = () => Boolean(runInNewContext(card[1], p.data));
  const assertRestricted = () => {
    assert.equal(footerVisible(), false);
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
  assert.equal(footerVisible(), true);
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

test("the button below my desk always shares my card, including after a referral", () => {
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
  assert.equal(p.onShareAppMessage().path, "/pages/share/index?ref=" + "a".repeat(32) + "&metric=likes&period=week");
  assert.equal(p.onShareTimeline().query, "ref=" + "a".repeat(32) + "&metric=likes&period=week");
});

test("only home and player cards expose a single native share button", () => {
  const { pages } = require("../app.json");
  const sharingPages = [];
  for (const route of pages) {
    const file = path.resolve(__dirname, "..", route);
    const template = fs.readFileSync(file + ".wxml", "utf8");
    const shares = template.match(/<button\b[^>]*open-type="share"[^>]*>[\s\S]*?<\/button>/g) || [];
    if (!shares.length) continue;
    sharingPages.push(route);
    assert.equal(shares.length, 1, route);
    assert.match(shares[0], /分享给好友/);
    assert.match(shares[0], route === "pages/index/index" ? /晒工位/ : /转发好友卡片/);
    assert.doesNotMatch(template, /分享到朋友圈/);
  }
  assert.deepEqual(sharingPages.sort(), ["pages/index/index", "pages/share/index"]);
});
