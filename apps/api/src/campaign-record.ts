import { ApiError } from './domain.ts';

// A historical maximum is deliberately separate from a resumable checkpoint.
// Finishing the stage-20 interlude advances to 21/20. The endless finale stays at 40/39.
export interface CampaignRecordUpdate { maxStageReached: number; maxCleared: number }
export interface CampaignRecord extends CampaignRecordUpdate { updatedAt: string }

export function campaignRecordUpdate(value: unknown): CampaignRecordUpdate {
  const bad = () => new ApiError(422, 'INVALID_CAMPAIGN_RECORD', '战役记录须为第1至40关及已通过0至39关');
  if (!value || typeof value !== 'object' || Array.isArray(value)
    || Object.keys(value).length !== 2 || !Object.hasOwn(value, 'maxStageReached') || !Object.hasOwn(value, 'maxCleared')) throw bad();
  const { maxStageReached, maxCleared } = value as Record<string, unknown>;
  if (!Number.isSafeInteger(maxStageReached) || !Number.isSafeInteger(maxCleared)
    || Number(maxStageReached) < 1 || Number(maxStageReached) > 40
    || Number(maxCleared) < 0 || Number(maxCleared) > 39
    || Number(maxStageReached) !== Number(maxCleared) + 1) throw bad();
  return { maxStageReached: Number(maxStageReached), maxCleared: Number(maxCleared) };
}
