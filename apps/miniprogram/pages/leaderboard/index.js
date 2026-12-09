const api = require("../../utils/api");
const session = require("../../utils/session");
const invites = require("../../utils/invites");
const profile = require("../../utils/profile");
const homeTab = require("../../utils/home-tab");

const metrics = ["score", "likes", "invites", "campaign"];
const periods = ["week", "all"];
const signedInRead = { auth: "optional", recoverSession: false };
const anonymousRead = { auth: "none" };
const preview = options => typeof invites.isPreview === "function" && invites.isPreview(options);

function matchesIdentity(identity) {
  const current = session.load();
  return current?.user.id === identity?.user.id && current?.accessToken === identity?.accessToken;
}

function campaignRow(row) {
  if (!Number.isSafeInteger(row?.loop) || row.loop < 1 || !Number.isSafeInteger(row.chapter) ||
      row.chapter < 0 || row.chapter > 8 || !Number.isSafeInteger(row.offset) || row.offset < 0 || row.offset > 24)
    throw new Error("排行榜响应无效，请重试");
  return { ...row, progressLabel: `第 ${row.loop} 周目 · 大关 ${row.chapter + 1} · 推进 ${row.offset} 小关` };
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
    boardExpanded: false,
    boardLoading: false,
    boardError: "",
    campaignParticipating: null,
    campaignBusy: false,
    campaignError: ""
  },

  onLoad(options) {
    this._boardRevision = 0;
    this._identityRevision = 0;
    this._campaignViewRevision = 0;
    this._campaignAction = false;
    this._active = false;
    this._firstShow = true;
    this.setData({ singlePage: preview(options) });
    this.setBoardFilters(options);
  },

  onShow() {
    this._active = true;
    const singlePage = (this._firstShow && this.data.singlePage) || preview();
    this._firstShow = false;
    this.setData({ singlePage, campaignBusy: this._campaignAction, campaignError: "" });
    if (!singlePage) this.setBoardFilters(homeTab.takeBoard());
    return this.refresh();
  },

  onHide() {
    this.stop();
    this.setData({ user: null, selfUserId: "", me: null, bindingStatusKnown: false, glassesBound: false, boardLoading: false,
      campaignParticipating: null });
  },

  onUnload() { this.stop(); },

  stop() {
    this._active = false;
    this._boardRevision++;
    this._identityRevision++;
    this._campaignViewRevision++;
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
      this.setData({ user: result.user, bindingStatusKnown: true,
        glassesBound: result.bound === true || result.deviceBound === true || result.rokidBound === true });
    } catch (_) { /* History stays hidden until the current binding is verified. */ }
  },

  setBoardFilters(selection) {
    const boardMetric = metrics.includes(selection?.metric) ? selection.metric : this.data.boardMetric;
    const boardPeriod = boardMetric !== "campaign" && periods.includes(selection?.period) ? selection.period : this.data.boardPeriod;
    if (boardMetric === this.data.boardMetric && boardPeriod === this.data.boardPeriod) return false;
    this._campaignViewRevision++;
    this.setData({ boardMetric, boardPeriod, items: [], rankItems: [], boardExpanded: false, me: null, boardError: "",
      campaignParticipating: null, campaignError: "" });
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
    const { boardPeriod: preferredPeriod, boardMetric, singlePage } = this.data;
    const campaign = boardMetric === "campaign";
    const boardPeriod = campaign ? "all" : preferredPeriod;
    const identity = singlePage ? null : session.load();
    const revision = ++this._boardRevision;
    const sameView = () => this._active && revision === this._boardRevision && preferredPeriod === this.data.boardPeriod &&
      boardMetric === this.data.boardMetric && singlePage === this.data.singlePage;
    const current = () => sameView() && (singlePage || matchesIdentity(identity));
    this.setData({ boardLoading: true, boardError: "", me: null, selfUserId: "", campaignParticipating: null });
    try {
      let result;
      let selfUserId = identity?.user.id || "";
      try { result = await api.leaderboard(boardPeriod, boardMetric, identity ? signedInRead : anonymousRead); }
      catch (error) {
        if (!identity || error.status !== 401 || !current()) throw error;
        selfUserId = "";
        result = await api.leaderboard(boardPeriod, boardMetric, anonymousRead);
      }
      if (!current()) return;
      if (!result || result.period !== boardPeriod || (result.metric !== boardMetric && !(boardMetric === "score" && result.metric === undefined)) ||
          !Array.isArray(result.items) || (campaign && typeof result.participating !== "boolean"))
        throw new Error("排行榜响应无效，请重试");
      const items = result.items.map(item => ({ ...(campaign ? campaignRow(item) : item), avatarSrc: profile.avatarSrc(item.avatarUrl) }));
      const me = selfUserId && result.me?.userId === selfUserId ? result.me : null;
      this.setData({ items, rankItems: this.data.boardExpanded ? items : items.slice(0, 3), selfUserId,
        me: campaign && me ? campaignRow(me) : me,
        campaignParticipating: campaign && selfUserId ? result.participating : null });
    } catch (error) {
      if (current()) this.setData({ boardError: error.message || "排行榜暂时不可用" });
    } finally {
      if (sameView()) this.setData({ boardLoading: false });
    }
  },

  async changeCampaignParticipation(event) {
    const action = event.currentTarget.dataset.action;
    const login = action === "login";
    const joined = action === "join";
    if (!(login || joined || action === "leave") || this.data.boardLoading || this.data.boardError || this._campaignAction) return;
    const active = () => this._active && !this.data.singlePage && this.data.boardMetric === "campaign";
    if (!active()) return;

    const identity = session.load();
    const canChange = () => identity && this.data.selfUserId === identity.user.id &&
      this.data.campaignParticipating === !joined &&
      (!joined || (this.data.user?.id === identity.user.id && this.data.user.phoneVerified === true));
    if (login ? this.data.selfUserId : !canChange()) return;

    const revision = this._campaignViewRevision;
    const current = () => active() && revision === this._campaignViewRevision;
    let submitted = false;
    this._campaignAction = true;
    this.setData({ campaignBusy: true, campaignError: "" });
    try {
      if (login) {
        const signedIn = await session.login(Boolean(identity));
        if (current() && matchesIdentity(signedIn)) await this.refresh();
        return;
      }

      const confirmed = await new Promise(resolve => wx.showModal({
        title: joined ? "加入战役榜" : "退出战役榜",
        content: joined ? "加入后，战役榜会公开你的昵称、头像、游戏内玩家编号和最远战役进度。你可以随时退出。" :
          "退出后，战役榜将隐藏你的名次和进度。眼镜上的战役云存档会保留。",
        confirmText: joined ? "确认加入" : "确认退出",
        success: result => resolve(result.confirm === true),
        fail: () => resolve(false),
      }));
      if (!confirmed || !current() || !matchesIdentity(identity) || this.data.boardLoading || this.data.boardError || !canChange()) return;

      submitted = true;
      const result = await api.setCampaignParticipation(joined);
      if (result?.joined !== joined) throw new Error("参榜状态响应无效，请刷新确认");
    } catch (error) {
      if (current() && (login || matchesIdentity(identity))) {
        this.setData({ campaignError: error.status === 401 && !login ? "请重新登录后再试" : error.message || "操作失败，请重试" });
      }
    } finally {
      this._campaignAction = false;
      if (this._active) this.setData({ campaignBusy: false });
      if (submitted && active() && matchesIdentity(identity)) await this.loadLeaderboard();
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
