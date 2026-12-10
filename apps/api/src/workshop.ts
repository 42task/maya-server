import { ApiError, type Growth } from './domain.ts';
import type { Challenge, ChallengeAction } from './weekly-challenge.ts';

export const rooms = [{ id: 'home', level: 1 }, { id: 'orbit', level: 18 }, { id: 'reef', level: 25 }] as const;
export type Room = typeof rooms[number]['id'];

export function roomInput(value: unknown): Room {
  const room = rooms.find(item => item.id === value);
  if (!room) throw new ApiError(422, 'INVALID_ROOM', '请选择工位主题');
  return room.id;
}

// Keep the preference through a temporary level drop after score invalidation.
export function visibleRoom(level: number, saved: Room, requested?: Room): Room {
  const selected = requested ?? saved;
  if (rooms.some(item => item.id === selected && level >= item.level)) return selected;
  if (requested) throw new ApiError(409, 'ROOM_LOCKED', '尚未解锁这个工位主题');
  return 'home';
}

export const glassesRequired = () => new ApiError(403, 'GLASSES_BINDING_REQUIRED', '请先绑定眼镜再查看工位和周卡带');

export type WorkshopAction = { room: Room } | { challenge: ChallengeAction } | { previous: string; part: string } | { titleId: string | null };
export type Progress = Growth & {
  room: Room;
  rooms: typeof rooms;
  challenge: Challenge | null;
  previousWeekBest: { monday: string; bestScore: number } | null;
  workshop: ReturnType<typeof workshop>;
  achievements: ReturnType<typeof import('./achievements.ts').album>;
  titleId: string | null;
  newlyUnlocked: string[];
};
const thresholds = [5, 18, 45, 85, 145, 230, 350, 520, 750];

export function workshop({ all }: Pick<Growth, 'all'>, builds: string) {
  const points = Math.min(Number.MAX_SAFE_INTEGER, all.cleared + 2 * all.bossCleared + 5 * all.activeDays);
  // Level 2 costs 5, then each level costs 5 more. Keep levelling after the desk is complete.
  const level = 1 + Math.floor((Math.sqrt(1 + 8 * points / 5) - 1) / 2);
  const levelAt = 5 * level * (level + 1) / 2;
  const earned = thresholds.filter(goal => points >= goal).length;
  // A void can lower points. Keep installed cosmetics and withhold new parts until caught up.
  return { builds, points, level, levelAt, earned, nextAt: thresholds[Math.max(earned, builds.length)] ?? null };
}

export function upgradeInput(previous: unknown, part: unknown) {
  if (typeof previous !== 'string' || !/^[LSP]{0,9}$/.test(previous) ||
      typeof part !== 'string' || !/^[LSP]$/.test(part))
    throw new ApiError(422, 'INVALID_UPGRADE', '请选择一个工位物件');
  return { previous, part };
}

export function install(state: ReturnType<typeof workshop>, previous: string, part: string) {
  const { builds, earned } = state;
  const next = previous + part;
  if (builds.startsWith(next)) return builds;
  if (previous !== builds) throw new ApiError(409, 'WORKSHOP_CHANGED', '工位已变化，请刷新');
  if ([...builds].filter(value => value === part).length >= 3)
    throw new ApiError(409, 'ITEM_COMPLETE', '这个物件已满级');
  if (earned <= builds.length) throw new ApiError(409, 'NO_PARTS', '还没有可用零件');
  return next;
}
