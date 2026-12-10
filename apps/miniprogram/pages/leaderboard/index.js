const likes = require("../../utils/like-progress");
const events = require("../../utils/play-events");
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

// The visible list can skip the nearest higher score. Older servers still
// support a personal-best goal without guessing an opponent from the top rows.
function sprintGoal(me, higher, period) {
  if (!me || !Number.isSafeInteger(me.score) || me.score < 0) return null;
  const chasing = me.rank > 1 && Number.isSafeInteger(higher) && higher > me.score;
  // A distant rival should not make a personal best feel like a failed run.
  // Keep the exact rival available under More. This only suggests a goal.
  const step = Math.max(1, Math.ceil(me.score / 10));
  if (period === "week" && chasing && higher - me.score > Math.max(4, step * 2)) {
    const target = Math.min(me.score + step, 99999);
    if (target > me.score) return {
      title: "挑战个人纪录", current: me.score, target, rival: higher,
      progress: Math.floor(me.score / target * 100),
      hint: "",
    };
  }
  const target = chasing ? higher : me.score + 1;
  if (!Number.isSafeInteger(target)) return null;
  const label = period === "week" ? "本周" : "历史";
  return {
    title: chasing ? "追平前一名" : "刷新" + label + "纪录",
    target,
    current: me.score,
    progress: Math.floor(me.score / target * 100),
    hint: chasing && Number.isSafeInteger(target + 1) ? `${target + 1} 分反超` : ""
  };
}

const WEEK = 7 * 86400000;
const score = value => Number.isSafeInteger(value) && value >= 0;

function weekDates(start) {
  const time = Date.parse(start);
  if (!Number.isFinite(time) || new Date(time).toISOString() !== start ||
      new Date(time).getUTCDay() !== 0 || !start.endsWith("T16:00:00.000Z")) return null;
  const monday = offset => new Date(time + 8 * 3600000 + offset).toISOString().slice(0, 10);
  return { before: monday(0), previous: monday(-WEEK), start: time, end: time + WEEK };
}

function compareWeeks(page, dates, current) {
  if (!Array.isArray(page?.items) || (current !== null && !score(current))) throw new Error("invalid week");
  for (const row of page.items) {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(row?.monday) || !score(row.bestScore)) throw new Error("invalid score");
    const monday = new Date(row.monday);
    if (monday.getUTCDay() !== 1 || monday.toISOString().slice(0, 10) !== row.monday) throw new Error("invalid date");
  }
  const tape = page.items.find(row => row.monday === dates.previous);
  const previous = tape ? tape.bestScore : null;
  const delta = previous === null || current === null ? null : current - previous;
  const change = previous === null ? "上周没有已结算成绩" : current === null ? "本周还没有已结算成绩"
    : delta === 0 ? "两周持平" : delta > 0 ? `比上周高 ${delta} 分` : `比上周低 ${-delta} 分`;
  const comparison = { previous, current, change };
  const chase = previous !== null && previous > (current ?? 0);
  const target = chase ? previous : (current ?? 0) + 1;
  if (!Number.isSafeInteger(target)) return { comparison, sprintGoal: null };
  const title = chase ? "追平上周" : current === null ? "本周首分" : delta === 0 ? "超过上周" : "刷新本周";
  const hint = target > 99999 ? "超过眼镜目标上限 99999 分。" : "";
  if (chase && target < 99999) comparison.alternative = target + 1;
  return { comparison, sprintGoal: { title, target, hint, current, progress: Math.floor((current ?? 0) / target * 100) } };
}

// The live board is provisional. Only the public weekly score board awards the F code.
function prizeChase(items, me, privateView) {
  if (privateView) return null;
  const top = items[0];
  if (!top) return { line: "本周暂无成绩" };
  if (top.rank !== 1 || !score(top.score)) return null;
  const tied = items.some(row => row.rank === 1 && row.userId !== top.userId);
  const target = top.score < 99999 ? top.score + 1 : null;
  if (me?.rank === 1) return { line: tied ? "暂时并列第一" : "暂居第一", target };
  if (!me) return { line: "", target };
  return { line: "距榜首 " + (top.score - me.score) + " 分", target };
}

function matchesIdentity(identity) {
  const current = session.load();
  return current?.user.id === identity?.user.id && current?.accessToken === identity?.accessToken;
}

Page({
  data: {
    boardMore: false, fCodeOpen: false, prize: null, prizePin: false,
    boardMetric: "score",
    boardPeriod: "week",
    singlePage: false,
    user: null,
    selfUserId: "",
    bindingStatusKnown: false, bindingError: false,
    glassesBound: false,
    items: [],
    rankItems: [],
    me: null, sprintGoal: null,
    canCallPlayers: false, callingPlayer: false, privateView: false,
    boardExpanded: false,
    boardLoading: false,
    comparison: null, boardError: "", goalBusy: false, goalNotice: "", weekStart: ""
  },

  onLoad(options) {
    this._comparisonRevision = 0;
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
    this.setData({ boardMore: false, fCodeOpen: false, prize: null });
    this.setData({ user: null, selfUserId: "", me: null, sprintGoal: null, bindingStatusKnown: false, glassesBound: false,
      items: [], rankItems: [], canCallPlayers: false, callingPlayer: false, privateView: false, boardLoading: false });
  },

  onUnload() { this.onHide(); },

  stop() {
    this.resetComparison();
    this._playerCall = null;
    this._phones = new Map();
    this._boardIdentity = null;
    this._rankGoal = null;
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

  bindingRequired() {
    this._identityRevision++;
    this.resetComparison();
    this._rankGoal = null;
    this.setData({ bindingStatusKnown: true, bindingError: false, glassesBound: false, sprintGoal: null, prizePin: false,
      goalNotice: "请重新绑定眼镜" });
  },

  setBoardFilters(selection) {
    const boardMetric = metrics.includes(selection?.metric) ? selection.metric : this.data.boardMetric;
    const boardPeriod = periods.includes(selection?.period) ? selection.period : this.data.boardPeriod;
    if (boardMetric === this.data.boardMetric && boardPeriod === this.data.boardPeriod) return false;
    this.resetComparison();
    this.setData({ fCodeOpen: false, prize: null, boardMetric, boardPeriod, items: [], rankItems: [], boardExpanded: false,
      selfUserId: "", me: null, sprintGoal: null, canCallPlayers: false, callingPlayer: false, privateView: false, boardError: "" });
    return true;
  },

  selectBoardMetric(event) {
    if (this.setBoardFilters({ metric: event.currentTarget.dataset.metric })) return this.loadLeaderboard();
  },

  selectBoardPeriod(event) {
    if (this.setBoardFilters({ period: event.currentTarget.dataset.period })) return this.loadLeaderboard();
  },

  resetComparison() {
    this._comparisonRevision++;
    if (this._expiry != null) clearTimeout(this._expiry);
    this._expiry = null;
    this.setData({ comparison: null, goalBusy: false, goalNotice: "", weekStart: "" });
  },

  currentWeek() {
    const dates = weekDates(this.data.weekStart);
    const now = Date.now();
    if (dates && now >= dates.start && now < dates.end) return dates;
    this.resetComparison();
    this._phones.clear();
    this.setData({ sprintGoal: null, me: null, items: [], rankItems: [], canCallPlayers: false, callingPlayer: false, privateView: false, boardError: "周榜已过期，请刷新" });
    return null;
  },

  async toggleComparison() {
    const { singlePage, boardMetric, boardPeriod, selfUserId, comparison, goalBusy, me, weekStart } = this.data;
    if (!this._active || singlePage || boardMetric !== "score" || boardPeriod !== "week" ||
        !this.data.glassesBound || !selfUserId || !weekStart || goalBusy || this.data.boardLoading) return;
    const identity = this._boardIdentity;
    if (!identity || !matchesIdentity(identity)) return this.loadLeaderboard();
    const dates = this.currentWeek();
    if (!dates) return;
    if (comparison) {
      this.resetComparison();
      this.setData({ weekStart, sprintGoal: this._rankGoal });
      return;
    }
    const revision = ++this._comparisonRevision;
    const current = () => {
      if (!this._active || revision !== this._comparisonRevision || this.data.singlePage) return false;
      if (!matchesIdentity(identity)) { this.loadLeaderboard(); return false; }
      return Boolean(this.currentWeek());
    };
    this.setData({ comparison: { loading: true }, sprintGoal: null, goalNotice: "" });
    if (typeof setTimeout === "function") {
      this._expiry = setTimeout(current, Math.max(1, dates.end - Date.now()));
    }
    try {
      // A missing public row can still have private scores (e.g. an excluded
      // administrator). Only read that user's private week on explicit opt-in.
      const history = me ? await api.cartridges(dates.before) : await api.cartridges();
      if (!current()) return;
      const best = me ? me.score : history?.items?.find(row => row.monday === dates.before)?.bestScore ?? null;
      this.setData(compareWeeks(history, dates, best));
    } catch (error) {
      if (!current()) return;
      if (error?.status === 403 && error.code === "GLASSES_BINDING_REQUIRED") return this.bindingRequired();
      this.setData({ comparison: { error: "暂时无法比较，请返回后重试" } });
    }
  },

  swapComparisonTarget() {
    const { comparison, sprintGoal, goalBusy, singlePage } = this.data;
    if (!this._active || singlePage || !this.data.glassesBound || goalBusy || !comparison?.alternative || !sprintGoal) return;
    if (!matchesIdentity(this._boardIdentity)) return this.loadLeaderboard();
    if (!this.currentWeek()) return;
    const target = comparison.alternative;
    this.setData({
      comparison: { ...comparison, alternative: sprintGoal.target },
      sprintGoal: { ...sprintGoal, target, title: target === comparison.previous ? "追平上周" : "超过上周",
        progress: Math.floor((comparison.current ?? 0) / target * 100) },
      goalNotice: ""
    });
  },

  swapRival() {
    const base = this._rankGoal;
    if (!this._active || !this.data.glassesBound || !base?.rival || !this.data.boardMore || this.data.comparison || this.data.goalBusy) return;
    const target = base.rival;
    const goal = this.data.sprintGoal?.target === target ? base : {
      ...base, title: "追平前一名", target, rival: base.target,
      progress: Math.floor(base.current / target * 100),
      hint: "",
    };
    this.setData({ sprintGoal: goal, goalNotice: "" });
  },

  toggleMore() {
    if (this.data.goalBusy) return;
    if (this.data.comparison) {
      const { weekStart } = this.data;
      this.resetComparison();
      this.setData({ weekStart, sprintGoal: this._rankGoal });
    }
    if (this.data.boardMore && this._rankGoal?.rival) this.setData({ sprintGoal: this._rankGoal });
    if (!this.data.boardMore) events.record(this.data.selfUserId, "board_more");
    this.setData({ boardMore: !this.data.boardMore, goalNotice: "" });
  },
  openFCode() {
    if (this._active && !this.data.singlePage && this.data.boardPeriod === "week" && this.data.boardMetric === "score") {
      this.setData({ fCodeOpen: true });
      events.record(this.data.selfUserId, "prize_rules");
    }
  },
  closeFCode() { this.setData({ fCodeOpen: false }); },
  pinChampion() {
    if (!this.data.privateView && !this.data.boardLoading && !this.data.boardError && this.data.prize?.target)
      this.confirmScore({ target: this.data.prize.target }, true);
  },
  pinScore() { this.confirmScore(this.data.sprintGoal, false); },
  confirmScore(sprintGoal, prizePin) {
    const { singlePage, boardMetric, boardPeriod, weekStart, selfUserId, glassesBound, goalBusy } = this.data;
    if (!this._active || singlePage || boardMetric !== "score" || boardPeriod !== "week" ||
        !glassesBound || goalBusy || !weekStart || !sprintGoal || !score(sprintGoal.target) || sprintGoal.target < 1 || sprintGoal.target > 99999) return;
    const identity = session.load();
    if (!identity || identity.user.id !== selfUserId || !matchesIdentity(this._boardIdentity)) return this.loadLeaderboard();
    if (!this.currentWeek()) return;
    const revision = this._boardRevision;
    const comparisonRevision = this._comparisonRevision;
    const identityRevision = this._identityRevision;
    const active = () => {
      if (!this._active || revision !== this._boardRevision || comparisonRevision !== this._comparisonRevision) return false;
      if (!matchesIdentity(identity)) { this.loadLeaderboard(); return false; }
      return Boolean(this.currentWeek());
    };
    const goal = sprintGoal.target;
    this.setData({ prizePin, goalBusy: true, goalNotice: "" });
    wx.showModal({
      title: "挑战单局 " + goal + " 分",
      content: (prizePin ? "按当前榜首分数设定，榜单变化时目标保持不变。" : "") + "将替换已有的本周目标。新版眼镜结算时显示进度，也可在首页更改。",
      confirmText: "设为目标",
      fail: () => { if (active()) this.setData({ goalBusy: false }); },
      success: async result => {
        if (!active()) return;
        if (!result.confirm) { this.setData({ goalBusy: false }); return; }
        try {
          await api.setChallenge({ kind: "score", goal, weekStartsAt: weekStart });
          if (active()) events.record(selfUserId, "goal_set");
          if (active()) this.setData({ goalBusy: false, goalNotice: "已设为本周目标 · 单局 " + goal + " 分" });
        } catch (error) {
          // A switch between boards does not restore a revoked binding. A fresh
          // identity check, however, supersedes a late denial from the old view.
          if (error.status === 403 && error.code === "GLASSES_BINDING_REQUIRED" && this._active &&
              identityRevision === this._identityRevision && matchesIdentity(identity)) return this.bindingRequired();
          if (active()) this.setData({ goalBusy: false, goalNotice: error.status === 409 ?
            "成绩或周次已变化，请下拉刷新" : "保存结果未确认，请到首页查看" });
        }
      },
    });
  },

  toggleBoardExpanded() {
    const boardExpanded = !this.data.boardExpanded;
    this.setData({ boardExpanded, rankItems: boardExpanded ? this.data.items : this.data.items.slice(0, 3) });
  },

  async loadLeaderboard() {
    if (!this._active) return;
    this.resetComparison();
    this._playerCall = null;
    this._phones = new Map();
    this._boardIdentity = null;
    this._rankGoal = null;
    const { boardPeriod, boardMetric, singlePage } = this.data;
    const identity = singlePage ? null : session.load();
    if (!singlePage && this._bindingViewer !== undefined && !matchesIdentity(this._bindingViewer)) this.refreshIdentity();
    const revision = ++this._boardRevision;
    const sameView = () => this._active && revision === this._boardRevision && boardPeriod === this.data.boardPeriod &&
      boardMetric === this.data.boardMetric && singlePage === this.data.singlePage;
    const current = () => sameView() && (singlePage || matchesIdentity(identity));
    this.setData({ goalBusy: false, goalNotice: "", weekStart: "", boardLoading: true, boardError: "", items: [], rankItems: [], me: null, sprintGoal: null, canCallPlayers: false, callingPlayer: false, privateView: false, selfUserId: "" });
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
      if (boardMetric === "score" && boardPeriod === "week") events.record(selfUserId, "board_view");
      this._boardIdentity = selfUserId ? identity : null;
      this._rankGoal = boardMetric === "score" ? sprintGoal(me, result.nextHigherScore, boardPeriod) : null;
      this.setData({ weekStart: weekDates(result.window?.start) ? result.window.start : "", items, rankItems: this.data.boardExpanded ? items : items.slice(0, 3), selfUserId,
        me, canCallPlayers, sprintGoal: this._rankGoal,
        prize: boardMetric === "score" && boardPeriod === "week" ? prizeChase(items, me, !!result.privateView) : null,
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
