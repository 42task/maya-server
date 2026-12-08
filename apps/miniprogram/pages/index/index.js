const api = require("../../utils/api");
const session = require("../../utils/session");
const bindingImage = require("../../utils/binding-image");
const invites = require("../../utils/invites");
const bindingPollIntervalMs = 2000;
const bindingPollGraceMs = 6000;

Page({
  data: {
    user: null,
    nickname: "",
    nicknameDirty: false,
    busy: false,
    error: "",
    notice: "",
    qrPath: "",
    qrSeconds: 0,
    qrExpired: false,
    items: [],
    me: null,
    boardPeriod: "all",
    boardMetric: "score",
    singlePage: false,
    receivedShareCode: "",
    receivedCard: null,
    receivedCardLoading: false,
    receivedCardError: "",
    boardLoading: false,
    boardError: "",
    inviteCode: "",
    invitedCount: 0,
    inviteLoading: false,
    inviteError: "",
    bindingPanelOpen: false,
    rokidBound: false,
    boardExpanded: false,
    rankItems: [],
  },

  onLoad(options) {
    this._revision = 0;
    this._boardRevision = 0;
    this._identityRevision = 0;
    this._active = false;
    this._destroyed = false;
    this._image = null;
    this._bindingWatch = null;
    this._inviteRevision = 0;
    this._receivedRevision = 0;
    const singlePage = typeof invites.isPreview === "function" && invites.isPreview();
    const ref = options && options.ref;
    const receivedShareCode = typeof ref === "string" && /^[a-f0-9]{32}$/i.test(ref) ? ref.toLowerCase() : "";
    this.setData({ singlePage, receivedShareCode });
    if (!singlePage) invites.remember(ref, !!session.load());
    if (options && ["score", "likes", "invites"].includes(options.metric))
      this.setData({ boardMetric: options.metric });
    if (!singlePage && options && options.join === "1") this.setData({ bindingPanelOpen: true });
    if (options && (options.period === "week" || options.period === "all"))
      this.setData({ boardPeriod: options.period });
    if (!singlePage) wx.showShareMenu({ withShareTicket: false, menus: ["shareAppMessage", "shareTimeline"], fail() {} });
  },
  onShow() {
    this._active = true;
    // WeChat can reuse this page when leaving the Moments single-page preview.
    const singlePage = typeof invites.isPreview === "function" && invites.isPreview();
    if (singlePage !== this.data.singlePage) {
      this._boardRevision++;
      this._identityRevision++;
      this._inviteRevision++;
      this._receivedRevision++;
      this.setData({ singlePage, items: [], rankItems: [], me: null });
      if (singlePage) {
        this._revision++;
        this.clearBinding(false);
        this.setData({ user: null, nickname: "", nicknameDirty: false, rokidBound: false,
          inviteCode: "", invitedCount: 0, inviteLoading: false, inviteError: "", bindingPanelOpen: false });
      } else {
        invites.remember(this.data.receivedShareCode, !!session.load());
        wx.showShareMenu({ withShareTicket: false, menus: ["shareAppMessage", "shareTimeline"], fail() {} });
      }
    }
    this.syncIdentity();
    return this.refresh();
  },
  onHide() { this.stop(); },
  onUnload() { this._destroyed = true; this.stop(); },
  stop() {
    this._active = false;
    this._revision++;
    this._boardRevision++;
    this._identityRevision++;
    this._inviteRevision++;
    this._receivedRevision++;
    this.clearBinding(false);
  },
  syncIdentity() {
    if (this.data.singlePage) return;
    const identity = session.load();
    const user = identity ? identity.user : null;
    if (user?.id !== this.data.user?.id) {
      this._revision++;
      this.clearBinding(false);
      this.setData({ rokidBound: false });
    }
    this.setData({ user });
    if (!user) this.setData({ inviteCode: "", invitedCount: 0, inviteLoading: false, inviteError: "" });
    if (!this.data.nicknameDirty) this.setData({ nickname: user ? user.nickname || "" : "" });
  },
  async refresh() {
    if (this.data.singlePage) return Promise.all([this.loadLeaderboard(), this.loadReceivedShare()]);
    try {
      await this.refreshIdentity();
      if (this._active) this.syncIdentity();
    } catch (error) {
      if (this._active) {
        this.syncIdentity();
        this.setData({ error: error.message || "账号信息暂时不可用" });
      }
    }
    await Promise.all([this.loadLeaderboard(), this.loadInvites(), this.loadReceivedShare()]);
  },
  async refreshIdentity(bindingWatch = null) {
    if (this.data.singlePage) return;
    const userId = session.load()?.user.id;
    if (!userId) return;
    const revision = bindingWatch ? this._identityRevision : ++this._identityRevision;
    const result = await api.me();
    if (revision !== this._identityRevision || session.load()?.user.id !== userId || result.user?.id !== userId ||
        (bindingWatch && this._bindingWatch !== bindingWatch)) return;
    const rokidBound = result.rokidBound === true;
    if (bindingWatch && !rokidBound) return;
    if (!bindingWatch) session.updateUser(result.user);
    if (this._active) {
      if (!bindingWatch) this.syncIdentity();
      if (rokidBound && this._bindingWatch) {
        this._identityRevision++;
        this.clearBinding(false);
        this.setData({ rokidBound: true, notice: "眼镜绑定成功" });
      } else {
        this.setData({ rokidBound });
      }
    }
  },
  async onPullDownRefresh() {
    try { await this.refresh(); } finally { wx.stopPullDownRefresh(); }
  },
  async action(work) {
    if (this.data.singlePage || this.data.busy || !this._active) return;
    this.setData({ busy: true, error: "", notice: "" });
    try {
      await work();
    } catch (error) {
      if (this._active) this.setData({ error: error.message || "操作未完成，请重试" });
    } finally {
      if (!this._destroyed) {
        this.syncIdentity();
        this.setData({ busy: false });
      }
    }
  },
  login() {
    return this.action(async () => {
      await session.login(false);
      if (this._active) {
        this.syncIdentity();
        await Promise.all([this.refreshIdentity(), this.loadLeaderboard(), this.loadInvites()]);
      }
    });
  },
  authorizePhone(event) {
    if (!this.data.user || this.data.user.phoneVerified) return;
    const code = event.detail && event.detail.code;
    if (typeof code !== "string" || !code) {
      this.setData({ error: "请通过微信授权手机号后继续绑定" });
      return;
    }
    return this.action(async () => {
      const result = await api.phone(code);
      session.updateUser(result.user);
      if (this._active) this.setData({ notice: "手机号已验证，可以绑定眼镜" });
    });
  },
  toggleBindingPanel() {
    if (this.data.singlePage || this.data.busy) return;
    const bindingPanelOpen = !this.data.bindingPanelOpen;
    if (!bindingPanelOpen) { this._revision++; this.clearBinding(false); }
    this.setData({ bindingPanelOpen, error: "", notice: "" });
    if (bindingPanelOpen && this.data.user) return this.action(() => this.refreshIdentity());
  },
  nicknameInput(event) {
    const nickname = Array.from(event.detail.value).slice(0, 24).join("");
    this.setData({ nickname, nicknameDirty: true });
    return nickname;
  },
  saveNickname() {
    const nickname = this.data.nickname.trim();
    if (!nickname || Array.from(nickname).length > 24) {
      this.setData({ error: "请输入 1 至 24 个字的昵称" });
      return;
    }
    return this.action(async () => {
      const result = await api.nickname(nickname);
      session.updateUser(result.user);
      if (this._active) {
        this.setData({ nicknameDirty: false, notice: "昵称已更新" });
        await this.loadLeaderboard();
      }
    });
  },
  clearBinding(expired) {
    clearInterval(this._timer);
    this._timer = null;
    this._bindingWatch = null;
    this.clearBindingImage(expired);
  },
  clearBindingImage(expired) {
    const previous = this._image;
    this._image = null;
    if (previous) bindingImage.remove(previous.path);
    if (!this._destroyed) this.setData({ qrPath: "", qrSeconds: 0, qrExpired: !!expired });
  },
  updateCountdown() {
    if (!this._image) return;
    const seconds = Math.max(0, Math.ceil((this._image.expiresAt - Date.now()) / 1000));
    if (!seconds) this.clearBindingImage(true);
    else this.setData({ qrSeconds: seconds });
  },
  async pollBindingStatus() {
    const watch = this._bindingWatch;
    if (!watch || !this._active) return;
    if (session.load()?.user.id !== watch.userId) { this.syncIdentity(); return; }
    this.updateCountdown();
    const time = Date.now();
    if (time >= watch.expiresAt + bindingPollGraceMs) { this.clearBinding(true); return; }
    if (watch.inFlight || time < watch.nextCheckAt) return;
    watch.inFlight = true;
    watch.nextCheckAt = time + bindingPollIntervalMs;
    try { await this.refreshIdentity(watch); }
    catch { /* Retry while this binding attempt is still current. */ }
    finally { watch.inFlight = false; }
  },
  createBinding() {
    if (!this.data.user?.phoneVerified || this.data.rokidBound) return;
    return this.action(async () => {
      const userId = this.data.user.id;
      const revision = ++this._revision;
      this.clearBinding(false);
      const binding = await api.binding();
      if (!this._active || revision !== this._revision || session.load()?.user.id !== userId) return;
      // Only the image path enters page data; never expose or persist pairing tickets.
      const image = await bindingImage.create(binding);
      if (!this._active || revision !== this._revision || session.load()?.user.id !== userId) {
        bindingImage.remove(image.path);
        return;
      }
      this._image = image;
      this._bindingWatch = { expiresAt: image.expiresAt, userId, inFlight: false, nextCheckAt: 0 };
      this.setData({ qrPath: image.path, qrExpired: false });
      this._timer = setInterval(() => this.pollBindingStatus(), 1000);
      this.pollBindingStatus();
    });
  },
  confirmUnlinkRokid() {
    if (this.data.busy || !this.data.rokidBound) return;
    const userId = this.data.user?.id;
    wx.showModal({
      title: "解除眼镜绑定",
      content: "解除后，使用此 Rokid 账号的眼镜需要重新扫码绑定才能上传成绩。",
      confirmText: "解除绑定",
      success: (result) => {
        if (result.confirm && this.data.user?.id === userId && this.data.rokidBound) return this.action(async () => {
          this._identityRevision++;
          await api.unlinkRokid();
          if (this._active) {
            this.clearBinding(false);
            this.setData({ rokidBound: false, notice: "已解除 Rokid 账号绑定" });
          }
        });
      },
    });
  },
  openMyShareCard() {
    if (this.data.singlePage || this.data.busy) return;
    wx.navigateTo({ url: "/pages/share/index?period=" + this.data.boardPeriod + "&metric=" + this.data.boardMetric });
  },
  openReceivedShare() {
    if (this.data.singlePage || !this.data.receivedShareCode) return;
    wx.navigateTo({ url: "/pages/share/index?ref=" + this.data.receivedShareCode + "&period=" + this.data.boardPeriod + "&metric=" + this.data.boardMetric });
  },
  async loadReceivedShare() {
    const code = this.data.receivedShareCode;
    if (!this._active || !code) return;
    const revision = ++this._receivedRevision;
    const current = () => this._active && revision === this._receivedRevision && code === this.data.receivedShareCode;
    this.setData({ receivedCardLoading: true, receivedCardError: "" });
    try {
      const card = await api.shareCard(code, this.data.singlePage ? { auth: "none" } : undefined);
      if (!card || card.shareCode !== code || typeof card.userId !== "string" ||
          !Number.isSafeInteger(card.likeCount) || card.likeCount < 0 || !Number.isSafeInteger(card.invitedCount) || card.invitedCount < 0)
        throw new Error("分享卡片响应无效，请重试");
      if (current()) this.setData({ receivedCard: card });
    } catch (error) {
      if (current()) this.setData({ receivedCard: null, receivedCardError: error.message || "分享卡片暂时不可用" });
    } finally { if (current()) this.setData({ receivedCardLoading: false }); }
  },
  selectBoardMetric(event) {
    const metric = event.currentTarget.dataset.metric;
    if (!["score", "likes", "invites"].includes(metric) || metric === this.data.boardMetric) return;
    this.setData({ boardMetric: metric, items: [], rankItems: [], boardExpanded: false, me: null, boardError: "" });
    return this.loadLeaderboard();
  },
  selectBoardPeriod(event) {
    const period = event.currentTarget.dataset.period;
    if ((period !== "all" && period !== "week") || period === this.data.boardPeriod) return;
    this.setData({ boardPeriod: period, items: [], rankItems: [], boardExpanded: false, me: null, boardError: "" });
    return this.loadLeaderboard();
  },
  toggleBoardExpanded() {
    const boardExpanded = !this.data.boardExpanded;
    this.setData({ boardExpanded, rankItems: boardExpanded ? this.data.items : this.data.items.slice(0, 3) });
  },
  async loadLeaderboard() {
    if (!this._active) return;
    const period = this.data.boardPeriod;
    const metric = this.data.boardMetric;
    const revision = ++this._boardRevision;
    const current = () => this._active && revision === this._boardRevision && period === this.data.boardPeriod && metric === this.data.boardMetric;
    this.setData({ boardLoading: true, boardError: "" });
    try {
      const result = await api.leaderboard(period, metric, this.data.singlePage ? { auth: "none" } : undefined);
      if (!result || result.period !== period || (result.metric !== metric && !(metric === "score" && result.metric === undefined)) || !Array.isArray(result.items)) throw new Error("排行榜响应无效，请重试");
      if (current())
        this.setData({ items: result.items, rankItems: this.data.boardExpanded ? result.items : result.items.slice(0, 3), me: result.me || null });
    } catch (error) {
      if (current())
        this.setData({ boardError: error.message || "排行榜暂时不可用" });
    } finally {
      if (current()) {
        this.syncIdentity();
        this.setData({ boardLoading: false });
      }
    }
  },
  async loadInvites() {
    if (this.data.singlePage) return;
    const identity = session.load();
    if (!this._active || !identity) return;
    const revision = ++this._inviteRevision;
    const current = () => this._active && revision === this._inviteRevision &&
      session.load() && session.load().user.id === identity.user.id;
    this.setData({ inviteLoading: true, inviteError: "" });
    try {
      const result = await api.invites();
      if (!result || !invites.valid(result.inviteCode) || !Number.isSafeInteger(result.invitedCount) || result.invitedCount < 0)
        throw new Error("邀请信息暂时不可用，请稍后刷新");
      if (current()) this.setData({ inviteCode: result.inviteCode.toLowerCase(), invitedCount: result.invitedCount });
    } catch (error) {
      if (current()) this.setData({ inviteError: error.message || "邀请信息暂时不可用，请稍后刷新" });
    } finally {
      if (this._active && revision === this._inviteRevision) {
        this.syncIdentity();
        this.setData({ inviteLoading: false });
      }
    }
  },
  onShareAppMessage() {
    return invites.appMessage(this.data.receivedShareCode || this.data.inviteCode, this.data.boardPeriod, this.data.boardMetric);
  },
  onShareTimeline() {
    return invites.timeline(this.data.receivedShareCode || this.data.inviteCode, this.data.boardPeriod, this.data.boardMetric);
  },
  showTimelineHint() {
    wx.showModal({
      title: "分享到朋友圈",
      content: "请点右上角「···」，再选择「分享到朋友圈」。",
      showCancel: false,
      confirmText: "知道了",
    });
  },
  logout() {
    return this.action(async () => {
      try { await api.logout(); } catch (error) {
        if (error.status !== 401) throw error;
      }
      this._revision++;
      this._inviteRevision++;
      this.clearBinding(false);
      session.clear();
      if (this._active) {
        this.setData({ user: null, nickname: "", nicknameDirty: false, me: null, inviteCode: "", invitedCount: 0, inviteLoading: false, inviteError: "", notice: "已退出登录" });
        await this.loadLeaderboard();
      }
    });
  },
});
