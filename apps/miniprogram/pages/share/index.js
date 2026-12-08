const api = require("../../utils/api");
const session = require("../../utils/session");
const invites = require("../../utils/invites");
const profile = require("../../utils/profile");
const IMAGE = "/assets/maya-programmer.png";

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
  data: { card: null, owner: false, singlePage: false, loading: false, busy: false,
    error: "", notice: "", canRetry: false, canCreate: false },
  onLoad(options) {
    this._active = true;
    this._revision = 0;
    this._ref = invites.valid(options && options.ref) ? options.ref.toLowerCase() : "";
    this._invalidRef = !!(options && options.ref !== undefined && !this._ref);
    const singlePage = timelinePreview(options);
    this.setData({ singlePage });
    if (!singlePage) {
      invites.remember(this._ref, !!session.load());
      if (typeof wx.hideShareMenu === "function") wx.hideShareMenu();
    }
    if (!this._ref) {
      if (this._invalidRef) this.setData({ error: "分享链接无效，请朋友重新分享" });
      else this.setData({ canCreate: !singlePage });
      return Promise.resolve();
    }
    return this.loadCard();
  },
  onShow() {
    const singlePage = timelinePreview();
    if (this._active && this.data.singlePage === singlePage) return Promise.resolve();
    this._active = true;
    this._revision++;
    this.setData({ singlePage, busy: false, loading: false, canRetry: false,
      canCreate: !singlePage && !this._ref && !this._invalidRef });
    if (!singlePage) {
      invites.remember(this._ref, !!session.load());
      if (typeof wx.hideShareMenu === "function") wx.hideShareMenu();
    }
    return this._ref ? this.loadCard() : Promise.resolve();
  },
  onHide() { this._active = false; this._revision++; },
  onUnload() { this._active = false; this._revision++; },
  isCurrent(revision) { return this._active && revision === this._revision; },
  update(values) { if (this._active) this.setData(values); },
  applyCard(card) {
    if (!card || card.shareCode !== this._ref || typeof card.userId !== "string" ||
      !Number.isSafeInteger(card.likeCount) || card.likeCount < 0 || !Number.isSafeInteger(card.invitedCount) || card.invitedCount < 0 || typeof card.likedByMe !== "boolean")
      throw new Error("分享卡片响应无效，请重试");
    if (!this._active) return;
    const identity = this.data.singlePage ? null : session.load();
    this.setData({ card: Object.assign({}, card, { avatarSrc: profile.avatarSrc(card.avatarUrl) }), owner: !!identity && identity.user.id === card.userId, error: "", canRetry: false });
    if (!this.data.singlePage && typeof wx.showShareMenu === "function")
      wx.showShareMenu({ menus: ["shareAppMessage", "shareTimeline"] });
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
    if (!this.allowAction() || !this.data.canCreate) return;
    const revision = this._revision;
    this.update({ busy: true, error: "", notice: "" });
    try {
      await session.login(false);
      if (!this.isCurrent(revision)) return;
      const card = await api.ownShareCard();
      if (!this.isCurrent(revision)) return;
      if (!card || !invites.valid(card.shareCode)) throw new Error("分享卡片响应无效，请重试");
      this._ref = card.shareCode.toLowerCase();
      this.applyCard(card);
      this.update({ owner: true, canCreate: false });
    } catch (error) { if (this.isCurrent(revision)) this.update({ error: errorMessage(error) }); }
    finally { if (this.isCurrent(revision)) this.update({ busy: false }); }
  },
  async onLike() {
    if (!this.allowAction() || !this.data.card || this.data.owner || this.data.card.likedByMe) return;
    const revision = this._revision;
    this.update({ busy: true, error: "", notice: "" });
    try {
      const identity = await session.login(false);
      if (!this.isCurrent(revision)) return;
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
    } finally { if (this.isCurrent(revision)) this.update({ busy: false }); }
  },
  async onJoin() {
    if (!this.allowAction()) return;
    const revision = this._revision;
    this.update({ busy: true, error: "", notice: "" });
    try {
      await session.login(false);
      if (!this.isCurrent(revision)) return;
      wx.navigateTo({ url: "/pages/index/index?join=1", fail: () => { if (this.isCurrent(revision)) this.update({ error: "暂时无法进入小程序，请重试" }); } });
    } catch (error) { if (this.isCurrent(revision)) this.update({ error: errorMessage(error) }); }
    finally { if (this.isCurrent(revision)) this.update({ busy: false }); }
  },
  onViewBoard(event) {
    if (!this.allowAction()) return;
    const revision = this._revision;
    const metric = event.currentTarget.dataset.metric;
    if (!["likes", "invites"].includes(metric)) return;
    wx.navigateTo({ url: "/pages/index/index?metric=" + metric, fail: () => { if (this.isCurrent(revision)) this.update({ error: "暂时无法打开排行榜，请重试" }); } });
  },
  onShareAppMessage() {
    return { title: "码鸭制造｜来为朋友点赞，一起闯关", path: "/pages/share/index" + (this._ref ? "?ref=" + this._ref : ""), imageUrl: IMAGE };
  },
  onShareTimeline() {
    return { title: "码鸭制造｜来为朋友点赞，一起闯关", query: this._ref ? "ref=" + this._ref : "", imageUrl: IMAGE };
  },
  avatarLoadError(event) {
    if (this._active && this.data.card?.avatarSrc === event.currentTarget.dataset.src)
      this.setData({ card: Object.assign({}, this.data.card, { avatarSrc: profile.FALLBACK_AVATAR }) });
  },
});
