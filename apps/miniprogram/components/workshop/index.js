const { sceneFor } = require("../../utils/desk-share");
const api = require("../../utils/api");
const session = require("../../utils/session");
const invites = require("../../utils/invites");
const home = require("../../utils/home-tab");
const { display, cartridge, draftFor, receipt, tapeGoal } = require("./model");

function previousGoal(desk) {
  const current = desk.challenge;
  return current ? { kind: current.kind, goal: current.goal } : null;
}

const emptyShelf = { tapes: [], before: "", tapeBusy: false, tapeError: "", tapeLoaded: false, opened: "", replay: null };

Component({
  properties: { owner: { type: String, observer() {
    if (!this.live) return;
    this.shelfTicket = null;
    this.snapshot = null;
    this.trackedId = undefined;
    this.goalDialog = null;
    this.receiptMemory = null;
    this.albumMemory = null;
    this.albumSaved = false;
    this.ticket = null;
    this.setData({ ...emptyShelf, recordsOpen: false, calendar: false, fullAlbum: false, roomOpen: false, editing: false, draftEdited: false, draft: null, shelf: false, portrait: null, desk: null, recap: "", breakdown: "", receiptOpen: false, expanded: false, album: false, saving: false, message: "", error: "" });
    this.refresh();
  } } },
  data: { ...emptyShelf, recordsOpen: false, calendar: false, fullAlbum: false, roomOpen: false, editing: false, draftEdited: false, draft: null, shelf: false, portrait: null, desk: null, recap: "", breakdown: "", receiptOpen: false, album: false, expanded: false, saving: false, message: "", error: "" },
  lifetimes: {
    attached() { this.live = true; this.refresh(); },
    detached() { this.live = false; this.ticket = null; },
  },
  methods: {
    identity() {
      if (!this.live || invites.isPreview()) return null;
      const auth = session.load();
      return auth && auth.user.id === this.data.owner ? auth.accessToken : null;
    },
    readReceipt(result) {
      const key = "maya.desk.last." + this.data.owner;
      let last = this.receiptMemory;
      if (!last) {
        try { last = wx.getStorageSync(key); } catch (_) {}
      }
      const { saved, recap, breakdown, fresh } = receipt(result, last);
      this.receiptMemory = saved;
      try { wx.setStorageSync(key, saved); } catch (_) {}
      return { recap, breakdown, receiptOpen: !!recap && (fresh || this.data.receiptOpen) };
    },
    toggleReceipt() { this.setData({ receiptOpen: !this.data.receiptOpen }); },
    refresh() {
      if (this.data.saving) return;
      this.shelfTicket = null;
      this.setData({ ...emptyShelf });
      return Promise.all([this.sync(false), this.data.shelf && this.loadShelf()]);
    },
    toggleShelf() {
      const shelf = !this.data.shelf;
      this.setData({ shelf, expanded: false, album: false });
      if (shelf && !this.data.tapeLoaded) return this.loadShelf();
    },
    openTape(event) {
      const id = event.currentTarget.dataset.id;
      const opened = this.data.opened === id ? "" : id;
      this.setData({ opened, replay: tapeGoal(this.snapshot, this.data.tapes.find(t => t.monday === opened)) });
    },
    challengeTape() {
      const { shelf, opened, tapes } = this.data;
      const tape = tapes.find(t => t.monday === opened);
      const goal = tapeGoal(this.snapshot, tape)?.goal;
      if (!shelf || !goal) return;
      this.confirmGoal("score", goal, "挑战单局 " + goal + " 分",
        tape.dates + " 的纪录是 " + tape.bestScore + " 分。旧卡带保留。",
        () => this.data.shelf && this.data.opened === opened);
    },
    confirmGoal(kind, goal, title, detail, stillSelected) {
      const token = this.identity();
      const { desk, saving, error } = this.data;
      if (!token || saving || error || !this.snapshot || this.goalDialog) return;
      const ticket = this.ticket;
      const weekStartsAt = this.snapshot.weekStartsAt;
      const dialog = this.goalDialog = {};
      const release = () => { if (this.goalDialog === dialog) this.goalDialog = null; };
      const previous = previousGoal(desk);
      const replacement = desk.challenge ? "，会替换「" + desk.challenge.name + " " + desk.challenge.goal + "」" : "";
      try {
        wx.showModal({
          title,
          content: detail + "设为本周眼镜目标" + replacement + "。周一重置目标。",
          confirmText: desk.challenge ? "替换目标" : "设为目标",
          fail: release,
          success: answer => {
            if (this.goalDialog !== dialog) return;
            release();
            if (!answer.confirm || this.identity() !== token || this.ticket !== ticket ||
                !stillSelected() || this.data.saving || this.data.error) return;
            return this.sync("challenge", { kind, goal, weekStartsAt, previous });
          },
        });
      } catch (_) {
        release();
        wx.showToast?.({ title: "暂时无法打开，请重试", icon: "none" });
      }
    },
    async loadShelf() {
      const token = this.identity();
      const { before, tapeBusy, tapeLoaded } = this.data;
      if (!token || tapeBusy || (tapeLoaded && !before)) return;
      const ticket = this.shelfTicket = {};
      const current = () => this.shelfTicket === ticket && this.identity() === token;
      this.setData({ tapeBusy: true, tapeError: "" });
      try {
        const page = await api.cartridges(before);
        if (!current()) return;
        const tapes = this.data.tapes.concat(page.items.map(cartridge));
        this.setData({ tapes, before: page.nextBefore || "", tapeLoaded: true, tapeBusy: false });
      } catch (error) {
        if (!current()) return;
        if (error?.code === "GLASSES_BINDING_REQUIRED") return this.bindingLost();
        this.setData({ tapeBusy: false, tapeError: "卡带读取失败" });
      }
    },
    toggleRecords() {
      const { recordsOpen, calendar, expanded, shelf, roomOpen } = this.data;
      if (recordsOpen || calendar || expanded || shelf || roomOpen) {
        this.setData({ recordsOpen: false, calendar: false, expanded: false, shelf: false, roomOpen: false });
      } else {
        this.setData({ recordsOpen: true, album: false });
      }
    },
    toggleCalendar() {
      this.setData({ calendar: !this.data.calendar });
    },
    showAllOutfits() { this.setData({ fullAlbum: true }); },
    toggleRooms() { this.setData({ roomOpen: !this.data.roomOpen }); },
    chooseRoom(event) {
      const room = this.data.desk?.rooms.find(r => r.id === event.currentTarget.dataset.id);
      if (room && !room.active && !room.locked && !this.data.saving && !this.data.error)
        return this.sync("room", room.id);
    },
    scrollAfterRender(selector, token, visible) {
      if (this.identity() !== token || !visible()) return;
      const query = this.createSelectorQuery();
      query.select(selector).boundingClientRect();
      query.selectViewport().scrollOffset();
      query.exec(([box, viewport]) => {
        if (box && viewport && this.identity() === token && visible())
          wx.pageScrollTo({ scrollTop: Math.max(0, viewport.scrollTop + box.top - 12), duration: 180 });
      });
    },
    openGoal() {
      const token = this.identity();
      if (!token || !(this.data.desk?.challenge || this.data.desk?.comeback) || this.data.saving || this.data.error) return;
      this.setData({ expanded: true, editing: true, album: false, shelf: false }, () =>
        this.scrollAfterRender("#weekly-goal", token, () => this.data.expanded && this.data.editing));
    },
    toggleEditor() { this.setData({ editing: !this.data.editing }); },
    chooseKind(event) {
      if (!this.data.saving) this.setData({ draft: draftFor(this.data.desk, event.currentTarget.dataset.id), draftEdited: true });
    },
    editGoal(event) {
      if (!this.data.saving && this.data.draft)
        this.setData({ draft: draftFor(this.data.desk, this.data.draft.kind, event.detail.value), draftEdited: true });
    },
    saveGoal() {
      const { draft, saving, error } = this.data;
      if (!draft?.valid || saving || error) return;
      return this.sync("challenge", { kind: draft.kind, goal: Number(draft.text), weekStartsAt: this.snapshot.weekStartsAt, previous: previousGoal(this.data.desk) });
    },
    clearGoal() {
      if (this.data.desk?.challenge && !this.data.saving && !this.data.error)
        return this.sync("challenge", { kind: null, weekStartsAt: this.snapshot.weekStartsAt, previous: previousGoal(this.data.desk) });
    },
    upgrade() {
      const desk = this.data.desk;
      if (desk && !this.data.error && !this.data.saving && desk.spare && desk.focus.level < 3)
        return this.sync("upgrade");
    },
    // The server owns unlocks. Store only local reading progress and the private wish.
    outfitDesk(result, focus, viewed) {
      const key = "maya.desk.wish." + this.data.owner;
      const albumKey = "maya.desk.album." + this.data.owner;
      if (this.trackedId === undefined) {
        try { this.trackedId = wx.getStorageSync(key) || ""; } catch (_) { this.trackedId = ""; }
      }
      let last = this.albumMemory;
      if (!last) {
        try { last = wx.getStorageSync(albumKey); } catch (_) {}
      }
      const known = result.achievements.filter(a => a.unlockedAt).map(a => a.id);
      const wished = known.includes(this.trackedId) ? this.trackedId : last?.wished;
      // On first use, silently baseline old collections. Later compare the full
      // album, since another device may have consumed the one-time unlock list.
      const initialized = Array.isArray(last?.known) && Array.isArray(last?.unread);
      const unread = known.filter(id => id !== viewed && (initialized
        ? last.unread.includes(id) || !last.known.includes(id)
        : result.newlyUnlocked.includes(id) || id === wished));
      const state = { known, unread, wished: unread.includes(wished) ? wished : "" };
      const desk = display({ ...result, newlyUnlocked: unread }, focus, this.trackedId);
      for (const item of desk.achievements) item.unread = unread.includes(item.id);
      desk.unread = unread.length;
      const earned = desk.achievements.find(a => a.id === state.wished);
      if (earned) desk.fresh = "想要的「" + earned.title + "」解锁了";
      desk.featured = earned || desk.achievements.find(a => a.unread) || desk.featured;
      this.albumMemory = state;
      try {
        if (!this.albumSaved || JSON.stringify(last) !== JSON.stringify(state)) wx.setStorageSync(albumKey, state);
        this.albumSaved = true;
      } catch (_) { this.albumSaved = false; }
      if (this.trackedId && !desk.achievements.some(a => a.tracked)) {
        this.trackedId = "";
        try { wx.removeStorageSync(key); } catch (_) {}
      }
      return desk;
    },
    notifyOutfit(desk) {
      const scene = sceneFor(desk);
      this.triggerEvent("outfit", { owner: this.data.owner, id: desk.outfitId, unread: desk.unread,
        firstPlay: !!desk.firstPlay, ...(scene ? { scene } : {}) });
    },
    showOutfit(item, opening, done) {
      if (!this.identity() || !item) return;
      const read = item.unread && (opening || this.data.album);
      const desk = read ? this.outfitDesk(this.snapshot, this.data.desk.focus.id, item.id) : this.data.desk;
      const portrait = desk.achievements.find(a => a.id === item.id);
      this.setData({ ...(read ? { desk } : {}), portrait, ...(opening ? { fullAlbum: false, album: true, expanded: false, shelf: false } : {}) }, done);
      if (read) this.notifyOutfit(desk);
    },
    inspectOutfit(event) {
      const item = this.data.desk?.achievements.find(a => a.id === event.currentTarget.dataset.id);
      if (!this.data.saving) this.showOutfit(item, false);
    },
    albumStart() {
      const { desk, portrait } = this.data;
      return desk?.unread ? desk.featured : portrait || desk?.featured;
    },
    wish() {
      const item = this.data.portrait;
      if (!this.identity() || !item || item.date || this.data.saving) return;
      this.trackedId = item.tracked ? "" : item.id;
      try { wx.setStorageSync("maya.desk.wish." + this.data.owner, this.trackedId); }
      catch (_) { wx.showToast?.({ title: "仅本次打开有效", icon: "none" }); }
      const desk = this.outfitDesk(this.snapshot, this.data.desk.focus.id);
      this.setData({ desk, portrait: desk.achievements.find(a => a.id === item.id) });
    },
    openAlbum(id) {
      const token = this.identity();
      if (!token || !this.data.desk) return;
      this.setData({ recordsOpen: false, calendar: false, expanded: false, shelf: false, roomOpen: false });
      const requested = id && this.data.desk.achievements.find(a => a.id === id);
      this.showOutfit(requested || this.albumStart(), true, () =>
        this.scrollAfterRender("#wardrobe", token, () => this.data.album));
    },
    lockedPortrait(id) {
      const { album, portrait, saving, error } = this.data;
      return album && portrait?.id === id && !portrait.date && !saving && !error ? portrait : null;
    },
    followOutfit(event) {
      const token = this.identity();
      const item = this.lockedPortrait(event.currentTarget.dataset.id);
      if (!token || !item?.step?.action) return;
      const { step } = item;
      if (step.action === "goal") {
        this.confirmGoal(step.kind, step.goal, step.target, "「" + item.title + "」" + step.hint + "。",
          () => !!this.lockedPortrait(item.id));
      } else if (step.action === "calendar") {
        this.setData({ album: false, calendar: true }, () =>
          this.scrollAfterRender("#attendance", token, () => this.data.calendar && !this.data.album));
      } else if (step.action === "build") {
        const { desk } = this.data;
        const focus = desk.focus.level < 3 ? desk.focus : desk.items.find(i => i.level < 3);
        if (!focus) return;
        this.setData({ album: false, desk: { ...desk, focus } }, () =>
          this.scrollAfterRender("#desk-scene", token, () => !this.data.album));
      }
    },
    toggleAlbum() {
      if (this.data.album) this.setData({ album: false });
      else {
        this.setData({ recordsOpen: false, calendar: false, expanded: false, shelf: false, roomOpen: false });
        this.showOutfit(this.albumStart(), true);
      }
    },
    equip(event) {
      const item = this.data.desk?.achievements.find(a => a.id === event.currentTarget.dataset.id);
      if (item?.date && !this.data.saving && !this.data.error)
        return this.sync("title", item.equipped ? null : item.id);
    },
    bindingLost(outfitRemoved = false) {
      this.ticket = this.shelfTicket = this.goalDialog = this.snapshot = null;
      this.setData({ ...emptyShelf, desk: null, portrait: null, draft: null, saving: false });
      this.triggerEvent("unbound", { owner: this.data.owner, outfitRemoved });
    },
    async sync(write, payload) {
      const token = this.identity();
      if (!token) return;
      const ticket = this.ticket = {};
      const current = () => this.ticket === ticket && this.identity() === token;
      const prior = this.data.desk;
      this.setData({ saving: !!write, message: "", error: "" });
      try {
        let result;
        switch (write) {
          case "title": result = await api.equipTitle(payload); break;
          case "room": result = await api.chooseRoom(payload); break;
          case "challenge": result = await api.setChallenge(payload); break;
          case "upgrade": result = await api.upgradeWorkshop(prior.builds, prior.focus.id); break;
          default: result = await api.growth();
        }
        if (!current()) return;
        // A concurrent unlink still permits removing a public title. The
        // server acknowledges that edit without returning a private desk.
        if (write === "title" && payload === null && result?.titleId === null && !result.workshop)
          return this.bindingLost(true);
        const desk = this.outfitDesk(result, this.data.desk?.focus.id);
        const keep = this.data.album ? this.data.portrait?.id : null;
        const portrait = desk.achievements.find(a => a.id === keep) || desk.featured;
        const sameWeek = this.snapshot?.weekStartsAt === result.weekStartsAt;
        const sameGoal = prior?.challenge?.kind === desk.challenge?.kind && prior?.challenge?.goal === desk.challenge?.goal;
        const keepEditor = sameWeek && sameGoal && write !== "challenge" && this.data.expanded;
        const keepDraft = keepEditor && !!this.data.draftEdited;
        const existing = keepDraft ? this.data.draft : null;
        const draft = draftFor(desk, existing?.kind || desk.challenge?.kind, existing?.text);
        this.snapshot = result;
        this.setData({ desk, portrait, draft, replay: tapeGoal(result, this.data.tapes.find(t => t.monday === this.data.opened)), draftEdited: keepDraft, editing: !!(keepEditor && this.data.editing), ...this.readReceipt(result), saving: false,
          roomOpen: write === "room" ? false : this.data.roomOpen,
          message: write === "upgrade" ? prior.focus.name + (prior.focus.level ? "已升级" : "已安装") + " · " + prior.focus.title :
            write === "room" ? "已搬入" + desk.roomName : "" });
        this.notifyOutfit(desk);
      } catch (error) {
        if (!current()) return;
        if (error?.code === "GLASSES_BINDING_REQUIRED") return this.bindingLost();
        const known = {
          CHALLENGE_CHANGED: "本周目标已在别处更改，请刷新后再选",
          CHALLENGE_WEEK_CHANGED: "新的一周开始了，请刷新后再选目标",
          CHALLENGE_GOAL_REACHED: "已经达到这个目标，刷新后再试",
          ROOM_LOCKED: "等级有变化，请刷新工位",
        };
        this.setData({ saving: false, error: known[error?.code] ||
          (write ? "暂时无法确认保存结果，请刷新工位" : "工位暂时无法同步") });
      }
    },
    select(event) {
      if (!this.snapshot || this.data.saving) return;
      this.setData({ desk: this.outfitDesk(this.snapshot, event.currentTarget.dataset.id), message: "" });
    },
    toggle() { this.setData({ expanded: !this.data.expanded, album: false, shelf: false }); },
    forum(event) {
      const token = this.identity();
      const item = this.lockedPortrait(event.currentTarget.dataset.id);
      if (!token || !["author", "neighbor"].includes(item?.id)) return;
      const cancel = home.stageForum(this.data.owner, item.id);
      const fail = () => {
        if (cancel() && this.identity() === token) wx.showToast?.({ title: "暂时打不开论坛，请重试", icon: "none" });
      };
      try { wx.switchTab({ url: home.FORUM_PATH, fail }); }
      catch (_) { fail(); }
    },
    board() {
      const cancel = home.stageBoard("score", "week");
      wx.switchTab({ url: home.BOARD_PATH, fail: cancel });
    },
  },
});
