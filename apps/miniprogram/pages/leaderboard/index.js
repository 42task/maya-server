const likes = require("../../utils/like-progress");
const api = require("../../utils/api");
const session = require("../../utils/session");
const invites = require("../../utils/invites");
const profile = require("../../utils/profile");
const { outfitSrc } = require("../../utils/outfits");
const homeTab = require("../../utils/home-tab");

const metrics = ["score", "likes", "invites"];
const periods = ["week", "all"];
const signedInRead = { auth: "optional", recoverSession: false };
const privateBoardRead = { ...signedInRead, includeSelf: true };
const contactBoardRead = { ...privateBoardRead, includeContacts: true };
const anonymousRead = { auth: "none" };
const preview = options => typeof invites.isPreview === "function" && invites.isPreview(options);

const isPhoneNumber = value => typeof value === "string" && /^\+[1-9]\d{6,14}$/.test(value);

function publicRow({ userId, nickname, rank, score, count, title, outfit, avatarUrl }) {
  return { userId, nickname: profile.boardNickname(nickname), rank,
    ...(score !== undefined ? { score } : { count }), ...(title ? { title } : {}),
    ...(outfit ? { outfit } : {}), avatarUrl: avatarUrl || null };
}

function ranksForView(items, expanded, me) {
  const rankItems = expanded ? items : items.slice(0, 3);
  const showOwnRank = !!me && !rankItems.some(row => row.userId === me.userId);
  return { rankItems, showOwnRank };
}

function matchesIdentity(identity) {
  const current = session.load();
  return current?.user.id === identity?.user.id && current?.accessToken === identity?.accessToken;
}

Page({
  data: {
    boardMore: false, fCodeOpen: false,
    boardMetric: "score",
    boardPeriod: "week",
    singlePage: false,
    user: null,
    selfUserId: "",
    bindingStatusKnown: false, bindingError: false,
    glassesBound: false,
    items: [],
    rankItems: [],
    showOwnRank: false,
    me: null,
    canCallPlayers: false, callingPlayer: false, privateView: false,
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
    this.setData({ boardMore: false, fCodeOpen: false });
    this.setData({ user: null, selfUserId: "", me: null, bindingStatusKnown: false, glassesBound: false,
      items: [], rankItems: [], canCallPlayers: false, callingPlayer: false, privateView: false, boardLoading: false });
  },

  onUnload() { this.onHide(); },

  stop() {
    this._playerCall = null;
    this._phones = new Map();
    this._boardIdentity = null;
    this._bindingViewer = null;
    this._active = false;
    this._boardRevision++;
    this._identityRevision++;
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
    this._bindingViewer = identity;
    this.setData({ user: identity ? { id: identity.user.id } : null, bindingStatusKnown: false, bindingError: false, glassesBound: false });
    if (!identity) return;
    try {
      const result = await api.me(signedInRead);
      if (!this._active || revision !== this._identityRevision || this.data.singlePage || !matchesIdentity(identity)) return;
      if (result?.user?.id !== identity.user.id) return this.setData({ bindingError: true });
      this.setData({ bindingStatusKnown: true, glassesBound: result.bound === true || result.deviceBound === true || result.rokidBound === true });
    } catch (_) {
      if (this._active && revision === this._identityRevision && !this.data.singlePage && matchesIdentity(identity))
        this.setData({ bindingError: true });
    }
  },

  goBind() {
    if (!this._active || this.data.singlePage || this.data.glassesBound) return;
    const cancel = homeTab.stageAction("join");
    const fail = () => {
      if (cancel() && this._active) wx.showToast({ title: "暂时无法打开首页，请重试", icon: "none" });
    };
    try { wx.switchTab({ url: homeTab.HOME_PATH, fail }); }
    catch (_) { fail(); }
  },

  setBoardFilters(selection) {
    const boardMetric = metrics.includes(selection?.metric) ? selection.metric : this.data.boardMetric;
    const boardPeriod = periods.includes(selection?.period) ? selection.period : this.data.boardPeriod;
    if (boardMetric === this.data.boardMetric && boardPeriod === this.data.boardPeriod) return false;
    this.setData({ fCodeOpen: false, boardMetric, boardPeriod, items: [], rankItems: [], boardExpanded: false,
      selfUserId: "", me: null, canCallPlayers: false, callingPlayer: false, privateView: false, boardError: "" });
    return true;
  },

  selectBoardMetric(event) {
    const { metric, period } = event.currentTarget.dataset;
    if (this.setBoardFilters({ metric, period })) return this.loadLeaderboard();
  },

  selectBoardPeriod(event) {
    if (this.setBoardFilters({ period: event.currentTarget.dataset.period })) return this.loadLeaderboard();
  },

  toggleMore() {
    this.setData({ boardMore: !this.data.boardMore });
  },
  openFCode() {
    if (this._active && !this.data.singlePage && this.data.boardPeriod === "week" && this.data.boardMetric === "score") {
      this.setData({ fCodeOpen: true });
    }
  },
  closeFCode() { this.setData({ fCodeOpen: false }); },

  toggleBoardExpanded() {
    const boardExpanded = !this.data.boardExpanded;
    this.setData({ boardExpanded, ...ranksForView(this.data.items, boardExpanded, this.data.me) });
  },

  async loadLeaderboard() {
    if (!this._active) return;
    this._playerCall = null;
    this._phones = new Map();
    this._boardIdentity = null;
    const { boardPeriod, boardMetric, singlePage } = this.data;
    const identity = singlePage ? null : session.load();
    if (!singlePage && this._bindingViewer !== undefined && !matchesIdentity(this._bindingViewer)) this.refreshIdentity();
    const revision = ++this._boardRevision;
    const sameView = () => this._active && revision === this._boardRevision && boardPeriod === this.data.boardPeriod &&
      boardMetric === this.data.boardMetric && singlePage === this.data.singlePage;
    const current = () => sameView() && (singlePage || matchesIdentity(identity));
    this.setData({ boardLoading: true, boardError: "", items: [], rankItems: [], me: null, canCallPlayers: false, callingPlayer: false, privateView: false, selfUserId: "" });
    try {
      let result;
      let selfUserId = identity?.user.id || "";
      const signedRead = boardMetric === "likes" ? privateBoardRead : contactBoardRead;
      try { result = await api.leaderboard(boardPeriod, boardMetric, identity ? signedRead : anonymousRead); }
      catch (error) {
        if (!identity || error.status !== 401 || !current()) throw error;
        selfUserId = "";
        this._identityRevision++;
        this.setData({ user: null, glassesBound: false, bindingStatusKnown: false, bindingError: false });
        result = await api.leaderboard(boardPeriod, boardMetric, anonymousRead);
      }
      if (!current()) return;
      if (!result || result.period !== boardPeriod || (result.metric !== boardMetric && !(boardMetric === "score" && result.metric === undefined)) ||
          !Array.isArray(result.items)) throw new Error("排行榜响应无效，请重试");
      // Only the bundled outfit catalogue may supply a sprite URL.
      const sprite = row => boardMetric === "score" && row.title ? outfitSrc(row.outfit) : "";
      // Only the authenticated board response grants contact access. A private
      // staff rank alone does not confer it. Strip unsolicited numbers before setData.
      const canCallPlayers = Boolean(selfUserId && boardMetric !== "likes" && result.canCallPlayers === true);
      const items = result.items.map((item, index) => {
        const rank = { ...publicRow(item), avatarSrc: profile.avatarSrc(item.avatarUrl), outfitSrc: sprite(item) };
        if (canCallPlayers && index < 50 && item.userId && item.userId !== selfUserId && isPhoneNumber(item.phoneNumber)) {
          // Keep contacts out of the rendered page, including accessibility labels.
          this._phones.set(item.userId, item.phoneNumber);
          rank.canContact = true;
        }
        return rank;
      });
      const me = selfUserId && result.me?.userId === selfUserId
        ? { ...publicRow(result.me), outfitSrc: sprite(result.me) } : null;
      if (boardMetric === "likes" && boardPeriod === "all" && me) likes.markSeen(wx, selfUserId, me.count);
      this._boardIdentity = selfUserId ? identity : null;
      this.setData({ items, ...ranksForView(items, this.data.boardExpanded, me), selfUserId,
        me, canCallPlayers,
        privateView: Boolean(selfUserId && result.privateView === true) });
    } catch (error) {
      if (current()) this.setData({ boardError: error.message || "排行榜暂时不可用" });
    } finally {
      if (sameView()) this.setData({ boardLoading: false });
    }
  },

  hidePlayerPhones(userId) {
    if (userId) this._phones.delete(userId);
    else this._phones.clear();
    const items = this.data.items.map(item => !userId || item.userId === userId ? { ...item, canContact: false } : item);
    this.setData({ items, rankItems: this.data.boardExpanded ? items : items.slice(0, 3),
      canCallPlayers: Boolean(userId && this.data.canCallPlayers) });
  },

  hasCurrentCallViewer(identity) {
    if (!identity || !this.data.canCallPlayers || this._boardIdentity !== identity) return false;
    if (matchesIdentity(identity)) return true;
    this.hidePlayerPhones();
    return false;
  },

  async callRankPlayer(event) {
    const { user } = event.currentTarget.dataset;
    const identity = this._boardIdentity;
    if (!this._active || this.data.singlePage || this._playerCall || !this.hasCurrentCallViewer(identity) ||
        user === identity.user.id) return;
    const player = this.data.rankItems.find(item => item.userId === user);
    const originalPhone = this._phones.get(user);
    if (!player?.canContact || !isPhoneNumber(originalPhone)) return;

    const { boardMetric, boardPeriod } = this.data;
    const revision = this._boardRevision;
    const attempt = {};
    const sameViewer = () => this._playerCall === attempt && this._active && !this.data.singlePage &&
      revision === this._boardRevision && this.hasCurrentCallViewer(identity);
    const current = () => sameViewer() && this.data.rankItems.some(item => item.userId === user && item.canContact && this._phones.get(user) === originalPhone);
    this._playerCall = attempt;
    this.setData({ callingPlayer: true });
    try {
      const confirmed = await new Promise(resolve => wx.showModal({
        title: "拨打电话",
        content: "要拨打「" + (player.nickname || "玩家") + "」的电话 " + originalPhone + " 吗？",
        confirmText: "拨打",
        success: result => resolve(result.confirm === true),
        fail: () => resolve(false)
      }));
      if (!current() || !confirmed) return;
      const result = await api.leaderboardPlayerPhone(user, boardMetric, boardPeriod);
      if (!sameViewer()) return;
      const phoneNumber = result?.phoneNumber;
      if (phoneNumber !== originalPhone) {
        this.hidePlayerPhones(user);
        wx.showToast({ title: isPhoneNumber(phoneNumber) ? "号码已变更，请刷新排行榜" : "暂无可拨打的已验证手机号",
          icon: "none" });
        return;
      }
      if (!current()) return;
      await new Promise((resolve, reject) => wx.makePhoneCall({ phoneNumber, success: resolve, fail: reject }));
    } catch (error) {
      // Revocation still applies if the caller collapsed the full list in flight.
      if (!sameViewer() || /cancel/i.test(error?.errMsg || "")) return;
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
