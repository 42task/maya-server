const request = require("./request");
const config = require("./config");
const gamePath = "/games/" + encodeURIComponent(config.GAME_ID);
const designFeedbackPath = gamePath + "/design-feedback";
const boardAccess = { auth: "optional", recoverSession: false };
const boardReadAccess = anonymous => anonymous ? { auth: "none" } : boardAccess;
const boardCursor = cursor => cursor ? "?cursor=" + encodeURIComponent(cursor) : "";

module.exports = {
  me: options => request.get("/me", options),
  nickname: (nickname) => request.patch("/me", { nickname }),
  phone: (code) => request.post("/auth/phone", { code }),
  binding: () => request.post("/bindings"),
  unlinkRokid: () => request.request("/bindings/rokid", { method: "DELETE" }),
  unlinkDevice: () => request.request("/bindings/device", { method: "DELETE" }),
  invites: () => request.get("/invites"),
  ownShareCard: options => request.get("/shares/me", options),
  shareCard: (code, options) => request.get("/shares/" + encodeURIComponent(code), Object.assign({ auth: "optional", recoverSession: false }, options)),
  likeShare: (code, options) => request.post("/shares/" + encodeURIComponent(code) + "/likes", {}, options),
  leaderboard: (period = "all", metric = "score", options) => request.get("/leaderboard?gameId=" + encodeURIComponent(config.GAME_ID) + "&limit=50&period=" + encodeURIComponent(period) + "&metric=" + encodeURIComponent(metric), Object.assign({ auth: "optional" }, options)),
  setCampaignParticipation: joined => request.request(gamePath + "/campaign-leaderboard/participation", {
    method: "PUT", data: { joined }, auth: "optional", recoverSession: false,
  }),
  personalBest: (period = "all") => request.get(gamePath + "/runs?period=" + encodeURIComponent(period) + "&limit=1", { auth: "optional", recoverSession: false }),
  announcements: cursor => request.get(gamePath + "/announcements" + boardCursor(cursor), { auth: "none" }),
  designFeedback: ({ anonymous = false, cursor } = {}) =>
    request.get(designFeedbackPath + boardCursor(cursor), boardReadAccess(anonymous)),
  searchDesignFeedback: (query, { anonymous = false, cursor } = {}) =>
    request.post(designFeedbackPath + "/search", cursor ? { query, cursor } : { query }, boardReadAccess(anonymous)),
  designFeedbackReplies: (id, { anonymous = false, cursor } = {}) =>
    request.get(designFeedbackPath + "/" + encodeURIComponent(id) + "/replies" + boardCursor(cursor), boardReadAccess(anonymous)),
  submitDesignFeedback: (content, submissionId, parentId, title) =>
    request.post(designFeedbackPath, { content, submissionId, ...(parentId ? { parentId } : { title }) }, boardAccess),
  reactToDesignFeedback: (id, reaction) =>
    request.post(designFeedbackPath + "/" + encodeURIComponent(id) + "/reaction", { reaction }, boardAccess),
  logout: () => request.post("/auth/logout", {}, { recoverSession: false }),
};
