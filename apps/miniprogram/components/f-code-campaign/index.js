const homeTab = require("../../utils/home-tab");

Component({
  properties: { onBoard: Boolean },
  data: { boardOpening: false, boardError: "" },

  lifetimes: {
    detached() { this._detached = true; }
  },

  methods: {
    blockBackdropScroll() {},
    close() {
      if (!this._detached) this.triggerEvent("close");
    },

    openWeeklyBoard() {
      if (this.data.boardOpening) return;
      this.setData({ boardOpening: true, boardError: "" });
      const cancelHandoff = homeTab.stageBoard("score", "week");
      const fail = () => {
        cancelHandoff();
        if (!this._detached) {
          this.setData({ boardOpening: false, boardError: "暂时无法打开成绩周榜，请重试。" });
        }
      };
      try { wx.switchTab({ url: homeTab.BOARD_PATH, success: () => this.close(), fail }); }
      catch (_) { fail(); }
    }
  }
});
