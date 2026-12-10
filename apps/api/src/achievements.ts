import { ApiError, type GrowthStats } from './domain.ts';

const catalog = [
  ['debut', '开机新鸭', '联网结算', 'runs', 1],
  ['combo', '一气呵成', '单局最高连击', 'maxCombo', 10],
  ['boss', '首领克星', '累计通过 Boss', 'bossCleared', 5],
  ['precise', '精确到帧', '累计完美判定', 'perfects', 50],
  ['regular', '一周常客', '累计游玩天数', 'activeDays', 7],
  ['builder', '工位设计师', '安装或升级物件', 'builds', 3],
  ['sprint', '破百分鸭', '单局最高分', 'bestScore', 100],
  ['veteran', '千关老手', '累计过关', 'cleared', 1000],
  ['studio', '满配制作人', '安装或升级物件', 'builds', 9],
  ['month', '资深打卡鸭', '累计游玩天数', 'activeDays', 30],
  ['author', '开帖先锋', '公开发布主题', 'author', 1],
  ['neighbor', '热心邻鸭', '公开回复其他玩家的主题', 'neighbor', 1],
] as const;

export function titleFor(id: unknown): string | null {
  return catalog.find(item => item[0] === id)?.[1] ?? null;
}

// Only a recognized, explicitly equipped item has a public outfit code.
export function equippedOutfit(id: unknown) {
  const title = titleFor(id);
  return title && typeof id === 'string' ? { title, outfit: id } : {};
}

export function titleInput(value: unknown): string | null {
  if (value === null) return null;
  if (typeof value !== 'string' || !titleFor(value)) throw new ApiError(422, 'INVALID_TITLE', '称号不存在');
  return value;
}

export interface ForumProgress { author: number; neighbor: number }

export function album(all: GrowthStats, builds: string, unlocked: Map<string, string>, forum: ForumProgress) {
  const values = { ...all, builds: builds.length, ...forum };
  return catalog.map(([id, title, rule, key, goal]) => ({
    id, title, rule, goal, value: values[key],
    unlockedAt: unlocked.get(id) ?? null,
  }));
}

export function checkTitle(id: string | null, unlocked: Map<string, string>) {
  if (id !== null && !unlocked.has(id)) throw new ApiError(409, 'TITLE_LOCKED', '尚未解锁这个称号');
}
