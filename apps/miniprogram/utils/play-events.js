// Optional, per-account and per-installation. No queue, login, retries or raw run data.
const session = require("./session");
const invites = require("./invites");
const request = require("./request");
const path = "/games/" + encodeURIComponent(require("./config").GAME_ID) + "/play-events";
const allowed = new Set(["home_view", "board_view", "board_more", "prize_rules", "calendar_open", "album_open", "first_build", "goal_set"]);
const sent = new Set();
const preference = owner => "maya.measure.v1." + owner;
function current(owner) {
  return !!owner && !invites.isPreview() && session.load()?.user.id === owner;
}
function enabled(owner) {
  try { return current(owner) && wx.getStorageSync(preference(owner)) === true; }
  catch (_) { return false; }
}
function choose(owner, value) {
  try {
    if (!current(owner)) return false;
    wx.setStorageSync(preference(owner), value === true);
    return true;
  } catch (_) { return false; }
}
async function record(owner, event) {
  if (!allowed.has(event) || !enabled(owner)) return;
  // Suppress repeated taps locally. Only the server clock determines reporting days.
  const key = JSON.stringify([owner, event, Math.floor((Date.now() + 28800000) / 86400000)]);
  if (sent.has(key)) return;
  if (sent.size >= 128) sent.clear();
  sent.add(key);
  try { await request.post(path, { event }, { auth: "optional", recoverSession: false }); }
  catch (_) { sent.delete(key); }
}
module.exports = { enabled, choose, record };
