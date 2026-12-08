const test = require("node:test");
const assert = require("node:assert/strict");
const { load } = require("./helpers");
const { ApiError } = require("../utils/transport");
const LEGACY = "https://g.4mr.cn/api/v1/avatars/" + "a".repeat(64) + ".webp";
const COS = "https://unit-avatars-1250000000.cos.ap-test-region.myqcloud.com";
const UPLOAD_ID = "a".repeat(32);
const MAX = 2097152;
const cosAvatar = (id = "123") => COS + "/avatars/" + id + "/" + "b".repeat(64) + ".webp";
const plain = value => JSON.parse(JSON.stringify(value));
const deferred = () => { let resolve, reject; const promise = new Promise((ok, no) => { resolve = ok; reject = no; }); return { promise, resolve, reject }; };
const settle = () => new Promise(resolve => setImmediate(resolve));

function fixture(options = {}) {
  const clock = { now: Date.parse("2026-12-08T08:00:00.000Z") };
  let identity = { accessToken: "unit-original-token", user: { id: options.userId || "123" } };
  let failure = options.failure || null;
  const calls = { api: [], uploads: [], logins: [], events: [] };
  const ticket = () => ({ uploadId: UPLOAD_ID, url: COS + "/", expiresAt: new Date(clock.now + 300000).toISOString(), maxBytes: MAX,
    formFields: { key: "avatar-uploads/" + identity.user.id + "/" + UPLOAD_ID, success_action_status: "204",
      policy: "unit-policy", "q-sign-algorithm": "opaque-server-algorithm", "q-key-time": "opaque-server-range", "q-signature": "unit-signature", "x-cos-security-token": "unit-temporary-token" } });
  const savedUser = () => ({ id: identity.user.id, nickname: "昵称", phoneVerified: false, avatarUrl: cosAvatar(identity.user.id) });
  const session = {
    load: () => identity,
    async login(force) { calls.logins.push(force); if (force) identity = { ...identity, accessToken: "unit-recovered-token" }; return identity; },
  };
  const transport = {
    ApiError,
    async send(path, value) {
      calls.api.push({ path, ...value });
      const stage = path.endsWith("/complete") ? "complete" : "init";
      calls.events.push(stage);
      if (failure && failure.stage === stage) throw new ApiError("unit API failure", failure.status, failure.code);
      if (stage === "init") return options.init ? options.init(ticket(), value.data) : ticket();
      return options.complete ? options.complete(savedUser()) : { user: savedUser() };
    },
  };
  const request = load("utils/request.js", { "./session": session, "./transport": transport });
  const helper = load("utils/profile.js", {
    "./config": { API_BASE: "https://g.4mr.cn/api/v1", REQUEST_TIMEOUT: 15000, AVATAR_COS_ORIGIN: options.cosOrigin === undefined ? COS : options.cosOrigin },
    "./session": session, "./transport": { ApiError }, "./request": request,
  }, {
    Date: class extends Date { static now() { return clock.now; } },
    wx: {
      getFileSystemManager: () => ({
        getFileInfo(value) { if (options.fileInfo) options.fileInfo(value); else value.success({ size: options.size ?? MAX }); },
        unlink() {},
      }),
      getImageInfo(value) { value.success({ type: "png", width: 2048, height: 2048, ...options.image }); },
      uploadFile(value) {
        calls.uploads.push(value); calls.events.push("cos");
        if (options.cos) options.cos(value);
        else if (options.networkFailure) value.fail();
        else value.success(options.cosResponse || { statusCode: 204, data: "<PostResponse/>" });
      },
    },
  });
  return { helper, calls, ticket, savedUser, clock, setFailure(value) { failure = value; },
    changeIdentity(id) { identity = { ...identity, user: { id } }; } };
}

const avatarFile = "/tmp/unit-avatar.png";

test("explicit avatar save performs authenticated init, credential-only COS POST, then authenticated complete in order", async () => {
  const { helper, calls } = fixture();
  const result = await helper.uploadAvatar(avatarFile, " 新昵称 ");
  assert.deepEqual(calls.events, ["init", "cos", "complete"]);
  assert.equal(calls.api[0].path, "/me/avatar/uploads");
  assert.deepEqual(plain(calls.api[0].data), { size: MAX, nickname: "新昵称" });
  assert.equal(calls.api[0].token, "unit-original-token"); assert.equal(calls.api[0].method, "POST");
  const upload = calls.uploads[0];
  assert.equal(upload.url, COS + "/"); assert.equal(upload.name, "file"); assert.equal(upload.filePath, avatarFile);
  assert.deepEqual(Object.keys(upload.header), []);
  assert.equal(upload.formData.key, "avatar-uploads/123/" + UPLOAD_ID);
  assert.equal(upload.formData.success_action_status, "204"); assert.equal(upload.formData["q-key-time"], "opaque-server-range");
  assert.equal(upload.formData.Authorization, undefined); assert.equal(upload.formData.Cookie, undefined);
  assert.equal(calls.api[1].path, "/me/avatar/uploads/" + UPLOAD_ID + "/complete");
  assert.deepEqual(plain(calls.api[1].data), {}); assert.equal(calls.api[1].token, "unit-original-token");
  assert.equal(result.user.avatarUrl, cosAvatar()); assert.equal(calls.uploads.length, 1);
});

test("avatar-only init omits nickname, and image inspection returns the exact byte size", async () => {
  const { helper, calls } = fixture({ size: 12345 });
  assert.equal((await helper.inspectAvatar(avatarFile)).size, 12345);
  await helper.uploadAvatar(avatarFile);
  assert.deepEqual(plain(calls.api[0].data), { size: 12345 });
  assert.equal(calls.uploads[0].formData.nickname, undefined);
});

test("server-provided COS Content-Type metadata stays in the form and never becomes the multipart HTTP header", async () => {
  const { helper, calls } = fixture({ init: ticket => ({ ...ticket, formFields: { ...ticket.formFields, "Content-Type": "image/png" } }) });
  await helper.uploadAvatar(avatarFile);
  assert.equal(calls.uploads[0].formData["Content-Type"], "image/png");
  assert.deepEqual(Object.keys(calls.uploads[0].header), []);
  assert.equal(calls.uploads[0].name, "file"); assert.equal(calls.uploads[0].formData.file, undefined);
  assert.deepEqual(calls.events, ["init", "cos", "complete"]);
});

test("oversized, unsupported, excessive-dimension and non-local files cannot even request upload credentials", async () => {
  for (const options of [{ size: MAX + 1 }, { size: 0 }, { image: { type: "gif" } }, { image: { type: "svg" } },
    { image: { type: "heif" } }, { image: { width: 4097, height: 1 } }, { image: { width: 2049, height: 2048 } }]) {
    const { helper, calls } = fixture(options);
    await assert.rejects(helper.uploadAvatar(avatarFile)); assert.equal(calls.api.length, 0); assert.equal(calls.uploads.length, 0);
  }
  const { helper, calls } = fixture();
  await assert.rejects(helper.uploadAvatar("https://other.example/photo.png")); assert.equal(calls.api.length, 0);
});

test("malformed init tickets never reach COS or complete", async () => {
  const mutations = [
    t => ({ ...t, uploadId: "A".repeat(32) }), t => ({ ...t, uploadId: "a".repeat(31) }),
    t => ({ ...t, url: COS }), t => ({ ...t, url: COS + "/other" }), t => ({ ...t, url: COS + "/?signed=bad" }),
    t => ({ ...t, url: COS.replace("unit-avatars", "another-avatars") + "/" }),
    t => ({ ...t, maxBytes: MAX + 1 }), t => ({ ...t, expiresAt: "not-ISO" }),
    t => ({ ...t, expiresAt: "2026-12-08T07:59:59.000Z" }), t => ({ ...t, expiresAt: "2026-12-08T08:10:00.000Z" }),
    t => ({ ...t, formFields: { ...t.formFields, key: "avatar-uploads/456/" + UPLOAD_ID } }),
    t => ({ ...t, formFields: { ...t.formFields, key: "avatars/123/" + UPLOAD_ID } }),
    t => ({ ...t, formFields: { ...t.formFields, success_action_status: "200" } }),
    t => ({ ...t, formFields: { ...t.formFields, policy: 123 } }),
    t => ({ ...t, formFields: { ...t.formFields, policy: "x".repeat(16385) } }),
    t => ({ ...t, formFields: { ...t.formFields, policy: "contains\ncontrol" } }),
    t => ({ ...t, formFields: { ...t.formFields, Authorization: "forbidden" } }),
    t => ({ ...t, formFields: { ...t.formFields, Cookie: "forbidden" } }),
    t => ({ ...t, formFields: { ...t.formFields, file: "conflicting-binary-field" } }),
    t => ({ ...t, formFields: { ...t.formFields, constructor: "forbidden" } }),
    t => ({ ...t, formFields: { ...t.formFields, ...Object.fromEntries(Array.from({ length: 17 }, (_, i) => ["extra" + i, "value"])) } }),
    t => ({ ...t, formFields: { ...t.formFields, policy: "x".repeat(16384), one: "x".repeat(16384) } }),
  ];
  for (const mutate of mutations) {
    const { helper, calls } = fixture({ init: t => mutate(t) });
    await assert.rejects(helper.uploadAvatar(avatarFile));
    assert.equal(calls.api.length, 1); assert.equal(calls.uploads.length, 0);
  }
});

test("COS accepts native 2xx responses without treating XML, an empty body or a 200 response as JSON", async () => {
  for (const [statusCode, data] of [[200, "<PostResponse/>"], [201, "non-JSON"], [204, ""]]) {
    const { helper, calls } = fixture({ cosResponse: { statusCode, data } });
    assert.equal((await helper.uploadAvatar(avatarFile)).user.id, "123");
    assert.deepEqual(calls.events, ["init", "cos", "complete"]);
  }
});

test("COS failures and native network errors never trigger complete, mini login recovery or a retry", async () => {
  for (const options of [{ cosResponse: { statusCode: 401 } }, { cosResponse: { statusCode: 403 } },
    { cosResponse: { statusCode: 500 } }, { cosResponse: { statusCode: 302 } }, { networkFailure: true }]) {
    const { helper, calls } = fixture(options);
    await assert.rejects(helper.uploadAvatar(avatarFile));
    assert.equal(calls.api.length, 1); assert.equal(calls.uploads.length, 1);
    assert.equal(calls.logins.filter(Boolean).length, 0);
  }
});

test("an API 401 at init or complete uses real write-helper recovery but never replays any stage", async () => {
  for (const stage of ["init", "complete"]) {
    const { helper, calls, setFailure } = fixture({ failure: { stage, status: 401, code: "LOGIN_REQUIRED" } });
    await assert.rejects(helper.uploadAvatar(avatarFile), error => error.code === "SESSION_RECOVERED");
    assert.equal(calls.api.filter(call => (call.path.endsWith("/complete") ? "complete" : "init") === stage).length, 1);
    assert.equal(calls.uploads.length, stage === "init" ? 0 : 1); assert.equal(calls.logins.filter(Boolean).length, 1);
    const oldInits = calls.api.filter(call => !call.path.endsWith("/complete")).length;
    setFailure(null); await helper.uploadAvatar(avatarFile);
    assert.equal(calls.api.filter(call => !call.path.endsWith("/complete")).length, oldInits + 1);
  }
});

test("API network, expired, missing and busy errors fail the current save without retrying", async () => {
  for (const stage of ["init", "complete"]) for (const [status, code] of [[0, "NETWORK_ERROR"], [422, "AVATAR_UPLOAD_EXPIRED"],
    [404, "AVATAR_UPLOAD_NOT_FOUND"], [503, "AVATAR_BUSY"], [413, "AVATAR_TOO_LARGE"], [415, "UNSUPPORTED_AVATAR_TYPE"],
    [422, "INVALID_AVATAR"], [422, "INVALID_NICKNAME"], [429, "TOO_MANY_REQUESTS"]]) {
    const { helper, calls } = fixture({ failure: { stage, status, code } });
    await assert.rejects(helper.uploadAvatar(avatarFile), error => error.code === code);
    assert.equal(calls.api.length, stage === "init" ? 1 : 2);
    assert.equal(calls.uploads.length, stage === "init" ? 0 : 1); assert.equal(calls.logins.filter(Boolean).length, 0);
  }
});

test("owner or page-generation changes during inspection prevent init", async () => {
  for (const changedUser of [false, true]) {
    let inspect, active = true;
    const f = fixture({ fileInfo(value) { inspect = value; } });
    const saving = f.helper.uploadAvatar(avatarFile, undefined, { userId: "123", isCurrent: () => active });
    if (changedUser) f.changeIdentity("456"); else active = false;
    inspect.success({ size: 100 });
    await assert.rejects(saving, error => error.code === "STALE_PROFILE");
    assert.equal(f.calls.api.length, 0); assert.equal(f.calls.uploads.length, 0);
  }
});

test("hiding or changing accounts at init, COS or complete prevents every subsequent stage or result", async () => {
  for (const stage of ["init", "cos", "complete"]) for (const changedUser of [false, true]) {
    const pending = deferred(); let nativeUpload, active = true;
    const f = fixture({
      init: stage === "init" ? () => pending.promise : undefined,
      cos: stage === "cos" ? value => { nativeUpload = value; } : undefined,
      complete: stage === "complete" ? () => pending.promise : undefined,
    });
    const saving = f.helper.uploadAvatar(avatarFile, undefined, { userId: "123", isCurrent: () => active });
    await settle();
    const initialTicket = f.ticket(), saved = f.savedUser();
    if (changedUser) f.changeIdentity("456"); else active = false;
    if (stage === "init") pending.resolve(initialTicket);
    else if (stage === "cos") nativeUpload.success({ statusCode: 204, data: "" });
    else pending.resolve({ user: saved });
    await assert.rejects(saving, error => error.code === "STALE_PROFILE");
    assert.equal(f.calls.uploads.length, stage === "init" ? 0 : 1);
    assert.equal(f.calls.api.filter(call => call.path.endsWith("/complete")).length, stage === "complete" ? 1 : 0);
  }
});

test("a ticket that expires during COS transfer cannot start complete", async () => {
  let nativeUpload;
  const f = fixture({ cos(value) { nativeUpload = value; } });
  const saving = f.helper.uploadAvatar(avatarFile); await settle();
  f.clock.now += 300001; nativeUpload.success({ statusCode: 204, data: "" });
  await assert.rejects(saving, error => error.code === "AVATAR_UPLOAD_EXPIRED");
  assert.equal(f.calls.api.length, 1);
});

test("complete must return the same owner and the exact public COS avatar path, never a raw private object or legacy URL", async () => {
  const invalid = [
    () => null, u => ({ user: { ...u, id: "456" } }), u => ({ user: { ...u, avatarUrl: LEGACY } }),
    u => ({ user: { ...u, avatarUrl: cosAvatar("456") } }),
    u => ({ user: { ...u, avatarUrl: COS + "/avatar-uploads/123/" + UPLOAD_ID } }),
    u => ({ user: { ...u, avatarUrl: u.avatarUrl + "?token=forbidden" } }),
  ];
  for (const complete of invalid) {
    const { helper, calls } = fixture({ complete });
    await assert.rejects(helper.uploadAvatar(avatarFile)); assert.deepEqual(calls.events, ["init", "cos", "complete"]);
  }
});

test("the direct upload path preserves owner IDs beyond Number precision", async () => {
  const id = "900719925474099312345678901234567890";
  const { helper, calls } = fixture({ userId: id });
  const result = await helper.uploadAvatar(avatarFile);
  assert.equal(calls.uploads[0].formData.key, "avatar-uploads/" + id + "/" + UPLOAD_ID);
  assert.equal(result.user.id, id); assert.equal(result.user.avatarUrl, cosAvatar(id));
});

test("COS remains disabled until its exact origin is configured while legacy API avatars still work", () => {
  const { helper } = fixture({ cosOrigin: "" });
  assert.equal(helper.avatarSrc(cosAvatar()), helper.FALLBACK_AVATAR); assert.equal(helper.avatarSrc(LEGACY), LEGACY);
});

test("the configured COS avatar path preserves positive user IDs as strings including values beyond Number precision", () => {
  const { helper } = fixture();
  for (const id of ["1", "900719925474099312345678901234567890"]) {
    const url = cosAvatar(id); assert.equal(helper.avatarSrc(url), url);
    const result = helper.readUser({ user: { id, nickname: "昵称", phoneVerified: false, avatarUrl: url } }, id);
    assert.equal(result.id, id); assert.equal(result.avatarUrl, url);
  }
  assert.equal(helper.avatarSrc(LEGACY), LEGACY);
});

test("COS rejects other hosts, signed or variant URLs and every noncanonical path", () => {
  const { helper } = fixture(); const url = cosAvatar();
  const invalid = [null, url.replace("unit-avatars", "another-avatars"), url.replace("ap-test-region", "ap-other-region"),
    url.replace("https://", "http://"), url.replace(".com/", ".com.evil.example/"), url.replace(".com/", ".com:443/"),
    url.replace("https://", "https://name@"), url + "?signature=forbidden", url + "#fragment", url + "?", url + "#", url + "/extra",
    cosAvatar("0"), cosAvatar("01"), cosAvatar("-1"), cosAvatar("1.0"), cosAvatar("1e2"), cosAvatar("%31"),
    cosAvatar("123/.."), cosAvatar("123/%2e%2e"), url.replace("/avatars/", "/avatars//"), url.replace("/avatars/", "/other/"),
    url.replace("b".repeat(64), "B".repeat(64)), url.replace(".webp", ".png")];
  for (const value of invalid) assert.equal(helper.avatarSrc(value), helper.FALLBACK_AVATAR);
});

test("a malformed or wildcard COS configuration cannot grant an external origin", () => {
  for (const origin of ["https://*.myqcloud.com", "https://arbitrary.example", COS + "/", COS + "?token=value", COS + "#fragment", COS.replace("https://", "http://")]) {
    const { helper } = fixture({ cosOrigin: origin });
    assert.equal(helper.avatarSrc(origin + "/avatars/1/" + "b".repeat(64) + ".webp"), helper.FALLBACK_AVATAR);
    assert.equal(helper.avatarSrc(cosAvatar()), helper.FALLBACK_AVATAR);
  }
});
