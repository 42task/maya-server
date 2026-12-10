const test = require("node:test");
const assert = require("node:assert/strict");
const { load } = require("./helpers");

test("measurement is opt-in, isolated by owner and preview, sends only a daily event without login recovery", async () => {
  let owner = "one", preview = false, now = Date.parse("2026-12-10T15:59:59Z"), fail = false;
  const calls = [], storage = new Map();
  const events = load("utils/play-events.js", {
    "./session": { load: () => ({ user: { id: owner } }) },
    "./invites": { isPreview: () => preview },
    "./config": { GAME_ID: "leqi-manufacturing" },
    "./request": { post: async (...args) => { calls.push(JSON.parse(JSON.stringify(args))); if (fail) throw Error("offline"); } },
  }, { Date: { now: () => now }, wx: { getStorageSync: k => storage.get(k), setStorageSync: (k,v) => storage.set(k,v) } });
  const view = () => events.record("one", "home_view");
  await view();
  assert.equal(calls.length, 0);
  assert.ok(events.choose(owner, true));
  await Promise.all([view(), view(), events.record(owner, "nickname")]);
  assert.deepEqual(calls, [["/games/leqi-manufacturing/play-events", { event: "home_view" }, { auth: "optional", recoverSession: false }]]);
  now += 1000;
  preview = true;
  await view();
  preview = false;
  owner = "two";
  await view();
  assert.equal(events.enabled(owner), false);
  assert.equal(calls.length, 1);
  owner = "one";
  fail = true;
  await view();
  fail = false;
  await view();
  assert.equal(calls.length, 3);
  events.choose(owner, false);
  await events.record(owner, "album_open");
  assert.equal(calls.length, 3);
});
