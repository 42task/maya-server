const api = require("../../utils/api");
const config = require("../../utils/config");
const home = require("../../utils/home-tab");
const invites = require("../../utils/invites");
const profile = require("../../utils/profile");
const session = require("../../utils/session");
const wecomJoinGroupUrl = (config.WECOM_JOIN_GROUP_URL || "").trim();
const designGroupQrUrl = wecomJoinGroupUrl ? "" : (config.DESIGN_GROUP_QR_URL || "").trim();
const maxTitleLength = 60;
const maxSearchLength = 60;
const defaultCategory = "discussion";
const allCategories = "all";
const feedbackCategories = [
  { id: defaultCategory, label: "综合讨论" },
  { id: "gameplay", label: "提交玩法" },
  { id: "idea", label: "游戏创意" },
  { id: "bug", label: "BUG 提交" },
  { id: "improvement", label: "改进建议" },
  { id: "playtest", label: "试玩反馈" },
  { id: "help", label: "操作求助" }
];

const statusLabels = Object.freeze({
  pending: "审核中",
  review: "待人工复核",
  approved: "已发布",
  rejected: "审核未通过",
  error: "审核暂缓"
});
const submissionMessages = Object.freeze({
  pending: "已送审，可以在「我的投稿」查看进度。",
  review: "待人工复核，通过后会公开。",
  approved: "审核通过，已发布。",
  rejected: "未通过审核。修改措辞后可以重新投稿。",
  error: "投稿已保存，审核暂缓。通过审核后才会公开。"
});

function decorate(item) {
  const timestamp = Date.parse(item.createdAt);
  const dateLabel = Number.isFinite(timestamp)
    ? new Date(timestamp + 8 * 60 * 60 * 1000).toISOString().slice(5, 16).replace("T", " ")
    : "";
  const avatarLabel = Array.from((item.nickname || "").trim())[0] || "玩";
  const avatar = profile.avatarSrc(item.avatarUrl);
  return {
    ...item, dateLabel, avatarLabel, avatarSrc: avatar === profile.FALLBACK_AVATAR ? "" : avatar,
    statusLabel: statusLabels[item.status] || "",
    titleLabel: item.title || Array.from((item.content || "").split("\n")[0].trim()).slice(0, maxTitleLength).join("")
  };
}

function decoratePost(item) {
  const categoryTag = feedbackCategories.find(category => category.id === item.category) || feedbackCategories[0];
  return { ...decorate(item), categoryTag };
}

function decorateSubmission(item) {
  return item.parentId ? decorate(item) : decoratePost(item);
}

const newestFirst = (a, b) => (Date.parse(b.createdAt) || 0) - (Date.parse(a.createdAt) || 0) ||
  (a.id === b.id ? 0 : a.id < b.id ? 1 : -1);

function decorateThread(item) {
  const content = item.content || "";
  const lines = content.split("\n");
  const excerpt = Array.from(lines.slice(0, 4).join("\n"));
  const canExpand = lines.length > 4 || excerpt.length > 100;
  const replies = (item.replies || []).map(decorate).sort(newestFirst);
  const replyCount = Math.max(replies.length, Number.isSafeInteger(item.replyCount) ? item.replyCount : 0);
  return {
    ...decoratePost(item), replies, replyCount, repliesOpen: false,
    nextReplyCursor: item.nextReplyCursor || null, replyLoading: false, replyError: "",
    canExpand, previewContent: canExpand ? excerpt.slice(0, 100).join("").trimEnd() + "…" : content
  };
}

function withoutViewerState(item) {
  return { ...item, canDelete: false, myReaction: null };
}

function withoutThreadViewerState(item) {
  return { ...withoutViewerState(item), replies: item.replies.map(withoutViewerState) };
}

function mergePages(current, incoming) {
  return [...new Map([...incoming, ...current].map(item => [item.id, item])).values()].sort(newestFirst);
}

function newSubmissionId() {
  const random = () => Math.random().toString(36).slice(2).padEnd(8, "0");
  return Date.now().toString(36) + "-" + random() + "-" + random();
}

function draftState(draft, title = "", parentId = "", category = defaultCategory) {
  const draftLength = Array.from(draft.trim()).length;
  const titleLength = Array.from(title.trim()).length;
  const titleRequired = !parentId;
  return {
    draft, draftLength, draftTitle: title, titleLength, draftCategory: titleRequired ? category : null,
    canSubmit: draftLength >= 3 && draftLength <= 500 &&
      (!titleRequired || (titleLength >= 1 && titleLength <= maxTitleLength))
  };
}

function isPhoneQuery(query) {
  const compact = query.normalize("NFKC").replace(/[\s()-]/g, "");
  return /^1\d{10}$/.test(compact) || /^\+[1-9]\d{6,14}$/.test(compact);
}

Component({
  properties: {
    active: {
      type: Boolean,
      value: false,
      observer(active) {
        if (!this._attached || !this._visible) return;
        if (active) this.activate();
        else this.deactivate();
      }
    }
  },
  lifetimes: {
    attached() {
      this._attached = true;
      this._visible = true;
      if (this.data.active) this.activate();
    },
    detached() {
      this._attached = false;
      this._active = false;
      this._load = this._write = this._vote = this._delete = null;
      this._featuredRead = null;
      this._designGroupOpening = null;
      this._searchLogin = null;
      this._replyLoads?.clear();
      this._drafts = null;
    }
  },
  pageLifetimes: {
    show() {
      this._visible = true;
      if (this._attached && this.data.active && !this._active) this.activate();
    },
    hide() {
      this._visible = false;
      if (this._active) this.deactivate();
    }
  },
  data: {
    state: "loading",
    singlePage: false,
    tab: "public",
    featuredAnnouncements: [],
    announcementFocusId: "",
    expandedPosts: {},
    canPost: false,
    wecomJoinGroupUrl,
    hasGroupQr: Boolean(designGroupQrUrl),
    designGroupOpen: false,
    designGroupImage: "",
    designGroupQrError: false,
    items: [],
    mine: [],
    replyTarget: null,
    composerOpen: false,
    nextCursor: null,
    loadingMore: false,
    moreError: "",
    feedbackCategories,
    browseCategories: [{ id: allCategories, label: "全部" }, ...feedbackCategories],
    browseCategory: allCategories,
    draftCategory: defaultCategory,
    draftTitle: "",
    titleLength: 0,
    draft: "",
    draftLength: 0,
    canSubmit: false,
    submitting: false,
    votingId: "",
    deletingId: "",
    deleteError: "",
    error: "",
    voteError: "",
    searchOpen: false,
    searchDraft: "",
    searchQuery: "",
    searchError: "",
    searching: false,
    albumHint: null,
    neighborGuide: null,
    notice: ""
  },

  methods: {
    activate() {
      this._active = true;
      this.setData({ singlePage: invites.isPreview(), neighborGuide: null });
      // Consume once, even for preview, expired credentials or a different account.
      // The normal board read checks posting rights and restores this owner's drafts.
      const request = home.takeForum();
      const viewer = this.viewer();
      const goal = request && viewer.accessToken && viewer.userId === request.owner && !this.isExpired(viewer)
        ? request.id : null;
      if (goal) this.setData({
        tab: "public", browseCategory: allCategories, searchOpen: false, searchQuery: "", searchError: "",
        announcementFocusId: "", composerOpen: false, expandedPosts: {}
      });
      return Promise.all([this.loadFeedPage(null, goal), this.loadFeaturedAnnouncements()]);
    },

    deactivate() {
      this._active = false;
      this._load = this._write = this._vote = this._delete = null;
      this._featuredRead = null;
      this._searchLogin = null;
      this._replyLoads?.clear();
      this.closeDesignGroup();
      this.setData({
        state: "loading", canPost: false, items: [], mine: [], submitting: false, neighborGuide: null,
        composerOpen: false, votingId: "", deletingId: "", deleteError: "", albumHint: null, notice: "", error: "", voteError: "", searching: false,
        nextCursor: null, loadingMore: false, moreError: "", expandedPosts: {}, announcementFocusId: ""
      });
    },

    viewer() {
      const identity = this.data.singlePage ? null : session.load();
      return { userId: identity?.user.id || null, accessToken: identity?.accessToken || null };
    },

    isExpired(viewer) {
      return this._expiredViewer?.userId === viewer.userId && this._expiredViewer.accessToken === viewer.accessToken;
    },

    expireViewer(viewer) {
      this._expiredViewer = viewer;
      this._noticeItem = "";
      this.closeDesignGroup();
      this.setData({
        canPost: false, mine: [], albumHint: null, neighborGuide: null, tab: this.data.tab === "official" ? "official" : "public", composerOpen: false,
        items: this.data.items.map(withoutThreadViewerState)
      });
    },

    setUser(userId) {
      if (userId === this._userId) return;
      const guestLogin = this._userId === null && Boolean(userId);
      const { searchQuery, searchDraft } = this.data;
      this._userId = userId;
      this._noticeItem = "";
      this._drafts = new Map();
      this._replyLoads?.clear();
      this.closeDesignGroup();
      this.setData({
        items: [], mine: [], canPost: false, neighborGuide: null, tab: this.data.tab === "official" ? "official" : "public", replyTarget: null, composerOpen: false,
        expandedPosts: {},
        ...draftState(""), albumHint: null, notice: "", error: "", voteError: "", deleteError: "", nextCursor: null, loadingMore: false, moreError: "",
        searchQuery: guestLogin && !isPhoneQuery(searchQuery) ? searchQuery : "",
        searchDraft: guestLogin && !isPhoneQuery(searchDraft) ? searchDraft : "", searchError: "", searching: false,
        searchOpen: guestLogin && this.data.searchOpen
      });
    },

    sameViewer(operation) {
      const viewer = this.viewer();
      return viewer.userId === operation.userId && viewer.accessToken === operation.accessToken;
    },

    matches(operation, currentOperation) {
      return this._active && operation === currentOperation && this.sameViewer(operation);
    },

    loadBoard() {
      return this.loadFeedPage();
    },

    refreshBoard() {
      const official = this.data.tab === "official" ? this.selectComponent?.("#community-announcements") : null;
      return Promise.all([this.loadBoard(), official ? official.refresh() : this.loadFeaturedAnnouncements()]);
    },

    async loadFeaturedAnnouncements() {
      if (!this._active || this.data.singlePage || this.data.tab === "official") return;
      const operation = this._featuredRead = {};
      try {
        const result = await api.announcements();
        if (!this._active || this._featuredRead !== operation || !Array.isArray(result?.items)) return;
        const featuredAnnouncements = result.items.slice(0, 2)
          .filter(row => typeof row?.id === "string" && typeof row.title === "string")
          .map(({ id, title }) => ({ id, title }));
        this.setData({ featuredAnnouncements });
      } catch (_) { /* The optional highlights do not block the feedback feed. */ }
    },

    loadMore() {
      if (!this.data.nextCursor || this.data.loadingMore || this.data.searching) return;
      return this.loadFeedPage(this.data.nextCursor);
    },

    selectBrowseCategory(event) {
      if (!this._active || this.data.tab !== "public" || this.data.composerOpen ||
          this.data.submitting || this.data.votingId || this.data.deletingId || this._searchLogin) return;
      const category = event.currentTarget.dataset.category;
      if (category === this.data.browseCategory || !this.data.browseCategories.some(option => option.id === category)) return;
      this.setData({ browseCategory: category, state: "loading", items: [], nextCursor: null, expandedPosts: {} });
      return this.loadBoard();
    },

    async readBoard(viewer, request, current, phoneSearch = false) {
      const anonymous = !viewer.userId || this.isExpired(viewer);
      if (phoneSearch && anonymous) {
        const error = new Error("按手机号搜索需要登录");
        error.status = 401;
        throw error;
      }
      try {
        return await request(anonymous);
      } catch (error) {
        if (anonymous || error.status !== 401 || !current()) throw error;
        this.expireViewer(viewer);
        if (phoneSearch || error.code === "DESIGN_FEEDBACK_SEARCH_LOGIN_REQUIRED") throw error;
        return request(true);
      }
    },

    async loadFeedPage(cursor, goal = null) {
      if (!this._active || this.data.submitting || this.data.votingId || this.data.deletingId || this._searchLogin) return;
      const operation = this.viewer();
      this.setUser(operation.userId);
      if (cursor && cursor !== this.data.nextCursor) return;
      if (!cursor) this._replyLoads?.clear();
      const { searchQuery: query, browseCategory } = this.data;
      this._load = operation;
      const current = () => this.matches(operation, this._load);
      const requestBoard = anonymous => {
        const options = {
          anonymous,
          ...(cursor ? { cursor } : {}),
          ...(browseCategory === allCategories ? {} : { category: browseCategory })
        };
        return query ? api.searchDesignFeedback(query, options) : api.designFeedback(options);
      };
      this.setData({
        searching: Boolean(query && !cursor), loadingMore: Boolean(cursor), moreError: "",
        ...(cursor ? {} : { searchError: "", nextCursor: null })
      });
      if (this.data.state !== "ready") this.setData({ state: "loading", error: "" });
      try {
        const result = await this.readBoard(operation, requestBoard, current, isPhoneQuery(query));
        if (!current()) return;
        const authenticated = Boolean(operation.userId && !this.isExpired(operation));
        const canPost = authenticated && result.canPost === true;
        if (!canPost) this.closeDesignGroup();
        const mine = authenticated ? result.mine.map(decorateSubmission).sort(newestFirst) : [];
        const changed = mine.find(item => item.status === "approved" &&
          this.data.mine.some(old => old.id === item.id && old.status !== "approved"));
        const submitted = this.data.notice && mine.find(item => item.id === this._noticeItem);
        const items = mergePages(cursor ? this.data.items : [], result.items.map(decorateThread));
        const stillBrowsing = () => current() && this.data.tab === "public" && !this.data.searchOpen && !this.data.composerOpen;
        const follow = goal && stillBrowsing();
        let neighborGuide = null;
        if (canPost && ((follow && goal === "neighbor") || this.data.neighborGuide)) {
          // The API exposes only recent submissions. Never infer authorship from a nickname.
          const own = Object.fromEntries(mine.filter(item => !item.parentId).map(item => [item.id, true]));
          neighborGuide = { own, first: items.find(item => !own[item.id])?.id || "" };
        }
        this.setData({
          neighborGuide,
          ...(submitted ? { notice: submissionMessages[submitted.status] || this.data.notice } : {}),
          state: "ready", items: authenticated ? items : items.map(withoutThreadViewerState), mine, canPost, nextCursor: result.nextCursor || null,
          composerOpen: canPost && this.data.composerOpen,
          tab: this.data.tab === "mine" && !canPost && !mine.length ? "public" : this.data.tab, error: ""
        }, () => {
          if (!follow || !stillBrowsing()) return;
          if (canPost && goal === "author") this.openComposer();
          else this.revealSection(canPost ? "#neighbor-start" : "#participation", stillBrowsing);
        });
        this.updateAlbumHint(changed || submitted);
      } catch (error) {
        if (!current()) return;
        this.closeDesignGroup();
        if (cursor && error.status !== 401) {
          this.setData({ moreError: "暂时无法加载更多留言，请重试。" });
          return;
        }
        if (query) {
          const searchError = error.status === 401
            ? "请登录后再按完整手机号搜索。"
            : error.status === 404 ? "搜索暂未上线，清除搜索可继续浏览留言。"
              : error.status === 429 ? "搜索太频繁，请稍后重试。" : "搜索失败，请重试。";
          this.setData({
            state: "ready", items: [], searchError, error: "",
            ...(error.status === 401 ? { canPost: false, mine: [], composerOpen: false } : {})
          });
          return;
        }
        this.setData({
          state: "failed", canPost: false, composerOpen: false, items: [], mine: [], tab: this.data.tab === "official" ? "official" : "public",
          error: "讨论区暂时加载失败，请重试。"
        });
      } finally {
        if (this._active && this._load === operation) this.setData({ searching: false, loadingMore: false });
      }
    },

    updateThread(id, change) {
      this.setData({ items: this.data.items.map(note => note.id === id ? change(note) : note) });
    },

    toggleReplies(event) {
      const id = event.currentTarget.dataset.id;
      if (!this._active || this.data.tab !== "public" || !this.data.items.some(item => item.id === id)) return;
      this.updateThread(id, item => ({ ...item, repliesOpen: !item.repliesOpen }));
    },

    onAvatarError(event) {
      const { id, source } = event.currentTarget.dataset;
      if (!this._active || !source) return;
      const matchesAvatar = item => item.id === id && item.avatarSrc === source;
      const thread = this.data.items.find(item => matchesAvatar(item) || item.replies.some(matchesAvatar));
      if (!thread) return;
      const clearAvatar = item => matchesAvatar(item) ? { ...item, avatarSrc: "" } : item;
      this.updateThread(thread.id, item => ({ ...clearAvatar(item), replies: item.replies.map(clearAvatar) }));
    },

    async loadMoreReplies(event) {
      const id = event.currentTarget.dataset.id;
      const note = this.data.items.find(item => item.id === id);
      if (!this._active || !note?.repliesOpen || !note.nextReplyCursor || note.replyLoading ||
          this.data.searching || this.data.deletingId || this._searchLogin) return;
      if (!this._replyLoads) this._replyLoads = new Map();
      const operation = this.viewer();
      this._replyLoads.set(id, operation);
      const current = () => this.matches(operation, this._replyLoads.get(id));
      this.updateThread(id, item => ({ ...item, replyLoading: true, replyError: "" }));
      try {
        const result = await this.readBoard(operation, anonymous => api.designFeedbackReplies(id, {
          anonymous, cursor: note.nextReplyCursor
        }), current);
        if (!current()) return;
        const authenticated = Boolean(operation.userId && !this.isExpired(operation));
        this.updateThread(id, item => {
          const replies = mergePages(item.replies, result.items.map(decorate));
          return {
            ...item, replies: authenticated ? replies : replies.map(withoutViewerState),
            replyCount: Math.max(item.replyCount, replies.length), nextReplyCursor: result.nextCursor || null
          };
        });
      } catch {
        if (current()) this.updateThread(id, item => ({ ...item, replyError: "暂时无法加载更多回复，请重试。" }));
      } finally {
        if (this._active && this._replyLoads.get(id) === operation) {
          this._replyLoads.delete(id);
          this.updateThread(id, item => ({ ...item, replyLoading: false }));
        }
      }
    },

    inputSearch(event) {
      if (this._searchLogin) this._searchLogin.cancelled = true;
      this.setData({ searchDraft: event.detail.value, searchError: "" });
    },

    toggleSearch() {
      if (!this._active || this.data.submitting || this.data.votingId || this.data.deletingId) return;
      if (this.data.searchOpen) {
        this.setData({ searchOpen: false });
        return this.clearSearch();
      }
      this.setData({ searchOpen: true, tab: "public", composerOpen: false, neighborGuide: null });
    },

    async search() {
      if (!this._active || this.data.submitting || this.data.votingId || this.data.deletingId || this._searchLogin) return;
      const input = this.data.searchDraft.trim();
      if (!input) return this.clearSearch();
      this.setData({ tab: "public", composerOpen: false, searchOpen: true });
      if (Array.from(input).length > maxSearchLength) {
        this.setData({ searchError: "搜索内容最多 60 个字。" });
        return;
      }

      const phoneSearch = isPhoneQuery(input);
      const query = phoneSearch ? input.normalize("NFKC") : input;
      const viewer = this.viewer();
      if (phoneSearch && (!viewer.userId || this.isExpired(viewer))) {
        if (this.data.singlePage) {
          this.setData({ searchError: "进入小程序并登录后，可以按完整手机号搜索。" });
          return;
        }
        const login = { cancelled: false };
        this._searchLogin = login;
        this._load = null;
        this.setData({ searching: true, searchError: "" });
        try {
          const identity = await session.login(Boolean(viewer.userId));
          if (!this._active || this._searchLogin !== login || this.viewer().userId !== identity?.user.id) return;
          const draft = this.data.searchDraft;
          this._expiredViewer = null;
          this.setUser(identity.user.id);
          if (viewer.userId && viewer.userId !== identity.user.id) {
            this.setData({ searchError: "账号已切换，请重新输入搜索内容。" });
            return;
          }
          if (login.cancelled) {
            this.setData({ searchDraft: draft });
            this._searchLogin = null;
            return this.loadBoard();
          }
        } catch {
          if (this._active && this._searchLogin === login) this.setData({ searchError: "登录后才可按完整手机号搜索。" });
          return;
        } finally {
          if (this._searchLogin === login) {
            this._searchLogin = null;
            this.setData({ searching: false });
          }
        }
      }

      this.setData({ searchQuery: query, searchDraft: query, searchError: "", items: [], tab: "public", nextCursor: null });
      return this.loadBoard();
    },

    clearSearch() {
      if (!this._active || this.data.submitting || this.data.votingId || this.data.deletingId) return;
      if (this._searchLogin) this._searchLogin.cancelled = true;
      const hadQuery = this.data.searchQuery;
      this.setData({ searchDraft: "", searchQuery: "", searchError: "" });
      if (hadQuery) {
        this.setData({ state: "loading", items: [], nextCursor: null });
        return this.loadBoard();
      }
    },

    canJoinDesignGroup() {
      const viewer = this.viewer();
      return this._active && !this.data.singlePage && this.data.canPost &&
        Boolean(this._userId && viewer.userId === this._userId && !this.isExpired(viewer));
    },

    openDesignGroup() {
      if (!designGroupQrUrl || !this.canJoinDesignGroup()) return;
      this._designGroupOpening = {};
      this.setData({ designGroupOpen: true, designGroupImage: designGroupQrUrl, designGroupQrError: false });
    },

    closeDesignGroup() {
      this._designGroupOpening = null;
      if (this.data.designGroupOpen)
        this.setData({ designGroupOpen: false, designGroupImage: "", designGroupQrError: false });
    },

    designGroupQrLoadError() {
      if (this.data.designGroupOpen && this.canJoinDesignGroup()) this.setData({ designGroupQrError: true });
    },

    previewDesignGroupCode() {
      if (!designGroupQrUrl) return;
      const opening = this._designGroupOpening;
      const current = () => opening && this._designGroupOpening === opening && this.canJoinDesignGroup() &&
        this.data.designGroupOpen && !this.data.designGroupQrError;
      if (!current()) return;
      const preview = path => {
        if (current()) wx.previewImage({ current: path, urls: [path], showmenu: true });
      };
      if (/^https:\/\//i.test(designGroupQrUrl)) {
        preview(designGroupQrUrl);
        return;
      }
      wx.getImageInfo({
        src: designGroupQrUrl,
        success: result => preview(result.path),
        fail: () => {
          if (current()) wx.showToast({ title: "暂时无法放大群二维码", icon: "none" });
        }
      });
    },

    selectTab(event) {
      const { tab, id } = event.currentTarget.dataset;
      if (!this._active || this.data.submitting || this.data.deletingId || (tab === this.data.tab && !(tab === "public" && this.data.searchOpen))) return;
      if (tab !== "public" && tab !== "official" && !(tab === "mine" && (this.data.canPost || this.data.mine.length))) return;
      const announcementFocusId = tab === "official" && typeof id === "string" && /^[a-z0-9_-]+$/i.test(id) ? id : "";
      this.setData({ tab, composerOpen: false, searchOpen: false, announcementFocusId, albumHint: null, neighborGuide: null });
      if (tab === "mine") this.updateAlbumHint();
      if (this._searchLogin) this._searchLogin.cancelled = true;
      if (tab === "public") return Promise.all([this.clearSearch(), this.loadFeaturedAnnouncements()]);
    },

    togglePostContent(event) {
      const id = event.currentTarget.dataset.id;
      if (!this.data.items.some(item => item.id === id && item.canExpand)) return;
      this.setData({ expandedPosts: { ...this.data.expandedPosts, [id]: !this.data.expandedPosts[id] } });
    },

    openComposer() {
      if (!this._active || !this.data.canPost || this.data.submitting || this.data.votingId || this.data.deletingId) return;
      this.changeTarget(null);
      this.setData({ composerOpen: true, searchOpen: false, tab: this.data.tab === "official" ? "public" : this.data.tab }, () => this.revealComposer());
    },

    closeComposer() {
      if (this.data.submitting) return;
      this.changeTarget(null);
      this.setData({ composerOpen: false });
    },

    selectReply(event) {
      if (!this._active || !this.data.canPost || this.data.submitting || this.data.votingId || this.data.deletingId) return;
      const note = this.data.items.find(item => item.id === event.currentTarget.dataset.id);
      if (!note) return;
      this.changeTarget({ id: note.id, nickname: note.nickname, title: note.titleLabel });
      this.setData({ composerOpen: true }, () => this.revealComposer());
    },

    revealComposer() {
      const viewer = this.viewer();
      this.revealSection("#note-composer", () => this.data.composerOpen && this.data.canPost &&
        this.sameViewer(viewer) && !this.isExpired(viewer));
    },

    revealSection(selector, current) {
      const query = this.createSelectorQuery();
      query.select(selector).boundingClientRect();
      query.selectViewport().scrollOffset();
      query.exec(([box, viewport]) => {
        if (!this._active || !current()) return;
        const scrollTop = box && viewport ? Math.max(0, viewport.scrollTop + box.top - 12) : 0;
        this.triggerEvent("composer", { scrollTop });
      });
    },

    cancelReply() {
      this.closeComposer();
    },

    changeTarget(replyTarget) {
      const parentId = replyTarget?.id || "";
      const draft = this._drafts.get(parentId);
      this.setData({
        replyTarget,
        ...draftState(draft?.draft || "", draft?.title || "", parentId, draft?.category),
        error: "", albumHint: null, notice: ""
      });
    },

    inputTitle(event) {
      if (this.data.replyTarget) return;
      this.editDraft(this.data.draft, event.detail.value);
    },

    inputDraft(event) {
      this.editDraft(event.detail.value, this.data.draftTitle);
    },

    selectCategory(event) {
      if (!this._active || !this.data.composerOpen || this.data.replyTarget ||
          this.data.submitting || this.data.votingId || this.data.deletingId) return;
      const id = event.currentTarget.dataset.category;
      if (id === this.data.draftCategory || !feedbackCategories.some(category => category.id === id)) return;
      this.editDraft(this.data.draft, this.data.draftTitle, id);
    },

    editDraft(draft, title, category = this.data.draftCategory) {
      const target = this.data.replyTarget?.id || "";
      const current = this._drafts.get(target);
      const same = current?.draft.trim() === draft.trim() && current.title.trim() === title.trim() &&
        current.category === category;
      this._drafts.set(target, { draft, title, category, submissionId: same ? current.submissionId : null });
      this.setData({ ...draftState(draft, title, target, category), notice: "", error: "" });
    },

    async submit() {
      if (!this._active || !this.data.canPost || !this.data.composerOpen || !this.data.canSubmit ||
          this.data.submitting || this.data.votingId || this.data.deletingId || this._searchLogin) return;
      const operation = this.viewer();
      if (!operation.userId || operation.userId !== this._userId || this.isExpired(operation)) return this.loadBoard();
      const parentId = this.data.replyTarget?.id || "";
      const draft = this._drafts.get(parentId);
      const submissionId = draft.submissionId || newSubmissionId();
      this._drafts.set(parentId, { ...draft, submissionId });
      this._write = operation;
      this._noticeItem = "";
      this._load = null;
      this.setData({ submitting: true, searching: false, loadingMore: false, error: "", notice: "" });
      let published = false;
      let accessChanged = false;
      try {
        const { item } = await api.submitDesignFeedback(
          draft.draft.trim(), submissionId, parentId, parentId ? "" : draft.title.trim(), parentId ? undefined : draft.category
        );
        if (!this.matches(operation, this._write)) return;
        this._drafts.delete(parentId);
        this._noticeItem = item.id;
        this.changeTarget(null);
        this.setData({
          mine: [decorateSubmission(item), ...this.data.mine.filter(row => row.id !== item.id)].sort(newestFirst).slice(0, 20),
          tab: "mine", composerOpen: false,
          notice: submissionMessages[item.status] || "已提交，可在「我的投稿」查看进度。"
        });
        published = item.status === "approved";
        this.updateAlbumHint(item);
      } catch (error) {
        if (!this.matches(operation, this._write)) return;
        if (error.status === 401 || error.code === "DESIGN_FEEDBACK_BINDING_REQUIRED") {
          accessChanged = true;
          if (error.status === 401) {
            this.expireViewer(operation);
            this.setData({ notice: "登录已失效，草稿已保留。" });
          } else {
            this.closeDesignGroup();
            this.setData({ canPost: false, tab: "public", composerOpen: false, notice: "绑定已解除，草稿已保留。" });
          }
        } else {
          if (error.code === "DESIGN_FEEDBACK_SUBMISSION_CONFLICT") {
            this._drafts.set(parentId, { ...draft, submissionId: null });
          }
          const message = error.code === "DESIGN_FEEDBACK_PARENT_NOT_FOUND" ? "原留言暂不可回复，草稿已保留。"
            : error.status === 429 ? "投稿太频繁，稍等一会儿再试。"
              : "提交未确认，草稿已保留，可以重试。";
          this.setData({ error: message });
        }
      } finally {
        if (this._active && this._write === operation) {
          const current = this.matches(operation, this._write);
          this._write = null;
          this.setData({ submitting: false });
          if (!current || published || accessChanged) await this.loadBoard();
        }
      }
    },

    deletableFeedback(id, parentId) {
      if (this.data.tab === "mine") {
        return this.data.mine.find(item => item.id === id && (!item.parentId || item.canDelete === true));
      }
      if (this.data.tab === "public" && parentId) {
        const thread = this.data.items.find(item => item.id === parentId && item.repliesOpen);
        const reply = thread?.replies.find(item => item.id === id && item.canDelete === true);
        if (reply) return { ...reply, parentId, status: "approved" };
      }
    },

    removeDeletedFeedback(target) {
      const { id, parentId, status } = target;
      this._noticeItem = "";
      const isReply = Boolean(parentId);
      this._replyLoads?.delete(parentId || id);

      if (!isReply && this.data.replyTarget?.id === id) {
        this.changeTarget(null);
        this.setData({ composerOpen: false });
      }
      const items = isReply ? this.data.items.map(item => {
        if (item.id !== parentId) return item;
        const replies = item.replies.filter(reply => reply.id !== id);
        const wasPublic = status === "approved" || replies.length < item.replies.length;
        const replyCount = Math.max(replies.length, item.replyCount - Number(wasPublic));
        return { ...item, replies, replyCount, replyLoading: false };
      }) : this.data.items.filter(item => item.id !== id);
      this.setData({
        items,
        mine: this.data.mine.filter(item => item.id !== id && (isReply || item.parentId !== id)),
        albumHint: null,
        notice: isReply ? "回复已删除。" : "帖子已删除。"
      });
    },

    async deletePost(event) {
      const { id, parentId } = event.currentTarget.dataset;
      if (!this._active || this._delete || this.data.submitting || this.data.votingId || this._searchLogin) return;
      const tab = this.data.tab;
      const target = this.deletableFeedback(id, parentId);
      if (!target) return;

      const operation = this.viewer();
      if (!operation.userId || operation.userId !== this._userId || this.isExpired(operation)) return this.loadBoard();
      this._delete = operation;
      let deleted = false;
      try {
        const confirmed = await new Promise(resolve => wx.showModal({
          title: target.parentId ? "删除回复？" : "删除帖子？",
          content: target.parentId ? "删除后，这条回复会从讨论区移除。" : "删除后，帖子和下面的回复都会从讨论区移除。",
          confirmText: "删除",
          confirmColor: "#8c3527",
          success: result => resolve(result.confirm === true),
          fail: () => resolve(false)
        }));
        if (!confirmed || !this.matches(operation, this._delete) || this.data.tab !== tab ||
            this.data.submitting || this.data.votingId) return;
        const currentTarget = this.deletableFeedback(id, parentId);
        if (!currentTarget) return;
        this._load = null;
        this.setData({ deletingId: id, deleteError: "", notice: "", searching: false, loadingMore: false });

        const result = await api.deleteDesignFeedback(id);
        if (!this.matches(operation, this._delete)) return;
        if (result?.ok !== true) throw new Error("未确认删除结果");
        this.removeDeletedFeedback(currentTarget);
        deleted = true;
      } catch (error) {
        if (!this.matches(operation, this._delete)) return;
        if (error.status === 401) {
          this.expireViewer(operation);
          this.setData({ notice: "登录已失效，请重新登录后再删除。" });
          return;
        }
        this.setData({ deleteError: error.status === 429
          ? "操作太频繁，请稍后再试。" : "未能确认删除结果，请刷新后重试。" });
      } finally {
        if (this._active && this._delete === operation) {
          const current = this.matches(operation, this._delete);
          this._delete = null;
          this.setData({ deletingId: "" });
          if (!current) await this.loadBoard();
          else if (deleted) await this.refreshMineAfterDelete();
        }
      }
    },

    async refreshMineAfterDelete() {
      const operation = this.viewer();
      this._load = operation;
      const current = () => this.matches(operation, this._load);
      try {
        const result = await this.readBoard(operation, anonymous => api.designFeedback({ anonymous }), current);
        if (current() && !this.isExpired(operation)) this.setData({ mine: result.mine.map(decorateSubmission).sort(newestFirst) });
      } catch (_) { /* The confirmed deletion is already reflected in this view. */ }
    },

    async react(event) {
      const { id, choice } = event.currentTarget.dataset;
      if (!this._active || this.data.singlePage || this.data.submitting || this.data.votingId || this.data.deletingId || this._searchLogin ||
          (choice !== "like" && choice !== "dislike")) return;
      const note = this.data.items.flatMap(item => [item, ...item.replies]).find(item => item.id === id);
      if (!note) return;

      const operation = this.viewer();
      const initialUserId = operation.userId;
      const loginRequired = !initialUserId || this.isExpired(operation);
      const reaction = !loginRequired && note.myReaction === choice ? null : choice;
      this._vote = operation;
      this._load = null;
      this.setData({ votingId: id, searching: false, loadingMore: false, voteError: "" });
      let refreshIdentity = false;
      try {
        if (loginRequired) {
          const identity = await session.login(Boolean(initialUserId));
          if (!this._active || this._vote !== operation) return;
          operation.userId = identity.user.id;
          operation.accessToken = identity.accessToken || null;
          if (!this.matches(operation, this._vote)) return;
          this._expiredViewer = null;
          refreshIdentity = true;
          if (initialUserId && operation.userId !== initialUserId) return;
        }
        const result = await api.reactToDesignFeedback(id, reaction);
        if (!this.matches(operation, this._vote)) return;
        const updated = row => row.id === id
          ? { ...row, likes: result.likes, dislikes: result.dislikes, myReaction: result.myReaction }
          : row;
        this.setData({ items: this.data.items.map(item => ({ ...updated(item), replies: item.replies.map(updated) })) });
      } catch (error) {
        if (!this.matches(operation, this._vote)) return;
        if (error.status === 401) {
          this.expireViewer(operation);
          refreshIdentity = true;
        }
        const voteError = error.status === 401 ? "登录已失效，重新点赞或点踩可登录。"
          : error.status === 429 ? "操作太频繁，请稍后重试。" : "暂时无法提交评价，请重试。";
        this.setData({ voteError });
      } finally {
        if (this._active && this._vote === operation) {
          this._vote = null;
          this.setData({ votingId: "" });
          if (refreshIdentity) await this.loadBoard();
        }
      }
    },

    albumOwner() {
      if (!this._active || this.data.singlePage || this.data.tab !== "mine" || this.data.composerOpen) return "";
      const viewer = this.viewer();
      return viewer.accessToken && viewer.userId && viewer.userId === this._userId && !this.isExpired(viewer) ? viewer.userId : "";
    },

    updateAlbumHint(preferred) {
      const owner = this.albumOwner();
      if (!owner) return;
      const { mine, albumHint } = this.data;
      const item = preferred || mine.find(row => row.id === albumHint?.post) || mine[0];
      // The private list is bounded, so absence of the parent cannot prove
      // authorship. State the rule and leave actual eligibility to growth sync.
      if (item?.status !== "approved" || (item.parentId && mine.some(row => row.id === item.parentId))) {
        if (albumHint) this.setData({ albumHint: null });
        return;
      }
      if (albumHint?.post === item.id) return;
      const id = item.parentId ? "neighbor" : "author";
      const key = "maya.community.hint." + owner + "." + id;
      if (!this._albumHints) this._albumHints = new Set();
      let seen = this._albumHints.has(key);
      try { seen = seen || wx.getStorageSync(key) === true; } catch (_) {}
      if (seen) {
        if (albumHint) this.setData({ albumHint: null });
        return;
      }
      this._albumHints.add(key);
      try { wx.setStorageSync(key, true); } catch (_) {}
      this.setData({ albumHint: { id, post: item.id, text: item.parentId
        ? "公开回复其他玩家的主题，可查看「热心邻鸭」进度。"
        : "公开发表主题后，可查看「开帖先锋」进度。" } });
    },

    visitAlbum() {
      const owner = this.albumOwner();
      if (!owner || !this.data.mine.length || this.data.submitting) return;
      this.triggerEvent("album", { owner, id: this.data.albumHint?.id || "" });
    },

    goHome() {
      this.triggerEvent("returnhome");
    }
  }
});
