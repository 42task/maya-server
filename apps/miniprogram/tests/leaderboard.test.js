const test = require("node:test");
const assert = require("node:assert/strict");
const { load, page } = require("./helpers");

function fixture() {
  const pending = [];
  const p = page({
    "../../utils/api": {
      leaderboard(period, metric, options) {
        return new Promise((resolve, reject) => pending.push({ period, metric, options, resolve, reject }));
      },
    },
    "../../utils/session": { load: () => null },
    "../../utils/binding-image": { remove() {} },
  });
  return { p, pending };
}
const change = period => ({ currentTarget: { dataset: { period } } });
const response = (period, score) => ({ period, items: [{ userId: "u1", nickname: "玩家", rank: 1, score }], me: { userId: "u1", rank: 1, score } });

test("the leaderboard API requests an explicit period and defaults to all-time", async () => {
  const urls = [];
  const api = load("utils/api.js", {
    "./request": { get: async (url) => { urls.push(url); } },
    "./config": { GAME_ID: "leqi-manufacturing" },
  });
  await api.leaderboard();
  await api.leaderboard("week");
  const first = new URL(urls[0], "https://test.invalid");
  const second = new URL(urls[1], "https://test.invalid");
  assert.equal(first.searchParams.get("period"), "all");
  assert.equal(first.searchParams.get("metric"), "score");
  assert.equal(second.searchParams.get("period"), "week");
  assert.equal(second.searchParams.get("metric"), "score");
  await api.leaderboard("week", "likes");
  const social = new URL(urls[2], "https://test.invalid");
  assert.equal(social.searchParams.get("period"), "week");
  assert.equal(social.searchParams.get("metric"), "likes");
});

test("changing period clears the previous best and ignores an older success while loading", async () => {
  const { p, pending } = fixture();
  const old = p.loadLeaderboard();
  p.data.items = [{ score: 2000 }];
  p.data.me = { score: 2000 };
  const current = p.selectBoardPeriod(change("week"));
  assert.equal(p.data.boardPeriod, "week");
  assert.equal(p.data.me, null);
  assert.equal(p.data.items.length, 0);
  assert.deepEqual(pending.map(value => value.period), ["all", "week"]);
  pending[0].resolve(response("all", 2000));
  await old;
  assert.equal(p.data.boardLoading, true);
  assert.equal(p.data.items.length, 0);
  pending[1].resolve(response("week", 1000));
  await current;
  assert.equal(p.data.boardLoading, false);
  assert.equal(p.data.items[0].score, 1000);
  assert.equal(p.data.me.score, 1000);
});

test("an obsolete failure does not replace the new board or its loading state", async () => {
  const { p, pending } = fixture();
  const old = p.loadLeaderboard();
  const current = p.selectBoardPeriod(change("week"));
  pending[1].resolve(response("week", 1000));
  await current;
  pending[0].reject(new Error("old request failed"));
  await old;
  assert.equal(p.data.boardError, "");
  assert.equal(p.data.boardLoading, false);
  assert.equal(p.data.me.score, 1000);
});

test("switching all to week to all cannot resurrect the first all-time response", async () => {
  const { p, pending } = fixture();
  const first = p.loadLeaderboard();
  const second = p.selectBoardPeriod(change("week"));
  const latest = p.selectBoardPeriod(change("all"));
  pending[2].resolve(response("all", 2500));
  await latest;
  pending[1].resolve(response("week", 1000));
  pending[0].resolve(response("all", 2000));
  await Promise.all([first, second]);
  assert.equal(p.data.boardPeriod, "all");
  assert.equal(p.data.me.score, 2500);
  assert.equal(p.data.boardLoading, false);
});

test("a mismatched response period is rejected instead of displayed as the selected board", async () => {
  const { p, pending } = fixture();
  const request = p.selectBoardPeriod(change("week"));
  pending[0].resolve(response("all", 2000));
  await request;
  assert.match(p.data.boardError, /响应无效/);
  assert.equal(p.data.me, null);
  assert.equal(p.data.items.length, 0);
  assert.equal(p.data.boardLoading, false);
});

test("invalid or already selected periods do not send a request", () => {
  const { p, pending } = fixture();
  p.selectBoardPeriod(change("all"));
  p.selectBoardPeriod(change("month"));
  assert.equal(pending.length, 0);
});

const metricChange = metric => ({ currentTarget: { dataset: { metric } } });
const socialResponse = (metric, period, count) => ({ metric, period,
  items: [{ userId: "u1", nickname: "玩家", rank: 1, count }], me: { userId: "u1", rank: 1, count } });

test("selecting a social metric clears scores and ignores a score response that finishes later", async () => {
  const { p, pending } = fixture();
  const old = p.loadLeaderboard();
  p.data.items = [{ score: 2000 }]; p.data.me = { score: 2000 }; p.data.boardExpanded = true;
  const current = p.selectBoardMetric(metricChange("likes"));
  assert.equal(p.data.boardMetric, "likes"); assert.equal(p.data.me, null); assert.equal(p.data.rankItems.length, 0);
  assert.equal(p.data.boardExpanded, false);
  assert.deepEqual(pending.map(value => [value.metric, value.period]), [["score", "all"], ["likes", "all"]]);
  pending[0].resolve(response("all", 2000)); await old;
  assert.equal(p.data.boardLoading, true); assert.equal(p.data.items.length, 0);
  pending[1].resolve(socialResponse("likes", "all", 12)); await current;
  assert.equal(p.data.me.count, 12); assert.equal(p.data.items[0].score, undefined); assert.equal(p.data.boardLoading, false);
});

test("rapid metric and period changes keep only the latest social board and ignore old failures", async () => {
  const { p, pending } = fixture();
  const first = p.selectBoardMetric(metricChange("likes"));
  const second = p.selectBoardPeriod(change("week"));
  const latest = p.selectBoardMetric(metricChange("invites"));
  pending[2].resolve(socialResponse("invites", "week", 3)); await latest;
  pending[1].reject(new Error("old like week failed")); pending[0].resolve(socialResponse("likes", "all", 50));
  await Promise.all([first, second]);
  assert.equal(p.data.boardMetric, "invites"); assert.equal(p.data.boardPeriod, "week");
  assert.equal(p.data.me.count, 3); assert.equal(p.data.boardError, ""); assert.equal(p.data.boardLoading, false);
});

test("social metrics require an exact metric response while legacy score responses remain supported", async () => {
  for (const result of [response("all", 2000), socialResponse("invites", "all", 7)]) {
    const { p, pending } = fixture(); const request = p.selectBoardMetric(metricChange("likes"));
    pending[0].resolve(result); await request;
    assert.match(p.data.boardError, /响应无效/); assert.equal(p.data.me, null); assert.equal(p.data.items.length, 0);
  }
  const { p, pending } = fixture(); const request = p.loadLeaderboard();
  pending[0].resolve(response("all", 2000)); await request; assert.equal(p.data.me.score, 2000);
});

test("invalid and already selected metrics cannot trigger a request", () => {
  const { p, pending } = fixture();
  p.selectBoardMetric(metricChange("score")); p.selectBoardMetric(metricChange("invalid"));
  assert.equal(pending.length, 0);
});

test("a hidden page ignores a pending social response", async () => {
  const { p, pending } = fixture(); const request = p.selectBoardMetric(metricChange("likes"));
  p.onHide(); pending[0].resolve(socialResponse("likes", "all", 99)); await request;
  assert.equal(p.data.me, null); assert.equal(p.data.items.length, 0);
});
