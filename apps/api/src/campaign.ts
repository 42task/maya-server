import { ApiError, hash } from './domain.ts';

export interface CampaignScoring {
  points: number; combo: number; maxCombo: number; perfects: number;
  cleared: number; bossCleared: number; attempted: number;
}
export interface CampaignState {
  version: 1; seed: number; loop: number; chapter: number; offset: number;
  lives: number; score: number; scoreRule: 'cleared-boss-v1'; scoring: CampaignScoring;
}
export interface CampaignUpdate { revision: number; mutationId: string; state: CampaignState }
export interface CampaignProgress {
  revision: number; state: CampaignState | null; mutationId: string | null; updatedAt: string | null;
}
export type CampaignSummary = Pick<CampaignState, 'loop' | 'chapter' | 'offset'> & { route?: 'fixed-19-v1' };
export function campaignSummary(state: Pick<CampaignState, 'loop' | 'chapter' | 'offset'> | null, mutationId: unknown): CampaignSummary | null {
  if (!state) return null;
  const fixed = typeof mutationId === 'string' && /^ca19f17e31a9e001[a-f0-9]{16}$/.test(mutationId)
    && state.loop === 1 && state.offset >= 0 && state.offset <= 19;
  return { loop: state.loop, chapter: state.chapter, offset: state.offset, ...(fixed ? { route: 'fixed-19-v1' as const } : {}) };
}
export const emptyCampaign = (): CampaignProgress => ({ revision: 0, state: null, mutationId: null, updatedAt: null });
export const campaignConflict = () => new ApiError(409, 'CAMPAIGN_CONFLICT', '战役存档已更新，请先读取最新进度');
const invalid = () => new ApiError(422, 'INVALID_CAMPAIGN', '战役存档格式或计分无效');

function exactObject(value: unknown, keys: string[]): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw invalid();
  const actual = Object.keys(value);
  if (actual.length !== keys.length || keys.some(key => !Object.hasOwn(value, key))) throw invalid();
  return value as Record<string, unknown>;
}
function integer(value: unknown, min = 0, max = Number.MAX_SAFE_INTEGER): number {
  if (!Number.isSafeInteger(value) || Number(value) < min || Number(value) > max) throw invalid();
  return value as number;
}

// V1 mirrors the glasses' round-order.js exactly: the fixed catalog order is
// intro, sports, strange, sciFi, retro, reality, nature, iq, mixed. Only intro
// has twelve ordinary games; the other chapters each have twenty-four.
function shuffledChapters(seed: number, loop: number) {
  const key = `chapters:${seed}:${loop}`;
  let state = 2166136261;
  for (let index = 0; index < key.length; index++) state = Math.imul(state ^ key.charCodeAt(index), 16777619) >>> 0;
  const order = Array.from({ length: 9 }, (_, index) => index);
  for (let index = order.length - 1; index > 0; index--) {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    const swap = Math.floor(state / 4294967296 * (index + 1));
    [order[index], order[swap]] = [order[swap], order[index]];
  }
  return order;
}
export function campaignChapterGameCount(seed: number, loop: number, chapter: number) {
  const order = shuffledChapters(seed, loop);
  if (loop > 1) {
    const previous = shuffledChapters(seed, loop - 1);
    if (order[0] === previous[previous.length - 1]) [order[0], order[1]] = [order[1], order[0]];
  }
  return order[chapter] === 0 ? 12 : 24;
}

export function campaignState(value: unknown): CampaignState {
  const state = exactObject(value, ['version', 'seed', 'loop', 'chapter', 'offset', 'lives', 'score', 'scoreRule', 'scoring']);
  if (state.version !== 1 || state.scoreRule !== 'cleared-boss-v1') throw invalid();
  const seed = integer(state.seed, 0, 0xffffffff), loop = integer(state.loop, 1), chapter = integer(state.chapter, 0, 8);
  const offset = integer(state.offset, 0, campaignChapterGameCount(seed, loop, chapter));
  const lives = integer(state.lives, 1, 4), score = integer(state.score);
  const raw = exactObject(state.scoring, ['points', 'combo', 'maxCombo', 'perfects', 'cleared', 'bossCleared', 'attempted']);
  const points = integer(raw.points), combo = integer(raw.combo), maxCombo = integer(raw.maxCombo), perfects = integer(raw.perfects);
  const cleared = integer(raw.cleared), bossCleared = integer(raw.bossCleared), attempted = integer(raw.attempted);
  if (score !== points || BigInt(points) !== BigInt(cleared) + 2n * BigInt(bossCleared)
    || bossCleared > cleared || BigInt(bossCleared) > BigInt(attempted) / 12n
    || combo > maxCombo || maxCombo > cleared || cleared > attempted || perfects > cleared - bossCleared
    || (cleared > 0 && maxCombo === 0) || (attempted === cleared && combo !== cleared)) throw invalid();
  // Rebuild in a fixed order so equivalent JSON objects share an idempotency hash.
  return { version: 1, seed, loop, chapter, offset, lives, score, scoreRule: 'cleared-boss-v1',
    scoring: { points, combo, maxCombo, perfects, cleared, bossCleared, attempted } };
}
export function campaignUpdate(value: unknown): CampaignUpdate {
  const body = exactObject(value, ['revision', 'mutationId', 'state']);
  const revision = integer(body.revision);
  if (typeof body.mutationId !== 'string' || !/^[a-f0-9]{32}$/.test(body.mutationId)) throw invalid();
  return { revision, mutationId: body.mutationId, state: campaignState(body.state) };
}
export const campaignMutationHash = (update: CampaignUpdate) => hash(JSON.stringify({ revision: update.revision, state: campaignState(update.state) }));
