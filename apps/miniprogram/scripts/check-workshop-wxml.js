// Optional local check using the WeChat developer tools compiler, with no login or upload.
// Set WCC to the compiler executable on other installations.
const assert = require("node:assert/strict");
const { execFileSync } = require("node:child_process");
const path = require("node:path");
const vm = require("node:vm");
const { display, draftFor } = require("../components/workshop/model");
const { outfitSrc } = require("../utils/outfits");
const compiler = process.env.WCC || "/Applications/wechatwebdevtools.app/Contents/Resources/app.asar.unpacked/node_modules/wcc-exec/wcc";
const files = ["./pages/index/index.wxml", "./components/workshop/index.wxml", "./pages/leaderboard/index.wxml", "./pages/share/index.wxml", "./components/design-feedback/index.wxml"];
const source = execFileSync(compiler, files, { cwd: path.join(__dirname, ".."), encoding: "utf8" });
const warnings = [];
const context = vm.createContext({ window: {}, console: { log: (...args) => warnings.push(args.join(" ")) } });
vm.runInContext(source, context);
const [home, workshop, board, share, discussion] = files.map(file => context.$gwx(file));
function nodes(root) {
  return typeof root === "object" && root ? [root, ...(root.children || []).flatMap(nodes)] : [];
}
const buttons = (root, method) => nodes(root).filter(n => n.attr?.bindtap === method);
const images = root => nodes(root).filter(n => n.tag === "wx-image").map(n => n.attr.src);
const outfitImage = outfitSrc("builder");
const owner = { user: { id: "1" }, glassesBound: true, bindingStatusKnown: true, wardrobeReady: true, outfitImage };
const page = home(owner);
assert.equal(buttons(page, "openWardrobe").length, 0);
assert.equal(nodes(page).find(n => n.tag === "wx-workshop").attr["bind:outfit"], "showOutfit");
assert.ok(!images(home({ ...owner, singlePage: true })).includes(outfitImage));

const result = {
  workshop: { builds: "LSP", points: 46, level: 4, levelAt: 50, earned: 3, nextAt: 85 },
  week: { bestScore: 14, activeDays: 1, maxCombo: 9, bossCleared: 1 },
  weekStartsAt: "2026-12-06T16:00:00.000Z", challenge: null, titleId: "builder", newlyUnlocked: [],
  achievements: [
    { id: "builder", title: "工位设计师", rule: "安装或升级物件", value: 3, goal: 3, unlockedAt: "2026-12-10T01:00:00Z" },
    { id: "studio", title: "满配制作人", rule: "安装或升级物件", value: 3, goal: 9, unlockedAt: null },
  ],
};
const desk = display(result);
const worn = workshop({ desk, album: true, portrait: desk.achievements[0] });
assert.equal(buttons(worn, "inspectOutfit").length, 2);
assert.equal(buttons(worn, "equip")[0].attr["data-id"], "builder");
assert.equal(buttons(worn, "wish").length, 0);
const locked = workshop({ desk, album: true, portrait: desk.achievements[1] });
assert.equal(buttons(locked, "wish").length, 1);
assert.equal(buttons(locked, "equip").length, 0);
assert.ok(images(locked).includes(outfitSrc("studio")));
const challenge = workshop({ desk, expanded: true, draft: draftFor(desk) });
assert.equal(buttons(challenge, "chooseKind").length, 3);
assert.equal(buttons(challenge, "saveGoal").length, 1);
const me = { userId: "1", nickname: "玩家", rank: 1, score: 14, title: "工位设计师", outfitSrc: outfitImage };
const boardData = { boardPeriod: "week", boardMetric: "score", me, items: [me], rankItems: [me], selfUserId: "1" };
assert.equal(images(board(boardData)).filter(src => src === outfitImage).length, 1);
assert.deepEqual(warnings, []);
console.log("Compiled WXML rendered home, preview, wardrobe, locked outfit, challenge and ranking states.");

const empty = display({ ...result, all: { runs: 0 }, achievements: [], titleId: null,
  workshop: { builds: "", points: 0, level: 1, levelAt: 5, earned: 0, nextAt: 5 } });
for (const method of ["upgrade", "select", "toggle", "toggleShelf", "toggleAlbum", "toggleCalendar"])
  assert.equal(buttons(workshop({ desk: empty }), method).length, 0, method);
assert.equal(buttons(workshop({ desk: empty }), "toggleMore").length, 0);
const firstBoard = { ...boardData, me: null, selfUserId: "1", glassesBound: true };
for (const method of ["selectBoardMetric", "selectBoardPeriod", "toggleComparison", "pinChampion"])
  assert.equal(buttons(board(firstBoard), method).length, 0, method);
assert.equal(buttons(board(firstBoard), "openFCode").length, 1);
const moreBoard = board({ ...firstBoard, boardMore: true });
assert.equal(buttons(moreBoard, "selectBoardPeriod").length, 2);
for (const method of ["pinChampion", "pinScore", "swapRival", "toggleComparison"])
  assert.equal(buttons(moreBoard, method).length, 0, method);
assert.equal(buttons(board({ ...firstBoard, boardPeriod: "all" }), "openFCode").length, 0);
assert.equal(buttons(board({ ...firstBoard, boardMetric: "likes" }), "selectBoardMetric").length, 1);
assert.equal(buttons(board({ ...firstBoard, singlePage: true }), "openFCode").length, 0);
assert.deepEqual(warnings, []);

const connected = home({ ...owner, firstPlay: true, wecomJoinGroupUrl: "example" });
assert.equal(buttons(connected, "findGroup").length, 0);
assert.equal(buttons(connected, "confirmUnlink").length, 0);
assert.equal(buttons(home({ ...owner, bindingPanelOpen: true }), "confirmUnlink").length, 1);
assert.equal(buttons(connected, "openProfile").length, 1);
const nativeShares = tree => nodes(tree).filter(n => n.tag === "wx-button" && n.attr?.openType === "share");
assert.equal(nativeShares(connected).length, 1);
assert.equal(nativeShares(home({ ...owner, singlePage: true })).length, 0);
assert.equal(nativeShares(home({ ...owner, glassesBound: false })).length, 0);
const card = { nickname: "玩家", likeCount: 0, invitedCount: 0 };
for (const own of [true, false]) {
  const ready = share({ card, owner: own, canShare: true });
  assert.equal(nativeShares(ready).length, 1);
  assert.equal(buttons(ready, "onCreateMine").length, 0);
}
assert.equal(nativeShares(share({ card, canShare: false })).length, 0);
assert.equal(nativeShares(share({ card, canShare: true, singlePage: true })).length, 0);
const legacyCard = share({ canCreate: true, canShare: true });
assert.equal(buttons(legacyCard, "onCreateMine").length, 1);
assert.equal(nativeShares(legacyCard).length, 0);
assert.equal(nodes(connected).filter(n => n.tag === "wx-wecom-join-group").length, 1);
const unbound = home({ ...owner, glassesBound: false, bindingPanelOpen: true, bindingComicVisible: true });
assert.equal(buttons(unbound, "findGroup").length, 0);
for (const guest of [unbound, home({ bindingComicVisible: true }), home({ ...owner, bindingStatusKnown: false })]) {
  assert.equal(nodes(guest).filter(n => n.tag === "wx-workshop").length, 0);
  assert.equal(buttons(guest, "openWeeklyBoard").length, 1);
  assert.equal(buttons(guest, "openFCode").length, 1);
}
assert.equal(buttons(connected, "openFCode").length, 0);
assert.equal(buttons(home({ singlePage: true }), "openWeeklyBoard").length, 0);
assert.equal(buttons(unbound, "removePublicOutfit").length, 0);
assert.equal(buttons(home({ ...owner, glassesBound: false, bindingPanelOpen: true,
  profileStats: { hasPublicOutfit: true } }), "removePublicOutfit").length, 1);
const forumPortrait = { ...desk.achievements[1], id: "neighbor", step: null, image: outfitSrc("neighbor") };
assert.equal(buttons(workshop({ desk, album: true, portrait: forumPortrait }), "forum").length, 1);
assert.deepEqual(warnings, []);

const scan = { user: { id: "1", phoneVerified: true }, glassesBound: false, bindingStatusKnown: true,
  bindingComicVisible: true, bindingComicPage: 2, bindingRequests: [], qrPath: "local-test-qr" };
assert.ok(images(home(scan)).includes(scan.qrPath));
assert.equal(buttons(home(scan), "toggleLegacyBindingCode").length, 1);
const pending = home({ ...scan, bindingRequests: [{ requestId: "example", code: "123 456" }] });
assert.equal(buttons(pending, "confirmBindingRequest").length, 1);
assert.ok(!images(pending).includes(scan.qrPath));
assert.equal(buttons(home({ ...owner, user: scan.user, bindingMode: "device", bindingPanelOpen: true }), "toggleBindingUpgrade").length, 1);
assert.deepEqual(warnings, []);
console.log("Verified progressive menus, forum wardrobe, sharing, WeCom, secure pairing and legacy binding.");

const returned = { desk: { ...desk, challenge: { name: "单局分数", value: 18, goal: 22, done: false } },
  recap: "新增 2 局", breakdown: "冲分 18 点 ＋ 打卡 5 点", receiptOpen: true };
assert.equal(buttons(workshop(returned), "openGoal").length, 0);
assert.equal(buttons(workshop({ ...returned, error: "offline" }), "openGoal").length, 0);
assert.equal(buttons(workshop({ desk: empty }), "openGoal").length, 0);
const receiptText = state => JSON.stringify(buttons(workshop(state), "toggleReceipt"));
assert.equal(buttons(workshop(returned), "toggleReceipt").length, 0);
assert.match(receiptText({ ...returned, recordsOpen: true }), /冲分 18 点/);
assert.doesNotMatch(receiptText({ ...returned, recordsOpen: true, receiptOpen: false }), /冲分 18 点/);
assert.equal(buttons(workshop({ desk: empty }), "toggleReceipt").length, 0);
assert.deepEqual(warnings, []);
console.log("Verified optional goal and expandable growth receipt.");

const past = { monday: "2026-11-30", dates: "2026.11.30 — 12.06", bestScore: 28 };
const shelf = { desk, shelf: true, tapes: [past], opened: past.monday, replay: { line: "本周最高 18 分", goal: 29 } };
assert.equal(buttons(workshop(shelf), "challengeTape").length, 1);
assert.equal(buttons(workshop({ ...shelf, opened: "" }), "challengeTape").length, 0);
assert.equal(buttons(workshop({ ...shelf, replay: { beaten: true } }), "challengeTape").length, 0);
assert.equal(buttons(workshop({ ...shelf, error: "week changed" }), "challengeTape").length, 0);
assert.deepEqual(warnings, []);
console.log("Verified the challenge action appears only on the selected eligible cartridge.");

const scene = { room: "night", lamp: 1, screen: 2, plant: 1, outfit: "builder" };
const postcard = home({ ...owner, ownDesk: scene, inviteCode: "a".repeat(32) });
assert.equal(nativeShares(postcard).length, 1);
assert.equal(nodes(postcard).filter(n => n.tag === "wx-desk-cover").length, 1);
assert.equal(nativeShares(home({ ...owner, ownDesk: scene, inviteCode: "" }))[0].attr.disabled, true);
const preview = home({ singlePage: true, receivedShareCode: "a".repeat(32), receivedCard: {}, receivedDesk: scene });
assert.equal(nodes(preview).filter(n => n.tag === "wx-shared-desk").length, 1);
assert.equal(nativeShares(preview).length, 0);
assert.deepEqual(warnings, []);
console.log("Verified single-button desk sharing and read-only Moments preview.");

const tags = (tree, tag) => nodes(tree).filter(n => n.tag === "wx-" + tag);
for (const state of [{ firstPlay: true }, { ownDesk: scene }, { receivedShareCode: "a".repeat(32), receivedCard: card, receivedDesk: scene }]) {
  const tree = home({ ...owner, ...state, wecomJoinGroupUrl: "configured", inviteCode: "b".repeat(32) });
  const groups = tags(tree, "wecom-join-group");
  assert.equal(groups.length, 1);
  assert.equal(groups[0].attr.url, "configured");
  assert.equal(groups[0].attr.contactText, "加入群聊");
  const order = nodes(tree);
  assert.ok(order.indexOf(groups[0]) < order.indexOf(tags(tree, "workshop")[0]));
  assert.equal(buttons(tree, "openFCode").length, 0);
  if (state.receivedDesk) assert.ok(order.indexOf(groups[0]) < order.indexOf(tags(tree, "shared-desk")[0]));
  assert.equal(nativeShares(tree).length, 1);
}
for (const state of [{ singlePage: true }, { glassesBound: false }, { fCodeOpen: true }, { busy: true }]) {
  assert.equal(tags(home({ ...owner, wecomJoinGroupUrl: "configured", ...state }), "wecom-join-group").length, 0);
}
const guest = share({ card, shareDesk: scene, singlePage: false });
assert.equal(tags(guest, "shared-desk").length, 1);
assert.equal(tags(guest, "desk-cover").length, 0);
assert.equal(buttons(guest, "onJoin").length, 1);
assert.equal(buttons(guest, "onLike").length, 1);
assert.ok(!buttons(guest, "onLike")[0].attr.disabled);
const bound = share({ card, shareDesk: scene, canShare: true });
assert.equal(tags(bound, "navigator")[0].attr.url, "/pages/index/index");
assert.equal(tags(bound, "navigator")[0].attr.openType, "reLaunch");
assert.equal(buttons(bound, "onJoin").length, 0);
for (const state of [{ owner: true }, { singlePage: true }, { card: { ...card, likedByMe: true } }]) {
  assert.ok(buttons(share({ card, shareDesk: scene, ...state }), "onLike")[0].attr.disabled);
}
assert.deepEqual(warnings, []);
console.log("Verified WeCom group component alongside sharing, recipient navigation and like eligibility.");

const withLikes = (likeCount, newLikes) => home({ ...owner, bindingPanelOpen: true, profileStats: { likeCount, newLikes } });
assert.equal(buttons(withLikes(0, 0), "openLikes").length, 0);
assert.equal(buttons(withLikes(12, 3), "openLikes").length, 1);
assert.match(JSON.stringify(buttons(withLikes(12, 3), "openLikes")), /\+3/);
assert.doesNotMatch(JSON.stringify(buttons(withLikes(12, 0), "openLikes")), /likes-new/);
assert.deepEqual(warnings, []);
console.log("Verified the compact new-like count and no extra action before the first like.");

const comeback = display({ ...result, workshop: { ...result.workshop, level: 5, points: 54, levelAt: 75 }, all: { runs: 6 }, challenge: null,
  week: { runs: 0, activeDays: 0, maxCombo: 0, bossCleared: 0, bestScore: 0 },
  previousWeekBest: { monday: "2026-11-16", bestScore: 28 } });
const returning = { desk: comeback, draft: draftFor(comeback) };
assert.equal(buttons(workshop(returning), "openGoal").length, 0);
assert.match(JSON.stringify(buttons(workshop({ ...returning, recordsOpen: true }), "openGoal")), /上张卡带/);
assert.equal(buttons(workshop(returning), "saveGoal").length, 0);
assert.equal(buttons(workshop({ ...returning, recordsOpen: true, error: "offline" }), "openGoal").length, 0);
const suggested = workshop({ ...returning, expanded: true, editing: true });
assert.equal(tags(suggested, "input")[0].attr.value, "29");
assert.equal(buttons(suggested, "saveGoal").length, 1);
assert.deepEqual(warnings, []);
console.log("Verified the editable return suggestion appears only before a new week's first game.");

const catalogue = ["debut","builder","combo","regular","boss","precise","author","neighbor","sprint","month","studio","veteran"]
  .map(id => ({ id, title: id, rule: id, value: id === "boss" ? 3 : 0, goal: 5, unlockedAt: null }));
for (const level of [2, 3, 5, 8, 18, 25]) {
  const staged = display({ ...result, all: { runs: 8 }, challenge: null, achievements: catalogue, newlyUnlocked: [],
    rooms: [{ id: "home", level: 1 }, { id: "orbit", level: 18 }, { id: "reef", level: 25 }], room: "home",
    checkIn: { today: 1, days: [false, true, false, false, false, false, false] },
    workshop: { ...result.workshop, level, points: 5 * level * (level - 1) / 2, levelAt: 5 * level * (level + 1) / 2, nextAt: null } });
  const main = workshop({ desk: staged });
  assert.equal(buttons(main, "toggleAlbum").length, Number(level >= 3));
  assert.equal(buttons(main, "toggleRecords").length, 1);
  const records = workshop({ desk: staged, recordsOpen: true });
  for (const [method, at] of [["toggleCalendar",2],["toggle",5],["toggleShelf",8],["toggleRooms",18]]) {
    assert.equal(buttons(main, method).length, 0, method);
    assert.equal(buttons(records, method).length, Number(level >= at), method + " at level " + level);
  }
  assert.equal(buttons(main, "followOutfit").length, 0);
  const state = { desk: staged, album: true, portrait: staged.achievements[0] };
  assert.equal(buttons(workshop(state), "inspectOutfit").length, level < 5 ? 4 : level < 8 ? 8 : 12);
  assert.equal(buttons(workshop(state), "showAllOutfits").length, Number(level < 8));
  assert.equal(buttons(workshop({ ...state, fullAlbum: true }), "inspectOutfit").length, 12);
  const boss = workshop({ ...state, portrait: staged.achievements[4] });
  assert.equal(buttons(boss, "followOutfit").length, Number(level >= 5));
  assert.equal(buttons(boss, "wish").length, 1);
}
assert.deepEqual(warnings, []);
console.log("Verified level-by-level menus, compact wardrobe rows and the optional full catalogue.");

const firstStats = profileStats => nodes(home({ ...owner, firstPlay: true, bindingPanelOpen: true, profileStats }))
  .filter(node => node.attr?.class === "profile-stats");
assert.equal(firstStats({ campaignLabel: "暂无云存档", likeCount: 0 }).length, 0);
assert.equal(firstStats({ campaignLabel: "—", likeCount: 0 }).length, 0);
assert.equal(firstStats({ campaignLabel: "第 2 周目", hasCampaign: true, likeCount: 0 }).length, 1);
assert.equal(firstStats({ campaignLabel: "暂无云存档", likeCount: 1 }).length, 1);
assert.deepEqual(warnings, []);

// The native share button belongs to the page and is projected directly
// below furniture controls, before attendance or any of the longer menus.
assert.equal(nativeShares(tags(postcard, "workshop")[0]).length, 1);
const furnished = workshop({ desk: { ...desk, spare: 1, stamps: { days: [], total: 1 } } });
const order = nodes(furnished);
const slots = tags(furnished, "slot");
assert.equal(slots.length, 1);
assert.ok(order.indexOf(buttons(furnished, "upgrade")[0]) >= 0);
assert.ok(order.indexOf(buttons(furnished, "upgrade")[0]) < order.indexOf(slots[0]));
assert.ok(order.indexOf(slots[0]) < order.indexOf(buttons(furnished, "toggleRecords")[0]));
assert.equal(tags(workshop({ desk: empty }), "slot").length, 1);
const scanning = home({ bindingComicVisible: true, bindingComicPage: 2, receivedShareCode: "a".repeat(32),
  receivedCard: card, receivedDesk: scene });
assert.equal(tags(scanning, "shared-desk").length, 0);
assert.equal(buttons(scanning, "openWeeklyBoard").length, 1);
assert.deepEqual(warnings, []);
console.log("Verified public prize and ranking access, binding-only progression and share placement.");

const forumGroup = { canPost: true, singlePage: false, wecomJoinGroupUrl: "configured", hasGroupQr: false };
for (const [state, cells, fallback] of [
  [forumGroup, 1, 0],
  [{ ...forumGroup, singlePage: true }, 0, 0],
  [{ ...forumGroup, canPost: false }, 0, 0],
  [{ ...forumGroup, wecomJoinGroupUrl: "", hasGroupQr: true }, 0, 1],
  [{ ...forumGroup, wecomJoinGroupUrl: "" }, 0, 0]
]) {
  const tree = discussion(state);
  const groups = nodes(tree).filter(n => n.tag === "wx-wecom-join-group");
  assert.equal(groups.length, cells);
  if (cells) assert.equal(groups[0].attr.url, state.wecomJoinGroupUrl);
  assert.equal(buttons(tree, "openDesignGroup").length, fallback);
}
console.log("Verified discussion WeCom entry, legacy QR fallback and hidden states.");
