const likes = require("../../utils/like-progress");
const { encodeDesk, parseDesk } = require("../../utils/desk-share");
const { outfitSrc } = require("../../utils/outfits");
const api = require("../../utils/api");
const config = require("../../utils/config");
const session = require("../../utils/session");
const bindingImage = require("../../utils/binding-image");
const invites = require("../../utils/invites");
const profile = require("../../utils/profile");
const homeTab = require("../../utils/home-tab");
const bindingPollIntervalMs = 2000;
const bindingPollGraceMs = 6000;
const bindingRedemptionWindowMs = 120000;
const lastBindingComicPage = 2;
const defaultHomeTitle = "码鸭制造";

function profileStats(result) {
  const progress = result.campaignProgress;
  const validProgress = progress && Number.isSafeInteger(progress.loop) && progress.loop >= 1 &&
    Number.isSafeInteger(progress.chapter) && progress.chapter >= 0 && progress.chapter <= 8 &&
    Number.isSafeInteger(progress.offset) && progress.offset >= 0 && progress.offset <= 24;
  let campaignLabel = progress === null ? "暂无历史记录" : "—";
  if (validProgress) {
    if (progress.route === "fixed-19-v1") {
      if (progress.loop === 1 && progress.offset <= 19) campaignLabel = `历史已过${progress.offset}关`;
    } else campaignLabel = `历史 · 第 ${progress.loop} 周目 · 大关 ${progress.chapter + 1} · 推进 ${progress.offset} 小关`;
  }
  const record = result.campaignRecord;
  const validRecord = record && Number.isSafeInteger(record.maxCleared) && record.maxCleared >= 0 && record.maxCleared <= 39 &&
    record.maxStageReached === record.maxCleared + 1;
  if (validRecord) {
    campaignLabel = `最高到达第${record.maxStageReached}关 · 已过${record.maxCleared}关`;
  } else if (record === null && progress === undefined) campaignLabel = "暂无历史记录";
  return { campaignLabel, ...(validRecord || (validProgress && campaignLabel !== "—") ? { hasCampaign: true } : {}),
    likeCount: Number.isSafeInteger(result.likeCount) && result.likeCount >= 0 ? result.likeCount : null };
}

function bindingCandidates(result, kind, time) {
  if (!Array.isArray(result?.items)) throw new Error("暂时无法获取眼镜确认码");
  const candidates = new Map();
  for (const item of result.items) {
    if (!item || item.kind !== kind || !/^[a-f0-9]{32}$/.test(item.requestId) ||
        typeof item.confirmationCode !== "string" || !/^\d{6}$/.test(item.confirmationCode)) continue;
    const expiresAt = Date.parse(item.expiresAt);
    if (!(expiresAt > time)) continue;
    const rawCode = item.confirmationCode;
    if (candidates.has(rawCode)) candidates.set(rawCode, null);
    else candidates.set(rawCode, { requestId: item.requestId, code: rawCode.slice(0, 3) + " " + rawCode.slice(3), expiresAt });
  }
  return Array.from(candidates.values()).filter(Boolean);
}

Page({
  data: {
    user: null,
    nickname: "",
    nicknameDirty: false,
    nicknameInputKeys: [{ key: 0 }],
    userAvatarSrc: profile.FALLBACK_AVATAR,
    outfitImage: "", firstPlay: false, unreadOutfits: 0,
    wardrobeReady: false, ownDesk: null, receivedDesk: null,
    avatarPreview: "",
    profileBusy: false,
    profileError: "",
    profileNotice: "",
    profileCanRetry: false,
    profileStats: null,
    busy: false,
    error: "",
    notice: "",
    qrPath: "",
    qrSeconds: 0,
    qrExpired: false,
    legacyBindingCode: false,
    bindingRequests: [],
    bindingUpgradeOpen: false,
    bindingRequestError: "",
    bindingRequestNotice: "",
    personalBest: null,
    personalStatus: "idle",
    personalError: "",
    boardPeriod: "week",
    boardMetric: "score",
    singlePage: false,
    wecomJoinGroupUrl: config.WECOM_JOIN_GROUP_URL || "",
    fCodeOpen: false,
    rankPreview: null,
    receivedShareCode: "",
    receivedCard: null,
    receivedCardLoading: false,
    receivedCardError: "",
    inviteCode: "",
    invitedCount: 0,
    inviteLoading: false,
    inviteError: "",
    bindingPanelOpen: false,
    bindingComicVisible: false,
    bindingComicPage: 0,
    bindingHelpOpen: false,
    bindingStatusKnown: false,
    glassesBound: false,
    bindingMode: null,
  },

  onLoad(options) {
    this._revision = 0;
    this._personalRevision = 0;
    this._identityRevision = 0;
    this._active = false;
    this._destroyed = false;
    this._lastUnboundUserId = null;
    this._image = null;
    this._bindingWatch = null;
    this._inviteRevision = 0;
    this._receivedRevision = 0;
    this._rankPreviewRequest = null;
    this._profileRevision = 0;
    this._profileWrite = null;
    this._profileNeedsSave = false;
    this._profileUploadingAvatar = "";
    this._avatarSelectionRevision = 0;
    this._avatarInspection = null;
    this._releasedProfileAvatars = new Set();
    this._readyNickname = null;
    this._nicknameInputGeneration = 0;
    this._avatarChoice = null;
    this._nicknameDraftRevision = 0;
    this._nicknameReviewCount = 0;
    this._nicknameReviewCandidate = null;
    this._reviewedNickname = "";
    this._nicknameReviewFailed = "";
    try { this._nicknameReviewSupported = typeof wx.canIUse === "function" && wx.canIUse("input.bindnicknamereview"); }
    catch (_) { this._nicknameReviewSupported = false; }
    const singlePage = typeof invites.isPreview === "function" && invites.isPreview();
    const ref = options && options.ref;
    const receivedShareCode = typeof ref === "string" && /^[a-f0-9]{32}$/i.test(ref) ? ref.toLowerCase() : "";
    const metric = ["score", "likes", "invites"].includes(options?.metric) ? options.metric : null;
    const period = options?.period === "week" || options?.period === "all" ? options.period : null;
    const boardMetric = metric || "score";
    const boardPeriod = period || "week";
    this._linkedBoard = !receivedShareCode && options?.join !== "1" && (metric || period)
      ? { metric: boardMetric, period: boardPeriod } : null;
    this.setData({ singlePage, receivedShareCode, receivedDesk: receivedShareCode ? parseDesk(options?.desk) : null, boardMetric, boardPeriod });
    if (!singlePage) invites.remember(ref, !!session.load());
    this.updateShareMenu();
  },
  onShow() {
    this._active = true;
    // WeChat can reuse this page when leaving the Moments single-page preview.
    const singlePage = typeof invites.isPreview === "function" && invites.isPreview();
    if (singlePage !== this.data.singlePage) {
      this._identityRevision++;
      this._inviteRevision++;
      this._receivedRevision++;
      this.clearPersonalBest();
      this._rankPreviewRequest = null;
      this.setData({ singlePage, fCodeOpen: false, rankPreview: null });
      if (singlePage) {
        this._revision++;
        this.clearBinding(false);
        this.clearProfile();
        this.setData({ user: null, nickname: "", nicknameDirty: false, profileStats: null, glassesBound: false, bindingMode: null,
          inviteCode: "", invitedCount: 0, inviteLoading: false, inviteError: "", bindingPanelOpen: false,
          bindingComicVisible: false, bindingComicPage: 0, bindingStatusKnown: false });
      } else {
        invites.remember(this.data.receivedShareCode, !!session.load());
      }
    }
    if (!singlePage) {
      const action = homeTab.takeAction();
      const linked = this._linkedBoard;
      this._linkedBoard = null;
      if (action?.kind === "album" && action.owner === session.load()?.user.id) {
        this._albumRequest = action;
      } else if (action === "join") {
        this.setData({ bindingComicPage: 0, bindingPanelOpen: false, error: "", notice: "" });
        wx.pageScrollTo?.({ scrollTop: 0, duration: 0 });
      } else if (linked && typeof wx.switchTab === "function") {
        const cancelHandoff = homeTab.stageBoard(linked.metric, linked.period);
        const fail = () => {
          if (cancelHandoff() && this._active) return this.showHome();
        };
        try { return wx.switchTab({ url: homeTab.BOARD_PATH, fail }); }
        catch (_) { return fail(); }
      }
    }
    return this.showHome();
  },
  showHome() {
    this.syncIdentity();
    this.updateShareMenu();
    return this.refresh();
  },
  onHide() { this.stop(); },
  onUnload() { this._destroyed = true; this.stop(); },
  stop() {
    this._albumRequest = null;
    this._active = false;
    this._revision++;
    this._identityRevision++;
    this._inviteRevision++;
    this._receivedRevision++;
    this._rankPreviewRequest = null;
    this.clearPersonalBest();
    this.clearBinding(false);
    this.clearProfile();
    if (!this._destroyed) this.setData({ bindingComicVisible: false, bindingStatusKnown: false, profileStats: null, fCodeOpen: false });
  },
  openLikes() {
    if (!this._active || this.data.singlePage || this.data.fCodeOpen || this._openingLikes) return;
    const owner = this.data.user?.id;
    const total = this.data.profileStats?.likeCount;
    if (!owner || session.load()?.user.id !== owner || !(total > 0)) return;
    const cancel = homeTab.stageBoard("likes", "all");
    this._openingLikes = true;
    const fail = () => {
      this._openingLikes = false;
      if (cancel() && this._active && session.load()?.user.id === owner)
        wx.showToast({ title: "暂时打不开点赞榜", icon: "none" });
    };
    try { wx.switchTab({ url: homeTab.BOARD_PATH, success: () => { this._openingLikes = false; }, fail }); }
    catch (_) { fail(); }
  },
  openWeeklyBoard() {
    if (!this._active || this.data.singlePage) return;
    const cancel = homeTab.stageBoard("score", "week");
    const fail = () => {
      if (cancel() && this._active) wx.showToast({ title: "暂时打不开周榜，请重试", icon: "none" });
    };
    try { wx.switchTab({ url: homeTab.BOARD_PATH, fail }); }
    catch (_) { fail(); }
  },
  openFCode() {
    if (this._active && !this.data.singlePage) {
      this.setData({ fCodeOpen: true });
    }
  },
  closeFCode() {
    if (this.data.fCodeOpen) this.setData({ fCodeOpen: false });
  },
  syncIdentity() {
    const user = this.data.singlePage ? null : session.load()?.user || null;
    this.updateHomeTitle(user);
    if (this.data.singlePage) return;
    if (user?.id !== this.data.user?.id) {
      const continueComic = !this.data.user && this.data.bindingComicVisible;
      this._lastUnboundUserId = null;
      this._revision++;
      this.clearPersonalBest();
      this.clearBinding(false);
      this.clearProfile();
      this.setData({ glassesBound: false, bindingMode: null, bindingStatusKnown: false, bindingPanelOpen: false, profileStats: null,
        bindingComicVisible: false, bindingComicPage: continueComic ? this.data.bindingComicPage : 0, legacyBindingCode: false,
        nicknameDirty: false, nickname: user ? user.nickname || "" : "",
        inviteCode: "", invitedCount: 0, inviteLoading: false, inviteError: "" });
      this.updateShareMenu();
    }
    this.setData({ user, userAvatarSrc: profile.avatarSrc(user && user.avatarUrl) });
    if (!user) this.setData({ inviteCode: "", invitedCount: 0, inviteLoading: false, inviteError: "" });
    if (!this.data.nicknameDirty) this.setData({ nickname: user ? user.nickname || "" : "" });
    this.offerBindingComic();
  },
  updateHomeTitle(user) {
    if (!this._active || typeof wx.setNavigationBarTitle !== "function") return;
    const nickname = typeof user?.nickname === "string" ? user.nickname.trim() : "";
    const title = nickname || defaultHomeTitle;
    if (title === this._homeTitle) return;
    this._homeTitle = title;
    wx.setNavigationBarTitle({ title });
  },
  async refresh() {
    if (this.data.singlePage) return this._linkedBoard ? this.loadRankPreview() : this.loadReceivedShare();
    let bindingCode;
    try {
      await this.refreshIdentity();
      if (this._active) {
        this.syncIdentity();
        bindingCode = this.createBinding();
      }
    } catch (error) {
      if (this._active) {
        this.syncIdentity();
        this.setData({ error: error.message || "账号信息暂时不可用" });
      }
    }
    await Promise.all([bindingCode, this.loadPersonalBest(), this.loadInvites(), this.loadReceivedShare()]);
  },
  async refreshIdentity(bindingWatch = null) {
    if (this.data.singlePage) return;
    const userId = session.load()?.user.id;
    if (!userId) return;
    const revision = bindingWatch ? this._identityRevision : ++this._identityRevision;
    if (this._active && !bindingWatch) this.setData({ profileStats: null });
    const result = await api.me();
    if (revision !== this._identityRevision || session.load()?.user.id !== userId || result.user?.id !== userId ||
        (bindingWatch && this._bindingWatch !== bindingWatch)) return;
    const glassesBound = result.bound === true || result.deviceBound === true || result.rokidBound === true;
    const bindingMode = result.deviceBound === true ? "device" : result.rokidBound === true ? "rokid" : null;
    if (bindingWatch && !glassesBound) return false;
    if (!bindingWatch) session.updateUser(result.user);
    if (this._active) {
      if (!bindingWatch) this.syncIdentity();
      if (glassesBound && this._bindingWatch?.kind === "bind") {
        this._identityRevision++;
        this.clearBinding(false);
        this.setData({ notice: "眼镜绑定成功" });
      }
      this.setBindingStatus(glassesBound, bindingMode);
      if (!bindingWatch) {
        const stats = profileStats(result);
        if (result.hasPublicOutfit === true) stats.hasPublicOutfit = true;
        const added = likes.delta(wx, userId, stats.likeCount);
        if (added) stats.newLikes = added;
        this.setData({ profileStats: stats });
      }
    }
  },
  async onPullDownRefresh() {
    try {
      const announcements = this.data.singlePage ? null : this.selectComponent?.("#official-announcements");
      const workshop = !this.data.singlePage && this.data.user && this.data.bindingStatusKnown && this.data.glassesBound
        ? this.selectComponent?.("#workshop") : null;
      await Promise.all([this.refresh(), announcements?.refresh(), workshop?.refresh()]);
    } finally { wx.stopPullDownRefresh(); }
  },
  async action(work) {
    if (this.data.singlePage || this.data.busy || !this._active) return;
    this.setData({ busy: true, error: "", notice: "" });
    try {
      return await work();
    } catch (error) {
      if (this._active) this.setData({ error: error.message || "操作未完成，请重试" });
    } finally {
      if (!this._destroyed) {
        this.syncIdentity();
        this.setData({ busy: false });
      }
    }
  },
  async login() {
    const loggedIn = await this.action(async () => {
      await session.login(false);
      if (!this._active) return false;
      this.syncIdentity();
      const userId = this.data.user?.id;
      await this.refreshIdentity();
      return this._active && Boolean(userId) && session.load()?.user.id === userId;
    });
    if (loggedIn) await Promise.all([this.prepareBindingCode(), this.loadPersonalBest(), this.loadInvites()]);
  },
  async authorizePhone(event) {
    if (!this.data.user || this.data.user.phoneVerified) return;
    const userId = this.data.user.id;
    if (session.load()?.user.id !== userId) return;
    const code = event.detail && event.detail.code;
    if (typeof code !== "string" || !code) {
      this.setData({ error: "请通过微信授权手机号后继续绑定" });
      return;
    }
    const verified = await this.action(async () => {
      const result = await api.phone(code);
      if (result.user?.id !== userId || session.load()?.user.id !== userId || !result.user.phoneVerified) return false;
      // A profile read that started before this write cannot restore the old phone state.
      this._identityRevision++;
      session.updateUser(result.user);
      if (this._active && this.data.user?.id === userId) this.setData({ notice: "手机号已验证，可以绑定眼镜" });
      return true;
    });
    if (verified && this.data.user?.id === userId) return this.prepareBindingCode();
  },
  toggleBindingPanel() {
    if (!this._active || this.data.singlePage || this.data.busy) return;
    if (this.data.bindingStatusKnown && this.data.glassesBound) {
      if (this.data.bindingPanelOpen) this.setData({ bindingPanelOpen: false, error: "", notice: "" });
      else return this.openProfile();
      return;
    }
    if (this.data.bindingComicVisible) return;
    this.setData({ bindingComicPage: 0, error: "", notice: "" });
    if (this.data.user && !this.data.bindingStatusKnown)
      return this.checkBindingStatus();
    this.offerBindingComic();
  },
  async checkBindingStatus() {
    if (!this._active || this.data.singlePage || this.data.busy) return;
    await this.action(() => this.refreshIdentity());
    if (!this.data.error) return this.createBinding();
  },
  setBindingStatus(glassesBound, bindingMode) {
    if (bindingMode !== "device" && this._bindingWatch?.kind === "upgrade") this.clearBinding(false);
    const update = { glassesBound, bindingMode, bindingStatusKnown: true };
    if (!glassesBound && this._albumRequest) {
      this._albumRequest = null;
      update.notice = "绑定眼镜后，可以在工位查看成就图鉴";
    }
    if (!glassesBound) Object.assign(update, { outfitImage: "", firstPlay: false, unreadOutfits: 0, wardrobeReady: false, ownDesk: null });
    const owner = this.data.user?.id;
    const justBound = glassesBound && owner && !this.data.glassesBound &&
      (this._lastUnboundUserId === owner || this.data.bindingComicVisible);
    this._lastUnboundUserId = glassesBound ? null : owner;
    if (glassesBound) {
      update.bindingComicVisible = false;
      update.bindingComicPage = 0;
      update.legacyBindingCode = false;
    } else if (this.data.glassesBound) update.bindingPanelOpen = false;
    this.setData(update, () => {
      // The binding comic can leave the viewport far down the old page.
      // Only reset it on the verified unbound → bound transition.
      if (justBound && this._active && !this.data.singlePage && this.data.glassesBound &&
          this.data.user?.id === owner && this.data.wecomJoinGroupUrl)
        wx.pageScrollTo?.({ scrollTop: 0, duration: 0 });
    });
    this.updateShareMenu();
    this.offerBindingComic();
  },
  offerBindingComic() {
    if (!this._active || this.data.singlePage || this.data.bindingComicVisible || this.data.glassesBound ||
        (this.data.user && !this.data.bindingStatusKnown && this._lastUnboundUserId !== this.data.user.id)) return;
    this.setData({ bindingComicVisible: true });
  },
  toggleBindingHelp() {
    this.setData({ bindingHelpOpen: !this.data.bindingHelpOpen });
  },
  previousBindingComicPage() {
    if (this.data.bindingComicVisible && this.data.bindingComicPage > 0)
      this.setData({ bindingComicPage: this.data.bindingComicPage - 1, bindingHelpOpen: false });
  },
  nextBindingComicPage() {
    if (!this.data.bindingComicVisible || this.data.bindingComicPage >= lastBindingComicPage) return;
    const bindingComicPage = this.data.bindingComicPage + 1;
    this.setData({ bindingComicPage, bindingHelpOpen: false }, () => {
      if (this._active && this.data.bindingComicVisible && this.data.bindingComicPage === bindingComicPage)
        wx.pageScrollTo?.({ selector: ".binding-comic", duration: 0 });
    });
    if (bindingComicPage === lastBindingComicPage) return this.prepareBindingCode();
  },
  nicknameInput(event) {
    if (!this._active || this.data.singlePage || !this.data.user) return;
    if (!this.nicknameEventCurrent(event)) return;
    if (typeof event.detail?.value !== "string") return;
    const nickname = Array.from(event.detail.value).slice(0, 24).join("");
    this._nicknameDraftRevision++;
    this._reviewedNickname = "";
    this._nicknameReviewFailed = "";
    this._nicknameReviewCandidate = null;
    this._readyNickname = null;
    this.setData({ nickname, nicknameDirty: true, profileError: "", profileNotice: "", profileCanRetry: false });
    return nickname;
  },
  nicknameEventCurrent(event) {
    const generation = event.currentTarget && event.currentTarget.dataset && event.currentTarget.dataset.generation;
    return generation !== undefined && String(generation) === String(this._nicknameInputGeneration);
  },
  nicknameBlur(event) {
    if (!this._active || this.data.singlePage || !this.data.user ||
        !this.nicknameEventCurrent(event) || typeof event.detail?.value !== "string") return;
    let nickname;
    try { nickname = profile.nickname(event.detail.value); }
    catch (error) {
      this._nicknameDraftRevision++;
      this._nicknameReviewCandidate = null;
      this._reviewedNickname = "";
      this._nicknameReviewFailed = "";
      this._readyNickname = null;
      this.setData({ nickname: event.detail.value, nicknameDirty: true,
        profileError: error.message, profileNotice: "", profileCanRetry: false });
      return;
    }
    if (nickname !== this.data.nickname) this._nicknameDraftRevision++;
    this.setData({ nickname, nicknameDirty: nickname !== (this.data.user.nickname || ""), profileError: "", profileCanRetry: false });
    if (!this.data.nicknameDirty) { this._readyNickname = null; return; }
    if (!this._nicknameReviewSupported) { this._readyNickname = nickname; return this.saveProfile(); }
    this._readyNickname = null;
    this.setData({ profileNotice: "昵称校验中…" });
    this._nicknameReviewCount++;
    // Overlapping native reviews cannot be associated with a unique value; drain them before accepting another review.
    this._nicknameReviewCandidate = this._nicknameReviewCount === 1 ? {
      nickname, draftRevision: this._nicknameDraftRevision,
      revision: this._profileRevision, userId: this.data.user.id,
    } : null;
  },
  nicknameReview(event) {
    if (!this._active || !this._nicknameReviewSupported || !this.nicknameEventCurrent(event) || this._nicknameReviewCount < 1) return;
    this._nicknameReviewCount--;
    const candidate = this._nicknameReviewCandidate;
    this._nicknameReviewCandidate = null;
    if (this._nicknameReviewCount) return;
    if (!candidate || candidate.draftRevision !== this._nicknameDraftRevision ||
        !this.profileCurrent(candidate.revision, candidate.userId)) {
      if (this.data.nicknameDirty && !this.data.profileError)
        this.setData({ profileNotice: "", profileError: "昵称已修改，请重新结束输入以完成微信校验", profileCanRetry: false });
      return;
    }
    if (event.detail?.pass === true) {
      this._reviewedNickname = candidate.nickname;
      this._nicknameReviewFailed = "";
      this._readyNickname = candidate.nickname;
      this.setData({ profileError: "", profileNotice: "", profileCanRetry: false });
      return this.saveProfile();
    } else {
      this._reviewedNickname = "";
      this._readyNickname = null;
      this._nicknameReviewFailed = candidate.nickname;
      this.setData({ profileError: "昵称校验未通过，请重新填写昵称", profileNotice: "", profileCanRetry: false });
    }
  },
  clearProfile() {
    this._profileRevision++;
    this._profileNeedsSave = false;
    this._readyNickname = null;
    this._avatarSelectionRevision++;
    this._nicknameInputGeneration++;
    this._avatarChoice = null;
    this._nicknameReviewCount = 0;
    this._nicknameReviewCandidate = null;
    this._reviewedNickname = "";
    this._nicknameReviewFailed = "";
    this.removeProfileAvatar(this.data.avatarPreview);
    this.removeProfileAvatar(this._profileUploadingAvatar);
    this._profileUploadingAvatar = "";
    this._avatarInspection = null;
    if (!this._destroyed) this.setData({ nicknameInputKeys: [{ key: this._nicknameInputGeneration }],
      nickname: this.data.user ? this.data.user.nickname || "" : "", nicknameDirty: false,
      avatarPreview: "", profileBusy: false, profileError: "", profileNotice: "", profileCanRetry: false });
  },
  removeProfileAvatar(filePath) {
    if (!filePath || this._releasedProfileAvatars.has(filePath)) return;
    this._releasedProfileAvatars.add(filePath);
    profile.removeTemp(filePath);
  },
  profileCurrent(revision, userId) {
    return this._active && !this._destroyed && !this.data.singlePage && revision === this._profileRevision &&
      this.data.user?.id === userId && session.load()?.user.id === userId;
  },
  beginAvatarChoice() {
    if (!this._active || this.data.singlePage || !this.data.user) return;
    this._avatarChoice = { revision: this._profileRevision, userId: this.data.user.id };
  },
  async chooseAvatar(event) {
    const choice = this._avatarChoice;
    this._avatarChoice = null;
    const filePath = event.detail && event.detail.avatarUrl;
    if (!choice || !this.profileCurrent(choice.revision, choice.userId) || !filePath) {
      this.removeProfileAvatar(filePath);
      return;
    }
    const revision = choice.revision;
    const selection = ++this._avatarSelectionRevision;
    this._releasedProfileAvatars.delete(filePath);
    this._avatarInspection = selection;
    this.setData({ profileBusy: true, profileError: "", profileNotice: "", profileCanRetry: false });
    try {
      await profile.inspectAvatar(filePath);
      if (!this.profileCurrent(revision, choice.userId) || selection !== this._avatarSelectionRevision) { this.removeProfileAvatar(filePath); return; }
      if (this.data.avatarPreview !== filePath && this.data.avatarPreview !== this._profileUploadingAvatar)
        this.removeProfileAvatar(this.data.avatarPreview);
      this.setData({ avatarPreview: filePath });
      await this.saveProfile();
    } catch (error) {
      this.removeProfileAvatar(filePath);
      if (this.profileCurrent(revision, choice.userId) && selection === this._avatarSelectionRevision)
        this.setData({ profileError: error.message || "无法选择头像，请重试", profileCanRetry: false });
    } finally {
      if (this._avatarInspection === selection) this._avatarInspection = null;
      if (this.profileCurrent(revision, choice.userId)) this.setData({ profileBusy: !!(this._profileWrite || this._avatarInspection) });
    }
  },
  cancelProfileChanges() {
    if (this.data.profileBusy) return;
    this.clearProfile();
    this.setData({ nickname: this.data.user ? this.data.user.nickname || "" : "", nicknameDirty: false });
  },
  openProfile() {
    if (!this._active || this.data.singlePage || this.data.busy) return;
    if (!this.data.user) {
      this.setData({ bindingComicPage: lastBindingComicPage, error: "", notice: "" });
      this.offerBindingComic();
    } else if (!this.data.bindingPanelOpen) {
      this.setData({ bindingPanelOpen: true, error: "", notice: "" });
      return this.action(() => this.refreshIdentity());
    }
  },
  closeProfile() {
    this.setData({ bindingPanelOpen: false });
  },
  retryProfileSave() {
    if (this.data.profileBusy || !this.data.profileCanRetry) return;
    return this.saveProfile();
  },
  saveProfile() {
    if (!this._active || this._destroyed || this.data.singlePage || !this.data.user) return;
    const userId = this.data.user.id;
    if (session.load()?.user.id !== userId) { this.syncIdentity(); return; }
    this._profileNeedsSave = true;
    this.setData({ profileBusy: true, profileError: "", profileNotice: "", profileCanRetry: false });
    if (this._profileWrite) return this._profileWrite.then(() => {
      if (this._profileNeedsSave) return this.saveProfile();
    });
    const revision = this._profileRevision;
    const writing = Promise.resolve().then(() => this.flushProfileChanges(revision, userId)).then(() => {
      if (this._profileWrite !== writing) return;
      this._profileWrite = null;
      if (this.profileCurrent(revision, userId)) {
        this.setData({ profileBusy: !!this._avatarInspection });
        if (this._profileNeedsSave) return this.saveProfile();
      } else if (this._active && !this._destroyed && revision === this._profileRevision) this.syncIdentity();
    });
    this._profileWrite = writing;
    return writing;
  },
  async flushProfileChanges(revision, userId) {
    while (this._profileNeedsSave && this.profileCurrent(revision, userId)) {
      this._profileNeedsSave = false;
      const avatar = this.data.avatarPreview;
      const nickname = this._readyNickname;
      const draftRevision = this._nicknameDraftRevision;
      const avatarRevision = this._avatarSelectionRevision;
      const nicknameChanged = nickname !== null && nickname !== (this.data.user.nickname || "");
      if (!avatar && !nicknameChanged) continue;
      this._profileUploadingAvatar = avatar;
      this._identityRevision++;
      try {
        const result = avatar ? await profile.uploadAvatar(avatar, nicknameChanged ? nickname : undefined,
          { userId, isCurrent: () => this.profileCurrent(revision, userId) }) : await api.nickname(nickname);
        if (!this.profileCurrent(revision, userId)) return;
        const user = profile.readUser(result, userId);
        this._identityRevision++;
        session.updateUser(user);
        const update = { user, userAvatarSrc: profile.avatarSrc(user.avatarUrl) };
        if (draftRevision === this._nicknameDraftRevision && avatarRevision === this._avatarSelectionRevision) {
          update.profileError = ""; update.profileCanRetry = false;
          update.profileNotice = this.data.nicknameDirty && this._readyNickname === null ? this.data.profileNotice : "资料已更新";
        }
        if (avatar && this.data.avatarPreview === avatar) update.avatarPreview = "";
        if (nicknameChanged && draftRevision === this._nicknameDraftRevision && this._readyNickname === nickname) {
          this._readyNickname = null;
          update.nickname = user.nickname; update.nicknameDirty = false;
        } else if (!this.data.nicknameDirty) update.nickname = user.nickname;
        this.setData(update);
        this.updateHomeTitle(user);
      } catch (error) {
        if (!this.profileCurrent(revision, userId)) return;
        const newer = this.data.avatarPreview !== avatar || this._readyNickname !== nickname;
        if (error.code !== "SESSION_RECOVERED" && newer && this._profileNeedsSave) continue;
        this._profileNeedsSave = false;
        this.setData({ profileError: error.code === "SESSION_RECOVERED"
          ? "登录已恢复，请点击重试" : (error.message || "资料更新失败，请点击重试").replace(/再次保存资料|再次保存/g, "点击重试"),
          profileNotice: "", profileCanRetry: true });
        break;
      } finally {
        if (this._profileUploadingAvatar === avatar) this._profileUploadingAvatar = "";
        if (avatar && this.data.avatarPreview !== avatar) this.removeProfileAvatar(avatar);
      }
    }
  },
  avatarLoadError(event) {
    if (!this._active || this._destroyed) return;
    const data = event.currentTarget.dataset;
    if (data.kind === "user" && this.data.avatarPreview === data.src && !this.data.profileBusy) {
      this.removeProfileAvatar(this.data.avatarPreview);
      this.setData({ avatarPreview: "", profileError: "头像预览已失效，请重新选择头像", profileCanRetry: false });
    }
    if (data.kind === "user" && this.data.userAvatarSrc === data.src) this.setData({ userAvatarSrc: profile.FALLBACK_AVATAR });
    if (data.kind === "received" && this.data.receivedCard?.avatarSrc === data.src)
      this.setData({ receivedCard: Object.assign({}, this.data.receivedCard, { avatarSrc: profile.FALLBACK_AVATAR }) });
  },
  clearBinding(expired) {
    clearInterval(this._timer);
    this._timer = null;
    this._bindingWatch = null;
    this.clearBindingImage(expired);
    if (!this._destroyed) this.setData({ bindingRequests: [], bindingUpgradeOpen: false,
      bindingRequestError: "", bindingRequestNotice: "" });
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
    const requests = this.data.bindingRequests;
    if (!watch.confirming && requests.length) {
      const activeRequests = requests.filter(item => item.expiresAt > time);
      if (activeRequests.length !== requests.length) this.setData({ bindingRequests: activeRequests });
    }
    const readyToRenew = watch.kind === "bind" && time >= watch.expiresAt + bindingPollGraceMs;
    if (watch.inFlight || time < watch.nextCheckAt || (readyToRenew && this.data.busy)) return;
    watch.inFlight = true;
    watch.nextCheckAt = time + bindingPollIntervalMs;
    try {
      const [status] = await Promise.allSettled([
        watch.kind === "bind" ? this.refreshIdentity(watch) : undefined,
        this.pollBindingRequests(watch),
      ]);
      // Keep comparison and redemption available after the QR expires.
      if (!readyToRenew || this._bindingWatch !== watch || this.data.busy ||
          watch.confirmedUntil > Date.now() || this.data.bindingRequests.length) return;
      if (status.status === "fulfilled" && status.value !== false) return;
      this.clearBinding(true);
      if (status.status === "fulfilled") return this.createBinding();
      if (this.canCreateBinding()) this.setData({ error: "暂时无法刷新绑定码，请重试" });
    } finally { watch.inFlight = false; }
  },
  canCompareBinding(watch) {
    return Boolean(watch && !watch.legacy && this._active && this._bindingWatch === watch &&
      this.data.user?.id === watch.userId && session.load()?.user.id === watch.userId &&
      (watch.kind === "upgrade" ? this.data.bindingUpgradeOpen && this.data.bindingMode === "device" : this.canRequestBindingCode()));
  },
  async pollBindingRequests(watch) {
    if (!this.canCompareBinding(watch) || watch.confirming || watch.confirmedUntil > Date.now()) return;
    const revision = watch.confirmRevision;
    const current = () => this.canCompareBinding(watch) && watch.confirmRevision === revision;
    try {
      const result = await api.bindingRequests(watch.ticket);
      if (!current()) return;
      const items = bindingCandidates(result, watch.kind, Date.now());
      const error = watch.confirmedUntil ? "确认已过期，请在眼镜上重新发起。" : "";
      watch.confirmedUntil = 0;
      this.setData({ bindingRequests: items, bindingRequestError: error, bindingRequestNotice: "" });
    } catch {
      if (current()) this.setData({ bindingRequestError: "确认码暂时无法刷新，请稍后重试。" });
    }
  },
  toggleBindingUpgrade() {
    if (!this._active || this.data.singlePage || this.data.busy || !this.data.bindingStatusKnown ||
        this.data.bindingMode !== "device" || !this.data.glassesBound || !this.data.user?.phoneVerified ||
        session.load()?.user.id !== this.data.user.id) return;
    const close = this.data.bindingUpgradeOpen;
    this.clearBinding(false);
    if (close) return;
    this._bindingWatch = { kind: "upgrade", userId: this.data.user.id, inFlight: false, nextCheckAt: 0,
      confirmRevision: 0, confirmedUntil: 0 };
    this.setData({ bindingUpgradeOpen: true });
    this._timer = setInterval(() => this.pollBindingStatus(), 1000);
    return this.pollBindingStatus();
  },
  confirmBindingRequest(event) {
    const watch = this._bindingWatch;
    if (!this.canCompareBinding(watch) || this.data.busy || watch.confirming || watch.confirmedUntil > Date.now()) return;
    const requestId = event.currentTarget?.dataset?.requestId;
    const candidate = this.data.bindingRequests.find(item => item.requestId === requestId);
    if (!candidate || candidate.expiresAt <= Date.now()) return;
    watch.confirming = true;
    watch.confirmRevision++;
    return this.action(async () => {
      this.setData({ bindingRequestError: "", bindingRequestNotice: "" });
      try {
        const result = await api.confirmBindingRequest(candidate.requestId);
        if (result?.status !== "confirmed") throw new Error("暂时无法确认，请重试");
        if (!this.canCompareBinding(watch)) return;
        watch.confirmedUntil = Date.now() + bindingRedemptionWindowMs;
        this.setData({ bindingRequests: [], bindingRequestNotice: "已确认，请在眼镜上等待连接。" });
        if (watch.kind === "upgrade") {
          clearInterval(this._timer);
          this._timer = null;
        }
      } catch (error) {
        if (this.canCompareBinding(watch)) this.setData({ bindingRequestError: error.message || "暂时无法确认，请重试" });
      } finally { watch.confirming = false; }
    });
  },
  canRequestBindingCode() {
    return this._active && !this.data.singlePage && this.data.bindingComicVisible &&
      this.data.bindingComicPage === lastBindingComicPage &&
      !this.data.glassesBound && this.data.user?.phoneVerified;
  },
  canCreateBinding() {
    return this.data.bindingStatusKnown && this.canRequestBindingCode();
  },
  prepareBindingCode() {
    if (this.data.error || this.data.busy || this._bindingWatch || !this.canRequestBindingCode()) return;
    return this.data.bindingStatusKnown ? this.createBinding() : this.checkBindingStatus();
  },
  retryBindingCode() {
    if (this.data.error && this.canRequestBindingCode()) {
      return this.data.bindingStatusKnown ? this.createBinding() : this.checkBindingStatus();
    }
  },
  toggleLegacyBindingCode() {
    if (this.data.busy || !this.canCreateBinding() || this.data.bindingRequests.length ||
        this._bindingWatch?.confirmedUntil > Date.now()) return;
    this.clearBinding(false);
    this.setData({ legacyBindingCode: !this.data.legacyBindingCode, error: "" });
    return this.createBinding();
  },
  async createBinding() {
    if (this.data.busy || this._bindingWatch || !this.canCreateBinding() || session.load()?.user.id !== this.data.user.id) return;
    const userId = this.data.user.id;
    const legacy = this.data.legacyBindingCode;
    const revision = ++this._revision;
    const current = () => this.canCreateBinding() && revision === this._revision && session.load()?.user.id === userId;
    await this.action(async () => {
      this.clearBinding(this.data.qrExpired);
      let image;
      let ticket;
      try {
        const binding = await api.binding(legacy);
        if (!current()) return;
        // Only the image path enters page data; never expose or persist pairing tickets.
        image = await bindingImage.create(binding);
        ticket = binding.ticket;
      } catch (error) {
        if (current()) throw error;
        return;
      }
      if (!current()) {
        bindingImage.remove(image.path);
        return;
      }
      this._image = image;
      this._bindingWatch = { kind: "bind", expiresAt: image.expiresAt, userId, ticket, legacy, inFlight: false,
        nextCheckAt: 0, confirmRevision: 0, confirmedUntil: 0 };
      this.setData({ qrPath: image.path, qrExpired: false });
      this._timer = setInterval(() => this.pollBindingStatus(), 1000);
      this.pollBindingStatus();
    });
    if (revision !== this._revision && this.data.user?.id === userId && !this._bindingWatch && !this.data.error) {
      return this.createBinding();
    }
  },
  confirmUnlink() {
    if (!this._active || this.data.busy || !this.data.bindingStatusKnown || !this.data.glassesBound) return;
    const userId = this.data.user?.id;
    wx.showModal({
      title: "解除眼镜绑定",
      content: "解除后，已绑定的眼镜需要重新扫码才能上传成绩。",
      confirmText: "解除绑定",
      success: (result) => {
        if (result.confirm && this._active && this.data.bindingStatusKnown && this.data.glassesBound &&
            userId && this.data.user?.id === userId && session.load()?.user.id === userId) return this.action(async () => {
          this._identityRevision++;
          if (this.data.bindingMode === "device") await api.unlinkDevice();
          else await api.unlinkRokid();
          if (this._active && this.data.user?.id === userId && session.load()?.user.id === userId) {
            this.clearBinding(false);
            this.setBindingStatus(false, null);
            this.setData({ notice: "已解除眼镜绑定" });
          }
        });
      },
    });
  },
  closeReceivedShare() {
    if (!this._active || this.data.singlePage || !this.data.glassesBound) return;
    this._receivedRevision++;
    this.setData({ receivedShareCode: "", receivedDesk: null, receivedCard: null,
      receivedCardError: "", receivedCardLoading: false });
    this.updateShareMenu();
  },
  openReceivedShare() {
    if (this.data.singlePage || !this.data.receivedShareCode) return;
    const desk = encodeDesk(this.data.receivedDesk);
    wx.navigateTo({ url: "/pages/share/index?ref=" + this.data.receivedShareCode + "&period=" + this.data.boardPeriod +
      "&metric=" + this.data.boardMetric + (desk ? "&desk=" + desk : "") });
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
      if (current()) this.setData({ receivedCard: Object.assign({}, card, { avatarSrc: profile.avatarSrc(card.avatarUrl) }) });
    } catch (error) {
      if (current()) this.setData({ receivedCard: null, receivedCardError: error.message || "分享卡片暂时不可用" });
    } finally { if (current()) this.setData({ receivedCardLoading: false }); }
  },
  async loadRankPreview() {
    const linked = this._linkedBoard;
    if (!linked || !this._active || !this.data.singlePage) return;
    const request = this._rankPreviewRequest = {};
    const current = () => this._active && this.data.singlePage && this._rankPreviewRequest === request;
    this.setData({ rankPreview: { loading: true, items: [], error: "" } });
    try {
      const { metric, period } = linked;
      const result = await api.leaderboard(period, metric, { auth: "none" });
      if (!current()) return;
      if (!result || result.period !== period || !Array.isArray(result.items) ||
          (result.metric !== metric && !(metric === "score" && result.metric === undefined)))
        throw new Error("榜单预览暂时不可用");
      const items = result.items.slice(0, 3).map(({ userId, rank, nickname, avatarUrl, score, count }) => ({
        userId, rank, nickname: profile.boardNickname(nickname), avatarSrc: profile.avatarSrc(avatarUrl), ...(metric === "score" ? { score } : { count })
      }));
      this.setData({ rankPreview: { loading: false, items, error: "" } });
    } catch (_) {
      if (current()) this.setData({ rankPreview: { loading: false, items: [], error: "榜单预览暂时不可用" } });
    }
  },
  workshopUnbound(event) {
    const owner = event.detail?.owner;
    if (!this._active || this.data.singlePage || !this.data.glassesBound || !owner ||
        owner !== this.data.user?.id || owner !== session.load()?.user.id) return;
    this._identityRevision++;
    this.setBindingStatus(false, null);
    if (event.detail.outfitRemoved && this.data.profileStats)
      this.setData({ profileStats: { ...this.data.profileStats, hasPublicOutfit: false } });
    this.setData({ notice: "请重新绑定眼镜，继续使用工位" });
  },
  removePublicOutfit() {
    const owner = this.data.user?.id;
    const current = () => this._active && !this.data.singlePage && owner && this.data.user?.id === owner &&
      session.load()?.user.id === owner && this.data.bindingStatusKnown && !this.data.glassesBound;
    if (!current() || !this.data.profileStats?.hasPublicOutfit || this.data.busy) return;
    wx.showModal({
      title: "摘下公开装扮？",
      content: "成绩榜会隐藏称号和装扮。重新绑定后可以再次穿戴。",
      confirmText: "摘下",
      success: answer => {
        if (!answer.confirm || !current()) return;
        return this.action(async () => {
          await api.equipTitle(null);
          if (current()) this.setData({ profileStats: { ...this.data.profileStats, hasPublicOutfit: false }, profileNotice: "已摘下公开装扮" });
        });
      },
    });
  },
  showOutfit(event) {
    const { owner, id, unread, firstPlay } = event.detail;
    if (!this._active || this.data.singlePage || !this.data.bindingStatusKnown || !this.data.glassesBound ||
        owner !== this.data.user?.id || owner !== session.load()?.user.id) return;
    const profileStats = this.data.profileStats;
    if (profileStats && !!profileStats.hasPublicOutfit !== !!id)
      this.setData({ profileStats: { ...profileStats, hasPublicOutfit: !!id } });
    this.setData({ outfitImage: outfitSrc(id), ownDesk: parseDesk(encodeDesk(event.detail.scene)), wardrobeReady: true, firstPlay: !!firstPlay,
      unreadOutfits: Number.isSafeInteger(unread) && unread > 0 ? unread : 0 });
    this.updateShareMenu();
    // Consume before opening. Reading a portrait can emit a second, newer count.
    if (this._albumRequest?.owner !== owner) return;
    const target = this.selectComponent?.("#workshop");
    if (!target) return;
    const requested = this._albumRequest.id;
    this._albumRequest = null;
    target.openAlbum(requested);
  },
  openWardrobe() {
    if (this._active && !this.data.singlePage && this.data.bindingStatusKnown && this.data.glassesBound && this.data.wardrobeReady)
      this.selectComponent("#workshop")?.openAlbum();
  },
  clearPersonalBest() {
    this.setData({ outfitImage: "", firstPlay: false, unreadOutfits: 0, wardrobeReady: false, ownDesk: null });
    this._personalRevision++;
    this.setData({ personalBest: null, personalStatus: "idle", personalError: "" });
  },
  async loadPersonalBest() {
    if (!this._active) return;
    if (this.data.singlePage) { this.clearPersonalBest(); return; }
    this.syncIdentity();
    const identity = session.load();
    const revision = ++this._personalRevision;
    if (!identity) {
      this.setData({ personalBest: null, personalStatus: "loggedOut", personalError: "" });
      return;
    }
    const period = "week";
    const owner = identity.user.id + ":" + identity.accessToken;
    const sameView = () => this._active && revision === this._personalRevision && !this.data.singlePage;
    const sameOwner = () => {
      const current = session.load();
      return current && current.user.id + ":" + current.accessToken === owner;
    };
    this.setData({ personalBest: null, personalStatus: "loading", personalError: "" });
    try {
      const result = await api.personalBest(period);
      if (!sameView() || !sameOwner()) return;
      if (!result || result.period !== period || !Array.isArray(result.items) || result.items.length > 1 ||
          (result.items.length && (!result.items[0] || !Number.isSafeInteger(result.items[0].score) || result.items[0].score < 0)))
        throw new Error("个人成绩响应无效");
      this.setData({ personalBest: result.items.length ? { score: result.items[0].score } : null, personalStatus: "loaded" });
    } catch (error) {
      if (sameView() && sameOwner()) this.setData({ personalBest: null, personalStatus: "error",
        personalError: error.status === 401 ? "请重新登录后查看我的分数" : "暂时无法查询，请下拉刷新" });
    } finally {
      if (sameView() && !sameOwner()) {
        this.syncIdentity();
        return this.loadPersonalBest();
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
        this.updateShareMenu();
      }
    }
  },
  canShare() {
    return this._active && !this.data.singlePage && this.data.bindingStatusKnown && this.data.glassesBound &&
      (!this.data.ownDesk || !!this.data.inviteCode) &&
      !!this.data.user && session.load()?.user.id === this.data.user.id;
  },
  updateShareMenu() {
    const options = { menus: ["shareAppMessage", "shareTimeline"], fail() {} };
    if (this.canShare()) {
      if (typeof wx.showShareMenu === "function") wx.showShareMenu({ ...options, withShareTicket: false });
    } else if (typeof wx.hideShareMenu === "function") wx.hideShareMenu(options);
  },
  coverReady(event) {
    const key = encodeDesk(this.data.ownDesk);
    if (this._active && key && key === encodeDesk(event.detail.scene)) this._cover = { ...event.detail, key };
  },
  coverPath(format) {
    return this._cover?.key === encodeDesk(this.data.ownDesk) ? this._cover[format] : "";
  },
  onShareAppMessage() {
    if (!this.canShare()) return;
    return invites.appMessage(this.data.inviteCode, this.data.boardPeriod, this.data.boardMetric, this.data.ownDesk, this.coverPath("friend"));
  },
  onShareTimeline() {
    if (!this.canShare()) return;
    return invites.timeline(this.data.inviteCode, this.data.boardPeriod, this.data.boardMetric, this.data.ownDesk, this.coverPath("timeline"));
  },
  logout() {
    const identity = session.load();
    if (!identity || identity.user.id !== this.data.user?.id) return;
    return this.action(async () => {
      try { await api.logout(); } catch (error) {
        if (error.status !== 401) throw error;
      }
      const current = session.load();
      if (current?.user.id !== identity.user.id || current.accessToken !== identity.accessToken) return;
      this._revision++;
      this._identityRevision++;
      this._inviteRevision++;
      this.clearBinding(false);
      session.clear();
      if (this._active) {
        this.syncIdentity();
        this.setData({ notice: "已退出登录" });
        await this.loadPersonalBest();
      }
    });
  },
});
