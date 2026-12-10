const api = require("../../utils/api");
const session = require("../../utils/session");
const invites = require("../../utils/invites");
const profile = require("../../utils/profile");
const homeTab = require("../../utils/home-tab");
const { parseDesk, encodeDesk } = require("../../utils/desk-share");

function timelinePreview(options) {
  if (Number(options && options.scene) === 1154) return true;
  try {
    const entry = typeof wx.getEnterOptionsSync === "function" ? wx.getEnterOptionsSync() :
      typeof wx.getLaunchOptionsSync === "function" ? wx.getLaunchOptionsSync() : {};
    return Number(entry.scene) === 1154;
  } catch (_) { return false; }
}
const errorMessage = error => error && error.message || "操作未完成，请重试";

Page({
  data: { card: null, shareDesk: null, owner: false, singlePage: false, loading: false, busy: false,
    error: "", notice: "", canRetry: false, canCreate: false, canShare: false },
  onLoad(options) {
    this._active = true;
    this._revision = (this._revision || 0) + 1;
    this._ref = invites.valid(options && options.ref) ? options.ref.toLowerCase() : "";
    this._invalidRef = !!(options && options.ref !== undefined && !this._ref);
    // Only the original, server-confirmed card can carry an incoming snapshot.
    this._incomingDesk = this._ref ? parseDesk(options.desk) : null;
    this._period = options?.period === "week" ? "week" : "all";
    this._metric = ["likes", "invites"].includes(options?.metric) ? options.metric : "score";
    this._cover = null;
    const singlePage = timelinePreview(options);
    this.setData({ singlePage, card: null, shareDesk: null, owner: false, loading: false, busy: false, error: "", notice: "" });
    if (this._invalidRef) this.setData({ error: "分享链接无效，请朋友重新分享" });
    return this.loadView();
  },
  onShow() {
    const singlePage = timelinePreview();
    if (this._active && this.data.singlePage === singlePage) return Promise.resolve();
    this._active = true;
    this._revision++;
    this._shareMenuVisible = undefined;
    this._cover = null;
    this.setData({ singlePage, card: null, shareDesk: null, owner: false, busy: false, loading: false, notice: "", canRetry: false });
    return this.loadView();
  },
  loadView() {
    if (!this.data.singlePage) invites.remember(this._ref, !!session.load());
    return Promise.all([this.refreshShareEligibility(), this._ref ? this.loadCard() : null]);
  },
  onHide() { this._active = false; this._revision++; },
  onUnload() { this._active = false; this._revision++; },
  isCurrent(revision) { return this._active && revision === this._revision; },
  update(values) { if (this._active) this.setData(values); },
  matchesShareIdentity(identity) {
    const current = identity && session.load();
    return !!current && current.user.id === identity.user.id && current.accessToken === identity.accessToken;
  },
  setShareIdentity(identity) {
    this._shareIdentity = identity;
    this.setData({ canShare: !!identity, canCreate: !!identity && !this._ref && !this._invalidRef });
    this.syncShareMenu();
  },
  syncShareMenu() {
    const visible = this.data.canShare && this.data.card?.shareCode === this._ref;
    if (visible === this._shareMenuVisible) return;
    this._shareMenuVisible = visible;
    const options = { menus: ["shareAppMessage", "shareTimeline"], fail() {} };
    if (visible && typeof wx.showShareMenu === "function") wx.showShareMenu(options);
    if (!visible && typeof wx.hideShareMenu === "function") wx.hideShareMenu(options);
  },
  async refreshShareEligibility() {
    const revision = this._revision;
    const check = this._shareCheck = {};
    this.setShareIdentity(null);
    if (this.data.singlePage || this._invalidRef) return;
    const identity = session.load();
    if (!identity) return;
    try {
      const result = await api.me({ auth: "optional", recoverSession: false });
      if (this.isCurrent(revision) && this._shareCheck === check && this.matchesShareIdentity(identity) &&
          result?.user?.id === identity.user.id && (result.bound === true || result.deviceBound === true || result.rokidBound === true)) {
        this.setShareIdentity(identity);
      }
    } catch (_) { /* Keep sharing unavailable until binding can be verified. */ }
  },
  canShareNow() {
    if (!this._active || this.data.singlePage || !this.data.canShare) return false;
    if (this.matchesShareIdentity(this._shareIdentity)) return true;
    this.setShareIdentity(null);
    return false;
  },
  applyCard(card) {
    if (!card || card.shareCode !== this._ref || typeof card.userId !== "string" ||
      !Number.isSafeInteger(card.likeCount) || card.likeCount < 0 || !Number.isSafeInteger(card.invitedCount) || card.invitedCount < 0 || typeof card.likedByMe !== "boolean")
      throw new Error("分享卡片响应无效，请重试");
    if (!this._active) return;
    const identity = this.data.singlePage ? null : session.load();
    this.setData({ shareDesk: this._incomingDesk, card: Object.assign({}, card, { avatarSrc: profile.avatarSrc(card.avatarUrl) }), owner: !!identity && identity.user.id === card.userId, error: "", canRetry: false });
    if (this.data.canShare) this.canShareNow();
    this.syncShareMenu();
  },
  async loadCard() {
    if (!this._active || this.data.loading || !this._ref) return;
    const revision = this._revision;
    this.update({ loading: true, error: "", canRetry: false });
    try {
      let card;
      try { card = await api.shareCard(this._ref, { auth: this.data.singlePage ? "none" : "optional", recoverSession: false }); }
      catch (error) {
        if (error.status !== 401 || this.data.singlePage || !this.isCurrent(revision)) throw error;
        // An expired session must not turn a passive card view into a login.
        this._shareCheck = null;
        this.setShareIdentity(null);
        card = await api.shareCard(this._ref, { auth: "none", recoverSession: false });
      }
      if (this.isCurrent(revision)) this.applyCard(card);
    } catch (error) { if (this.isCurrent(revision)) this.update({ error: errorMessage(error), canRetry: error.status !== 404 }); }
    finally { if (this.isCurrent(revision)) this.update({ loading: false }); }
  },
  allowAction() {
    if (!this._active || this.data.busy || this.data.loading) return false;
    if (this.data.singlePage) {
      this.update({ notice: "请点击微信底部“前往小程序”，进入后再点赞、加入或查看榜单。" }); return false;
    }
    return true;
  },
  async onCreateMine() {
    if (!this.allowAction() || !this.data.canCreate || !this.canShareNow()) return;
    const revision = this._revision;
    const userId = this._shareIdentity.user.id;
    this.update({ busy: true, error: "", notice: "" });
    try {
      const card = await api.ownShareCard({ auth: "optional", recoverSession: false });
      if (!this.isCurrent(revision) || !this.canShareNow()) return;
      if (!card || !invites.valid(card.shareCode) || card.userId !== userId) throw new Error("分享卡片响应无效，请重试");
      this._ref = card.shareCode.toLowerCase();
      this.applyCard(card);
      this.update({ owner: true, canCreate: false });
    } catch (error) {
      if (!this.isCurrent(revision)) return;
      if (error.status === 401 || error.status === 403) this.setShareIdentity(null);
      this.update({ error: errorMessage(error) });
    }
    finally { if (this.isCurrent(revision)) this.update({ busy: false }); }
  },
  async onLike() {
    if (!this.allowAction() || !this.data.card || this.data.owner || this.data.card.likedByMe) return;
    const revision = this._revision;
    this.update({ busy: true, error: "", notice: "" });
    try {
      const identity = await session.login(false);
      if (!this.isCurrent(revision)) return;
      if (this.data.canShare) this.canShareNow();
      if (identity.user.id === this.data.card.userId) { this.update({ owner: true, notice: "这是你的分享卡片，不能给自己点赞。" }); return; }
      const card = await api.likeShare(this._ref);
      if (!this.isCurrent(revision)) return;
      this.applyCard(card);
      this.update({ notice: "已点赞，感谢你的支持！" });
    } catch (error) {
      if (!this.isCurrent(revision)) return;
      if (error.code === "SESSION_RECOVERED") {
        this.update({ error: "登录已恢复，请再次点击点赞" });
        return;
      }
      if (error.code === "SELF_LIKE") this.update({ owner: true });
      this.update({ error: errorMessage(error) });
    } finally {
      if (this.isCurrent(revision)) {
        this.update({ busy: false });
        if (!this.canShareNow()) await this.refreshShareEligibility();
      }
    }
  },
  async onJoin() {
    if (!this.allowAction()) return;
    const revision = this._revision;
    this.update({ busy: true, error: "", notice: "" });
    try {
      await session.login(false);
      if (!this.isCurrent(revision)) return;
      this.switchTab(homeTab.HOME_PATH, homeTab.stageAction("join"), "暂时无法进入小程序，请重试");
    } catch (error) { if (this.isCurrent(revision)) this.update({ error: errorMessage(error) }); }
    finally { if (this.isCurrent(revision)) this.update({ busy: false }); }
  },
  onViewBoard(event) {
    if (!this.allowAction()) return;
    const metric = event.currentTarget.dataset.metric;
    if (!["likes", "invites"].includes(metric)) return;
    this.switchTab(homeTab.BOARD_PATH, homeTab.stageBoard(metric), "暂时无法打开排行榜，请重试");
  },
  switchTab(url, cancelHandoff, message) {
    const revision = this._revision;
    const fail = () => {
      if (cancelHandoff() && this.isCurrent(revision)) this.update({ error: message });
    };
    try { wx.switchTab({ url, fail }); }
    catch (_) { fail(); }
  },
  coverReady(event) {
    const detail = event.detail;
    if (!detail?.scene || !this.data.shareDesk || !this.canShareNow() || this.data.card?.shareCode !== this._ref) return;
    const key = encodeDesk(detail.scene);
    if (!key || key !== encodeDesk(this.data.shareDesk)) return;
    this._cover = { key, friend: detail.friend, timeline: detail.timeline };
  },
  forward(channel) {
    if (!this.canShareNow() || !this._ref || this.data.card?.shareCode !== this._ref) return;
    const scene = this.data.shareDesk;
    const cover = scene && this._cover?.key === encodeDesk(scene) ? this._cover[channel] : undefined;
    const share = channel === "friend" ? invites.appMessage : invites.timeline;
    return share(this._ref, this._period, this._metric, scene, cover);
  },
  onShareAppMessage() { return this.forward("friend"); },
  onShareTimeline() { return this.forward("timeline"); },
  avatarLoadError(event) {
    if (this._active && this.data.card?.avatarSrc === event.currentTarget.dataset.src)
      this.setData({ card: Object.assign({}, this.data.card, { avatarSrc: profile.FALLBACK_AVATAR }) });
  },
});
