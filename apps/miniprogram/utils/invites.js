const config = require("./config");
const KEY = config.SESSION_KEY + "_INVITE";
const valid = value => typeof value === "string" && /^[a-f0-9]{32}$/i.test(value);
const IMAGE = "/assets/maya-programmer.png";

function pending() {
  try {
    const stored = wx.getStorageSync(KEY);
    return stored && stored.appId === config.APP_ID && valid(stored.inviteCode)
      ? stored.inviteCode.toLowerCase() : "";
  } catch (_) { return ""; }
}

function remember(ref, loggedIn) {
  if (loggedIn || !valid(ref) || pending()) return;
  try {
    wx.setStorageSync(KEY, { appId: config.APP_ID, inviteCode: ref.toLowerCase() });
  } catch (_) { /* Optional attribution must not prevent a real WeChat login. */ }
}

function clear() {
  try { wx.removeStorageSync(KEY); } catch (_) {}
}

function isPreview(options) {
  if (options && typeof options.scene === "number") return options.scene === 1154;
  try {
    const entry = typeof wx.getEnterOptionsSync === "function" ? wx.getEnterOptionsSync() :
      typeof wx.getLaunchOptionsSync === "function" ? wx.getLaunchOptionsSync() : null;
    return !!(entry && entry.scene === 1154);
  } catch (_) { return false; }
}

function query(inviteCode, period, metric) {
  // Build from an allowlist; never forward a page query or screenshot the page.
  return (valid(inviteCode) ? "ref=" + inviteCode.toLowerCase() + "&" : "") +
    (metric === "likes" || metric === "invites" ? "metric=" + metric + "&" : "") +
    "period=" + (period === "week" ? "week" : "all");
}

function appMessage(inviteCode, period, metric) {
  return {
    title: valid(inviteCode) ? "码鸭制造｜来看看我的玩家卡片" :
      period === "week" ? "码鸭制造｜来挑战本周排行榜" : "码鸭制造｜来挑战我的最好成绩",
    path: (valid(inviteCode) ? "/pages/share/index?" : "/pages/leaderboard/index?") + query(inviteCode, period, metric),
    imageUrl: IMAGE,
  };
}

function timeline(inviteCode, period, metric) {
  return {
    title: "码鸭制造｜一局更比一局强",
    query: query(inviteCode, period, metric),
    imageUrl: IMAGE,
  };
}

module.exports = { valid, pending, remember, clear, isPreview, appMessage, timeline };
