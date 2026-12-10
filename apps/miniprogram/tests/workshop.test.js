const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { load } = require("./helpers");
const model = require("../components/workshop/model");

function snapshot() {
  return {
    workshop: { builds: "", points: 19, earned: 2, nextAt: 45, level: 3, levelAt: 30 },
    week: { activeDays: 1, maxCombo: 12, bossCleared: 1 },
    achievements: [
      { id: "debut", title: "开机新鸭", rule: "联网结算", value: 1, goal: 1, unlockedAt: "2026-12-06T16:00:00.000Z" },
      { id: "studio", title: "满配制作人", rule: "安装或升级物件", value: 2, goal: 9, unlockedAt: null },
    ], newlyUnlocked: ["debut"], titleId: null,
  };
}

test("weekly tiers, Beijing unlock date, part previews and level progress", () => {
  const r = snapshot();
  const desk = model.display(r);
  assert.equal(desk.spare, 2);
  assert.equal(desk.stars, 3);
  assert.equal(desk.percent, 26);
  assert.equal(desk.achievements[0].date, "2026-12-07");
  assert.match(desk.fresh, /开机新鸭/);
  for (let level = 1; level <= 3; level++) {
    r.workshop.builds = "LSP".repeat(level);
    for (const item of model.display(r).items) {
      assert.equal(item.level, level);
      assert.ok(fs.existsSync(path.join(__dirname, "..", item.image)));
    }
  }
  r.week = { activeDays: 5, maxCombo: 20, bossCleared: 6 };
  assert.equal(model.display(r).stars, 9);
  assert.equal(model.display(r).spare, 0);
  r.week = { activeDays: 0, maxCombo: 0, bossCleared: 0 };
  assert.equal(model.display(r).stars, 0);
  assert.equal(model.display(r).unlocked, 1);
  assert.match(model.display(r).hint, /第一局/);
});

function mount(api, preview = false, storage = new Map(), wx = {}, home = {}) {
  let def;
  const auth = { user: { id: "1" }, accessToken: "session" };
  load("components/workshop/index.js", {
    "../../utils/api": api, "../../utils/session": { load: () => auth },
    "../../utils/invites": { isPreview: () => preview }, "../../utils/home-tab": home, "./model": model,
  }, { Component: value => { def = value; }, wx: {
    getStorageSync: key => storage.get(key), setStorageSync: (key, value) => storage.set(key, value),
    removeStorageSync: key => storage.delete(key), ...wx,
  } });
  return { ...def.methods, auth, storage, ownerChanged: def.properties.owner.observer, live: true, events: [], triggerEvent(name, detail) { this.events.push({ name, ...detail }); }, data: { ...def.data, owner: "1" },
    setData(values) { Object.assign(this.data, values); } };
}
const tap = id => ({ currentTarget: { dataset: { id } } });

test("upgrade ignores double taps, uses server balances, permits only unlocked titles and supports removal", async () => {
  const calls = [];
  const r = snapshot();
  const page = mount({
    growth: async () => r,
    upgradeWorkshop: async (previous, part) => { calls.push([previous, part]); r.workshop.builds = part; return r; },
    equipTitle: async id => { calls.push(id); r.titleId = id; return r; },
  });
  await page.refresh();
  page.select(tap("P"));
  await Promise.all([page.upgrade(), page.upgrade()]);
  assert.equal(page.data.desk.spare, 1);
  await page.equip(tap("studio"));
  await page.equip(tap("debut"));
  assert.equal(page.data.desk.title, "开机新鸭");
  await page.equip(tap("debut"));
  assert.deepEqual(calls, [["", "P"], "debut", null]);
  assert.equal(page.data.desk.title, "");
});

test("preview and changed accounts never receive workshop data, uncertain writes require a read", async () => {
  let reads = 0, writes = 0;
  const api = { growth: async () => { reads++; return snapshot(); },
    upgradeWorkshop: async () => { writes++; throw Error("timeout"); } };
  await mount(api, true).refresh();
  assert.equal(reads, 0);
  const page = mount(api);
  const pending = page.refresh();
  page.auth.user.id = "2";
  await pending;
  assert.equal(page.data.desk, null);
  page.auth.user.id = "1";
  page.storage.set("maya.desk.last.1", { points: 4, level: 1 });
  await page.refresh();
  assert.match(page.data.recap, /15 成长值 · 升至 Lv.3/);
  await page.upgrade();
  await page.upgrade();
  assert.equal(writes, 1);
  assert.match(page.data.error, /刷新/);
  await page.refresh();
  assert.equal(page.data.error, "");
});

const tape = monday => ({ monday, activeDays: 1, maxCombo: 2, bossCleared: 0, bestScore: 2, runs: 1 });

test("room changes at local dawn, day and night, independently of Beijing score weeks", () => {
  for (const [hour, name] of [[0,"night"],[4,"night"],[5,"dawn"],[8,"dawn"],[9,"day"],[17,"day"],[18,"night"]]) {
    assert.equal(model.roomAt(new Date(2026, 11, 10, hour)), name);
    assert.ok(fs.existsSync(path.join(__dirname, "../assets/workshop/room-" + name + ".png")));
  }
});

test("weekly covers use the highest earned tier, including cross-year weeks", () => {
  for (const [tier, changes] of [{}, { activeDays: 2 }, { maxCombo: 10 }, { bossCleared: 6 }].entries()) {
    const item = model.cartridge({ ...tape("2026-12-28"), ...changes });
    assert.equal(item.dates, "2026.12.28 — 01.03");
    assert.equal(item.image, "/assets/workshop/tape-" + tier + ".png");
    assert.ok(fs.existsSync(path.join(__dirname, "..", item.image)));
  }
});

test("shelf loads on demand, retries the same cursor and keeps earlier cards visible", async () => {
  const calls = [];
  const page = mount({ growth: async () => snapshot(), cartridges: async before => {
    calls.push(before);
    if (!before) return { items: [tape("2026-12-07")], nextBefore: "2026-12-07" };
    if (calls.length === 2) throw Error("offline");
    return { items: [tape("2026-11-30")], nextBefore: null };
  } });
  await page.refresh();
  assert.equal(calls.length, 0);
  await page.toggleShelf();
  await page.loadShelf();
  assert.equal(page.data.tapes.length, 1);
  assert.match(page.data.tapeError, /失败/);
  await page.loadShelf();
  await page.loadShelf();
  assert.deepEqual(calls, ["", "2026-12-07", "2026-12-07"]);
  assert.equal(page.data.tapes.length, 2);
  page.openTape(tap("2026-11-30"));
  assert.equal(page.data.opened, "2026-11-30");
  page.toggleAlbum();
  assert.equal(page.data.shelf, false);
  await page.toggleShelf();
  assert.equal(page.data.album, false);
  assert.equal(calls.length, 3);
});

test("late shelf results cannot replace a refresh or cross accounts", async () => {
  const requests = [];
  const page = mount({ growth: async () => snapshot(), cartridges: () => new Promise(resolve => requests.push(resolve)) });
  const old = page.toggleShelf();
  const latest = page.refresh();
  requests[1]({ items: [tape("2026-12-07")], nextBefore: null });
  await latest;
  requests[0]({ items: [tape("2026-11-30")], nextBefore: null });
  await old;
  assert.equal(page.data.tapes[0].monday, "2026-12-07");
  const pending = page.refresh();
  page.auth.user.id = "other";
  requests[2]({ items: [tape("2026-12-07")], nextBefore: null });
  await pending;
  assert.equal(page.data.tapes.length, 0);
});

function modern() {
  const r = snapshot();
  r.week.bestScore = 14;
  return { ...r, weekStartsAt: "2026-12-06T16:00:00.000Z", challenge: null, room: "home",
    rooms: [{ id: "home", level: 1 }, { id: "orbit", level: 18 }, { id: "reef", level: 25 }] };
}

test("choose a meaningful weekly goal, reject invalid inputs, see completion and cancel", async () => {
  const r = modern(), writes = [];
  const page = mount({ growth: async () => r, setChallenge: async payload => {
    writes.push({ ...payload });
    r.challenge = payload.kind ? { ...payload, value: 1 } : null;
    return r;
  } });
  await page.refresh();
  assert.equal(page.data.draft.kind, "combo");
  page.chooseKind(tap("score"));
  assert.equal(page.data.draft.text, "15");
  page.chooseKind(tap("combo"));
  assert.equal(page.data.draft.text, "20");
  page.chooseKind(tap("boss"));
  assert.equal(page.data.draft.text, "3");
  for (const value of ["", "0", "1", "-1", "3.2", "100000", "1e3"]) {
    page.editGoal({ detail: { value } });
    await page.saveGoal();
  }
  assert.equal(writes.length, 0);
  page.editGoal({ detail: { value: "4" } });
  await Promise.all([page.saveGoal(), page.saveGoal()]);
  assert.deepEqual(writes, [{ kind: "boss", goal: 4, weekStartsAt: r.weekStartsAt, previous: null }]);
  assert.match(page.data.desk.challenge.hint, /再通过 3/);
  r.challenge.value = r.week.bossCleared = 4;
  await page.refresh();
  assert.equal(page.data.desk.challenge.done, true);
  await page.clearGoal();
  assert.deepEqual(JSON.parse(JSON.stringify(writes[1])), { kind: null, weekStartsAt: r.weekStartsAt, previous: { kind: "boss", goal: 4 } });
  assert.equal(page.data.desk.challenge, null);
});

test("a stale week cannot be silently retried, and an old server keeps the original controls", async () => {
  const r = modern();
  let writes = 0;
  const page = mount({ growth: async () => r, setChallenge: async () => {
    writes++; throw { code: "CHALLENGE_WEEK_CHANGED" };
  } });
  await page.refresh();
  await page.saveGoal();
  await page.saveGoal();
  assert.equal(writes, 1);
  assert.match(page.data.error, /新的一周/);
  assert.equal(model.draftFor(model.display(snapshot())), null);
  assert.deepEqual(model.display(snapshot()).rooms, []);
  const stale = { ...r, challenge: { kind: "score", value: 14, goal: 20, weekStartsAt: "old" } };
  assert.equal(model.display(stale).challenge, null);
});

test("room switch honours level locks, changes the actual scene and persists across sync", async () => {
  const r = modern(), writes = [];
  const page = mount({ growth: async () => r, chooseRoom: async id => { writes.push(id); r.room = id; return r; } });
  await page.refresh();
  await page.chooseRoom(tap("orbit"));
  assert.deepEqual(writes, []);
  r.workshop = { builds: "LLLSSSPPP", points: 765, earned: 9, nextAt: null, level: 18, levelAt: 855 };
  await page.refresh();
  await page.chooseRoom(tap("orbit"));
  await page.chooseRoom(tap("reef"));
  await page.refresh();
  assert.deepEqual(writes, ["orbit"]);
  assert.equal(page.data.desk.room, "orbit");
  assert.match(page.data.desk.nextRoom, /25/);
  r.workshop = { ...r.workshop, points: 1500, level: 25, levelAt: 1625 };
  await page.refresh();
  await page.chooseRoom(tap("reef"));
  assert.equal(page.data.desk.room, "reef");
  for (const item of page.data.desk.rooms)
    assert.ok(fs.existsSync(path.join(__dirname, "../assets/workshop/room-" + item.image + ".png")));
});

test("only known local costumes render, with no remote paths or external image fallback", () => {
  const { outfitSrc } = require("../utils/outfits");
  for (const id of [undefined, null, "__proto__", "../profile", "https://example.invalid", "future"])
    assert.equal(outfitSrc(id), "");
  const folder = path.join(__dirname, "../assets/workshop");
  const sprites = fs.readdirSync(folder).filter(file => /^duck-.*\.png$/.test(file));
  assert.equal(sprites.length, 12);
  assert.ok(sprites.includes("duck-author.png"));
  assert.ok(sprites.includes("duck-neighbor.png"));
  for (const file of sprites)
    assert.equal(outfitSrc(file.slice(5, -4)), "/assets/workshop/" + file);
});

test("a private wish persists separately from the worn title and celebrates a cross-device unlock", async () => {
  const r = modern();
  r.titleId = "debut";
  r.newlyUnlocked = [];
  const p = mount({ growth: async () => r });
  await p.refresh();
  p.inspectOutfit(tap("studio"));
  p.wish();
  assert.equal(p.storage.get("maya.desk.wish.1"), "studio");
  assert.equal(p.data.portrait.remaining, 7);
  assert.equal(p.data.desk.outfitId, "debut");
  assert.match(p.data.desk.nextOutfit, /想要.*2\/9/);
  p.trackedId = undefined;
  await p.refresh();
  assert.equal(p.data.portrait.tracked, true);
  r.achievements[1].unlockedAt = "2026-12-10T11:00:00Z";
  r.achievements[1].value = 9;
  await p.refresh();
  assert.equal(p.storage.has("maya.desk.wish.1"), false);
  assert.equal(p.data.portrait.id, "studio");
  assert.match(p.data.desk.fresh, /想要的.*解锁/);
  assert.equal(p.events.at(-1).id, "debut");
});

test("the hero reflects confirmed outfit changes only, including a return to the default", async () => {
  const r = modern();
  const p = mount({ growth: async () => r, equipTitle: async id => { r.titleId = id; return r; } });
  await p.refresh();
  await p.equip(tap("studio"));
  assert.equal(p.events.length, 1);
  await p.equip(tap("debut"));
  assert.deepEqual(p.events.at(-1), { name: "outfit", owner: "1", id: "debut", unread: 1, firstPlay: false });
  await p.equip(tap("debut"));
  assert.equal(p.events.at(-1).id, "");
});

test("tapping the hero opens the wardrobe and scrolls only while the component remains visible", async () => {
  let def, finish;
  const scrolls = [];
  load("components/workshop/index.js", {
    "../../utils/api": {}, "../../utils/session": { load: () => ({ user: { id: "1" }, accessToken: "s" }) },
    "../../utils/invites": { isPreview: () => false }, "../../utils/home-tab": {}, "./model": model,
  }, { Component: value => { def = value; }, wx: { pageScrollTo: options => scrolls.push(options.scrollTop) } });
  const p = {
    ...def.methods, live: true, data: { owner: "1", desk: model.display(modern()) },
    setData(update, done) { Object.assign(this.data, update); done?.(); },
    createSelectorQuery() {
      return {
        select(id) { assert.equal(id, "#wardrobe"); return { boundingClientRect() {} }; },
        selectViewport() { return { scrollOffset() {} }; },
        exec(done) { finish = done; },
      };
    },
  };
  p.openAlbum();
  assert.equal(p.data.album, true);
  finish([{ top: 305 }, { scrollTop: 100 }]);
  p.openAlbum();
  def.lifetimes.detached.call(p);
  finish([{ top: 400 }, { scrollTop: 10 }]);
  assert.deepEqual(scrolls, [393]);
});

test("new outfits survive an installation, refresh and reopening until each portrait is viewed", async () => {
  const r = modern();
  const api = {
    growth: async () => r,
    upgradeWorkshop: async () => {
      r.workshop.builds = "L";
      r.achievements[1].unlockedAt = "2026-12-10T11:00:00Z";
      r.newlyUnlocked = ["studio"];
      return r;
    },
  };
  const first = mount(api);
  await first.refresh();
  assert.equal(first.events.at(-1).unread, 1);
  await first.upgrade();
  assert.equal(first.events.at(-1).unread, 2);
  r.newlyUnlocked = [];
  await first.refresh();
  assert.equal(first.data.desk.unread, 2);
  const reopened = mount(api, false, first.storage);
  await reopened.refresh();
  reopened.toggleAlbum();
  assert.equal(reopened.data.portrait.id, "debut");
  assert.equal(reopened.events.at(-1).unread, 1);
  assert.deepEqual(reopened.data.desk.achievements.map(a => a.unread), [false, true]);
  reopened.inspectOutfit(tap("debut"));
  assert.equal(reopened.data.desk.unread, 1);
  reopened.inspectOutfit(tap("studio"));
  assert.equal(reopened.events.at(-1).unread, 0);
  r.newlyUnlocked = ["debut", "studio"];
  const replay = mount(api, false, first.storage);
  await replay.refresh();
  assert.equal(replay.data.desk.unread, 0);
  assert.equal(replay.data.desk.fresh, "");
});

test("legacy albums baseline old unlocks, prioritize a fulfilled wish and isolate each owner", async () => {
  const r = modern();
  r.newlyUnlocked = [];
  const page = mount({ growth: async () => r });
  page.storage.set("maya.desk.wish.1", "studio");
  await page.refresh();
  assert.equal(page.data.desk.unread, 0);
  r.achievements[1].unlockedAt = "2026-12-10T11:00:00Z";
  r.achievements.unshift({ ...r.achievements[0], id: "combo", title: "一气呵成" });
  await page.refresh();
  await page.refresh();
  assert.equal(page.data.desk.unread, 2);
  assert.match(page.data.desk.fresh, /想要的/);
  page.auth.user.id = "2";
  page.toggleAlbum();
  assert.equal(page.data.album, false);
  page.data.owner = "2";
  page.ownerChanged();
  await page.refresh();
  assert.equal(page.events.at(-1).owner, "2");
  assert.equal(page.events.at(-1).unread, 0);
  page.auth.user.id = page.data.owner = "1";
  page.ownerChanged();
  await page.refresh();
  page.toggleAlbum();
  assert.equal(page.data.portrait.id, "studio");
  assert.equal(page.events.at(-1).unread, 1);
  page.toggleAlbum();
  page.toggleAlbum();
  assert.equal(page.data.portrait.id, "combo");
  assert.equal(page.events.at(-1).unread, 0);
});

test("storage failure keeps read state in memory and does not block viewing or equipping", async () => {
  const r = modern();
  const storage = { get() { throw Error("unavailable"); }, set() { throw Error("full"); } };
  const page = mount({ growth: async () => r, equipTitle: async id => ({ ...r, titleId: id }) }, false, storage);
  await page.refresh();
  assert.equal(page.data.desk.unread, 1);
  page.toggleAlbum();
  await page.equip(tap("debut"));
  assert.equal(page.events.at(-1).id, "debut");
  assert.equal(page.events.at(-1).unread, 0);
  await page.refresh();
  assert.equal(page.data.desk.unread, 0);
  assert.equal(page.data.error, "");
});

test("first-play status clears when the first outfit arrives and opening the album clears only its badge", async () => {
  let result = modern();
  result.all = { runs: 0 };
  result.workshop = { builds: "", points: 0, earned: 0, nextAt: 5, level: 1, levelAt: 5 };
  result.achievements[0].unlockedAt = null;
  result.newlyUnlocked = [];
  const page = mount({ growth: async () => result });
  await page.refresh();
  assert.deepEqual(page.events.at(-1), { name: "outfit", owner: "1", id: "", unread: 0, firstPlay: true });
  result = { ...modern(), all: { runs: 1 } };
  await page.refresh();
  assert.equal(page.events.at(-1).unread, 1);
  page.openAlbum();
  assert.equal(page.data.portrait.id, "debut");
  assert.deepEqual(page.events.at(-1), { name: "outfit", owner: "1", id: "", unread: 0, firstPlay: false });
});

test("first play stays quiet, weekly stamps allow gaps and never promise unreachable medals", () => {
  const r = snapshot();
  r.all = { runs: 1 };
  r.week.activeDays = 2;
  r.checkIn = { today: 3, days: [true,false,false,true,false,false,false] };
  let d = model.display(r);
  assert.equal(d.reveal.album, false);
  assert.equal(d.firstPlay, false);
  assert.equal(d.stamps.done, true);
  assert.match(d.stamps.hint, /1 天得银章/);
  assert.equal(d.stamps.days[1].status, "未打卡");
  r.all.runs = 3;
  r.checkIn.today = 6;
  r.checkIn.days = [true,false,false,false,false,false,true];
  d = model.display(r);
  assert.equal(d.reveal.album, true);
  assert.equal(d.reveal.weekly, false);
  assert.match(d.stamps.hint, /周一/);
  r.week.activeDays = 1;
  assert.equal(model.display(r).stamps, null);
  r.all.runs = 0;
  r.achievements = [];
  r.workshop = { builds: "", points: 0, earned: 0, nextAt: 5, level: 1, levelAt: 5 };
  assert.equal(model.display(r).firstPlay, true);
  r.workshop.builds = "S";
  assert.equal(model.display(r).firstPlay, false);
});

test("first installation keeps the return receipt and distinguishes installation from upgrading", async () => {
  const r = snapshot();
  const p = mount({ growth: async () => r, upgradeWorkshop: async (prev, id) => { r.workshop.builds = prev + id; return r; } });
  p.storage.set("maya.desk.last.1", { points: 0, level: 1, earned: 0 });
  await p.refresh();
  assert.match(p.data.recap, /零件 \+2/);
  await p.upgrade();
  assert.match(p.data.message, /已安装/);
  assert.match(p.data.recap, /零件 \+2/);
  await p.upgrade();
  assert.match(p.data.message, /已升级/);
});

test("the current weekly goal opens the existing editor without replacing its draft or saving", async () => {
  const r = modern();
  const page = mount({ growth: async () => r });
  await page.refresh();
  page.openGoal();
  assert.equal(page.data.expanded, false);
  r.challenge = { kind: "score", value: 14, goal: 20, weekStartsAt: r.weekStartsAt };
  await page.refresh();
  page.editGoal({ detail: { value: "30" } });
  page.setData({ shelf: true });
  page.openGoal();
  assert.equal(page.data.expanded, true);
  assert.equal(page.data.editing, true);
  assert.equal(page.data.shelf, false);
  assert.equal(page.data.draft.text, "30");
  assert.equal(page.data.desk.challenge.goal, 20);
  r.challenge.value = r.week.bestScore = 21;
  await page.refresh();
  page.toggle();
  page.openGoal();
  assert.equal(page.data.desk.challenge.done, true);
  assert.equal(page.data.expanded && page.data.editing, true);
  page.toggle();
  page.auth.user.id = "other";
  page.openGoal();
  assert.equal(page.data.expanded, false);
});

test("the goal shortcut sits above the scene only for a synced goal, without repeating progress below", () => {
  const markup = fs.readFileSync(path.join(__dirname, "../components/workshop/index.wxml"), "utf8");
  const [top, rest] = markup.split('<view class="scene ');
  assert.match(top, /wx:if="{{desk.challenge && !error}}"[^>]*bindtap="openGoal"/);
  assert.match(top, /desk.challenge.value/);
  assert.match(top, /已达成/);
  assert.match(top, /换目标/);
  assert.match(rest, /id="weekly-goal"/);
  assert.doesNotMatch(rest, /desk.challenge.(value|hint)/);
});

test("goal scrolling waits for layout and ignores a collapsed editor or a changed session", () => {
  let def, finish;
  const auth = { user: { id: "1" }, accessToken: "s" };
  const scrolls = [];
  load("components/workshop/index.js", {
    "../../utils/api": {}, "../../utils/session": { load: () => auth },
    "../../utils/invites": { isPreview: () => false }, "../../utils/home-tab": {}, "./model": model,
  }, { Component: value => { def = value; }, wx: { pageScrollTo: o => scrolls.push(o.scrollTop) } });
  const page = {
    ...def.methods, live: true, data: { owner: "1", desk: { challenge: { done: true } } },
    setData(update, rendered) { Object.assign(this.data, update); rendered?.(); },
    createSelectorQuery() {
      assert.ok(this.data.expanded && this.data.editing);
      return {
        select(id) { assert.equal(id, "#weekly-goal"); return { boundingClientRect() {} }; },
        selectViewport() { return { scrollOffset() {} }; },
        exec(done) { finish = () => done([{ top: 300 }, { scrollTop: 60 }]); },
      };
    },
  };
  page.openGoal();
  finish();
  page.openGoal();
  page.toggle();
  finish();
  page.openGoal();
  auth.accessToken = "new";
  finish();
  assert.deepEqual(scrolls, [348]);
});

function progress(runs, activeDays, points, earned, level, builds = "") {
  return { ...snapshot(), all: { runs, activeDays },
    workshop: { builds, points, earned, level, levelAt: 5 * level * (level + 1) / 2, nextAt: null } };
}

test("first game separates points from attendance, installation and reopening keep the same receipt", async () => {
  let state = progress(0, 0, 0, 0, 1);
  const api = { growth: async () => state, upgradeWorkshop: async () => (state = progress(1, 1, 19, 2, 3, "S")) };
  const page = mount(api);
  await page.refresh();
  assert.equal(page.data.recap, "");
  state = progress(1, 1, 19, 2, 3);
  await page.refresh();
  assert.doesNotMatch(page.data.breakdown, /工位新增/);
  const headline = page.data.recap;
  assert.match(headline, /首局.*19.*Lv.3.*零件 \+2/);
  assert.match(page.data.breakdown, /冲分 14.*打卡 5/);
  assert.equal(page.data.receiptOpen, true);
  await page.upgrade();
  assert.equal(page.data.recap, headline);
  assert.match(page.data.breakdown, /工位新增「成就图鉴」/);
  assert.equal(page.data.desk.spare, 1);
  const again = mount(api, false, page.storage);
  await again.refresh();
  assert.equal(again.data.receiptOpen, false);
  again.toggleReceipt();
  assert.equal(again.data.recap, headline);
  assert.equal(again.data.receiptOpen, true);
  assert.equal(again.storage.get("maya.desk.last.1").before.before, undefined);
});

test("voiding and replaying a zero score never grants an already installed part twice", async () => {
  let state = progress(1, 1, 5, 1, 2, "L");
  const p = mount({ growth: async () => state });
  await p.refresh();
  state = progress(0, 0, 0, 0, 1, "L");
  await p.refresh();
  assert.equal(p.data.recap, "");
  state = progress(1, 1, 5, 1, 2, "L");
  await p.refresh();
  assert.equal(p.data.desk.spare, 0);
  assert.doesNotMatch(p.data.recap, /零件|首局/);
  assert.match(p.data.breakdown, /冲分 0.*打卡 5/);
  state = progress(2, 1, 5, 1, 2, "L");
  await p.refresh();
  assert.match(p.data.recap, /1 局.*已记录/);
  assert.doesNotMatch(p.data.recap + p.data.breakdown, /零件|打卡 5/);
  state = progress(3, 1, 18, 2, 3, "L");
  await p.refresh();
  assert.match(p.data.recap, /零件 \+1/);
});

test("several days use lifetime differences across Monday, even if another device spent a part", () => {
  const before = model.receipt(progress(1, 1, 5, 1, 2)).saved;
  const r = model.receipt(progress(4, 3, 45, 3, 4, "LS"), before);
  assert.match(r.recap, /3 局.*40.*零件 \+2/);
  assert.match(r.breakdown, /冲分 30.*打卡 10.*2 天/);
  const correction = model.receipt(progress(3, 2, 35, 2, 4, "LS"), r.saved);
  assert.equal(correction.recap, "");
  assert.equal(correction.saved.before, undefined);
  assert.equal(model.receipt(progress(12, 3, 45, 3, 4)).recap, "");
});

test("memory fallback is scoped to the active account and only stores numeric totals", async () => {
  let r = progress(0, 0, 0, 0, 1);
  const p = mount({ growth: async () => r });
  p.storage.get = p.storage.set = () => { throw Error("unavailable"); };
  await p.refresh();
  r = progress(2, 1, 19, 2, 3);
  await p.refresh();
  assert.match(p.data.recap, /2 局/);
  assert.ok(Object.values(p.receiptMemory.before).every(Number.isSafeInteger));
  p.data.owner = p.auth.user.id = "2";
  p.ownerChanged();
  await p.refresh();
  assert.equal(p.data.recap, "");
  assert.equal(p.receiptMemory.before, undefined);
});

test("the next part hint counts today's five only when still available, including an exact threshold", () => {
  const r = progress(1, 1, 13, 1, 2, "S");
  r.workshop.nextAt = 18;
  r.checkIn = { today: 1, days: [true,false,false,false,false,false,false] };
  assert.match(model.display(r).partHint, /今天首局/);
  r.workshop.points = 10;
  assert.match(model.display(r).partHint, /再冲 3 分/);
  r.checkIn.days = [false,true,false,false,false,false,false];
  assert.match(model.display(r).partHint, /再攒 8 点/);
  delete r.checkIn;
  assert.match(model.display(r).partHint, /再攒 8 点/);
});

test("only completed Beijing weeks can be challenged, including year rollover and a zero record", () => {
  const r = modern();
  r.weekStartsAt = "2027-01-03T16:00:00.000Z";
  r.week = { ...r.week, runs: 0, bestScore: 0 };
  const old = { ...tape("2026-12-28"), bestScore: 0 };
  assert.equal(model.tapeGoal(r, old).goal, 1);
  assert.doesNotMatch(model.tapeGoal(r, old).line, /追平/);
  r.week.runs = 1;
  assert.match(model.tapeGoal(r, old).line, /追平/);
  r.week.bestScore = 1;
  assert.equal(model.tapeGoal(r, old).beaten, true);
  assert.equal(model.tapeGoal(r, old).goal, undefined);
  assert.equal(model.tapeGoal(r, { ...old, bestScore: 99998 }).goal, 99999);
  assert.equal(model.tapeGoal(r, { ...old, bestScore: 99999 }).goal, undefined);
  for (const monday of ["2027-01-04", "2027-01-11", "2026-12-29", "2026-02-30", "bad"])
    assert.equal(model.tapeGoal(r, tape(monday)), null);
  delete r.challenge;
  assert.equal(model.tapeGoal(r, old), null);
});

async function tapeFixture(failure) {
  const dialogs = [], writes = [], r = modern();
  const monday = "2026-11-30";
  r.week.runs = 1;
  r.challenge = { kind: "combo", goal: 20, value: 12, weekStartsAt: r.weekStartsAt };
  const p = mount({
    growth: async () => r,
    cartridges: async () => ({ items: [{ ...tape(monday), bestScore: 28 }], nextBefore: null }),
    setChallenge: async payload => {
      writes.push(JSON.parse(JSON.stringify(payload)));
      if (failure) throw { code: failure };
      r.challenge = { kind: payload.kind, goal: payload.goal, value: 14, weekStartsAt: r.weekStartsAt };
      return r;
    },
  }, false, new Map(), { showModal: opts => dialogs.push(opts) });
  await p.refresh();
  await p.toggleShelf();
  p.openTape(tap(monday));
  return { p, dialogs, writes, monday };
}

test("a tape sets one confirmed score goal without changing the archived record", async () => {
  const { p, dialogs, writes } = await tapeFixture();
  assert.equal(p.data.replay.goal, 29);
  p.challengeTape();
  p.challengeTape();
  assert.equal(dialogs.length, 1);
  assert.match(dialogs[0].content, /28.*替换.*连击 20/);
  await dialogs[0].success({ confirm: false });
  assert.equal(writes.length, 0);
  p.challengeTape();
  await dialogs[1].success({ confirm: true });
  await dialogs[1].success({ confirm: true });
  assert.deepEqual(writes, [{ kind: "score", goal: 29, weekStartsAt: "2026-12-06T16:00:00.000Z", previous: { kind: "combo", goal: 20 } }]);
  assert.equal(p.data.tapes[0].bestScore, 28);
  assert.equal(p.data.replay.goal, undefined);
  assert.match(p.data.replay.line, /已设为单局 29/);
  assert.equal(p.data.desk.challenge.goal, 29);
});

test("stale tape confirmations cannot write after identity, selection or snapshot changes", async () => {
  for (const invalidate of [p => { p.auth.accessToken = "other"; }, p => p.toggleShelf(), p => p.refresh(), p => p.openTape(tap("different"))]) {
    const { p, dialogs, writes } = await tapeFixture();
    p.challengeTape();
    await invalidate(p);
    await dialogs[0].success({ confirm: true });
    assert.equal(writes.length, 0);
  }
});

test("changed goals and rolled weeks require a fresh choice, never silently retry", async () => {
  for (const failure of ["CHALLENGE_CHANGED", "CHALLENGE_WEEK_CHANGED", "CHALLENGE_GOAL_REACHED"]) {
    const { p, dialogs, writes } = await tapeFixture(failure);
    p.challengeTape();
    await dialogs[0].success({ confirm: true });
    assert.match(p.data.error, /刷新/);
    p.challengeTape();
    assert.equal(dialogs.length, 1);
    assert.equal(writes.length, 1);
    assert.equal(p.data.desk.challenge.kind, "combo");
  }
});

function returning() {
  return { ...modern(), all: { runs: 6, activeDays: 2 },
    week: { runs: 0, activeDays: 0, bestScore: 0, maxCombo: 0, bossCleared: 0 },
    previousWeekBest: { monday: "2026-11-30", bestScore: 28 } };
}

test("a quiet week starts from the most recent played week, including gaps, year rollover and zero", () => {
  const r = returning();
  const desk = model.display(r);
  assert.deepEqual(desk.comeback, { label: "上周", monday: "2026-11-30", best: 28, goal: 29 });
  assert.equal(model.draftFor(desk).text, "29");
  assert.equal(model.draftFor(desk, "combo").text, "5");
  r.previousWeekBest = { monday: "2026-11-16", bestScore: 0 };
  assert.equal(model.display(r).comeback.label, "上张卡带");
  assert.equal(model.draftFor(model.display(r)).text, "1");
  r.weekStartsAt = "2027-01-03T16:00:00.000Z";
  r.previousWeekBest = { monday: "2026-12-28", bestScore: 99998 };
  assert.equal(model.display(r).comeback.label, "上周");
  assert.equal(model.draftFor(model.display(r)).text, "99999");
});

test("return suggestions stay out of onboarding, active weeks, old servers and invalid records", () => {
  const r = returning();
  for (const patch of [
    { all: { runs: 2 } }, { all: undefined }, { week: { ...r.week, runs: 1, activeDays: 1 } },
    { challenge: { kind: "combo", goal: 10, value: 0, weekStartsAt: r.weekStartsAt } },
    { previousWeekBest: undefined }, { previousWeekBest: null }, { weekStartsAt: "2026-12-07" },
    ...[{ monday: "2026-12-07" }, { monday: "2026-11-31" }, { monday: "2026-12-01" },
      { bestScore: 99999 }, { bestScore: -1 }, { bestScore: "28" }].map(overrides => ({
      previousWeekBest: { ...r.previousWeekBest, ...overrides },
    })),
  ]) {
    const desk = model.display({ ...r, ...patch });
    assert.ok(!desk.comeback);
    assert.notEqual(model.draftFor(desk)?.text, "29");
  }
  const legacy = { ...r };
  delete legacy.challenge;
  assert.equal(model.draftFor(model.display(legacy)), null);
});

test("opening the return suggestion is read-only and saving a gentler goal is explicit and guarded", async () => {
  const r = returning(), writes = [];
  const p = mount({ growth: async () => r, setChallenge: async payload => {
    writes.push({ ...payload });
    return { ...r, previousWeekBest: null, challenge: { ...payload, value: 0 } };
  } });
  await p.refresh();
  p.openGoal();
  assert.ok(p.data.expanded);
  assert.equal(p.data.draft.text, "29");
  r.previousWeekBest.bestScore = 24;
  await p.refresh();
  assert.equal(p.data.draft.text, "25");
  p.editGoal({ detail: { value: "15" } });
  await p.refresh();
  p.openGoal();
  assert.equal(p.data.draft.text, "15");
  assert.deepEqual(writes, []);
  await Promise.all([p.saveGoal(), p.saveGoal()]);
  assert.deepEqual(writes, [{ kind: "score", goal: 15, weekStartsAt: r.weekStartsAt, previous: null }]);
  assert.equal(p.data.desk.challenge.goal, 15);
  assert.ok(!p.data.desk.comeback);
});

test("a remote replacement, a first game or a new week retires obsolete automatic suggestions", async () => {
  const r = returning();
  const p = mount({ growth: async () => r });
  await p.refresh();
  p.openGoal();
  r.week = { ...r.week, runs: 1, activeDays: 1, bestScore: 34 };
  await p.refresh();
  assert.ok(!p.data.desk.comeback);
  assert.notEqual(p.data.draft.text, "29");
  p.editGoal({ detail: { value: "55" } });
  r.challenge = { kind: "combo", goal: 8, value: 0, weekStartsAt: r.weekStartsAt };
  await p.refresh();
  assert.equal(p.data.editing, false);
  assert.equal(p.data.draft.kind, "combo");
  assert.notEqual(p.data.draft.text, "55");
  r.weekStartsAt = "2026-12-13T16:00:00.000Z";
  r.challenge = null;
  r.week = returning().week;
  r.previousWeekBest = { monday: "2026-12-07", bestScore: 34 };
  await p.refresh();
  assert.equal(p.data.draft.text, "35");
});

function wardrobeRun() {
  const r = modern();
  Object.assign(r.workshop, { level: 5, points: 54, levelAt: 75, nextAt: 85 });
  r.week.maxCombo = 6;
  r.checkIn = { today: 1, days: [false, true, false, false, false, false, false] };
  r.achievements.push(...[
    ["builder", 0, 3], ["boss", 3, 5], ["combo", 8, 10], ["sprint", 70, 100], ["regular", 2, 7],
    ["month", 2, 30], ["precise", 10, 50], ["veteran", 35, 1000],
    ["author", 0, 1], ["neighbor", 0, 1],
  ].map(([id, value, goal]) => ({ id, title: id, rule: id, value, goal, unlockedAt: null })));
  return r;
}

test("outfit targets translate lifetime bosses, keep single-run thresholds and skip unsupported counters", () => {
  const r = wardrobeRun();
  const step = id => model.display(r).achievements.find(a => a.id === id).step;
  assert.equal(step("boss").goal, 3);
  assert.match(step("boss").hint, /再通过 2 次/);
  assert.equal(step("combo").goal, 10);
  assert.equal(step("sprint").goal, 100);
  assert.equal(step("month").action, "calendar");
  assert.match(step("regular").hint, /今天已记上/);
  assert.equal(step("precise").action, undefined);
  assert.equal(step("veteran").action, undefined);
  assert.equal(step("debut"), null);
  r.week.bossCleared = 0;
  assert.equal(step("boss").goal, 2);
  r.week.bossCleared = 4;
  assert.equal(step("boss").action, undefined);
  delete r.challenge;
  assert.equal(step("combo").action, undefined);
  r.all = { runs: 0 };
  r.workshop.earned = 0;
  assert.equal(step("month").action, undefined);
  assert.equal(step("studio").action, undefined);
});

test("an outfit target requires consent, names the replaced goal, and ignores stale or duplicate confirmations", async () => {
  const r = wardrobeRun(), dialogs = [], writes = [];
  r.challenge = { kind: "score", goal: 50, value: 14, weekStartsAt: r.weekStartsAt };
  const p = mount({ growth: async () => r, setChallenge: async payload => {
    writes.push(JSON.parse(JSON.stringify(payload)));
    return { ...r, challenge: { ...payload, value: 1 } };
  } }, false, new Map(), { showModal: o => dialogs.push(o) });
  await p.refresh();
  p.toggleAlbum();
  p.inspectOutfit(tap("boss"));
  p.wish();
  assert.equal(dialogs.length, 0);
  p.followOutfit(tap("boss"));
  p.followOutfit(tap("boss"));
  assert.equal(dialogs.length, 1);
  assert.match(dialogs[0].title, /本周累计通过 3 次/);
  assert.match(dialogs[0].content, /替换.*单局分数 50/);
  dialogs[0].success({ confirm: false });
  p.followOutfit(tap("boss"));
  p.inspectOutfit(tap("combo"));
  dialogs[1].success({ confirm: true });
  p.inspectOutfit(tap("boss"));
  p.followOutfit(tap("boss"));
  await p.refresh();
  dialogs[2].success({ confirm: true });
  assert.equal(writes.length, 0);
  p.followOutfit(tap("boss"));
  await dialogs[3].success({ confirm: true });
  await dialogs[3].success({ confirm: true });
  assert.deepEqual(writes, [{ kind: "boss", goal: 3, weekStartsAt: r.weekStartsAt, previous: { kind: "score", goal: 50 } }]);
  assert.equal(p.data.portrait.tracked, true);
  assert.equal(p.data.portrait.step.action, undefined);
  assert.match(p.data.portrait.step.hint, /已设为眼镜目标/);
});

test("calendar and furniture shortcuts only navigate, including when the selected item is maxed", async () => {
  const r = wardrobeRun(), anchors = [];
  r.workshop = { ...r.workshop, builds: "SSS", earned: 4 };
  const p = mount({ growth: async () => r });
  await p.refresh();
  p.setData = (patch, done) => { Object.assign(p.data, patch); done?.(); };
  p.scrollAfterRender = (selector, token, visible) => { assert.ok(token && visible()); anchors.push(selector); };
  p.select(tap("S"));
  p.toggleAlbum();
  p.inspectOutfit(tap("studio"));
  p.followOutfit(tap("studio"));
  assert.equal(p.data.album, false);
  assert.equal(p.data.desk.spare, 1);
  assert.notEqual(p.data.desk.focus.id, "S");
  p.toggleAlbum();
  p.inspectOutfit(tap("regular"));
  p.followOutfit(tap("regular"));
  assert.equal(p.data.calendar, true);
  assert.deepEqual(anchors, ["#desk-scene", "#attendance"]);
});

test("forum shortcuts carry only the signed owner and selected locked outfit and cancel failed navigation", async () => {
  const home = load("utils/home-tab.js"), calls = [];
  const p = mount({ growth: async () => wardrobeRun() }, false, new Map(), { switchTab: o => calls.push(o) }, home);
  await p.refresh();
  p.toggleAlbum();
  p.inspectOutfit(tap("author"));
  p.forum(tap("neighbor"));
  assert.equal(calls.length, 0);
  p.forum(tap("author"));
  assert.equal(calls[0].url, "/pages/design-feedback/index");
  calls[0].fail();
  assert.equal(home.takeForum(), null);
  p.inspectOutfit(tap("neighbor"));
  p.forum(tap("neighbor"));
  assert.deepEqual({ ...home.takeForum() }, { owner: "1", id: "neighbor" });
  p.auth.user.id = "other";
  p.forum(tap("neighbor"));
  assert.equal(calls.length, 2);
});

test("level milestones preview only the next feature and open rooms only when there is a choice", () => {
  for (const [level, album, weekly, shelf, scenes, next] of [
    [2, false, false, false, false, "Lv.3 成就图鉴"],
    [3, true, false, false, false, "Lv.5 本周挑战"],
    [4, true, false, false, false, "Lv.5 本周挑战"],
    [5, true, true, false, false, "Lv.8 我的卡带"],
    [7, true, true, false, false, "Lv.8 我的卡带"],
    [8, true, true, true, false, "Lv.18 星港观测站"],
    [17, true, true, true, false, "Lv.18 星港观测站"],
    [18, true, true, true, true, ""],
    [25, true, true, true, true, ""],
  ]) {
    const r = wardrobeRun();
    r.all = { runs: 10 };
    Object.assign(r.workshop, { level, points: 5 * level * (level - 1) / 2, levelAt: 5 * level * (level + 1) / 2, nextAt: null });
    const d = model.display(r);
    assert.deepEqual(d.reveal, { album, weekly, shelf, scenes, next, portraits: shelf ? 12 : weekly ? 8 : 4 });
    assert.equal(d.achievements.filter(a => a.inPreview).length, d.reveal.portraits);
    if (level === 18) assert.match(d.nextRoom, /Lv.25/);
  }
});

test("a strong first run introduces installation first, then one more menu per game", () => {
  const r = wardrobeRun();
  Object.assign(r.workshop, { level: 8, points: 145, earned: 5, levelAt: 180, nextAt: 230 });
  r.all = { runs: 1 };
  assert.deepEqual(model.display(r).reveal, { album: false, weekly: false, shelf: false, scenes: false, next: "", portraits: 4 });
  r.workshop.builds = "S";
  assert.equal(model.display(r).reveal.next, "再玩一局 本周挑战");
  r.all.runs++;
  assert.equal(model.display(r).reveal.next, "再玩一局 我的卡带");
  r.all.runs++;
  assert.equal(model.display(r).reveal.shelf, true);
});

test("an early wish, earned outfit and already selected weekly target remain accessible", () => {
  const r = wardrobeRun();
  Object.assign(r.workshop, { level: 2, points: 6, levelAt: 15 });
  r.achievements.find(a => a.id === "author").unlockedAt = "2026-12-07T00:00:00.000Z";
  const d = model.display(r, "", "month");
  for (const id of ["author", "month"]) assert.equal(d.achievements.find(a => a.id === id).inPreview, true);
  assert.equal(d.achievements.find(a => a.id === "boss").step.action, undefined);
  r.challenge = { kind: "combo", value: 6, goal: 20, weekStartsAt: r.weekStartsAt };
  assert.equal(model.display(r).reveal.weekly, true);
});

test("revoked binding closes the private desk on either a growth read or a cartridge read", async () => {
  for (const shelf of [false, true]) {
    let revoked = false;
    const read = async () => {
      if (revoked) throw { status: 403, code: "GLASSES_BINDING_REQUIRED" };
      return wardrobeRun();
    };
    const p = mount({ growth: read, cartridges: read });
    await p.refresh();
    assert.ok(p.data.desk);
    revoked = true;
    if (shelf) await p.toggleShelf();
    else await p.refresh();
    assert.equal(p.data.desk, null);
    assert.equal(p.snapshot, null);
    assert.deepEqual(p.events.at(-1), { name: "unbound", owner: "1", outfitRemoved: false });
  }
});

test("removing a title during unlink accepts the privacy-only acknowledgement and closes the desk", async () => {
  const p = mount({ growth: async () => ({ ...wardrobeRun(), titleId: "debut" }),
    equipTitle: async id => { assert.equal(id, null); return { titleId: null }; } });
  await p.refresh();
  await p.equip(tap("debut"));
  assert.equal(p.data.desk, null);
  assert.deepEqual(p.events.at(-1), { name: "unbound", owner: "1", outfitRemoved: true });
});
