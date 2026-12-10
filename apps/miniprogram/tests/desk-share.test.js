const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { load, page } = require("./helpers");
const { parseDesk, encodeDesk, sceneFor, deskImages } = require("../utils/desk-share");
const scene = { room: "orbit", lamp: 1, screen: 2, plant: 0, outfit: "builder" };
const code = "a".repeat(32);
const invites = load("utils/invites.js", { "./config": {} });

test("postcards contain only bundled visible sprites, never private progress or arbitrary asset paths", () => {
  const source = { room: "orbit", builds: "SSL", outfitId: "builder", points: 900, token: "private" };
  assert.deepEqual(sceneFor(source), scene);
  assert.equal(sceneFor({ ...source, builds: "" }), null);
  assert.equal(encodeDesk(scene), "1.orbit.120.builder");
  assert.deepEqual(parseDesk(encodeDesk(scene)), scene);
  assert.equal(deskImages(scene).plant, undefined);
  for (const room of ["day","night","dawn","orbit","reef"]) {
    for (const asset of Object.values(deskImages({ ...scene, room })))
      assert.ok(fs.existsSync(path.join(__dirname, "..", asset)));
  }
  for (const input of ["1.orbit.410","1.day.001.external","1.night.111&ref=evil","1.reef.110/../../x",
    "1.day.020.", "2.day.111", "1.unknown.000", ["1.day.111"], null, {}])
    assert.equal(parseDesk(input), null);
  assert.equal(encodeDesk({ ...scene, plant: "2" }), "");
});

test("both native shares carry the same postcard, even before export, and anonymous links stay plain", () => {
  const friend = invites.appMessage(code, "week", "likes", scene, "wxfile://friend.png");
  const timeline = invites.timeline(code, "week", "likes", scene, "wxfile://timeline.png");
  assert.equal(friend.path, "/pages/share/index?" + timeline.query);
  assert.match(friend.title, /赞/);
  assert.equal(friend.imageUrl, "wxfile://friend.png");
  assert.equal(timeline.imageUrl, "wxfile://timeline.png");
  assert.match(timeline.query, /desk=1.orbit.120.builder$/);
  assert.equal(invites.appMessage(code, "week", "likes", scene).path, friend.path);
  const plain = invites.appMessage("", "week", "likes", scene, "wxfile://private.png");
  assert.doesNotMatch(plain.path, /desk=/);
  assert.match(plain.imageUrl, /maya-programmer/);
});

function home(options = {}) {
  const navigations = [];
  const user = { id: "one" };
  const p = page({
    "../../utils/api": {}, "../../utils/session": { load: () => ({ user }) },
    "../../utils/binding-image": {}, "../../utils/invites": { ...invites, remember() {} },
  }, { wx: { navigateTo: value => navigations.push(value.url) } });
  p.onLoad(options);
  p._active = true;
  p.setData({ user, glassesBound: true, bindingStatusKnown: true, inviteCode: code });
  return { p, navigations };
}
test("upgrading immediately invalidates stale covers and a forwarded postcard cannot pick up my room", () => {
  const { p } = home();
  const update = scene => p.showOutfit({ detail: { owner: "one", scene } });
  update(scene);
  p.coverReady({ detail: { scene, friend: "f", timeline: "t" } });
  assert.equal(p.onShareAppMessage().imageUrl, "f");
  assert.equal(p.onShareTimeline().imageUrl, "t");
  update({ ...scene, lamp: 2 });
  p.coverReady({ detail: { scene, friend: "late" } });
  assert.match(p.onShareAppMessage().path, /orbit.220/);
  assert.match(p.onShareAppMessage().imageUrl, /maya-programmer/);
  const ref = "b".repeat(32);
  const forwarded = home({ ref, desk: "1.reef.303.author" });
  forwarded.p.showOutfit({ detail: { owner: "one", scene } });
  forwarded.p.openReceivedShare();
  assert.ok(forwarded.navigations[0].includes(ref));
  assert.match(forwarded.navigations[0], /desk=1.reef.303.author/);
  assert.doesNotMatch(forwarded.navigations[0], /orbit/);
  assert.match(forwarded.p.onShareAppMessage().path, /desk=1.orbit.120.builder/);
  assert.ok(forwarded.p.onShareTimeline().query.includes(code));
  forwarded.p.closeReceivedShare();
  for (const link of [forwarded.p.onShareAppMessage().path, forwarded.p.onShareTimeline().query]) {
    assert.ok(link.includes(code));
    assert.match(link, /desk=1.orbit.120.builder/);
    assert.ok(!link.includes(ref));
  }
});

function renderer() {
  const frames = [], exports = [], ready = [];
  let definition;
  const canvas = {
    createImage() { return { set src(value) { this.path = value; this.onload(); } }; },
    getContext() { return {}; },
  };
  load("components/desk-cover/index.js", {
    "../../utils/desk-cover": { drawCover(_ctx, scene, images, square) {
      frames.push([scene.room, images.screen?.path, square]);
    } },
  }, { Component: value => { definition = value; }, wx: { canvasToTempFilePath(options) { exports.push(options); } } });
  const component = { ...definition.methods, data: { scene }, triggerEvent(name, detail) { ready.push([name, detail]); },
    createSelectorQuery() { return { select() { return this; }, node(fn) { fn({ node: canvas }); return this; }, exec() {} }; } };
  definition.lifetimes.ready.call(component);
  return { component, frames, exports, ready, detach: () => definition.lifetimes.detached.call(component) };
}
const tick = () => new Promise(resolve => setImmediate(resolve));
test("Canvas produces the friend image first, then the square, without exporting the phone screen", async () => {
  const r = renderer();
  await tick();
  assert.equal(r.exports[0].destWidth, 500);
  assert.equal(r.exports[0].destHeight, 400);
  r.exports[0].success({ tempFilePath: "friend" });
  await tick();
  assert.equal(r.ready[0][1].friend, "friend");
  assert.equal(r.exports[1].destHeight, 500);
  r.exports[1].success({ tempFilePath: "timeline" });
  await r.component.queue;
  assert.equal(r.ready[1][1].timeline, "timeline");
  assert.deepEqual(r.frames, [["orbit", "/assets/workshop/screen-2.png", false], ["orbit", "/assets/workshop/screen-2.png", true]]);
});
test("a late export cannot replace a newer room, leak after detach or block retry after failure", async () => {
  const r = renderer();
  await tick();
  r.component.data.scene = { ...scene, room: "reef" };
  r.component.prepare();
  r.exports[0].success({ tempFilePath: "stale" });
  await tick();
  r.exports[1].fail();
  await r.component.queue;
  r.component.prepare();
  await tick();
  r.detach();
  r.exports[2].success({ tempFilePath: "hidden" });
  await r.component.queue;
  assert.equal(r.ready.length, 0);
});

test("an upgraded desk waits for its own referral instead of silently sharing a generic leaderboard", () => {
  const { p } = home();
  p.setData({ inviteCode: "" });
  p.showOutfit({ detail: { owner: "one", scene } });
  assert.equal(p.onShareAppMessage(), undefined);
  assert.equal(p.onShareTimeline(), undefined);
  p.setData({ inviteCode: code });
  assert.match(p.onShareAppMessage().path, /desk=1.orbit/);
});
