const api = require("../../utils/api");
const session = require("../../utils/session");
const bindingImage = require("../../utils/binding-image");
const invites = require("../../utils/invites");
const profile = require("../../utils/profile");
const bindingPollIntervalMs = 2000;
const bindingPollGraceMs = 6000;

Page({
  data: {
    user: null,
    nickname: "",
    nicknameDirty: false,
    nicknameInputKeys: [{ key: 0 }],
    userAvatarSrc: profile.FALLBACK_AVATAR,
    avatarPreview: "",
    profileBusy: false,
    profileError: "",
    profileNotice: "",
    profileCanRetry: false,
    busy: false,
    error: "",
    notice: "",
    qrPath: "",
    qrSeconds: 0,
    qrExpired: false,
    items: [],
    me: null,
    personalBest: null,
    personalStatus: "idle",
    personalError: "",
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
    glassesBound: false,
    bindingMode: null,
    boardExpanded: false,
    rankItems: [],
  },

  onLoad(options) {
    this._revision = 0;
    this._boardRevision = 0;
    this._personalRevision = 0;
    this._identityRevision = 0;
    this._active = false;
    this._destroyed = false;
    this._image = null;
    this._bindingWatch = null;
    this._inviteRevision = 0;
    this._receivedRevision = 0;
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
      this.clearPersonalBest();
      this.setData({ singlePage, items: [], rankItems: [], me: null });
      if (singlePage) {
        this._revision++;
        this.clearBinding(false);
        this.clearProfile();
        this.setData({ user: null, nickname: "", nicknameDirty: false, glassesBound: false, bindingMode: null,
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
    this.clearPersonalBest();
    this.clearBinding(false);
    this.clearProfile();
  },
  syncIdentity() {
    if (this.data.singlePage) return;
    const identity = session.load();
    const user = identity ? identity.user : null;
    if (user?.id !== this.data.user?.id) {
      this._revision++;
      this.clearPersonalBest();
      this.clearBinding(false);
      this.clearProfile();
      this.setData({ me: null, glassesBound: false, bindingMode: null, nicknameDirty: false, nickname: user ? user.nickname || "" : "" });
    }
    this.setData({ user, userAvatarSrc: profile.avatarSrc(user && user.avatarUrl) });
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
    const glassesBound = result.bound === true || result.deviceBound === true || result.rokidBound === true;
    const bindingMode = result.deviceBound === true ? "device" : result.rokidBound === true ? "rokid" : null;
    if (bindingWatch && !glassesBound) return;
    if (!bindingWatch) session.updateUser(result.user);
    if (this._active) {
      if (!bindingWatch) this.syncIdentity();
      if (glassesBound && this._bindingWatch) {
        this._identityRevision++;
        this.clearBinding(false);
        this.setData({ glassesBound: true, bindingMode, notice: "眼镜绑定成功" });
      } else {
        this.setData({ glassesBound, bindingMode });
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
    if (this.data.singlePage) return;
    if (!this.data.bindingPanelOpen) return this.toggleBindingPanel();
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
    const writing = Promise.resolve().then(() => this.flushProfileChanges(revision, userId)).then(changed => {
      if (this._profileWrite !== writing) return;
      this._profileWrite = null;
      if (this.profileCurrent(revision, userId)) {
        this.setData({ profileBusy: !!this._avatarInspection });
        if (changed) this.loadLeaderboard().catch(() => {});
        if (this._profileNeedsSave) return this.saveProfile();
      } else if (this._active && !this._destroyed && revision === this._profileRevision) this.syncIdentity();
    });
    this._profileWrite = writing;
    return writing;
  },
  async flushProfileChanges(revision, userId) {
    let changed = false;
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
        if (!this.profileCurrent(revision, userId)) return changed;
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
        changed = true;
      } catch (error) {
        if (!this.profileCurrent(revision, userId)) return changed;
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
    return changed;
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
    if (data.kind === "rank") {
      const fallback = item => item.userId === data.user && item.avatarSrc === data.src ? Object.assign({}, item, { avatarSrc: profile.FALLBACK_AVATAR }) : item;
      this.setData({ items: this.data.items.map(fallback), rankItems: this.data.rankItems.map(fallback) });
    }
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
    if (!this.data.user?.phoneVerified || this.data.glassesBound) return;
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
  confirmUnlink() {
    if (this.data.busy || !this.data.glassesBound) return;
    const userId = this.data.user?.id;
    wx.showModal({
      title: "解除眼镜绑定",
      content: "解除后，已绑定的眼镜需要重新扫码才能上传成绩。",
      confirmText: "解除绑定",
      success: (result) => {
        if (result.confirm && this.data.user?.id === userId && this.data.glassesBound) return this.action(async () => {
          this._identityRevision++;
          if (this.data.bindingMode === "device") await api.unlinkDevice();
          else await api.unlinkRokid();
          if (this._active) {
            this.clearBinding(false);
            this.setData({ glassesBound: false, bindingMode: null, notice: "已解除眼镜绑定" });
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
      if (current()) this.setData({ receivedCard: Object.assign({}, card, { avatarSrc: profile.avatarSrc(card.avatarUrl) }) });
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
  clearPersonalBest() {
    this._personalRevision++;
    this.setData({ personalBest: null, personalStatus: "idle", personalError: "" });
  },
  async loadPersonalBest() {
    if (!this._active) return;
    if (this.data.singlePage || this.data.boardMetric !== "score") { this.clearPersonalBest(); return; }
    this.syncIdentity();
    const identity = session.load();
    const revision = ++this._personalRevision;
    if (!identity) {
      this.setData({ personalBest: null, personalStatus: "loggedOut", personalError: "" });
      return;
    }
    const period = "week";
    const owner = identity.user.id + ":" + identity.accessToken;
    const sameView = () => this._active && revision === this._personalRevision && !this.data.singlePage &&
      this.data.boardMetric === "score";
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
  async loadLeaderboard() {
    if (!this._active) return;
    const personalRequest = this.loadPersonalBest();
    const period = this.data.boardPeriod;
    const metric = this.data.boardMetric;
    const singlePage = this.data.singlePage;
    const userId = singlePage ? "" : session.load()?.user.id || "";
    const revision = ++this._boardRevision;
    const sameView = () => this._active && revision === this._boardRevision && period === this.data.boardPeriod &&
      metric === this.data.boardMetric && singlePage === this.data.singlePage;
    const current = () => sameView() && (singlePage || (session.load()?.user.id || "") === userId);
    this.setData({ boardLoading: true, boardError: "" });
    try {
      const result = await api.leaderboard(period, metric, this.data.singlePage ? { auth: "none" } : undefined);
      if (!result || result.period !== period || (result.metric !== metric && !(metric === "score" && result.metric === undefined)) || !Array.isArray(result.items)) throw new Error("排行榜响应无效，请重试");
      if (current()) {
        const items = result.items.map(item => Object.assign({}, item, { avatarSrc: profile.avatarSrc(item.avatarUrl) }));
        this.setData({ items, rankItems: this.data.boardExpanded ? items : items.slice(0, 3), me: result.me || null });
      }
    } catch (error) {
      if (current())
        this.setData({ boardError: error.message || "排行榜暂时不可用" });
    } finally {
      if (sameView()) {
        this.syncIdentity();
        this.setData({ boardLoading: false });
      }
    }
    await personalRequest;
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
