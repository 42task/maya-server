const { HOME_PATH, stageAlbum } = require("../../utils/home-tab");

Page({
  async onPullDownRefresh() {
    try { await this.selectComponent("#designer-feedback")?.refreshBoard(); }
    finally { wx.stopPullDownRefresh(); }
  },
  returnHome() {
    wx.switchTab({ url: HOME_PATH });
  },
  openAlbum(event) {
    const { owner, id } = event.detail;
    const cancel = stageAlbum(owner, id);
    wx.switchTab({ url: HOME_PATH, fail: cancel });
  },
  scrollToComposer(event) {
    const scrollTop = event?.detail?.scrollTop;
    wx.pageScrollTo({ scrollTop: Number.isFinite(scrollTop) ? scrollTop : 0, duration: 0 });
  },
});
