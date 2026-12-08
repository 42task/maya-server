const config = require("./config");
const transport = require("./transport");
const invites = require("./invites");
let cached = null;
let pending = null;

function runtimeAppId() {
  try {
    return wx.getAccountInfoSync().miniProgram.appId;
  } catch (_) {
    return "";
  }
}

function valid(value) {
  return !!(value && typeof value.accessToken === "string" && value.accessToken &&
    value.user && typeof value.user.id === "string" && value.user.id &&
    typeof value.user.phoneVerified === "boolean" && value.appId === config.APP_ID);
}

function load() {
  if (cached) return cached;
  try {
    const stored = wx.getStorageSync(config.SESSION_KEY);
    if (runtimeAppId() === config.APP_ID && valid(stored)) cached = stored;
  } catch (_) {}
  return cached;
}

function save(response) {
  const identity = Object.assign({}, response, { appId: config.APP_ID });
  if (!valid(identity)) throw new Error("登录响应无效，请重试");
  cached = identity;
  wx.setStorageSync(config.SESSION_KEY, identity);
  return identity;
}

function clear() {
  cached = null;
  try { wx.removeStorageSync(config.SESSION_KEY); } catch (_) {}
}

function updateUser(user) {
  const current = load();
  if (!current) return null;
  return save({ accessToken: current.accessToken, user });
}

function login(force) {
  if (pending) return pending;
  const existing = load();
  if (!force && existing) return Promise.resolve(existing);
  if (!/^wx[a-zA-Z0-9]+$/.test(config.APP_ID) || runtimeAppId() !== config.APP_ID)
    return Promise.reject(new Error("请先配置新的微信 AppID，并使用该小程序登录"));
  const inviteCode = existing ? "" : invites.pending();
  pending = new Promise((resolve, reject) => {
    wx.login({
      success(result) {
        if (result.code) resolve(result.code);
        else reject(new Error("微信登录失败，请重试"));
      },
      fail() { reject(new Error("微信登录失败，请重试")); },
    });
  }).then((code) => transport.send("/auth/wechat", {
    method: "POST", data: Object.assign({ code }, inviteCode ? { inviteCode } : {}),
  })).then((response) => {
    const identity = save(response);
    invites.clear();
    return identity;
  }).catch((error) => {
    clear();
    throw error;
  }).finally(() => { pending = null; });
  return pending;
}

module.exports = { load, save, clear, login, updateUser, runtimeAppId };
