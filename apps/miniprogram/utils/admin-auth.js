const request = require("./request");
const config = require("./config");

function parseScene(value) {
  if (typeof value !== "string" || value.length > 128) return "";
  try {
    const scene = decodeURIComponent(value);
    return /^[a-f0-9]{32}$/i.test(scene) ? scene.toLowerCase() : "";
  } catch (_) { return ""; }
}

function expectedOrigin() {
  const match = /^(https:\/\/[a-z0-9.-]+(?::\d+)?)(?:\/|$)/i.exec(config.API_BASE);
  return match ? match[1].toLowerCase() : "";
}

function path(id) {
  if (!/^[a-f0-9]{32}$/.test(id)) throw new Error("登录请求无效，请重新扫描电脑二维码");
  return "/admin/auth/challenges/" + id;
}

module.exports = {
  parseScene,
  expectedOrigin,
  scan: id => request.post(path(id) + "/scan"),
  confirm(id, approved) {
    if (typeof approved !== "boolean") return Promise.reject(new Error("请选择确认或取消"));
    return request.post(path(id) + "/confirm", { approved });
  },
};
