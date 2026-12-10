const request = require("./request");
const config = require("./config");
const gamePath = "/games/" + encodeURIComponent(config.GAME_ID);
const designFeedbackPath = gamePath + "/design-feedback";
const boardAccess = { auth: "optional", recoverSession: false };
const boardReadAccess = anonymous => anonymous ? { auth: "none" } : boardAccess;
function boardQuery(cursor, category) {
  const params = [];
  if (cursor) params.push("cursor=" + encodeURIComponent(cursor));
  if (category) params.push("category=" + encodeURIComponent(category));
  return params.length ? "?" + params.join("&") : "";
}

module.exports = {
  me: options => request.get("/me", options),
  nickname: (nickname) => request.patch("/me", { nickname }),
  phone: (code) => request.post("/auth/phone", { code }),
  async binding(legacy = false) {
    const binding = await request.post("/bindings", legacy ? {} : { secure: true });
    const expected = legacy ? /\/bind\?ticket=([a-f0-9]{64})$/ : /\/bind\?ticket=([a-f0-9]{64})&mode=secure$/;
    const ticket = typeof binding?.qrText === "string" &&
      binding.qrText.match(expected)?.[1];
    if (!ticket) throw new Error(legacy ? "旧版绑定码暂不可用，请使用安全绑定码" : "安全绑定暂不可用，请稍后重试");
    return { ...binding, ticket };
  },
  bindingRequests: ticket => request.post("/bindings/device/pending/list", ticket ? { ticket } : {}),
  confirmBindingRequest: requestId => request.post("/bindings/device/pending/" + encodeURIComponent(requestId) + "/confirm", {}),
  unlinkRokid: () => request.request("/bindings/rokid", { method: "DELETE" }),
  unlinkDevice: () => request.request("/bindings/device", { method: "DELETE" }),
  invites: () => request.get("/invites"),
  ownShareCard: options => request.get("/shares/me", options),
  shareCard: (code, options) => request.get("/shares/" + encodeURIComponent(code), Object.assign({ auth: "optional", recoverSession: false }, options)),
  likeShare: (code, options) => request.post("/shares/" + encodeURIComponent(code) + "/likes", {}, options),
  leaderboard(period = "all", metric = "score", { includeSelf = false, includeContacts = false, ...options } = {}) {
    let path = "/leaderboard?gameId=" + encodeURIComponent(config.GAME_ID) + "&limit=50&period=" +
      encodeURIComponent(period) + "&metric=" + encodeURIComponent(metric);
    if (includeSelf) path += "&includeSelf=true";
    if (includeSelf && includeContacts && (metric === "score" || metric === "invites") && options.auth !== "none") path += "&includeContacts=true";
    return request.get(path, { auth: "optional", ...options });
  },
  leaderboardPlayerPhone: (userId, metric, period) => request.post(
    "/leaderboard/players/" + encodeURIComponent(userId) + "/phone", { metric, period }, boardAccess
  ),
  cartridges: before => request.get(gamePath + "/cartridges" + (before ? "?before=" + encodeURIComponent(before) : ""), boardAccess),
  growth: () => request.get(gamePath + "/growth", boardAccess),
  setChallenge: payload => request.post(gamePath + "/growth/challenge", payload, boardAccess),
  chooseRoom: room => request.post(gamePath + "/growth/room", { room }, boardAccess),
  equipTitle: titleId => request.post(gamePath + "/growth/title", { titleId }, boardAccess),
  upgradeWorkshop: (previous, part) => request.post(gamePath + "/growth/upgrade", { previous, part }, boardAccess),
  personalBest: (period = "all") => request.get(gamePath + "/runs?period=" + encodeURIComponent(period) + "&limit=1", { auth: "optional", recoverSession: false }),
  announcements: cursor => request.get(gamePath + "/announcements" + boardQuery(cursor), { auth: "none" }),
  designFeedback: ({ anonymous = false, cursor, category } = {}) =>
    request.get(designFeedbackPath + boardQuery(cursor, category), boardReadAccess(anonymous)),
  searchDesignFeedback: (query, { anonymous = false, cursor, category } = {}) =>
    request.post(designFeedbackPath + "/search", { query, ...(cursor ? { cursor } : {}), ...(category ? { category } : {}) }, boardReadAccess(anonymous)),
  designFeedbackReplies: (id, { anonymous = false, cursor } = {}) =>
    request.get(designFeedbackPath + "/" + encodeURIComponent(id) + "/replies" + boardQuery(cursor), boardReadAccess(anonymous)),
  submitDesignFeedback: (content, submissionId, parentId, title, category) =>
    request.post(designFeedbackPath, { content, submissionId, ...(parentId ? { parentId } : { title, category }) }, boardAccess),
  deleteDesignFeedback: id =>
    request.request(designFeedbackPath + "/" + encodeURIComponent(id), Object.assign({ method: "DELETE" }, boardAccess)),
  reactToDesignFeedback: (id, reaction) =>
    request.post(designFeedbackPath + "/" + encodeURIComponent(id) + "/reaction", { reaction }, boardAccess),
  logout: () => request.post("/auth/logout", {}, { recoverSession: false }),
};
