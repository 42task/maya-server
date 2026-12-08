const api = require("../../utils/api");
const session = require("../../utils/session");
const adminAuth = require("../../utils/admin-auth");

const TERMINAL = ["confirmed", "cancelled", "consumed", "expired"];
const STATUSES = ["pending", "scanned"].concat(TERMINAL);
const STATUS_TEXT = {
  confirmed: "已确认登录，请回到电脑继续。",
  cancelled: "已取消本次登录。",
  consumed: "本次登录请求已使用，请回到电脑查看。",
  expired: "本次登录请求已过期，请重新扫描电脑二维码。",
};

Page({
  data: {
    challengeValid: false,
    user: null,
    identityReady: false,
    permissionDenied: false,
    busy: false,
    ready: false,
    status: "",
    origin: "",
    confirmationCode: "",
    secondsRemaining: 0,
    error: "",
    notice: "",
  },

  onLoad(options) {
    // Keep the challenge only in this page instance, never storage or referrals.
    this._challengeId = adminAuth.parseScene(options && options.scene);
    this._expectedOrigin = adminAuth.expectedOrigin();
    this._revision = 0;
    this._active = false;
    this._destroyed = false;
    this._identityUserId = "";
    this._scanUserId = "";
    this._expiresMs = 0;
    const challengeValid = !!this._challengeId && !!this._expectedOrigin;
    this.setData({ challengeValid, error: challengeValid ? "" : "登录请求无效，请重新扫描电脑二维码。" });
    this.hideSharing();
  },
  onShow() {
    this._active = true;
    this.hideSharing();
    if (!this.data.challengeValid || TERMINAL.includes(this.data.status)) return;
    this.setData({ identityReady: false, permissionDenied: false });
    const identity = session.load();
    this.setData({ user: identity ? identity.user : null });
    if (identity) return this.verifyIdentity();
  },
  onHide() { this.stop(); },
  onUnload() {
    this._destroyed = true;
    this.stop();
    this._challengeId = "";
  },
  hideSharing() {
    if (typeof wx.hideShareMenu === "function")
      wx.hideShareMenu({ menus: ["shareAppMessage", "shareTimeline"], fail() {} });
  },
  stop() {
    this._active = false;
    this._revision++;
    this._identityUserId = "";
    this.clearScan();
    if (!this._destroyed) this.setData({ identityReady: false, busy: false });
  },
  current(revision) {
    return this._active && !this._destroyed && this._revision === revision;
  },
  clearScan() {
    clearInterval(this._timer);
    this._timer = null;
    this._scanUserId = "";
    this._expiresMs = 0;
    if (!this._destroyed)
      this.setData({ ready: false, origin: "", confirmationCode: "", secondsRemaining: 0 });
  },
  terminal(status) {
    this.clearScan();
    this.setData({ status, notice: STATUS_TEXT[status] || "请求状态已更新，请重新核验后操作。" });
  },
  fail(error) {
    this.clearScan();
    let message = error && error.message || "操作未完成，请重新点击核验。";
    if (error && error.code === "SESSION_RECOVERED") {
      this._identityUserId = "";
      this.setData({ user: session.load() ? session.load().user : null, identityReady: false });
      message = "登录已恢复。请点击核验微信身份，再次操作。";
    } else if (error && error.status === 403) {
      message = "当前微信账号没有本次管理登录的权限，请联系管理员。";
    } else if (error && error.status === 410) {
      this.terminal("expired");
      message = STATUS_TEXT.expired;
    } else if (error && (error.status === 404 || error.status === 409)) {
      message = "本次登录请求已改变或失效，请重新扫描电脑二维码。";
    }
    this.setData({ error: message, permissionDenied: !!error && error.status === 403 });
  },
  async run(work, keepScan) {
    if (!this._active || this.data.busy || !this.data.challengeValid || TERMINAL.includes(this.data.status)) return;
    const revision = ++this._revision;
    if (!keepScan) this.clearScan();
    this.setData({ busy: true, error: "", notice: "" });
    try { await work(revision); }
    catch (error) { if (this.current(revision)) this.fail(error); }
    finally { if (this.current(revision)) this.setData({ busy: false }); }
  },
  async fetchIdentity(revision) {
    if (!session.load()) {
      if (this.current(revision)) this.setData({ user: null, identityReady: false });
      return null;
    }
    const result = await api.me();
    if (!this.current(revision)) return null;
    const identity = session.load();
    const user = result && result.user;
    if (!identity || !user || user.id !== identity.user.id || typeof user.phoneVerified !== "boolean")
      throw new Error("微信身份未能核实，请重新登录后再试。");
    session.updateUser(user);
    this._identityUserId = user.id;
    this.setData({ user, identityReady: true });
    return user;
  },
  verifyIdentity() {
    return this.run(revision => this.fetchIdentity(revision));
  },
  login() {
    return this.run(async revision => {
      await session.login(false);
      if (this.current(revision)) await this.fetchIdentity(revision);
    });
  },
  authorizePhone(event) {
    if (!this._active || this.data.busy || !this.data.identityReady || !this.data.user || this.data.user.phoneVerified) return;
    const code = event.detail && event.detail.code;
    if (typeof code !== "string" || !code) {
      this.setData({ error: "请通过微信授权手机号后，再核验本次登录。" });
      return;
    }
    return this.run(async revision => {
      await api.phone(code);
      // Re-read /me; an auth/phone response or old cached flag is not enough.
      if (this.current(revision)) await this.fetchIdentity(revision);
    });
  },
  scan() {
    if (!this.data.identityReady || !this.data.user || !this.data.user.phoneVerified) return;
    return this.run(async revision => {
      const user = await this.fetchIdentity(revision);
      if (!user || !this.current(revision)) return;
      if (!user.phoneVerified) throw new Error("请先通过微信验证手机号。");
      const result = await adminAuth.scan(this._challengeId);
      if (!this.current(revision)) return;
      if (session.load()?.user.id !== user.id) throw new Error("微信身份已变化，请重新核验。");
      if (!result || !STATUSES.includes(result.status)) throw new Error("登录请求校验失败，请重新扫描电脑二维码。");
      if (TERMINAL.includes(result.status)) { this.terminal(result.status); return; }
      if (result.status !== "scanned") {
        this.setData({ status: result.status, notice: "尚未完成管理员核验，请重新点击核验。" });
        return;
      }
      const expiresMs = Date.parse(result.expiresAt);
      if (!Number.isFinite(expiresMs)) throw new Error("登录请求有效期无效，请重新扫描电脑二维码。");
      if (expiresMs <= Date.now()) { this.terminal("expired"); return; }
      if (result.origin !== this._expectedOrigin) throw new Error("登录请求来源不匹配，已停止确认。请重新扫描电脑二维码。");
      if (typeof result.confirmationCode !== "string" || !/^\d{6}$/.test(result.confirmationCode))
        throw new Error("登录确认码无效，请重新扫描电脑二维码。");
      this._scanUserId = user.id;
      this._expiresMs = expiresMs;
      this.setData({ ready: true, permissionDenied: false, status: "scanned", origin: result.origin, confirmationCode: result.confirmationCode });
      this.tick();
      if (this.data.ready) this._timer = setInterval(() => this.tick(), 1000);
    });
  },
  tick() {
    if (!this._active || !this._expiresMs) return;
    const secondsRemaining = Math.max(0, Math.ceil((this._expiresMs - Date.now()) / 1000));
    if (!secondsRemaining) this.terminal("expired");
    else this.setData({ secondsRemaining });
  },
  confirmLogin() { return this.decide(true); },
  cancelLogin() { return this.decide(false); },
  decide(approved) {
    if (!this._active || this.data.busy || !this.data.ready || this.data.status !== "scanned") return;
    if (this._expiresMs <= Date.now()) { this.terminal("expired"); return; }
    const identity = session.load();
    if (!identity || this._scanUserId !== identity.user.id || this._identityUserId !== identity.user.id || !this.data.user?.phoneVerified) {
      this.clearScan();
      this.setData({ identityReady: false, error: "微信身份已变化，请重新核验后操作。" });
      return;
    }
    return this.run(async revision => {
      const result = await adminAuth.confirm(this._challengeId, approved);
      if (!this.current(revision)) return;
      if (!result || !STATUSES.includes(result.status) || !Number.isFinite(Date.parse(result.expiresAt)))
        throw new Error("登录结果未能确认，请重新核验请求状态。");
      this.terminal(result.status);
    }, true);
  },
  goHome() {
    wx.reLaunch({ url: "/pages/index/index" });
  },
});
