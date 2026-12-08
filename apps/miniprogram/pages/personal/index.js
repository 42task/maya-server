const config = require("../../utils/config");
const request = require("../../utils/request");
const session = require("../../utils/session");

const LIMIT = 20;

function beijingTime(value) {
  const timestamp = Date.parse(value);
  return Number.isFinite(timestamp)
    ? new Date(timestamp + 8 * 60 * 60 * 1000).toISOString().slice(0, 16).replace("T", " ")
    : "";
}

function durationLabel(milliseconds) {
  const seconds = Math.round(milliseconds / 1000);
  if (seconds < 60) return `${seconds}秒`;
  return `${Math.floor(seconds / 60)}分${String(seconds % 60).padStart(2, "0")}秒`;
}

function readRuns(result, period) {
  if (!result || result.period !== period || !Array.isArray(result.items) || result.items.length > LIMIT) {
    throw new Error("战绩响应无效");
  }
  return result.items.map(item => {
    const finishedLabel = item && beijingTime(item.finishedAt);
    if (!finishedLabel || typeof item.runId !== "string" || !item.runId || !Number.isSafeInteger(item.rank) || item.rank < 1 ||
        [item.score, item.cleared, item.attempted, item.maxCombo, item.perfects, item.durationMs].some(value => !Number.isSafeInteger(value) || value < 0)) {
      throw new Error("战绩记录无效");
    }
    return {
      runId: item.runId,
      rank: item.rank,
      score: item.score,
      attempted: item.attempted,
      cleared: item.cleared,
      maxCombo: item.maxCombo,
      perfects: item.perfects,
      durationLabel: durationLabel(item.durationMs),
      finishedLabel,
    };
  });
}

Page({
  data: { period: "all", status: "loading", items: [], error: "", limit: LIMIT },

  onLoad(options) {
    this._revision = 0;
    if (options && options.period === "week") this.setData({ period: "week" });
  },

  onShow() {
    this._active = true;
    return this.loadRuns();
  },

  onHide() {
    this._active = false;
    this._revision++;
    this.setData({ items: [], status: "loading", error: "" });
  },

  onUnload() {
    this._active = false;
    this._revision++;
  },

  onSelectPeriod(event) {
    const { period } = event.currentTarget.dataset;
    if ((period === "all" || period === "week") && period !== this.data.period) return this.loadRuns(period);
  },

  onRefresh() {
    return this.loadRuns();
  },

  async onPullDownRefresh() {
    try { await this.loadRuns(); }
    finally { wx.stopPullDownRefresh(); }
  },

  onLogin() {
    if (this.data.status === "loggedOut") return this.loadRuns(this.data.period, true);
  },

  async loadRuns(period = this.data.period, login = false) {
    if (!this._active) return;
    const revision = ++this._revision;
    const current = () => this._active && revision === this._revision;
    let identity = session.load();
    if (!identity && !login) {
      this.setData({ period, items: [], status: "loggedOut", error: "" });
      return;
    }
    this.setData({ period, items: [], status: "loading", error: "" });
    try {
      if (login) identity = await session.login(!!identity);
      if (!current()) return;
      const path = `/games/${encodeURIComponent(config.GAME_ID)}/runs?period=${period}&limit=${LIMIT}`;
      const result = await request.get(path);
      if (!current()) return;
      const signedIn = session.load();
      // Session recovery can replace the account while this request is in flight.
      if (signedIn?.user.id !== identity.user.id) return this.loadRuns(period);
      this.setData({ items: readRuns(result, period), status: "loaded" });
    } catch (error) {
      if (!current()) return;
      const signedIn = session.load();
      if (signedIn && signedIn.user.id !== identity?.user.id) return this.loadRuns(period);
      const needsLogin = !signedIn || error?.status === 401;
      this.setData({
        status: needsLogin ? "loggedOut" : "error",
        error: needsLogin ? "请重新登录微信后查看战绩" : "暂时无法加载战绩，请重试",
      });
    }
  },
});
