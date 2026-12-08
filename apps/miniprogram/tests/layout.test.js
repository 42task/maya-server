const test = require("node:test");
const assert = require("node:assert/strict");
const { page } = require("./helpers");

function fixture() {
  const removed = [];
  const p = page({
    "../../utils/api": {},
    "../../utils/session": { load: () => null },
    "../../utils/binding-image": { remove: file => removed.push(file) },
  });
  return { p, removed };
}

test("binding starts folded and closing its panel invalidates a pending QR and removes the file", () => {
  const { p, removed } = fixture();
  assert.equal(p.data.bindingPanelOpen, false);
  p.toggleBindingPanel();
  assert.equal(p.data.bindingPanelOpen, true);
  p._image = { path: "/temporary/qr.png", expiresAt: Date.now() + 60000 };
  p.data.qrPath = "/temporary/qr.png";
  const revision = p._revision;
  p.toggleBindingPanel();
  assert.equal(p.data.bindingPanelOpen, false);
  assert.equal(p.data.qrPath, "");
  assert.equal(p._revision, revision + 1);
  assert.deepEqual(removed, ["/temporary/qr.png"]);
});

test("the preview keeps three real ranks while the full leaderboard remains accessible", () => {
  const { p } = fixture();
  p.data.items = Array.from({ length: 10 }, (_, index) => ({ userId: String(index), rank: index + 1, score: 1000 - index }));
  p.data.rankItems = p.data.items.slice(0, 3);
  p.toggleBoardExpanded();
  assert.equal(p.data.rankItems.length, 10);
  p.toggleBoardExpanded();
  assert.equal(p.data.rankItems.length, 3);
  assert.equal(p.data.items.length, 10);
});

test("sharing join entry opens the binding panel and share-card navigation keeps the received owner", () => {
  const navigated = [];
  const p = page({
    "../../utils/api": {}, "../../utils/session": { load: () => null },
    "../../utils/binding-image": { remove() {} },
  }, { wx: { showShareMenu() {}, navigateTo: value => navigated.push(value.url) } });
  const ref = "a".repeat(32);
  p.onLoad({ ref, join: "1", period: "week", metric: "invites" });
  assert.equal(p.data.bindingPanelOpen, true); assert.equal(p.data.boardMetric, "invites");
  p.openReceivedShare(); p.openMyShareCard();
  assert.equal(navigated[0], "/pages/share/index?ref=" + ref + "&period=week&metric=invites");
  assert.equal(navigated[1], "/pages/share/index?period=week&metric=invites");
});

test("home Moments preview uses only public card and board reads and never inspects a login session", async () => {
  const calls = [];
  const fail = () => { throw new Error("preview cannot use identity or mutation"); };
  const ref = "b".repeat(32);
  const p = page({
    "../../utils/api": {
      leaderboard: async (period, metric, options) => { calls.push(["board", period, metric, options.auth]); return { metric, period, items: [], me: null }; },
      shareCard: async (code, options) => { calls.push(["card", code, options.auth]); return { shareCode: code, userId: "owner", nickname: "朋友", likeCount: 8, invitedCount: 2 }; },
      me: fail, invites: fail,
    },
    "../../utils/session": { load: fail, login: fail },
    "../../utils/invites": { isPreview: () => true, remember: fail },
    "../../utils/binding-image": { remove: fail },
  }, { wx: { showShareMenu: fail, navigateTo: fail } });
  p.onLoad({ ref, join: "1", period: "week", metric: "likes" }); p._active = true;
  await p.refresh(); await p.login(); await p.loadInvites(); p.toggleBindingPanel(); p.openMyShareCard(); p.openReceivedShare();
  assert.equal(p.data.singlePage, true); assert.equal(p.data.user, null); assert.equal(p.data.bindingPanelOpen, false);
  assert.deepEqual(calls, [["board", "week", "likes", "none"], ["card", ref, "none"]]);
  assert.equal(p.data.receivedCard.likeCount, 8);
});

test("a late received share response cannot update a hidden homepage", async () => {
  let resolve;
  const p = page({
    "../../utils/api": { shareCard: () => new Promise(value => { resolve = value; }) },
    "../../utils/session": { load: () => null }, "../../utils/binding-image": { remove() {} },
  });
  const ref = "c".repeat(32); p.onLoad({ ref }); p._active = true;
  const pending = p.loadReceivedShare(); p.onHide();
  resolve({ shareCode: ref, userId: "owner", likeCount: 3, invitedCount: 1 }); await pending;
  assert.equal(p.data.receivedCard, null);
});

test("returning from Moments preview on the same homepage enables normal actions and remembers the original ref", async () => {
  let preview = true, reads = 0;
  const remembered = [], shown = [], calls = [];
  const identity = null;
  const ref = "d".repeat(32);
  const p = page({
    "../../utils/api": {
      leaderboard: async (period, metric, options) => { calls.push(options && options.auth || "optional"); return { period, metric, items: [], me: null }; },
      shareCard: async code => ({ shareCode: code, userId: "owner", likeCount: 5, invitedCount: 2 }),
      me: async () => { throw new Error("a visitor must not request an identity"); },
      invites: async () => ({ inviteCode: "e".repeat(32), invitedCount: 0 }),
    },
    "../../utils/session": {
      load: () => { if (preview) throw new Error("preview cannot read a session"); reads++; return identity; },
      updateUser() {},
    },
    "../../utils/invites": { isPreview: () => preview, remember: (...values) => remembered.push(values), valid: value => /^[a-f0-9]{32}$/.test(value) },
    "../../utils/binding-image": { remove() {} },
  }, { wx: { showShareMenu: options => shown.push(options) } });
  p.onLoad({ ref, metric: "likes" });
  await p.onShow();
  assert.equal(p.data.singlePage, true); assert.equal(p.data.user, null);
  assert.equal(reads, 0); assert.equal(remembered.length, 0); assert.equal(shown.length, 0);
  preview = false;
  await p.onShow();
  assert.equal(p.data.singlePage, false); assert.equal(p.data.user, null);
  assert.ok(reads > 0);
  assert.deepEqual(remembered, [[ref, false]]);
  assert.deepEqual(calls, ["none", "optional"]);
  assert.equal(shown.length, 1);
  p.toggleBindingPanel(); assert.equal(p.data.bindingPanelOpen, true);
});
