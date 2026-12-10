const test = require("node:test");
const assert = require("node:assert/strict");
const { load } = require("./helpers");

test("official announcements are anonymous GETs with an encoded optional page cursor", async () => {
  const calls = [];
  const api = load("utils/api.js", {
    "./request": { get: async (path, { auth }) => calls.push([path, auth]) },
    "./config": { GAME_ID: "leqi-manufacturing" },
  });
  const endpoint = "/games/leqi-manufacturing/announcements";
  const cursor = "next+/= &page";
  await api.announcements();
  await api.announcements(cursor);
  assert.deepEqual(calls, [[endpoint, "none"], [endpoint + "?cursor=" + encodeURIComponent(cursor), "none"]]);
});

test("朋友圈预览的 App 生命周期不读取身份或保存邀请码，进入完整小程序后才保留归因", () => {
  const remembered = [];
  let definition, reads = 0;
  load("app.js", {
    "./utils/session": { load() { reads++; return null; } },
    "./utils/invites": {
      isPreview: options => options.scene === 1154,
      remember: (code, loggedIn) => remembered.push([code, loggedIn]),
    },
  }, { App(value) { definition = value; } });
  const ref = "a".repeat(32);
  definition.onLaunch({ scene: 1154, query: { ref } });
  definition.onShow({ scene: 1154, query: { ref } });
  assert.equal(reads, 0);
  assert.equal(remembered.length, 0);
  definition.onShow({ scene: 1155, query: { ref } });
  assert.equal(reads, 1);
  assert.deepEqual(remembered, [[ref, false]]);
});

test("从朋友圈单页进入完整小程序后使用当前场景而非首次启动场景", () => {
  let currentScene = 1154;
  const invites = load("utils/invites.js", { "./config": { SESSION_KEY: "TEST" } }, {
    wx: {
      getEnterOptionsSync: () => ({ scene: currentScene }),
      getLaunchOptionsSync: () => ({ scene: 1154 }),
    },
  });
  assert.equal(invites.isPreview(), true);
  currentScene = 1155;
  assert.equal(invites.isPreview(), false);
  assert.equal(invites.isPreview({ scene: 1154 }), true);
});

test("分享接口保留公开预览的匿名模式，点赞提交空正文并使用独立社交榜单参数", async () => {
  const calls = [];
  const api = load("utils/api.js", {
    "./config": { GAME_ID: "leqi-manufacturing" },
    "./request": {
      get: async (path, options) => { calls.push({ path, options }); },
      post: async (path, body, options) => { calls.push({ path, body, options }); },
    },
  });
  const ref = "b".repeat(32);
  await api.shareCard(ref, { auth: "none" });
  assert.equal(calls[0].path, "/shares/" + ref);
  assert.equal(calls[0].options.auth, "none");
  assert.equal(calls[0].options.recoverSession, false);
  await api.likeShare(ref, { recoverSession: false });
  assert.equal(calls[1].path, "/shares/" + ref + "/likes");
  assert.equal(JSON.stringify(calls[1].body), "{}");
  assert.equal(calls[1].options.recoverSession, false);
  await api.leaderboard("week", "invites", { auth: "none" });
  const query = new URL("https://example.test" + calls[2].path).searchParams;
  assert.equal(query.get("metric"), "invites");
  assert.equal(query.get("period"), "week");
  assert.equal(query.has("includeSelf"), false);
  assert.equal(calls[2].options.auth, "none");
  await api.leaderboard("week", "invites", { includeSelf: true, auth: "optional", recoverSession: false });
  const signedInQuery = new URL("https://example.test" + calls[3].path).searchParams;
  assert.equal(signedInQuery.get("includeSelf"), "true");
  assert.equal(calls[3].options.auth, "optional");
  assert.equal(calls[3].options.recoverSession, false);
  assert.equal(signedInQuery.has("includeContacts"), false);
  await api.leaderboard("all", "score", { includeSelf: true, includeContacts: true, auth: "optional" });
  const contactQuery = new URL("https://example.test" + calls[4].path).searchParams;
  assert.equal(contactQuery.get("includeSelf"), "true");
  assert.equal(contactQuery.get("includeContacts"), "true");
  assert.equal(Object.hasOwn(calls[4].options, "includeContacts"), false);
  await api.leaderboard("all", "score", { includeSelf: true, includeContacts: true, auth: "none" });
  const anonymousQuery = new URL("https://example.test" + calls[5].path).searchParams;
  assert.equal(anonymousQuery.has("includeContacts"), false);
});
