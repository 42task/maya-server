const api = require("../../utils/api");
const session = require("../../utils/session");
const invites = require("../../utils/invites");
const profile = require("../../utils/profile");
const homeTab = require("../../utils/home-tab");

const periods = ["week", "all"];
const signedInRead = { auth: "optional", recoverSession: false };
const privateBoardRead = { ...signedInRead, includeSelf: true, includeContacts: true };
const anonymousRead = { auth: "none" };
const preview = options => typeof invites.isPreview === "function" && invites.isPreview(options);
const isPhoneNumber = value => typeof value === "string" && /^\+[1-9]\d{6,14}$/.test(value);

function withoutPhoneNumber({ phoneNumber, ...rank }) {
  return rank;
}

function matchesIdentity(identity) {
  const current = session.load();
  return current?.user.id === identity?.user.id && current?.accessToken === identity?.accessToken;
}

Page({
  data: {
    boardMetric: "score",
    boardPeriod: "week",
    singlePage: false,
    user: null,
    selfUserId: "",
    bindingStatusKnown: false,
    glassesBound: false,
    items: [],
    rankItems: [],
    me: null,
    privateView: false,
    canCallPlayers: false,
    callingPlayer: false,
    boardExpanded: false,
    boardLoading: false,
    boardError: ""
  },

  onLoad(options) {
    this._boardRevision = 0;
    this._identityRevision = 0;
    this._active = false;
    this._firstShow = true;
    this.setData({ singlePage: preview(options) });
    this.setBoardFilters(options);
  },

  onShow() {
    this._active = true;
    const singlePage = (this._firstShow && this.data.singlePage) || preview();
    this._firstShow = false;
    this.setData({ singlePage });
    if (!singlePage) this.setBoardFilters(homeTab.takeBoard());
    return this.refresh();
  },

  onHide() {
    this.stop();
    this.setData({ user: null, selfUserId: "", me: null, bindingStatusKnown: false, glassesBound: false,
      items: [], rankItems: [], privateView: false, canCallPlayers: false, callingPlayer: false, boardLoading: false });
  },

  onUnload() { this.stop(); },

  stop() {
    this._active = false;
    this._boardRevision++;
    this._identityRevision++;
    this._callViewer = null;
    this._playerCall = null;
  },

  refresh() {
    return Promise.all([this.refreshIdentity(), this.loadLeaderboard()]);
  },

  async onPullDownRefresh() {
    try { await this.refresh(); }
    finally { wx.stopPullDownRefresh(); }
  },

  async refreshIdentity() {
    if (!this._active) return;
    const revision = ++this._identityRevision;
    const identity = this.data.singlePage ? null : session.load();
    this.setData({ user: identity?.user || null, bindingStatusKnown: false, glassesBound: false });
    if (!identity) return;
    try {
      const result = await api.me(signedInRead);
      if (!this._active || revision !== this._identityRevision || this.data.singlePage || !matchesIdentity(identity) ||
          result?.user?.id !== identity.user.id) return;
      this.setData({ bindingStatusKnown: true, glassesBound: result.bound === true || result.deviceBound === true || result.rokidBound === true });
    } catch (_) { /* History stays hidden until the current binding is verified. */ }
  },

  setBoardFilters(selection) {
    const boardMetric = homeTab.isBoardMetric(selection?.metric) ? selection.metric : this.data.boardMetric;
    const boardPeriod = periods.includes(selection?.period) ? selection.period : this.data.boardPeriod;
    if (boardMetric === this.data.boardMetric && boardPeriod === this.data.boardPeriod) return false;
    this.setData({ boardMetric, boardPeriod, items: [], rankItems: [], boardExpanded: false,
      selfUserId: "", me: null, privateView: false, canCallPlayers: false, boardError: "" });
    return true;
  },

  selectBoardMetric(event) {
    if (this.setBoardFilters({ metric: event.currentTarget.dataset.metric })) return this.loadLeaderboard();
  },

  selectBoardPeriod(event) {
    if (this.setBoardFilters({ period: event.currentTarget.dataset.period })) return this.loadLeaderboard();
  },

  toggleBoardExpanded() {
    const boardExpanded = !this.data.boardExpanded;
    this.setData({ boardExpanded, rankItems: boardExpanded ? this.data.items : this.data.items.slice(0, 3) });
  },

  async loadLeaderboard() {
    if (!this._active) return;
    const { boardPeriod, boardMetric, singlePage } = this.data;
    const identity = singlePage ? null : session.load();
    const revision = ++this._boardRevision;
    const sameView = () => this._active && revision === this._boardRevision && boardPeriod === this.data.boardPeriod &&
      boardMetric === this.data.boardMetric && singlePage === this.data.singlePage;
    const current = () => sameView() && (singlePage || matchesIdentity(identity));
    this._callViewer = null;
    this.setData({ boardLoading: true, boardError: "", items: [], rankItems: [], me: null,
      privateView: false, canCallPlayers: false, selfUserId: "" });
    try {
      let result;
      let selfUserId = identity?.user.id || "";
      try { result = await api.leaderboard(boardPeriod, boardMetric, identity ? privateBoardRead : anonymousRead); }
      catch (error) {
        if (!identity || error.status !== 401 || !current()) throw error;
        selfUserId = "";
        result = await api.leaderboard(boardPeriod, boardMetric, anonymousRead);
      }
      if (!current()) return;
      if (!result || result.period !== boardPeriod || (result.metric !== boardMetric && !(boardMetric === "score" && result.metric === undefined)) ||
          !Array.isArray(result.items)) throw new Error("排行榜响应无效，请重试");
      const canCallPlayers = Boolean(selfUserId && result.canCallPlayers === true);
      const items = result.items.map(item => {
        const rank = { ...withoutPhoneNumber(item), avatarSrc: profile.avatarSrc(item.avatarUrl) };
        if (canCallPlayers && item.userId !== selfUserId && isPhoneNumber(item.phoneNumber)) {
          rank.phoneNumber = item.phoneNumber;
        }
        return rank;
      });
      this._callViewer = canCallPlayers ? identity : null;
      this.setData({ items, rankItems: this.data.boardExpanded ? items : items.slice(0, 3), selfUserId,
        me: selfUserId && result.me?.userId === selfUserId ? withoutPhoneNumber(result.me) : null,
        privateView: Boolean(selfUserId && result.privateView === true), canCallPlayers });
    } catch (error) {
      if (current()) this.setData({ boardError: error.message || "排行榜暂时不可用" });
    } finally {
      if (sameView()) this.setData({ boardLoading: false });
    }
  },

  hidePlayerPhones(userId) {
    if (!userId) this._callViewer = null;
    const items = this.data.items.map(item => !userId || item.userId === userId ? withoutPhoneNumber(item) : item);
    this.setData({ items, rankItems: this.data.boardExpanded ? items : items.slice(0, 3),
      canCallPlayers: Boolean(userId && this.data.canCallPlayers) });
  },

  hasCurrentCallViewer(identity) {
    if (!identity || this._callViewer !== identity) return false;
    if (matchesIdentity(identity)) return true;
    this.hidePlayerPhones();
    return false;
  },

  async callRankPlayer(event) {
    const { user } = event.currentTarget.dataset;
    const identity = this._callViewer;
    if (!this._active || this.data.singlePage || this._playerCall || !this.hasCurrentCallViewer(identity) ||
        user === identity.user.id) return;
    const player = this.data.rankItems.find(item => item.userId === user);
    if (!isPhoneNumber(player?.phoneNumber)) return;

    const { boardMetric, boardPeriod } = this.data;
    const revision = this._boardRevision;
    const attempt = {};
    const current = () => this._playerCall === attempt && this._active && !this.data.singlePage &&
      revision === this._boardRevision && this.hasCurrentCallViewer(identity) &&
      this.data.rankItems.some(item => item.userId === user && item.phoneNumber === player.phoneNumber);
    this._playerCall = attempt;
    this.setData({ callingPlayer: true });
    try {
      const confirmed = await new Promise(resolve => wx.showModal({
        title: "拨打电话",
        content: "要拨打「" + (player.nickname || "玩家") + "」的电话 " + player.phoneNumber + " 吗？",
        confirmText: "拨打",
        success: result => resolve(result.confirm === true),
        fail: () => resolve(false)
      }));
      if (!current() || !confirmed) return;
      const result = await api.leaderboardPlayerPhone(user, boardMetric, boardPeriod);
      if (!current()) return;
      const phoneNumber = result?.phoneNumber;
      if (phoneNumber !== player.phoneNumber) {
        this.hidePlayerPhones(user);
        wx.showToast({ title: isPhoneNumber(phoneNumber) ? "号码已变更，请刷新排行榜" : "暂无可拨打的已验证手机号",
          icon: "none" });
        return;
      }
      await new Promise((resolve, reject) => wx.makePhoneCall({ phoneNumber, success: resolve, fail: reject }));
    } catch (error) {
      if (!current() || /cancel/i.test(error?.errMsg || "")) return;
      if (error?.status === 401 || error?.status === 403) {
        this.hidePlayerPhones();
        wx.showToast({ title: "拨号权限已失效，请刷新排行榜", icon: "none" });
      } else if (error?.status === 404) {
        this.hidePlayerPhones(user);
        wx.showToast({ title: "暂无可拨打的已验证手机号", icon: "none" });
      } else {
        wx.showToast({ title: "暂时无法拨号", icon: "none" });
      }
    } finally {
      if (this._playerCall === attempt) {
        this._playerCall = null;
        this.setData({ callingPlayer: false });
      }
    }
  },

  avatarLoadError(event) {
    if (!this._active) return;
    const { user, src } = event.currentTarget.dataset;
    if (src === profile.FALLBACK_AVATAR) return;
    const fallback = item => item.userId === user && item.avatarSrc === src ? { ...item, avatarSrc: profile.FALLBACK_AVATAR } : item;
    const items = this.data.items.map(fallback);
    this.setData({ items, rankItems: this.data.boardExpanded ? items : items.slice(0, 3) });
  }
});
