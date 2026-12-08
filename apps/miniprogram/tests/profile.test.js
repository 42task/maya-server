const test = require("node:test");
const assert = require("node:assert/strict");
const { page } = require("./helpers");
const profile = require("../utils/profile");
const AVATAR = "https://g.4mr.cn/api/v1/avatars/" + "a".repeat(64) + ".webp";
const user = (id = "profile-player", nickname = "原昵称") => ({ id, nickname, phoneVerified: false, avatarUrl: null });
const form = nickname => ({ detail: { value: { nickname } } });
const input = (p, value) => ({ detail: { value }, currentTarget: { dataset: { generation: p.data.nicknameInputKeys[0].key } } });
const review = (p, pass) => ({ detail: { pass }, currentTarget: { dataset: { generation: p.data.nicknameInputKeys[0].key } } });
const deferred = () => { let resolve, reject; const promise = new Promise((ok, no) => { resolve = ok; reject = no; }); return { promise, resolve, reject }; };

function fixture(options = {}) {
  let identity = options.loggedOut ? null : { user: user(), accessToken: "unit-token" };
  const calls = { patches: [], uploads: [], updates: [], removed: [], inspected: [], boards: 0 };
  const p = page({
    "../../utils/api": {
      async me() { return options.me ? options.me() : { user: identity.user, rokidBound: false }; },
      async nickname(value) { calls.patches.push(value); return options.patch ? options.patch(value) : { user: { ...identity.user, nickname: value } }; },
      async leaderboard(period, metric) { calls.boards++; return { period, metric, items: options.items || [], me: null }; },
    },
    "../../utils/session": {
      load: () => identity,
      updateUser(value) { calls.updates.push(value); identity.user = value; },
    },
    "../../utils/profile": Object.assign({}, profile, {
      async inspectAvatar(path) { calls.inspected.push(path); return options.inspect ? options.inspect(path) : { filePath: path }; },
      async uploadAvatar(path, nickname, context) {
        calls.uploads.push({ path, nickname, context });
        return options.upload ? options.upload(path, nickname, context) : { user: { ...identity.user, nickname: nickname || identity.user.nickname, avatarUrl: AVATAR } };
      },
      removeTemp(path) { calls.removed.push(path); },
    }),
    "../../utils/binding-image": { remove() {} },
  }, { wx: { showShareMenu() {}, canIUse: () => options.review === true } });
  p.syncIdentity();
  return { p, calls, identity: () => identity, changeUser(value) { identity = value ? { user: value, accessToken: "changed-unit-token" } : null; } };
}

test("nickname saving uses the final form value rather than a stale input cache, and supports 24 Unicode characters", async () => {
  const { p, calls, identity } = fixture();
  p.setData({ nickname: "不能被提交的旧缓存", nicknameDirty: true });
  const nickname = "鸭".repeat(23) + "😀";
  await p.saveNickname(form("  " + nickname + "  "));
  assert.deepEqual(calls.patches, [nickname]); assert.equal(calls.uploads.length, 0);
  assert.equal(identity().user.nickname, nickname); assert.equal(p.data.nickname, nickname);
  assert.equal(p.data.nicknameDirty, false); assert.equal(p.data.profileNotice, "资料已更新");
  assert.equal(calls.boards, 1);
});

test("missing, empty and overlong final nicknames never send a write", async () => {
  const { p, calls } = fixture();
  for (const value of [undefined, "", " \n ", "😀".repeat(25), 123]) {
    await p.saveNickname(form(value));
    assert.ok(p.data.profileError); assert.equal(calls.patches.length, 0);
  }
});

test("profile saving has its own double-tap lock and leaves binding busy/error/notice untouched", async () => {
  const pending = deferred();
  const { p, calls } = fixture({ patch: () => pending.promise });
  p.setData({ busy: true, error: "绑定提示", notice: "绑定状态" });
  const first = p.saveNickname(form("新昵称")); const second = p.saveNickname(form("另一次点击"));
  assert.equal(p.data.profileBusy, true); assert.equal(p.data.busy, true);
  assert.equal(p.data.error, "绑定提示"); assert.equal(p.data.notice, "绑定状态");
  assert.deepEqual(calls.patches, ["新昵称"]);
  pending.resolve({ user: user("profile-player", "新昵称") }); await Promise.all([first, second]);
  assert.equal(p.data.profileBusy, false); assert.equal(p.data.busy, true);
});

test("avatar cancellation does not upload, selection only previews, and explicit save uploads once without an unchanged nickname", async () => {
  const { p, calls, identity } = fixture();
  p.beginAvatarChoice(); await p.chooseAvatar({ detail: {} });
  assert.equal(calls.inspected.length, 0); assert.equal(calls.uploads.length, 0);
  p.beginAvatarChoice(); await p.chooseAvatar({ detail: { avatarUrl: "/tmp/unit-avatar.png" } });
  assert.equal(p.data.avatarPreview, "/tmp/unit-avatar.png"); assert.equal(calls.uploads.length, 0);
  assert.equal(identity().user.phoneVerified, false, "profile is optional and has no phone-verification gate");
  await p.saveNickname(form("原昵称"));
  assert.equal(calls.uploads.length, 1); assert.equal(calls.uploads[0].nickname, undefined);
  assert.equal(calls.patches.length, 0); assert.equal(p.data.avatarPreview, "");
  assert.equal(identity().user.avatarUrl, AVATAR); assert.equal(p.data.userAvatarSrc, AVATAR);
  assert.deepEqual(calls.removed, ["/tmp/unit-avatar.png"]);
});

test("cancel changes removes only the local avatar draft and restores the current saved nickname", async () => {
  const { p, calls } = fixture();
  p.beginAvatarChoice(); await p.chooseAvatar({ detail: { avatarUrl: "/tmp/unit-avatar.png" } });
  p.nicknameInput(input(p, "未保存的昵称")); p.cancelProfileChanges();
  assert.equal(p.data.nickname, "原昵称"); assert.equal(p.data.nicknameDirty, false);
  assert.equal(p.data.avatarPreview, ""); assert.equal(calls.uploads.length, 0); assert.equal(calls.patches.length, 0);
  assert.deepEqual(calls.removed, ["/tmp/unit-avatar.png"]);
});

test("a failed image inspection cannot create a preview or upload", async () => {
  const { p, calls } = fixture({ inspect: async () => { throw new Error("头像不能超过 2 MiB"); } });
  p.beginAvatarChoice(); await p.chooseAvatar({ detail: { avatarUrl: "/tmp/unit-avatar.png" } });
  assert.equal(p.data.avatarPreview, ""); assert.match(p.data.profileError, /2 MiB/);
  assert.equal(calls.uploads.length, 0); assert.equal(p.data.profileBusy, false);
});

test("an expired local preview is removed so it cannot cover the saved-avatar fallback", async () => {
  const { p, calls } = fixture();
  p.beginAvatarChoice(); await p.chooseAvatar({ detail: { avatarUrl: "/tmp/unit-avatar.png" } });
  p.avatarLoadError({ currentTarget: { dataset: { kind: "user", src: "/tmp/unit-avatar.png" } } });
  assert.equal(p.data.avatarPreview, ""); assert.equal(p.data.userAvatarSrc, profile.FALLBACK_AVATAR);
  assert.match(p.data.profileError, /重新选择/); assert.deepEqual(calls.removed, ["/tmp/unit-avatar.png"]);
  assert.equal(calls.uploads.length, 0);
});

test("a response for another user is rejected before the session or saved nickname changes", async () => {
  const { p, calls, identity } = fixture({ patch: async () => ({ user: user("other-player", "错误昵称") }) });
  await p.saveNickname(form("想保存的昵称"));
  assert.equal(calls.updates.length, 0); assert.equal(identity().user.nickname, "原昵称");
  assert.match(p.data.profileError, /响应无效/); assert.equal(p.data.profileBusy, false);
});

test("an older identity read started before or during saving cannot roll back successfully saved profile data", async () => {
  for (const beforeSave of [false, true]) {
    const reading = deferred(), writing = deferred();
    const { p, identity } = fixture({ me: () => reading.promise, patch: () => writing.promise });
    let oldRead;
    if (beforeSave) oldRead = p.refreshIdentity();
    const saving = p.saveNickname(form("已保存的新昵称"));
    if (!beforeSave) oldRead = p.refreshIdentity();
    writing.resolve({ user: user("profile-player", "已保存的新昵称") }); await saving;
    reading.resolve({ user: user(), rokidBound: false }); await oldRead;
    assert.equal(identity().user.nickname, "已保存的新昵称"); assert.equal(p.data.nickname, "已保存的新昵称");
    assert.equal(p.data.profileNotice, "资料已更新");
  }
});

test("SESSION_RECOVERED never replays a nickname write and a second explicit save is required", async () => {
  let attempts = 0;
  const { p, calls } = fixture({ patch: async nickname => {
    if (++attempts === 1) throw Object.assign(new Error("recovered"), { code: "SESSION_RECOVERED" });
    return { user: user("profile-player", nickname) };
  } });
  p.nicknameInput(input(p, "新昵称")); await p.saveNickname(form("新昵称"));
  assert.equal(calls.patches.length, 1); assert.equal(calls.updates.length, 0);
  assert.equal(p.data.profileError, "登录已恢复，请再次保存资料"); assert.equal(p.data.nicknameDirty, true);
  await p.saveNickname(form("新昵称"));
  assert.equal(calls.patches.length, 2); assert.equal(calls.updates.length, 1);
});

test("a failed avatar save keeps its draft for an explicit retry and never falls back to a nickname PATCH", async () => {
  const { p, calls } = fixture({ upload: async () => { throw Object.assign(new Error("recovered"), { code: "SESSION_RECOVERED" }); } });
  p.beginAvatarChoice(); await p.chooseAvatar({ detail: { avatarUrl: "/tmp/unit-avatar.png" } });
  await p.saveNickname(form("原昵称"));
  assert.equal(calls.uploads.length, 1); assert.equal(calls.patches.length, 0);
  assert.equal(p.data.avatarPreview, "/tmp/unit-avatar.png"); assert.equal(calls.updates.length, 0);
  assert.equal(p.data.profileError, "登录已恢复，请再次保存资料");
});

test("hiding or unloading during a save suppresses late response updates and drops the local avatar draft", async () => {
  for (const unload of [false, true]) {
    const pending = deferred();
    const { p, calls } = fixture({ upload: () => pending.promise });
    p.beginAvatarChoice(); await p.chooseAvatar({ detail: { avatarUrl: "/tmp/unit-avatar.png" } });
    const saving = p.saveNickname(form("原昵称"));
    if (unload) p.onUnload(); else p.onHide();
    const state = JSON.stringify(p.data);
    pending.resolve({ user: { ...user(), avatarUrl: AVATAR } }); await saving;
    assert.equal(calls.updates.length, 0); assert.equal(JSON.stringify(p.data), state);
    assert.deepEqual(calls.removed, ["/tmp/unit-avatar.png"]);
  }
});

test("a late avatar choice or inspection after hiding cannot preview or upload", async () => {
  const late = fixture(); late.p.beginAvatarChoice(); late.p.onHide();
  await late.p.chooseAvatar({ detail: { avatarUrl: "/tmp/late-avatar.png" } });
  assert.equal(late.calls.inspected.length, 0); assert.equal(late.calls.uploads.length, 0);
  const pending = deferred(); const { p, calls } = fixture({ inspect: () => pending.promise });
  p.beginAvatarChoice(); const selecting = p.chooseAvatar({ detail: { avatarUrl: "/tmp/unit-avatar.png" } });
  p.onHide(); pending.resolve(); await selecting;
  assert.equal(p.data.avatarPreview, ""); assert.equal(calls.uploads.length, 0);
  assert.deepEqual(calls.removed, ["/tmp/unit-avatar.png"]);
});

test("switching accounts discards a dirty nickname, avatar preview and the previous account's pending save", async () => {
  const pending = deferred(); const { p, calls, changeUser } = fixture({ patch: () => pending.promise });
  p.nicknameInput(input(p, "旧账号草稿"));
  const saving = p.saveNickname(form("旧账号草稿"));
  changeUser(user("new-player", "新账号昵称")); p.syncIdentity();
  assert.equal(p.data.nickname, "新账号昵称"); assert.equal(p.data.nicknameDirty, false);
  assert.equal(p.data.profileBusy, false); assert.equal(p.data.profileError, "");
  pending.resolve({ user: user("profile-player", "旧账号草稿") }); await saving;
  assert.equal(calls.updates.length, 0); assert.equal(p.data.nickname, "新账号昵称");
});

test("a changed nickname waits for native review and submitting a form does not automatically retry after review passes", async () => {
  const { p, calls } = fixture({ review: true });
  p.nicknameInput(input(p, "微信昵称")); p.nicknameBlur(input(p, "微信昵称"));
  await p.saveNickname(form("微信昵称"));
  assert.equal(calls.patches.length, 0); assert.equal(p.data.profileError, "昵称校验中，请稍后保存");
  p.nicknameReview(review(p, true));
  assert.equal(calls.patches.length, 0);
  await p.saveNickname(form("微信昵称")); assert.deepEqual(calls.patches, ["微信昵称"]);
});

test("a native review failure, a different final form value or editing after an old pass cannot authorize a nickname write", async () => {
  const { p, calls } = fixture({ review: true });
  p.nicknameInput(input(p, "候选昵称")); p.nicknameBlur(input(p, "候选昵称")); p.nicknameReview(review(p, false));
  await p.saveNickname(form("候选昵称")); assert.match(p.data.profileError, /未通过/);
  p.nicknameInput(input(p, "通过的昵称")); p.nicknameBlur(input(p, "通过的昵称")); p.nicknameReview(review(p, true));
  await p.saveNickname(form("不同的最终值")); assert.equal(calls.patches.length, 0);
  p.nicknameInput(input(p, "后来编辑的昵称"));
  await p.saveNickname(form("后来编辑的昵称")); assert.equal(calls.patches.length, 0);
  p.nicknameReview(review(p, true));
  await p.saveNickname(form("后来编辑的昵称")); assert.equal(calls.patches.length, 0);
});

test("overlapping native reviews are drained without applying an older pass to a new nickname", async () => {
  const { p, calls } = fixture({ review: true });
  p.nicknameInput(input(p, "第一个昵称")); p.nicknameBlur(input(p, "第一个昵称"));
  p.nicknameInput(input(p, "第二个昵称")); p.nicknameBlur(input(p, "第二个昵称"));
  p.nicknameReview(review(p, true)); p.nicknameReview(review(p, true));
  await p.saveNickname(form("第二个昵称")); assert.equal(calls.patches.length, 0);
  p.nicknameBlur(input(p, "第二个昵称")); p.nicknameReview(review(p, true));
  await p.saveNickname(form("第二个昵称")); assert.equal(calls.patches.length, 1);
});

test("cancel, hide and account changes replace the native input so a late old pass cannot authorize the new candidate", async () => {
  for (const transition of ["cancel", "hide", "account"]) {
    const { p, calls, changeUser } = fixture({ review: true });
    p.nicknameInput(input(p, "原候选")); p.nicknameBlur(input(p, "原候选"));
    const oldPass = review(p, true);
    const oldKey = p.data.nicknameInputKeys[0].key;
    if (transition === "cancel") p.cancelProfileChanges();
    else if (transition === "hide") { p.onHide(); p._active = true; }
    else { changeUser(user("new-player", "新账号")); p.syncIdentity(); }
    assert.notEqual(p.data.nicknameInputKeys[0].key, oldKey);
    p.nicknameInput(input(p, "新候选")); p.nicknameBlur(input(p, "新候选"));
    p.nicknameReview(oldPass); await p.saveNickname(form("新候选"));
    assert.equal(calls.patches.length, 0); assert.match(p.data.profileError, /校验中/);
    p.nicknameReview(review(p, true)); await p.saveNickname(form("新候选"));
    assert.equal(calls.patches.length, 1);
  }
});

test("public avatar URLs display on ranks and expired images fall back to the static duck", async () => {
  const { p } = fixture({ items: [{ userId: "ranked-player", rank: 1, score: 100, avatarUrl: AVATAR }] });
  await p.loadLeaderboard(); assert.equal(p.data.rankItems[0].avatarSrc, AVATAR);
  p.avatarLoadError({ currentTarget: { dataset: { kind: "rank", user: "ranked-player", src: AVATAR } } });
  assert.equal(p.data.rankItems[0].avatarSrc, profile.FALLBACK_AVATAR);
});

test("visitors and Moments preview cannot trigger profile choices or saves", async () => {
  for (const preview of [false, true]) {
    const { p, calls } = fixture({ loggedOut: !preview });
    p.setData({ singlePage: preview }); p.beginAvatarChoice();
    await p.chooseAvatar({ detail: { avatarUrl: "/tmp/unit-avatar.png" } }); await p.saveNickname(form("昵称"));
    assert.equal(calls.inspected.length, 0); assert.equal(calls.uploads.length, 0); assert.equal(calls.patches.length, 0);
  }
});
