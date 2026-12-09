const test = require("node:test");
const assert = require("node:assert/strict");
const { load, page } = require("./helpers");
const ONE_PIXEL_PNG = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+a0uUAAAAASUVORK5CYII=";

test("binding images are temporary PNGs with ticket-free filenames", async () => {
  const writes = [], removals = [];
  const image = load("utils/binding-image.js", {}, { wx: {
    env: { USER_DATA_PATH: "/temporary" },
    getFileSystemManager: () => ({
      writeFile(options) { writes.push(options); options.success(); },
      unlink(options) { removals.push(options.filePath); },
    }),
  } });
  const result = await image.create({ qrText: "https://example.test/bind?ticket=secret", expiresAt: new Date(Date.now() + 60000).toISOString(), qrPngBase64: ONE_PIXEL_PNG });
  assert.match(result.path, /^\/temporary\/leqi-binding-\d+-\d+\.png$/);
  assert.equal(writes[0].encoding, "base64");
  image.remove(result.path);
  assert.equal(removals[0], result.path);
  await assert.rejects(image.create({ expiresAt: new Date(0).toISOString(), qrPngBase64: ONE_PIXEL_PNG }), /过期/);
  await assert.rejects(image.create({ expiresAt: new Date(Date.now() + 60000).toISOString(), qrPngBase64: "data:image/png;base64," + ONE_PIXEL_PNG }), /无效/);
  assert.equal(writes.length, 1);
});

function pageFixture(api, image, globals) {
  const identity = { accessToken: "mini", user: { id: "u1", nickname: "甲", phoneVerified: true } };
  return page({
    "../../utils/api": Object.assign({ leaderboard: async () => ({ items: [], me: null }) }, api),
    "../../utils/session": {
      load: () => identity,
      updateUser(user) { identity.user = user; },
    },
    "../../utils/binding-image": image || { create: async () => ({ path: "/qr.png", expiresAt: Date.now() + 60000 }), remove() {} },
  }, globals);
}

function pollFixture(api, options = {}) {
  let time = 0;
  let interval;
  let modal;
  const removed = [];
  const p = pageFixture({ binding: async () => ({}), ...api }, {
    create: async () => ({ path: "/qr.png", expiresAt: time + (options.validFor ?? 60000) }),
    remove: path => removed.push(path),
  }, {
    Date: { now: () => time },
    setInterval(fn) { interval = fn; return fn; },
    clearInterval(id) { if (id === interval) interval = undefined; },
    wx: { showShareMenu() {}, showModal(value) { modal = value; } },
  });
  p.syncIdentity();
  return {
    p, removed, modal: () => modal, hasInterval: () => Boolean(interval),
    async startBinding() {
      await p.createBinding();
      await new Promise(resolve => setImmediate(resolve));
    },
    async tick(at) {
      time = at;
      await interval?.();
    },
  };
}

const bindingStatus = rokidBound => ({ user: { id: "u1", nickname: "甲", phoneVerified: true }, rokidBound });

test("navigator device binding is recognized, unlinked through its own endpoint, and can be scanned again", async () => {
  let bound = false, deviceUnlinks = 0;
  const { p, tick, startBinding, modal } = pollFixture({
    me: async () => ({ ...bindingStatus(false), deviceBound: bound, bound }),
    unlinkDevice: async () => { deviceUnlinks++; bound = false; },
    unlinkRokid: async () => assert.fail("a device binding does not need a Rokid account"),
  });
  await startBinding();
  bound = true;
  await tick(2000);
  assert.equal(p.data.glassesBound, true);
  assert.equal(p.data.bindingMode, "device");
  assert.equal(p.data.notice, "眼镜绑定成功");
  assert.equal(p.data.qrPath, "");
  p.confirmUnlink();
  await modal().success({ confirm: true });
  assert.equal(deviceUnlinks, 1);
  assert.equal(p.data.glassesBound, false);
  assert.equal(p.data.bindingMode, null);
  await startBinding();
  assert.equal(p.data.qrPath, "/qr.png");
  p.onHide();
});

test("binding refreshes automatically, allows explicit unlink, and can display a new QR", async () => {
  let bound = false, checks = 0, created = 0, unlinks = 0;
  const { p, tick, startBinding, removed, modal, hasInterval } = pollFixture({
    binding: async () => { created++; return {}; },
    me: async () => { checks++; return bindingStatus(bound); },
    unlinkRokid: async () => { unlinks++; bound = false; },
  });
  await startBinding();
  assert.equal(p.data.qrPath, "/qr.png");
  assert.equal(checks, 1);
  bound = true;
  await tick(2000);
  assert.equal(checks, 2);
  assert.equal(p.data.glassesBound, true);
  assert.equal(p.data.notice, "眼镜绑定成功");
  assert.equal(p.data.qrPath, "");
  assert.deepEqual(removed, ["/qr.png"]);
  assert.equal(hasInterval(), false);

  p.confirmUnlink();
  assert.equal(unlinks, 0);
  await modal().success({ confirm: true });
  assert.equal(unlinks, 1);
  assert.equal(p.data.glassesBound, false);
  await startBinding();
  assert.equal(created, 2);
  assert.equal(p.data.qrPath, "/qr.png");
  p.onHide();
});

test("binding poll never overlaps and ignores a late confirmation after a page hide", async () => {
  let resolve;
  let checks = 0;
  const { p, tick, startBinding, hasInterval } = pollFixture({
    me() { checks++; return new Promise(done => { resolve = done; }); },
  });
  await startBinding();
  await tick(2000);
  assert.equal(checks, 1);
  p.onHide();
  resolve(bindingStatus(true));
  await new Promise(done => setImmediate(done));
  assert.equal(hasInterval(), false);
  assert.equal(p.data.glassesBound, false);
  assert.equal(p.data.qrPath, "");
});

test("an already-claimed QR can become bound just after the on-screen code expires", async () => {
  let bound = false;
  const { p, tick, startBinding, removed, hasInterval } = pollFixture({ me: async () => bindingStatus(bound) }, { validFor: 900 });
  await startBinding();
  await tick(1000);
  assert.equal(p.data.qrExpired, true);
  assert.deepEqual(removed, ["/qr.png"]);
  bound = true;
  await tick(2000);
  assert.equal(p.data.glassesBound, true);
  assert.equal(p.data.qrExpired, false);
  assert.equal(hasInterval(), false);
});

test("a hidden page does not create a QR file from an in-flight response", async () => {
  let resolveBinding, creates = 0;
  const p = pageFixture({ binding: () => new Promise(resolve => { resolveBinding = resolve; }) }, {
    create: async () => { creates++; return { path: "/qr.png", expiresAt: Date.now() + 60000 }; }, remove() {},
  });
  p.syncIdentity();
  const pending = p.createBinding();
  p.onHide();
  resolveBinding({ qrPngBase64: ONE_PIXEL_PNG });
  await pending;
  assert.equal(creates, 0);
  assert.equal(p.data.qrPath, "");
  assert.equal(p.data.busy, false);
});

test("expiry clears the QR image and removes its file", () => {
  const removed = [];
  const p = pageFixture({}, { remove: value => removed.push(value) });
  p._image = { path: "/qr.png", expiresAt: Date.now() - 1 };
  p.data.qrPath = "/qr.png";
  p.updateCountdown();
  assert.equal(p.data.qrPath, "");
  assert.equal(p.data.qrExpired, true);
  assert.deepEqual(removed, ["/qr.png"]);
});

test("phone verification submits only the authorized WeChat code", async () => {
  const codes = [];
  const p = pageFixture({ phone: async code => { codes.push(code); return { user: { id: "u1", nickname: "甲", phoneVerified: true } }; } });
  p.data.user = { id: "u1", phoneVerified: false };
  await p.authorizePhone({ detail: { phoneNumber: "13800000000" } });
  assert.equal(codes.length, 0);
  await p.authorizePhone({ detail: { code: "authorized-code", phoneNumber: "ignored" } });
  assert.deepEqual(codes, ["authorized-code"]);
});

test("an account already linked to Rokid does not generate another QR", async () => {
  let qrRequests = 0;
  const p = pageFixture({
    me: async () => ({ user: { id: "u1", phoneVerified: true }, rokidBound: true }),
    binding: async () => { qrRequests++; },
  });
  await p.refreshIdentity();
  await p.createBinding();
  assert.equal(p.data.glassesBound, true);
  assert.equal(qrRequests, 0);
});

test("unlink awaits an explicit confirmation and keeps the bound state on failure", async () => {
  let modal;
  let attempts = 0;
  const p = pageFixture({
    unlinkRokid: async () => { if (++attempts === 1) throw new Error("暂时无法连接"); },
  }, undefined, { wx: { showShareMenu() {}, showModal(options) { modal = options; } } });
  p.syncIdentity();
  p.setData({ glassesBound: true, bindingMode: "rokid" });

  p.confirmUnlink();
  await modal.success({ confirm: false });
  assert.equal(attempts, 0);
  p.confirmUnlink();
  await modal.success({ confirm: true });
  assert.equal(p.data.glassesBound, true);
  assert.equal(p.data.error, "暂时无法连接");
  p.confirmUnlink();
  await modal.success({ confirm: true });
  assert.equal(p.data.glassesBound, false);
});
