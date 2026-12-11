import { ApiError } from './domain.ts';

export interface MinigameRecord {
  id: string;
  title: string;
  scoreUnit: string;
  unlocked: boolean;
  bestScore: number | null;
  unlockedAt: string | null;
}

export const minigameCatalog = [
  { id: 'endless-descent', title: '是码鸭就下100层', scoreUnit: '层' },
  { id: 'endless-flight', title: '码鸭穿星海', scoreUnit: '秒' },
] as const;

export function registeredMinigame(id: unknown) {
  const item = minigameCatalog.find(item => item.id === id);
  if (!item) throw new ApiError(404, 'MINIGAME_NOT_FOUND', '小游戏不存在');
  return item;
}

export function minigameScore(body: unknown): number {
  if (!body || typeof body !== 'object' || Array.isArray(body)
    || Object.keys(body).length !== 1 || !Object.hasOwn(body, 'score')) {
    throw new ApiError(422, 'INVALID_MINIGAME_SCORE', '请仅提交小游戏最高纪录');
  }
  const score = (body as Record<string, unknown>).score;
  if (!Number.isSafeInteger(score) || Number(score) < 0 || Number(score) > 1_000_000) {
    throw new ApiError(422, 'INVALID_MINIGAME_SCORE', '小游戏成绩须为0至1000000的整数');
  }
  return Number(score);
}

export function minigameRecord(id: string, bestScore: number | null, unlockedAt: string | null): MinigameRecord {
  return { ...registeredMinigame(id), unlocked: bestScore !== null, bestScore, unlockedAt };
}
