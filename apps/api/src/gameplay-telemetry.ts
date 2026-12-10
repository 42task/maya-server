import { createHash } from 'node:crypto';
import type { ResultSetHeader } from 'mysql2/promise';
import { ApiError, GAME_ID } from './domain.ts';
import type { MysqlStore } from './store.ts';

type TelemetryEvent =
  | [kind: 0]
  | [kind: 1, attempt: number, game: string, stage: number, tier: number, retry: number, seed: number]
  | [kind: 2, attempt: number, outcome: number, activeDs: number, clicks: number, firstDs: number, metric: number]
  | [kind: 3, attempt: number]
  | [kind: 4, attempt: number]
  | [kind: 5, reason: number];

type TelemetryBatch = {
  v: 1;
  id: string;
  play: string;
  mode: 0 | 1 | 2;
  build: string;
  events: TelemetryEvent[];
};

const maxCounter = 2_147_483_647;
const maxDurationDs = 864_000;
const batchKeys = ['v', 'id', 'play', 'mode', 'build', 'events'];
const identifier = /^[a-f0-9]{32}$/;
const gameKey = /^[a-z0-9][a-z0-9-]{0,63}$/;
const buildKey = /^[a-z0-9][a-z0-9._-]{0,47}$/;

function integerIn(value: unknown, min: number, max: number): value is number {
  return typeof value === 'number' && Number.isInteger(value) && value >= min && value <= max;
}

function isTelemetryEvent(value: unknown): value is TelemetryEvent {
  if (!Array.isArray(value)) return false;
  switch (value[0]) {
    case 0:
      return value.length === 1;
    case 1: {
      const [, attempt, game, stage, tier, retry, seed] = value;
      return value.length === 7 && integerIn(attempt, 1, maxCounter) && typeof game === 'string' && gameKey.test(game) &&
        integerIn(stage, 1, maxCounter) && integerIn(tier, 0, 3) && integerIn(retry, 1, 65_535) && integerIn(seed, 0, 4_294_967_295);
    }
    case 2: {
      const [, attempt, outcome, activeDs, clicks, firstDs, metric] = value;
      return value.length === 7 && integerIn(attempt, 1, maxCounter) && integerIn(outcome, 0, 4) &&
        integerIn(activeDs, 0, maxDurationDs) && integerIn(clicks, 0, 65_535) && integerIn(firstDs, -1, maxDurationDs) &&
        integerIn(metric, 0, maxCounter);
    }
    case 3:
      return value.length === 2 && integerIn(value[1], 0, maxCounter);
    case 4:
      return value.length === 2 && integerIn(value[1], 1, maxCounter);
    case 5:
      return value.length === 2 && integerIn(value[1], 0, 1);
    default:
      return false;
  }
}

export function telemetryBatch(value: unknown): TelemetryBatch {
  const invalid = () => new ApiError(422, 'INVALID_TELEMETRY_BATCH', '玩法统计批次格式无效');
  if (!value || typeof value !== 'object' || Array.isArray(value) ||
    Object.keys(value).length !== batchKeys.length || !batchKeys.every(key => Object.hasOwn(value, key))) throw invalid();
  const { v, id, play, mode, build, events } = value as Record<string, unknown>;
  if (v !== 1 || typeof id !== 'string' || !identifier.test(id) || typeof play !== 'string' || !identifier.test(play) ||
    (mode !== 0 && mode !== 1 && mode !== 2) || typeof build !== 'string' || !buildKey.test(build) ||
    !Array.isArray(events) || events.length < 1 || events.length > 40 || !events.every(isTelemetryEvent)) throw invalid();
  return { v, id, play, mode, build, events };
}

export class GameplayTelemetryStore {
  private readonly store: MysqlStore;

  constructor(store: MysqlStore) { this.store = store; }

  async save(appId: string, { v, id, play, mode, build, events }: TelemetryBatch) {
    const payload = JSON.stringify({ play, mode, build, events });
    const digest = createHash('sha256').update(payload).digest();
    try {
      await this.store.pool.execute(`INSERT INTO game_telemetry_batch
        (appid,game_id,batch_id,schema_version,payload,payload_digest,received_at)
        VALUES (?,?,?,?,?,?,UTC_TIMESTAMP(3))`, [appId, GAME_ID, id, v, payload, digest]);
    } catch (error) {
      if (!error || typeof error !== 'object' || !('code' in error) || error.code !== 'ER_DUP_ENTRY') throw error;
      const [row] = await this.store.rows(`SELECT schema_version=? AND payload_digest=? AS same_payload FROM game_telemetry_batch
        WHERE appid=? AND game_id=? AND batch_id=?`, [v, digest, appId, GAME_ID, id]);
      if (Number(row?.same_payload) !== 1) throw new ApiError(409, 'TELEMETRY_BATCH_CONFLICT', '玩法统计批次编号已使用');
    }
  }

  async pruneExpired(appId: string) {
    const [result] = await this.store.pool.execute<ResultSetHeader>(`DELETE FROM game_telemetry_batch
      WHERE appid=? AND game_id=? AND received_at<UTC_TIMESTAMP(3) - INTERVAL 30 DAY
      ORDER BY received_at LIMIT 10000`, [appId, GAME_ID]);
    return result.affectedRows;
  }
}
