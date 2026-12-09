const assert = require("node:assert/strict");
const test = require("node:test");
const { load, page } = require("./helpers");

const announcement = (id, title = `公告 ${id}`) => ({
  id, title, content: "本周增加了新的关卡。", publishedAt: "2026-12-09T11:02:00.000Z",
});
const flush = () => new Promise(resolve => setImmediate(resolve));
const ids = view => Array.from(view.data.items, item => item.id);

function fixture(wx = {}) {
  const requests = [];
  let definition;
  load("components/official-announcements/index.js", {
    "../../utils/api": {
      announcements(cursor) {
        return new Promise((resolve, reject) => requests.push({ cursor, resolve, reject }));
      },
    },
  }, { Component: value => { definition = value; }, wx });
  const view = Object.assign({}, definition.methods, {
    data: structuredClone(definition.data),
    setData(values, callback) { Object.assign(this.data, values); callback?.(); },
  });
  return {
    view, requests,
    attach: () => definition.lifetimes.attached.call(view),
    show: () => definition.pageLifetimes.show.call(view),
    hide: () => definition.pageLifetimes.hide.call(view),
  };
}

test("announcement reads retry failed pages without losing items and stop at a repeated cursor", async () => {
  const { view, requests, attach, show } = fixture();
  attach();
  show();
  assert.equal(requests.length, 1);
  assert.equal(requests[0].cursor, undefined);
  requests[0].reject(new Error("network unavailable"));
  await flush();
  assert.ok(view.data.error);
  assert.equal(view.data.loading, false);

  const first = view.refresh();
  requests[1].resolve({ items: [announcement("first")], nextCursor: "second-page" });
  await first;
  assert.ok(!view.data.error);
  assert.deepEqual(ids(view), ["first"]);
  assert.equal(view.data.items[0].dateLabel, "2026-12-09 19:02");

  const next = view.loadMore();
  const duplicate = view.loadMore();
  assert.equal(requests.length, 3);
  assert.equal(requests[2].cursor, "second-page");
  requests[2].reject(new Error("page unavailable"));
  await Promise.all([next, duplicate]);
  assert.ok(view.data.moreError);
  assert.equal(view.data.nextCursor, "second-page");
  assert.deepEqual(ids(view), ["first"]);

  const retry = view.loadMore();
  assert.equal(requests[3].cursor, "second-page");
  requests[3].resolve({ items: [announcement("first", "重复内容"), announcement("second")], nextCursor: "second-page" });
  await retry;
  assert.deepEqual(ids(view), ["first", "second"]);
  assert.equal(view.data.items[0].title, "公告 first");
  assert.ok(!view.data.moreError);
  assert.equal(view.data.nextCursor, null);
  await view.loadMore();
  assert.equal(requests.length, 4);
});

test("manual refresh and returning to Home discard an earlier page's pending response", async () => {
  for (const reset of ["refresh", "hide"]) {
    const { view, requests, attach, show, hide } = fixture();
    attach();
    requests[0].resolve({ items: [announcement("before")], nextCursor: "old-page" });
    await flush();
    const pendingPage = view.loadMore();
    assert.equal(requests[1].cursor, "old-page");

    if (reset === "hide") {
      hide();
      show();
    } else view.refresh();
    assert.equal(requests[2].cursor, undefined, reset);
    requests[2].resolve({ items: [announcement("current")], nextCursor: "current-page" });
    await flush();
    requests[1].resolve({ items: [announcement("stale")], nextCursor: "stale-page" });
    await pendingPage;
    assert.deepEqual(ids(view), ["current"], reset);
    assert.equal(view.data.nextCursor, "current-page", reset);
    assert.equal(view.data.loadingMore, false, reset);
  }
});

test("an invalid announcement cursor offers a first-page refresh and keeps the visible list", async () => {
  const { view, requests, attach } = fixture();
  const firstPage = attach();
  requests[0].resolve({ items: [announcement("first")], nextCursor: "old-page" });
  await firstPage;

  const nextPage = view.loadMore();
  requests[1].reject({ code: "INVALID_ANNOUNCEMENT_CURSOR" });
  await nextPage;
  assert.deepEqual(ids(view), ["first"]);
  assert.equal(view.data.nextCursor, null);
  assert.match(view.data.error, /重新加载/);

  const refresh = view.refresh();
  assert.equal(requests[2].cursor, undefined);
  requests[2].resolve({ items: [announcement("latest")], nextCursor: null });
  await refresh;
  assert.deepEqual(ids(view), ["latest"]);
  assert.equal(view.data.error, "");
});

test("opening an official headline scrolls to its matching published item once", async () => {
  const scrolls = [];
  const { view, attach, requests } = fixture({ pageScrollTo: value => scrolls.push(value.scrollTop) });
  view.setData({ compact: true, focusId: "target" });
  view.createSelectorQuery = () => ({
    select(selector) {
      assert.equal(selector, "#announcement-target");
      return { boundingClientRect() {} };
    },
    selectViewport: () => ({ scrollOffset() {} }),
    exec: callback => callback([{ top: 160 }, { scrollTop: 40 }]),
  });
  const firstPage = attach();
  requests[0].resolve({ items: [announcement("first"), announcement("target")], nextCursor: null });
  await firstPage;
  view.focusAnnouncement();
  assert.deepEqual(scrolls, [184]);
});

test("Home pull-down waits for the official announcements to refresh", async () => {
  const calls = [];
  let finishAnnouncements;
  const p = page({
    "../../utils/api": {},
    "../../utils/session": { load: () => null },
    "../../utils/binding-image": { remove() {} },
  }, { wx: { stopPullDownRefresh: () => calls.push("stop") } });
  p.selectComponent = selector => {
    assert.equal(selector, "#official-announcements");
    return { refresh: () => {
      calls.push("announcements");
      return new Promise(resolve => { finishAnnouncements = resolve; });
    } };
  };
  const refreshing = p.onPullDownRefresh();
  await flush();
  assert.deepEqual(calls, ["announcements"]);
  finishAnnouncements();
  await refreshing;
  assert.deepEqual(calls, ["announcements", "stop"]);
});
