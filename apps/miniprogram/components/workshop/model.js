const { outfitSrc } = require("../../utils/outfits");
const furniture = [
  ["L", "lamp", "台灯", ["点灯", "夜读", "皇冠鸭灯"]],
  ["S", "screen", "显示器", ["开机", "进阶", "旗舰"]],
  ["P", "plant", "盆栽", ["萌芽", "开花", "墨镜花盆"]],
];
const count = n => Number.isSafeInteger(n) && n >= 0;

function weeklyMedals(week) {
  return [
    ["常来坐坐", week.activeDays, [2, 3, 5], "天", "不同日期完成冲分"],
    ["一气呵成", week.maxCombo, [5, 10, 20], "连击", "单局最高连击"],
    ["拿下首领", week.bossCleared, [1, 3, 6], "次", "累计通过 Boss"],
  ].map(([name, value, goals, unit, rule]) => {
    const tier = goals.filter(goal => value >= goal).length;
    const goal = goals[Math.min(tier, 2)];
    return { name, value, goal, unit, rule, tier, badge: ["待点亮", "铜章", "银章", "金章"][tier] };
  });
}

function stampsFor(checkIn, attendance) {
  const { today, days } = checkIn || {};
  if (!count(today) || today > 6 || !Array.isArray(days) || days.length !== 7 ||
      !days.every(day => typeof day === "boolean") || days.filter(Boolean).length !== attendance.value ||
      days.slice(today + 1).some(Boolean)) return null;
  const left = attendance.goal - attendance.value;
  const possible = 7 - today - Number(days[today]);
  const next = ["铜章", "银章", "金章"][attendance.tier];
  const hint = !next ? "本周金章到手" : left > possible
    ? (possible ? "本周还能打卡 " + possible + " 天，每天首局照常加分" : "本周打卡完成，周一开新卡")
    : "再打卡 " + left + " 天得" + next;
  return {
    done: days[today], total: attendance.value, hint,
    days: days.map((done, i) => ({
      label: "一二三四五六日"[i], done, today: i === today,
      status: done ? "已打卡" : i === today ? "待打卡" : i < today ? "未打卡" : "未到",
    })),
  };
}

function roomAt(now = new Date()) {
  const hour = now.getHours();
  return hour >= 5 && hour < 9 ? "dawn" : hour >= 9 && hour < 18 ? "day" : "night";
}

function cartridge(row) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(row.monday) ||
      ![row.activeDays, row.maxCombo, row.bossCleared, row.bestScore, row.runs].every(count))
    throw new Error("卡带数据无效");
  const medals = weeklyMedals(row);
  const tier = Math.max(...medals.map(m => m.tier));
  const sunday = new Date(Date.parse(row.monday) + 6 * 86400000).toISOString().slice(5, 10);
  return { ...row, dates: row.monday.replace(/-/g, ".") + " — " + sunday.replace("-", "."),
    image: "/assets/workshop/tape-" + tier + ".png",
    badges: medals.map(m => m.name + " " + (m.tier ? m.badge : "—")).join("  /  ") };
}

// Compare against a finished Beijing week. Current-week and malformed tapes
// stay readable but never become a suggested write.
function tapeGoal(result, tape) {
  const start = result?.weekStartsAt;
  const week = result?.week;
  if (!tape || typeof start !== "string" || !start.endsWith("T16:00:00.000Z") ||
      !Number.isFinite(Date.parse(start)) || new Date(start).toISOString() !== start ||
      new Date(start).getUTCDay() !== 0 || !Object.hasOwnProperty.call(result, "challenge") ||
      !count(week?.bestScore) || !count(week.runs) || !count(tape.bestScore) ||
      !/^\d{4}-\d{2}-\d{2}$/.test(tape.monday) || new Date(tape.monday).getUTCDay() !== 1 ||
      new Date(tape.monday).toISOString().slice(0, 10) !== tape.monday ||
      Date.parse(tape.monday) >= Date.parse(start)) return null;
  const score = tape.bestScore;
  const best = week.bestScore;
  if (week.runs && best > score)
    return { line: "★ 本周已超越这盘 " + (best - score) + " 分", beaten: true };
  if (score >= 99999) return { line: "这盘已达到眼镜目标上限" };
  const goal = score + 1;
  if (result.challenge?.kind === "score" && result.challenge.goal === goal)
    return { line: "▶ 本周眼镜目标已设为单局 " + goal + " 分" };
  const line = !week.runs ? "本周还没开局" : best === score ? "本周已追平，再多拿 1 分" :
    "本周最高 " + best + " 分，差 " + (score - best) + " 分追平";
  return { line, goal };
}

const roomNames = { home: "街角小屋", orbit: "星港观测站", reef: "深海研究所" };

function roomsFor(result, level) {
  const rooms = (result.rooms || []).filter(r => Object.hasOwnProperty.call(roomNames, r.id) && count(r.level))
    .map(r => ({ ...r, name: roomNames[r.id], image: r.id === "home" ? roomAt() : r.id,
      locked: level < r.level, active: r.id === result.room && level >= r.level }));
  const active = rooms.find(r => r.active);
  const next = rooms.find(r => r.locked);
  return { rooms, room: active?.image || roomAt(), roomName: active?.name || roomNames.home,
    nextRoom: next ? "Lv." + next.level + " " + next.name : "" };
}

// The nearest *played* week may be months ago. Only call it last week
// when its Beijing Monday is exactly seven days before the current one.
function returnTarget(result) {
  const tape = result.previousWeekBest;
  if (!tape || result.challenge !== null || !count(result.all?.runs) || result.all.runs < 3 ||
      result.week.runs !== 0 || result.week.activeDays !== 0 || result.week.bestScore !== 0) return null;
  const goal = tapeGoal(result, tape)?.goal;
  if (!goal) return null;
  const monday = Date.parse(result.weekStartsAt) + 8 * 3600000;
  const label = monday - Date.parse(tape.monday) === 7 * 86400000 ? "上周" : "上张卡带";
  return { label, monday: tape.monday, best: tape.bestScore, goal };
}

function challengesFor(result) {
  // Older APIs have no challenge field. Keep the existing medals usable there.
  if (!Object.prototype.hasOwnProperty.call(result, "challenge") || !result.weekStartsAt)
    return { choices: [], challenge: null };
  const { week, challenge } = result;
  const comeback = returnTarget(result);
  const choices = [
    { kind: "score", name: "单局分数", value: week.bestScore, unit: "分", steps: [5, 14, 28, 50, 100] },
    { kind: "combo", name: "单局连击", value: week.maxCombo, unit: "连击", steps: [5, 10, 20] },
    { kind: "boss", name: "累计 Boss", value: week.bossCleared, unit: "次", steps: [1, 3, 6] },
  ].map(({ steps, ...item }) => {
    const milestone = steps.find(n => n > item.value);
    const suggested = item.kind === "score" && comeback ? comeback.goal :
      item.kind === "score" && item.value > 0 ? item.value + 1 : milestone || item.value + 1;
    return { ...item, suggested, capped: item.value >= 99999 };
  });
  const selected = choices.find(c => c.kind === challenge?.kind);
  if (!selected || challenge.weekStartsAt !== result.weekStartsAt) return { choices, challenge: null, comeback };
  const done = challenge.value >= challenge.goal;
  const remaining = Math.max(0, challenge.goal - challenge.value);
  const hint = done ? "达成！可以换个目标" : challenge.kind === "boss" ? "再通过 " + remaining + " 次 Boss" :
    "下一局试试 " + challenge.goal + " " + selected.unit;
  return { choices, challenge: { ...challenge, name: selected.name, done, hint } };
}

function draftFor(desk, kind, input) {
  const choice = desk.choices.find(c => c.kind === (kind || desk.recommended)) || desk.choices.find(c => !c.capped) || desk.choices[0];
  if (!choice) return null;
  const text = input === undefined ? (choice.capped ? "" : String(choice.suggested)) : String(input);
  const valid = /^[1-9]\d{0,4}$/.test(text) && Number(text) > choice.value;
  return { ...choice, text, valid };
}

// Achievement counters are lifetime totals. Only the Boss counter needs
// translating to the current week's cumulative target. Scores and combos
// are single-run thresholds and cannot be earned by adding separate games.
function outfitStep(item, desk) {
  if (item.date || !count(item.value) || !count(item.goal) || !item.remaining) return null;
  const left = item.remaining;
  const kind = ({ sprint: "score", combo: "combo", boss: "boss" })[item.id];
  if (typeof kind === "string") {
    const hint = kind === "boss" ? "再通过 " + left + " 次 Boss，跨周也算" :
      kind === "combo" ? "一局内连到 " + item.goal + "，中断后重新算" :
        "一局拿到 " + item.goal + " 分，刷新个人纪录";
    const choice = desk.choices.find(c => c.kind === kind);
    if (!choice || !count(choice.value) || choice.value > item.value) return { hint };
    const goal = kind === "boss" ? choice.value + left : item.goal;
    if (goal > 99999 || goal <= choice.value) return { hint };
    const target = kind === "boss" ? "本周累计通过 " + goal + " 次 Boss" :
      kind === "combo" ? "单局 " + goal + " 连击" : "单局 " + goal + " 分";
    if (desk.challenge?.kind === kind && desk.challenge.goal === goal)
      return { hint: "已设为眼镜目标 · " + target };
    return { hint, action: "goal", label: "设为眼镜目标", kind, goal, target };
  }
  if (["regular", "month"].includes(item.id)) {
    const hint = "再玩 " + left + " 天，隔天也算" + (desk.stamps?.done ? "。今天已记上" : "");
    return !desk.firstPlay && desk.stamps ? { hint, action: "calendar", label: "看打卡日历" } : { hint };
  }
  if (["builder", "studio"].includes(item.id)) {
    if (desk.firstPlay) return { hint: "先在眼镜上联网冲分，拿到第一个零件" };
    const hint = desk.spare ? "还要装 " + left + " 次，升级也算。手头有 " + desk.spare + " 个零件" : desk.partHint;
    return desk.items.some(i => i.level < 3) ? { hint, action: "build", label: desk.spare ? "去布置工位" : "查看工位进度" } : { hint };
  }
  if (item.id === "precise") return { hint: "再拿 " + left + " 次完美判定，可以分多局完成" };
  if (item.id === "veteran") return { hint: "再过 " + left + " 关，可以分多局完成" };
  if (item.id === "debut") return { hint: "戴上眼镜联网玩一局冲分，结算后回来刷新" };
  return null;
}

// Reveal one next milestone. These are presentation thresholds only.
// Earned outfits, forum links and goals set on the board remain usable.
function visibleLevel(level, runs, firstPlay, firstInstall) {
  // Even a very high first score should leave room to learn one thing at a time.
  const ceiling = firstPlay ? 1 : firstInstall ? 2 : runs === 1 ? 3 : runs === 2 ? 5 : Infinity;
  return Math.min(level, ceiling);
}

function progression(level, runs, firstPlay, firstInstall, rooms, challenges) {
  const stage = visibleLevel(level, runs, firstPlay, firstInstall);
  const album = stage >= 3;
  const weekly = stage >= 5 || !!challenges.challenge;
  const shelf = stage >= 8;
  const scenes = shelf && rooms.rooms.filter(r => !r.locked).length > 1;
  const upcoming = (at, name) => (level < at ? "Lv." + at : "再玩一局") + " " + name;
  const next = firstPlay || firstInstall ? "" :
    !album ? upcoming(3, "成就图鉴") :
    !weekly ? upcoming(5, challenges.choices.length ? "本周挑战" : "本周勋章") :
    !shelf ? upcoming(8, "我的卡带") : !scenes ? rooms.nextRoom : "";
  return { album, weekly, shelf, scenes, next, portraits: shelf ? 12 : stage >= 5 ? 8 : 4 };
}

function display(result, selected, trackedId) {
  const { workshop, week } = result;
  const { builds, points, earned, nextAt } = workshop;
  if (typeof builds !== "string" || !/^[LSP]{0,9}$/.test(builds) ||
      ![points, earned, week.activeDays, week.bossCleared, week.maxCombo].every(count) ||
      earned > 9 || !(nextAt === null || (count(nextAt) && nextAt > points)))
    throw new Error("工位数据无效");
  const items = furniture.map(([id, file, name, titles]) => {
    const level = builds.split(id).length - 1;
    if (level > 3) throw new Error("物件等级无效");
    const image = n => "/assets/workshop/" + file + "-" + n + ".png";
    return { id, name, level, image: image(level || 1), preview: image(Math.min(level + 1, 3)),
      title: titles[Math.min(level, 2)] };
  });
  const focus = items.find(item => item.id === selected) ||
    items.find(item => item.id === "S" && item.level < 3) || items.find(item => item.level < 3) || items[1];
  const medals = weeklyMedals(week);
  // Prefer a close, achievable medal. Once today's run is done, another day cannot be earned this session.
  const pending = medals.filter(m => m.tier < 3);
  const target = pending.filter(m => m.unit !== "天").sort((a, b) => b.value / b.goal - a.value / a.goal)[0] || pending[0];
  const achievements = result.achievements.map(a => ({
    ...a, equipped: a.id === result.titleId, image: outfitSrc(a.id),
    tracked: !a.unlockedAt && a.id === trackedId,
    remaining: Math.max(0, a.goal - a.value),
    percent: a.unlockedAt ? 100 : Math.min(100, Math.floor(100 * a.value / a.goal)),
    date: a.unlockedAt ? new Date(Date.parse(a.unlockedAt) + 28800000).toISOString().slice(0, 10) : "",
  }));
  const unlocked = achievements.filter(a => a.date);
  const worn = unlocked.find(a => a.equipped);
  const tracked = achievements.find(a => a.tracked);
  const closest = achievements.filter(a => !a.date).sort((a, b) => b.percent - a.percent)[0];
  const next = tracked || closest;
  const fresh = unlocked.filter(a => result.newlyUnlocked.includes(a.id));
  const { level, levelAt } = workshop;
  if (!count(level) || !level || !count(levelAt) || levelAt <= points) throw new Error("等级无效");
  const spare = Math.max(0, earned - builds.length);
  const recommended = !week.activeDays ? "score" : target?.unit === "连击" ? "combo" : target?.unit === "次" ? "boss" : "score";
  // A quiet introduction is optional. Returning players keep their desk after invalidated runs.
  const runs = result.all?.runs;
  const firstPlay = runs === 0 && !builds && !earned && !result.challenge;
  const firstInstall = runs === 1 && !builds && earned > 0;
  const stamps = stampsFor(result.checkIn, medals[0]);
  const distance = nextAt - points;
  let partHint = nextAt ? "再攒 " + distance + " 点得零件" : "零件已集齐";
  if (!spare && nextAt && stamps && !stamps.done) {
    partHint = distance <= 5 ? "今天首局就能得零件" :
      "算上今天打卡，再冲 " + (distance - 5) + " 分得零件";
  }
  const challenges = challengesFor(result);
  const rooms = roomsFor(result, level);
  const reveal = progression(level, runs, firstPlay, firstInstall, rooms, challenges);
  const context = { ...challenges, choices: reveal.weekly ? challenges.choices : [], firstPlay, stamps, spare, partHint, items };
  for (const item of achievements) item.step = outfitStep(item, context);
  // Show earned and personally selected outfits even when they are outside
  // this level's initial rows. The full catalogue is always available on tap.
  const featured = tracked || fresh[0] || worn || next || achievements[0] || null;
  const priority = ["debut", "builder", "combo", "regular", "boss", "precise", "author", "neighbor"];
  const visible = new Set(achievements.filter(a => a.date || a.tracked || a === next).map(a => a.id));
  for (const id of [...priority, ...achievements.map(a => a.id)]) {
    if (visible.size >= reveal.portraits) break;
    if (achievements.some(a => a.id === id)) visible.add(id);
  }
  for (const item of achievements) item.inPreview = visible.has(item.id);
  return { firstPlay, reveal, hasMoreOutfits: visible.size < achievements.length, earned, stamps, partHint, recommended, ...rooms, ...challenges, builds, points, nextAt, spare, items, focus, medals, level, levelLeft: levelAt - points,
    achievements, unlocked: unlocked.length, title: worn?.title || "", outfitId: worn?.id || "",
    tracking: !!tracked, featured,
    nextOutfit: next ? (tracked ? "想要" : "下一套") + "「" + next.title + "」 " +
      next.rule + " " + next.value + "/" + next.goal : "全套装扮已集齐",
    fresh: fresh.length ? "解锁「" + fresh[0].title + "」" + (fresh.length > 1 ? "等 " + fresh.length + " 项成就" : "") : "",
    stars: medals.reduce((sum, medal) => sum + medal.tier, 0),
    percent: Math.floor(100 * (1 - (levelAt - points) / (5 * level))),
    hint: !week.activeDays ? "戴上眼镜，完成本周第一局联网冲分" :
      target ? target.rule + " · 目标 " + target.goal + " " + target.unit : "本周金章集齐，去周榜挑战个人纪录" };
}
// Two lifetime totals, never a run log. A sync can cover several games or
// corrections, so report the net change, not an invented last-run score.
function totals(value) {
  if (!count(value?.points) || !count(value.level) || !value.level) return null;
  const t = { points: value.points, level: value.level };
  for (const key of ["runs", "days", "earned", "used"]) {
    if (count(value[key])) t[key] = value[key];
  }
  return t;
}

function receipt(result, cached) {
  const w = result.workshop;
  const now = totals({ ...w, used: w.builds.length, runs: result.all?.runs, days: result.all?.activeDays });
  const last = totals(cached);
  const same = last && ["points", "level", "runs", "days", "earned"].every(k => now[k] === last[k]);
  const empty = { saved: now, recap: "", breakdown: "", fresh: false };
  let before = same ? totals(cached.before) : last;
  // A single recorded first game can explain itself on first install. Never
  // assume an existing collection or a restored desk was earned this session.
  if (!last && now.runs === 1 && now.days === 1 && !now.used)
    before = { points: 0, level: 1, runs: 0, days: 0, earned: 0, used: 0 };
  if (!before) return empty;
  const gain = now.points - before.points;
  const runs = now.runs - before.runs;
  const days = now.days - before.days;
  const score = gain - 5 * days;
  if (gain < 0 || runs < 0 || days < 0 || score < 0 || days > runs ||
      (!gain && !(runs > 0)) || (runs === 0 && gain > 0)) return empty;
  const first = before.runs === 0 && before.used === 0 && now.runs === 1 && days === 1;
  // Older snapshots did not record installations. Freeze the conservative
  // baseline on the first read so spending a part cannot rewrite the receipt.
  if (!count(before.used)) before.used = now.used;
  const parts = count(before.earned) ? Math.max(0, now.earned - Math.max(before.earned, before.used)) : 0;
  const rewards = [
    now.level > before.level ? "升至 Lv." + now.level : "",
    parts ? "零件 +" + parts : "",
  ].filter(Boolean);
  let recap = "比上次多了 " + gain + " 成长值";
  let breakdown = "";
  if (runs > 0 && count(days)) {
    recap = (first ? "首局" : "新增 " + runs + " 局") + (gain ? " · 成长 +" + gain : " · 已记录");
    breakdown = days ? "冲分 " + score + " 点 ＋ 打卡 " + (5 * days) + " 点" +
      (days > 1 ? "（" + days + " 天）" : "") : gain ? "" : "下一局过一关，就能继续攒点。";
  }
  // Mention at most one newly visible destination in the existing receipt.
  // An installation may reveal the album without changing any score totals.
  if (count(before.runs) && count(now.runs)) {
    const stage = t => visibleLevel(t.level, t.runs, t.runs === 0 && !t.used, t.runs === 1 && !t.used && t.earned > 0);
    const from = stage(before), to = stage(now);
    const milestones = [[3, "成就图鉴"], [5, result.weekStartsAt ? "本周挑战" : "本周勋章"], [8, "我的卡带"]];
    for (const r of result.rooms || []) {
      if (r.id !== "home" && Object.hasOwnProperty.call(roomNames, r.id)) milestones.push([r.level, roomNames[r.id]]);
    }
    const opened = milestones.filter(([level]) => from < level && level <= to).pop();
    if (opened) breakdown += (breakdown ? "\n" : "") + "工位新增「" + opened[1] + "」";
  }
  if (rewards.length) recap += " · " + rewards.join(" · ");
  return { saved: { ...now, before }, recap, breakdown, fresh: !same };
}

module.exports = { display, cartridge, roomAt, draftFor, receipt, tapeGoal };
