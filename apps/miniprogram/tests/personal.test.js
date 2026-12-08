const test = require("node:test");
const assert = require("node:assert/strict");
const { load } = require("./helpers");

const identity = (id = "player", role) => ({ user: { id, role, phoneVerified: true } });
const run = (score = 1280) => ({
  runId: "completed-run", rank: 1, score, attempted: 12, cleared: 10,
  maxCombo: 5, perfects: 1, durationMs: 61000, finishedAt: "2026-12-07T16:30:00.000Z",
});
const response = (period = "all", score) => ({ period, items: [run(score)] });
const deferred = () => {
  let resolve, reject;
  const promise = new Promise((ok, no) => { resolve = ok; reject = no; });
  return { promise, resolve, reject };
};

function fixture(options = {}) {
  let current = options.identity === null ? null : options.identity || identity();
  let definition, closed = false;
  const calls = { paths: [], logins: [], updates: 0, pullStops: 0 };
  load("pages/personal/index.js", {
    "../../utils/config": { GAME_ID: "leqi-manufacturing" },
    "../../utils/request": { get(path) {
      calls.paths.push(path);
      return options.get ? options.get(path) : Promise.resolve(response(new URL(path, "https://example.test").searchParams.get("period")));
    } },
    "../../utils/session": {
      load: () => current,
      async login(force) { calls.logins.push(force); current = options.login ? await options.login(force) : current || identity(); return current; },
    },
  }, {
    Page(value) { definition = value; },
    wx: { stopPullDownRefresh() { calls.pullStops++; } },
  });
  const p = Object.assign({}, definition, {
    data: JSON.parse(JSON.stringify(definition.data)),
    setData(values) { assert.equal(closed, false, "an unloaded page must not be updated"); calls.updates++; Object.assign(this.data, values); },
  });
  p.onLoad(options.query);
  return { p, calls, setIdentity(value) { current = value; }, unload() { p.onUnload(); closed = true; } };
}

test("a signed-in player sees only the private all/week requests with limit 20 and rendered run details", async () => {
  const { p, calls } = fixture();
  await p.onShow();
  assert.equal(calls.paths[0], "/games/leqi-manufacturing/runs?period=all&limit=20");
  assert.equal(calls.logins.length, 0); assert.equal(p.data.status, "loaded");
  assert.equal(p.data.items[0].score, 1280); assert.equal(p.data.items[0].finishedLabel, "2026-12-08 00:30");
  assert.equal(p.data.items[0].durationLabel, "1分01秒");
  await p.onSelectPeriod({ currentTarget: { dataset: { period: "week" } } });
  assert.equal(calls.paths[1], "/games/leqi-manufacturing/runs?period=week&limit=20");
  assert.equal(p.data.period, "week"); assert.equal(p.data.status, "loaded");
});

test("a visitor reads no private data until explicitly choosing WeChat login", async () => {
  const { p, calls } = fixture({ identity: null, query: { period: "week" } });
  await p.onShow(); await p.onRefresh();
  assert.equal(p.data.status, "loggedOut"); assert.equal(p.data.items.length, 0);
  assert.equal(calls.paths.length, 0); assert.equal(calls.logins.length, 0);
  await p.onLogin();
  assert.deepEqual(calls.logins, [false]);
  assert.deepEqual(calls.paths, ["/games/leqi-manufacturing/runs?period=week&limit=20"]);
  assert.equal(p.data.status, "loaded");
});

test("network, unavailable API and 401 failures clear old runs and never masquerade as an empty success", async () => {
  for (const status of [undefined, 404, 401]) {
    let reads = 0;
    const { p } = fixture({ get: async () => {
      if (++reads === 1) return response();
      throw Object.assign(new Error("request failed"), status ? { status } : {});
    } });
    await p.onShow(); assert.equal(p.data.items.length, 1);
    await p.onRefresh();
    assert.equal(p.data.items.length, 0);
    assert.equal(p.data.status, status === 401 ? "loggedOut" : "error");
    assert.ok(p.data.error.length > 0);
  }
});

test("an expired session offers an explicit login and requests private history again only after that click", async () => {
  let reads = 0;
  const { p, calls } = fixture({ get: async () => {
    if (++reads === 1) throw Object.assign(new Error("expired"), { status: 401 });
    return response();
  } });
  await p.onShow();
  assert.equal(p.data.status, "loggedOut"); assert.equal(calls.logins.length, 0);
  await p.onLogin();
  assert.deepEqual(calls.logins, [true]); assert.equal(calls.paths.length, 2);
  assert.equal(p.data.status, "loaded"); assert.equal(p.data.items[0].score, 1280);
});

test("switching all to week ignores an older success and an older failure", async () => {
  for (const oldFails of [false, true]) {
    const requests = [];
    const { p } = fixture({ get() { const pending = deferred(); requests.push(pending); return pending.promise; } });
    const old = p.onShow();
    const latest = p.onSelectPeriod({ currentTarget: { dataset: { period: "week" } } });
    assert.equal(p.data.items.length, 0); assert.equal(p.data.status, "loading");
    requests[1].resolve(response("week", 2560)); await latest;
    if (oldFails) requests[0].reject(Object.assign(new Error("obsolete failure"), { status: 401 }));
    else requests[0].resolve(response("all", 100));
    await old;
    assert.equal(p.data.period, "week"); assert.equal(p.data.status, "loaded");
    assert.equal(p.data.items[0].score, 2560); assert.equal(p.data.error, "");
  }
});

test("hiding or unloading the page discards a pending private response", async () => {
  for (const unload of [false, true]) {
    const pending = deferred();
    const f = fixture({ get: () => pending.promise });
    const loading = f.p.onShow();
    if (unload) f.unload(); else f.p.onHide();
    const updates = f.calls.updates;
    pending.resolve(response()); await loading;
    assert.equal(f.calls.updates, updates); assert.equal(f.p.data.items.length, 0);
  }
});

test("resuming a hidden page cannot display the earlier session's pending result", async () => {
  const requests = [];
  const { p, setIdentity } = fixture({ get() { const pending = deferred(); requests.push(pending); return pending.promise; } });
  const old = p.onShow(); p.onHide(); setIdentity(identity("new-player"));
  const latest = p.onShow();
  requests[1].resolve(response("all", 2500)); await latest;
  requests[0].resolve(response("all", 100)); await old;
  assert.equal(p.data.status, "loaded"); assert.equal(p.data.items[0].score, 2500);
});

test("an identity change during a private read discards that user's result and reads the current account", async () => {
  const pending = deferred(); let reads = 0;
  const { p, calls, setIdentity } = fixture({ get: () => ++reads === 1 ? pending.promise : Promise.resolve(response("all", 2500)) });
  const loading = p.onShow(); setIdentity(identity("new-player"));
  pending.resolve(response("all", 100)); await loading;
  assert.equal(calls.paths.length, 2); assert.equal(p.data.status, "loaded");
  assert.equal(p.data.items[0].score, 2500);
});

test("administrator and root personal results do not depend on participation in a public leaderboard", async () => {
  for (const role of ["admin", "root"]) {
    const { p, calls } = fixture({ identity: identity("private-owner", role) });
    await p.onShow();
    assert.equal(calls.paths.length, 1);
    assert.equal(calls.paths[0], "/games/leqi-manufacturing/runs?period=all&limit=20");
    assert.equal(p.data.status, "loaded"); assert.equal(p.data.items[0].score, 1280);
    assert.equal(calls.logins.length, 0);
  }
});

test("invalid private history payloads are errors rather than invented records", async () => {
  for (const value of [response("week"), { period: "all", items: [{ ...run(), rank: null }] }]) {
    const { p } = fixture({ get: async () => value });
    await p.onShow();
    assert.equal(p.data.status, "error"); assert.equal(p.data.items.length, 0);
    assert.ok(p.data.error.length > 0);
  }
});
