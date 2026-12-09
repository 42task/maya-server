const request = require("./request");
const config = require("./config");

module.exports = {
  me: () => request.get("/me"),
  nickname: (nickname) => request.patch("/me", { nickname }),
  phone: (code) => request.post("/auth/phone", { code }),
  binding: () => request.post("/bindings"),
  unlinkRokid: () => request.request("/bindings/rokid", { method: "DELETE" }),
  unlinkDevice: () => request.request("/bindings/device", { method: "DELETE" }),
  invites: () => request.get("/invites"),
  ownShareCard: () => request.get("/shares/me"),
  shareCard: (code, options) => request.get("/shares/" + encodeURIComponent(code), Object.assign({ auth: "optional", recoverSession: false }, options)),
  likeShare: (code, options) => request.post("/shares/" + encodeURIComponent(code) + "/likes", {}, options),
  leaderboard: (period = "all", metric = "score", options) => request.get("/leaderboard?gameId=" + encodeURIComponent(config.GAME_ID) + "&limit=50&period=" + encodeURIComponent(period) + "&metric=" + encodeURIComponent(metric), Object.assign({ auth: "optional" }, options)),
  personalBest: (period = "all") => request.get("/games/" + encodeURIComponent(config.GAME_ID) + "/runs?period=" + encodeURIComponent(period) + "&limit=1", { auth: "optional", recoverSession: false }),
  logout: () => request.post("/auth/logout", {}, { recoverSession: false }),
};
