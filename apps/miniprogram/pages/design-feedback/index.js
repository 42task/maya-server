const { HOME_PATH } = require("../../utils/home-tab");

Page({
  async onPullDownRefresh() {
    try { await this.selectComponent("#designer-feedback")?.refreshBoard(); }
    finally { wx.stopPullDownRefresh(); }
  },
  returnHome() {
    wx.switchTab({ url: HOME_PATH });
  },
  scrollToComposer(event) {
    const scrollTop = event?.detail?.scrollTop;
    wx.pageScrollTo({ scrollTop: Number.isFinite(scrollTop) ? scrollTop : 0, duration: 0 });
  },
});
