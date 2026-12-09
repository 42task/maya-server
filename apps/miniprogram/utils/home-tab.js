const HOME_PATH = "/pages/index/index";
const BOARD_PATH = "/pages/leaderboard/index";
const HANDOFF_LIFETIME_MS = 10000;
const pending = new Map();
const isBoardMetric = metric => metric === "score" || metric === "invites";

function stage(path, value) {
  const selection = { value, expiresAt: Date.now() + HANDOFF_LIFETIME_MS };
  pending.set(path, selection);
  return () => {
    if (pending.get(path) !== selection) return false;
    pending.delete(path);
    return true;
  };
}

function take(path) {
  const selection = pending.get(path);
  pending.delete(path);
  return selection && Date.now() < selection.expiresAt ? selection.value : null;
}

function stageAction(action) {
  return action === "join" ? stage(HOME_PATH, action) : () => false;
}

function stageBoard(metric, period) {
  if (!isBoardMetric(metric)) return () => false;
  return stage(BOARD_PATH, period === "week" || period === "all" ? { metric, period } : { metric });
}

module.exports = {
  HOME_PATH, BOARD_PATH, isBoardMetric, stageAction, stageBoard,
  takeAction: () => take(HOME_PATH),
  takeBoard: () => take(BOARD_PATH),
};
