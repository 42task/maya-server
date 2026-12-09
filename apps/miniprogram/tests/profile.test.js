const test = require("node:test");
const assert = require("node:assert/strict");
const { page } = require("./helpers");
const profile = require("../utils/profile");
const AVATAR = "https://g.4mr.cn/api/v1/avatars/" + "a".repeat(64) + ".webp";
const user = (id = "profile-player", nickname = "原昵称") => ({ id, nickname, phoneVerified: false, avatarUrl: null });
const input = (p, value) => ({ detail: { value }, currentTarget: { dataset: { generation: p.data.nicknameInputKeys[0].key } } });
const review = (p, pass) => ({ detail: { pass }, currentTarget: { dataset: { generation: p.data.nicknameInputKeys[0].key } } });
const deferred = () => { let resolve, reject; const promise = new Promise((ok, no) => { resolve = ok; reject = no; }); return { promise, resolve, reject }; };
const flush = () => new Promise(resolve => setImmediate(resolve));
const finishNickname = (p, value) => { p.nicknameInput(input(p, value)); return p.nicknameBlur(input(p, value)); };

function fixture(options = {}) {
  let identity = options.loggedOut ? null : { user: user(), accessToken: "unit-token" };
  const calls = { patches: [], uploads: [], updates: [], removed: [], inspected: [], titles: [], boards: 0 };
  const p = page({
    "../../utils/api": {
      async me() { return options.me ? options.me() : { user: identity.user, rokidBound: false }; },
      async nickname(value) { calls.patches.push(value); return options.patch ? options.patch(value) : { user: { ...identity.user, nickname: value } }; },
      async leaderboard(period, metric) { calls.boards++; return { period, metric, items: [], me: null }; },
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
  }, { wx: {
    showShareMenu() {},
    canIUse: () => options.review === true,
    setNavigationBarTitle: ({ title }) => calls.titles.push(title),
  } });
  p.syncIdentity();
  return { p, calls, identity: () => identity, changeUser(value) { identity = value ? { user: value, accessToken: "changed-unit-token" } : null; } };
}

test("the home title follows the saved nickname, resets when signed out, and stays generic in preview", async () => {
  const pending = deferred();
  const { p, calls, changeUser } = fixture({ loggedOut: true, patch: () => pending.promise });
  assert.deepEqual(calls.titles, ["码鸭制造"]);
  changeUser(user());
  p.syncIdentity();
  assert.equal(calls.titles.at(-1), "原昵称");
  const saving = finishNickname(p, "新昵称");
  await flush();
  assert.equal(calls.titles.at(-1), "原昵称");
  pending.resolve({ user: user("profile-player", "新昵称") });
  await saving;
  assert.equal(calls.titles.at(-1), "新昵称");
  p.setData({ singlePage: true });
  p.syncIdentity();
  assert.equal(calls.titles.at(-1), "码鸭制造");
  p.setData({ singlePage: false });
  p.syncIdentity();
  assert.equal(calls.titles.at(-1), "新昵称");
  changeUser(null);
  p.syncIdentity();
  assert.equal(calls.titles.at(-1), "码鸭制造");
});

test("nickname blur automatically saves the native final value rather than a stale input cache, including 24 Unicode characters", async () => {
  const { p, calls, identity } = fixture();
  p.setData({ nickname: "不能被提交的旧缓存", nicknameDirty: true });
  const nickname = "鸭".repeat(23) + "😀";
  await p.nicknameBlur(input(p, "  " + nickname + "  "));
  assert.deepEqual(calls.patches, [nickname]); assert.equal(calls.uploads.length, 0);
  assert.equal(identity().user.nickname, nickname); assert.equal(p.data.nickname, nickname);
  assert.equal(p.data.nicknameDirty, false); assert.equal(p.data.profileNotice, "资料已更新");
  assert.equal(calls.boards, 0, "saving a nickname on Home does not fetch the public board");
});

test("empty and overlong final nicknames never send a write", async () => {
  const { p, calls } = fixture();
  for (const value of ["", " \n ", "😀".repeat(25)]) {
    await p.nicknameBlur(input(p, value));
    assert.ok(p.data.profileError); assert.equal(calls.patches.length, 0);
  }
});

test("profile auto-saving serializes duplicate blur events and leaves binding busy/error/notice untouched", async () => {
  const pending = deferred();
  const { p, calls } = fixture({ patch: () => pending.promise });
  p.setData({ busy: true, error: "绑定提示", notice: "绑定状态" });
  const first = finishNickname(p, "新昵称"); const second = p.nicknameBlur(input(p, "新昵称"));
  assert.equal(p.data.profileBusy, true); assert.equal(p.data.busy, true);
  assert.equal(p.data.error, "绑定提示"); assert.equal(p.data.notice, "绑定状态");
  await flush(); assert.deepEqual(calls.patches, ["新昵称"]);
  pending.resolve({ user: user("profile-player", "新昵称") }); await Promise.all([first, second]);
  assert.equal(p.data.profileBusy, false); assert.equal(p.data.busy, true);
});

test("avatar cancellation does not upload, while a valid selection automatically uploads without an unchanged nickname", async () => {
  const { p, calls, identity } = fixture();
  p.beginAvatarChoice(); await p.chooseAvatar({ detail: {} });
  assert.equal(calls.inspected.length, 0); assert.equal(calls.uploads.length, 0);
  p.beginAvatarChoice(); await p.chooseAvatar({ detail: { avatarUrl: "/tmp/unit-avatar.png" } });
  assert.equal(identity().user.phoneVerified, false, "profile is optional and has no phone-verification gate");
  assert.equal(calls.uploads.length, 1); assert.equal(calls.uploads[0].nickname, undefined);
  assert.equal(calls.patches.length, 0); assert.equal(p.data.avatarPreview, "");
  assert.equal(identity().user.avatarUrl, AVATAR); assert.equal(p.data.userAvatarSrc, AVATAR);
  assert.deepEqual(calls.removed, ["/tmp/unit-avatar.png"]);
});

test("canceling a failed update removes its local avatar draft and restores the saved nickname", async () => {
  const { p, calls } = fixture({ upload: async () => { throw new Error("offline"); } });
  p.beginAvatarChoice(); await p.chooseAvatar({ detail: { avatarUrl: "/tmp/unit-avatar.png" } });
  p.nicknameInput(input(p, "未保存的昵称")); p.cancelProfileChanges();
  assert.equal(p.data.nickname, "原昵称"); assert.equal(p.data.nicknameDirty, false);
  assert.equal(p.data.avatarPreview, ""); assert.equal(calls.uploads.length, 1); assert.equal(calls.patches.length, 0);
  assert.deepEqual(calls.removed, ["/tmp/unit-avatar.png"]);
});

test("a failed image inspection cannot create a preview or upload", async () => {
  const { p, calls } = fixture({ inspect: async () => { throw new Error("头像不能超过 2 MiB"); } });
  p.beginAvatarChoice(); await p.chooseAvatar({ detail: { avatarUrl: "/tmp/unit-avatar.png" } });
  assert.equal(p.data.avatarPreview, ""); assert.match(p.data.profileError, /2 MiB/);
  assert.equal(calls.uploads.length, 0); assert.equal(p.data.profileBusy, false);
});

test("an expired local preview is removed so it cannot cover the saved-avatar fallback", async () => {
  const { p, calls } = fixture({ upload: async () => { throw new Error("offline"); } });
  p.beginAvatarChoice(); await p.chooseAvatar({ detail: { avatarUrl: "/tmp/unit-avatar.png" } });
  p.avatarLoadError({ currentTarget: { dataset: { kind: "user", src: "/tmp/unit-avatar.png" } } });
  assert.equal(p.data.avatarPreview, ""); assert.equal(p.data.userAvatarSrc, profile.FALLBACK_AVATAR);
  assert.match(p.data.profileError, /重新选择/); assert.deepEqual(calls.removed, ["/tmp/unit-avatar.png"]);
  assert.equal(calls.uploads.length, 1);
});

test("a response for another user is rejected before the session or saved nickname changes", async () => {
  const { p, calls, identity } = fixture({ patch: async () => ({ user: user("other-player", "错误昵称") }) });
  await finishNickname(p, "想保存的昵称");
  assert.equal(calls.updates.length, 0); assert.equal(identity().user.nickname, "原昵称");
  assert.match(p.data.profileError, /响应无效/); assert.equal(p.data.profileBusy, false);
});

test("an older identity read started before or during saving cannot roll back successfully saved profile data", async () => {
  for (const beforeSave of [false, true]) {
    const reading = deferred(), writing = deferred();
    const { p, identity } = fixture({ me: () => reading.promise, patch: () => writing.promise });
    let oldRead;
    if (beforeSave) oldRead = p.refreshIdentity();
    const saving = finishNickname(p, "已保存的新昵称"); await flush();
    if (!beforeSave) oldRead = p.refreshIdentity();
    writing.resolve({ user: user("profile-player", "已保存的新昵称") }); await saving;
    reading.resolve({ user: user(), rokidBound: false }); await oldRead;
    assert.equal(identity().user.nickname, "已保存的新昵称"); assert.equal(p.data.nickname, "已保存的新昵称");
    assert.equal(p.data.profileNotice, "资料已更新");
  }
});

test("SESSION_RECOVERED stops automatic retries and exposes an explicit retry action", async () => {
  let attempts = 0;
  const { p, calls } = fixture({ patch: async nickname => {
    if (++attempts === 1) throw Object.assign(new Error("recovered"), { code: "SESSION_RECOVERED" });
    return { user: user("profile-player", nickname) };
  } });
  await finishNickname(p, "新昵称");
  assert.equal(calls.patches.length, 1); assert.equal(calls.updates.length, 0);
  assert.equal(p.data.profileError, "登录已恢复，请点击重试"); assert.equal(p.data.nicknameDirty, true);
  assert.equal(p.data.profileCanRetry, true); await flush(); assert.equal(calls.patches.length, 1);
  await p.retryProfileSave();
  assert.equal(calls.patches.length, 2); assert.equal(calls.updates.length, 1);
});

test("a failed avatar save keeps its draft for an explicit retry and never falls back to a nickname PATCH", async () => {
  const { p, calls } = fixture({ upload: async () => { throw Object.assign(new Error("recovered"), { code: "SESSION_RECOVERED" }); } });
  p.beginAvatarChoice(); await p.chooseAvatar({ detail: { avatarUrl: "/tmp/unit-avatar.png" } });
  assert.equal(calls.uploads.length, 1); assert.equal(calls.patches.length, 0);
  assert.equal(p.data.avatarPreview, "/tmp/unit-avatar.png"); assert.equal(calls.updates.length, 0);
  assert.equal(p.data.profileError, "登录已恢复，请点击重试"); assert.equal(p.data.profileCanRetry, true);
});

test("hiding or unloading during a save suppresses late response updates and drops the local avatar draft", async () => {
  for (const unload of [false, true]) {
    const pending = deferred();
    const { p, calls } = fixture({ upload: () => pending.promise });
    p.beginAvatarChoice(); const saving = p.chooseAvatar({ detail: { avatarUrl: "/tmp/unit-avatar.png" } });
    await flush();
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
  const saving = p.nicknameBlur(input(p, "旧账号草稿")); await flush();
  changeUser(user("new-player", "新账号昵称")); p.syncIdentity();
  assert.equal(p.data.nickname, "新账号昵称"); assert.equal(p.data.nicknameDirty, false);
  assert.equal(p.data.profileBusy, false); assert.equal(p.data.profileError, "");
  pending.resolve({ user: user("profile-player", "旧账号草稿") }); await saving;
  assert.equal(calls.updates.length, 0); assert.equal(p.data.nickname, "新账号昵称");
});

test("a changed nickname waits for native review and saves automatically only after the matching pass", async () => {
  const { p, calls } = fixture({ review: true });
  p.nicknameInput(input(p, "微信昵称")); p.nicknameBlur(input(p, "微信昵称"));
  assert.equal(calls.patches.length, 0);
  assert.match(p.data.profileNotice, /校验中/);
  await p.nicknameReview(review(p, true)); assert.deepEqual(calls.patches, ["微信昵称"]);
});

test("a native review failure and editing while an older review is pending cannot authorize the newer nickname", async () => {
  const { p, calls } = fixture({ review: true });
  p.nicknameInput(input(p, "候选昵称")); p.nicknameBlur(input(p, "候选昵称")); p.nicknameReview(review(p, false));
  assert.match(p.data.profileError, /未通过/); assert.equal(calls.patches.length, 0);
  p.nicknameInput(input(p, "待审核的昵称")); p.nicknameBlur(input(p, "待审核的昵称"));
  p.nicknameInput(input(p, "后来编辑的昵称"));
  await p.nicknameReview(review(p, true)); assert.equal(calls.patches.length, 0);
  p.nicknameBlur(input(p, "后来编辑的昵称")); await p.nicknameReview(review(p, true));
  assert.deepEqual(calls.patches, ["后来编辑的昵称"]);
});

test("overlapping native reviews are drained without applying an older pass to a new nickname", async () => {
  const { p, calls } = fixture({ review: true });
  p.nicknameInput(input(p, "第一个昵称")); p.nicknameBlur(input(p, "第一个昵称"));
  p.nicknameInput(input(p, "第二个昵称")); p.nicknameBlur(input(p, "第二个昵称"));
  p.nicknameReview(review(p, true)); p.nicknameReview(review(p, true));
  assert.equal(calls.patches.length, 0);
  p.nicknameBlur(input(p, "第二个昵称")); await p.nicknameReview(review(p, true));
  assert.equal(calls.patches.length, 1);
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
    p.nicknameReview(oldPass);
    assert.equal(calls.patches.length, 0); assert.match(p.data.profileNotice, /校验中/);
    await p.nicknameReview(review(p, true));
    assert.equal(calls.patches.length, 1);
  }
});

test("visitors and Moments preview cannot trigger profile choices or saves", async () => {
  for (const preview of [false, true]) {
    const { p, calls } = fixture({ loggedOut: !preview });
    p.setData({ singlePage: preview }); p.beginAvatarChoice();
    await p.chooseAvatar({ detail: { avatarUrl: "/tmp/unit-avatar.png" } }); await finishNickname(p, "昵称");
    assert.equal(calls.inspected.length, 0); assert.equal(calls.uploads.length, 0); assert.equal(calls.patches.length, 0);
  }
});

test("typing does not write each character, and the final native nickname is reviewed before auto-saving", async () => {
  const { p, calls } = fixture({ review: true });
  p.nicknameInput(input(p, "微")); p.nicknameInput(input(p, "微信"));
  assert.equal(calls.patches.length, 0);
  p.nicknameBlur(input(p, "微信原生最终昵称"));
  assert.equal(p.data.nickname, "微信原生最终昵称"); assert.equal(calls.patches.length, 0);
  await p.nicknameReview(review(p, true));
  assert.deepEqual(calls.patches, ["微信原生最终昵称"]);
});

test("nickname edits during a write are coalesced and the older result cannot overwrite the latest input", async () => {
  const pending = []; let active = 0, peak = 0;
  const { p, calls, identity } = fixture({ patch: async () => {
    active++; peak = Math.max(peak, active); const task = deferred(); pending.push(task);
    try { return await task.promise; } finally { active--; }
  } });
  const first = finishNickname(p, "第一个昵称"); await flush();
  const middle = finishNickname(p, "中间昵称"); const latest = finishNickname(p, "最后昵称");
  await flush(); assert.deepEqual(calls.patches, ["第一个昵称"]);
  pending[0].resolve({ user: user("profile-player", "第一个昵称") }); await flush();
  assert.deepEqual(calls.patches, ["第一个昵称", "最后昵称"]);
  assert.equal(p.data.nickname, "最后昵称"); assert.equal(p.data.nicknameDirty, true);
  pending[1].resolve({ user: user("profile-player", "最后昵称") }); await Promise.all([first, middle, latest]);
  assert.equal(peak, 1); assert.equal(identity().user.nickname, "最后昵称");
  assert.equal(p.data.nicknameDirty, false); assert.equal(p.data.profileBusy, false);
});

test("a new avatar and reviewed nickname join the same queued profile update after the active write", async () => {
  const writing = deferred(), uploading = deferred();
  const { p, calls, identity } = fixture({ patch: () => writing.promise, upload: () => uploading.promise });
  const first = finishNickname(p, "先更新昵称"); await flush();
  p.beginAvatarChoice(); const selecting = p.chooseAvatar({ detail: { avatarUrl: "/tmp/new-avatar.png" } });
  await flush(); const latest = finishNickname(p, "头像配套昵称");
  assert.equal(calls.uploads.length, 0); assert.equal(p.data.nickname, "头像配套昵称");
  writing.resolve({ user: user("profile-player", "先更新昵称") }); await flush();
  assert.equal(calls.uploads.length, 1); assert.equal(calls.uploads[0].nickname, "头像配套昵称");
  assert.equal(p.data.nickname, "头像配套昵称");
  uploading.resolve({ user: { ...user("profile-player", "头像配套昵称"), avatarUrl: AVATAR } });
  await Promise.all([first, selecting, latest]);
  assert.deepEqual(calls.patches, ["先更新昵称"]); assert.equal(identity().user.nickname, "头像配套昵称");
  assert.equal(identity().user.avatarUrl, AVATAR); assert.equal(p.data.profileBusy, false);
});

test("continuous avatar choices preserve the latest selection and never remove an upload's active file early", async () => {
  const pending = []; let active = 0, peak = 0;
  const { p, calls, identity } = fixture({ upload: async () => {
    active++; peak = Math.max(peak, active); const task = deferred(); pending.push(task);
    try { return await task.promise; } finally { active--; }
  } });
  p.beginAvatarChoice(); const first = p.chooseAvatar({ detail: { avatarUrl: "/tmp/first.png" } }); await flush();
  p.beginAvatarChoice(); const middle = p.chooseAvatar({ detail: { avatarUrl: "/tmp/middle.png" } }); await flush();
  p.beginAvatarChoice(); const latest = p.chooseAvatar({ detail: { avatarUrl: "/tmp/latest.png" } }); await flush();
  assert.deepEqual(calls.uploads.map(value => value.path), ["/tmp/first.png"]);
  assert.deepEqual(calls.removed, ["/tmp/middle.png"]); assert.equal(p.data.avatarPreview, "/tmp/latest.png");
  pending[0].resolve({ user: { ...user(), avatarUrl: AVATAR } }); await flush();
  assert.deepEqual(calls.uploads.map(value => value.path), ["/tmp/first.png", "/tmp/latest.png"]);
  assert.equal(p.data.avatarPreview, "/tmp/latest.png");
  const finalAvatar = AVATAR.replace(/a{64}/, "c".repeat(64));
  pending[1].resolve({ user: { ...user(), avatarUrl: finalAvatar } }); await Promise.all([first, middle, latest]);
  assert.equal(peak, 1); assert.equal(identity().user.avatarUrl, finalAvatar);
  assert.equal(p.data.avatarPreview, ""); assert.equal(p.data.profileBusy, false);
  assert.deepEqual(calls.removed, ["/tmp/middle.png", "/tmp/first.png", "/tmp/latest.png"]);
});

test("a slower previous avatar inspection cannot replace a newer accepted choice", async () => {
  const old = deferred();
  const { p, calls } = fixture({ inspect: path => path.includes("old") ? old.promise : Promise.resolve() });
  p.beginAvatarChoice(); const first = p.chooseAvatar({ detail: { avatarUrl: "/tmp/old.png" } });
  p.beginAvatarChoice(); await p.chooseAvatar({ detail: { avatarUrl: "/tmp/new.png" } });
  old.resolve(); await first;
  assert.deepEqual(calls.uploads.map(value => value.path), ["/tmp/new.png"]);
  assert.deepEqual(calls.removed, ["/tmp/new.png", "/tmp/old.png"]);
});

test("a failed automatic avatar update retains its selection for one explicit retry without retry loops", async () => {
  let attempts = 0;
  const { p, calls } = fixture({ upload: async () => {
    if (++attempts === 1) throw new Error("network unavailable");
    return { user: { ...user(), avatarUrl: AVATAR } };
  } });
  p.beginAvatarChoice(); await p.chooseAvatar({ detail: { avatarUrl: "/tmp/retry.png" } }); await flush();
  assert.equal(calls.uploads.length, 1); assert.equal(p.data.avatarPreview, "/tmp/retry.png");
  assert.equal(p.data.profileCanRetry, true); assert.equal(p.data.profileBusy, false);
  const retrying = p.retryProfileSave(); p.retryProfileSave(); await retrying;
  assert.equal(calls.uploads.length, 2); assert.equal(p.data.avatarPreview, ""); assert.equal(p.data.profileCanRetry, false);
});

test("an older avatar success cannot clear a newer rejected nickname or submit it", async () => {
  const pending = deferred(); const { p, calls } = fixture({ review: true, upload: () => pending.promise });
  p.beginAvatarChoice(); const selecting = p.chooseAvatar({ detail: { avatarUrl: "/tmp/avatar.png" } }); await flush();
  p.nicknameInput(input(p, "微信未通过的昵称")); p.nicknameBlur(input(p, "微信未通过的昵称"));
  p.nicknameReview(review(p, false)); pending.resolve({ user: { ...user(), avatarUrl: AVATAR } }); await selecting;
  assert.match(p.data.profileError, /未通过/); assert.equal(p.data.nickname, "微信未通过的昵称");
  assert.equal(calls.patches.length, 0); assert.equal(calls.uploads[0].nickname, undefined);
});

test("session recovery into another identity discards queued edits instead of saving them for that account", async () => {
  const pending = deferred(); const { p, calls, changeUser } = fixture({ patch: () => pending.promise });
  const saving = finishNickname(p, "旧账号更新"); await flush();
  const queued = finishNickname(p, "旧账号后续更新"); changeUser(user("new-player", "新账号昵称"));
  pending.reject(Object.assign(new Error("recovered"), { code: "SESSION_RECOVERED" })); await Promise.all([saving, queued]);
  assert.deepEqual(calls.patches, ["旧账号更新"]); assert.equal(calls.updates.length, 0);
  assert.equal(p.data.user.id, "new-player"); assert.equal(p.data.nickname, "新账号昵称");
  assert.equal(p.data.nicknameDirty, false); assert.equal(p.data.profileCanRetry, false);
});

test("resuming the page serializes a fresh edit behind the previous generation's pending write", async () => {
  const pending = [];
  const { p, calls } = fixture({ patch: () => { const task = deferred(); pending.push(task); return task.promise; } });
  const previous = finishNickname(p, "离开前的昵称"); await flush();
  p.onHide(); p._active = true;
  const latest = finishNickname(p, "回来后的昵称"); await flush();
  assert.deepEqual(calls.patches, ["离开前的昵称"]); assert.equal(p.data.profileBusy, true);
  pending[0].resolve({ user: user("profile-player", "离开前的昵称") }); await flush();
  assert.deepEqual(calls.patches, ["离开前的昵称", "回来后的昵称"]);
  assert.equal(p.data.nickname, "回来后的昵称"); assert.equal(calls.updates.length, 0);
  pending[1].resolve({ user: user("profile-player", "回来后的昵称") }); await Promise.all([previous, latest]);
  assert.equal(calls.updates.length, 1); assert.equal(p.data.user.nickname, "回来后的昵称");
  assert.equal(p.data.profileBusy, false);
});

test("an invalid native final blur invalidates an older nickname review without needing another input event", async t => {
  for (const invalid of ["", "   ", "鸭".repeat(25)]) await t.test(JSON.stringify(invalid), async () => {
    const { p, calls } = fixture({ review: true });
    p.nicknameInput(input(p, "原审核候选")); p.nicknameBlur(input(p, "原审核候选"));
    const previousRevision = p._nicknameDraftRevision;
    p.nicknameBlur(input(p, invalid));
    const invalidMessage = p.data.profileError;
    assert.ok(invalidMessage); assert.ok(p._nicknameDraftRevision > previousRevision);
    await p.nicknameReview(review(p, true));
    assert.equal(calls.patches.length, 0); assert.equal(calls.updates.length, 0);
    assert.equal(p.data.nickname, invalid); assert.equal(p.data.profileError, invalidMessage);
    assert.equal(p._readyNickname, null); assert.equal(p._nicknameReviewCount, 0);
    p.nicknameBlur(input(p, "新的有效昵称")); await p.nicknameReview(review(p, true));
    assert.deepEqual(calls.patches, ["新的有效昵称"]); assert.equal(p.data.profileError, "");
  });
});
