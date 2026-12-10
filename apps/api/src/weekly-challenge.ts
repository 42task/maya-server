import { ApiError, type Growth, type GrowthStats } from './domain.ts';

export type Choice = { kind: 'score' | 'combo' | 'boss'; goal: number; weekStartsAt: string };
export type Challenge = Choice & { value: number };
type Target = Pick<Choice, 'kind' | 'goal'>;
export type ChallengeAction = (Choice | { kind: null; weekStartsAt: string }) & { previous?: Target | null };

const invalid = () => new ApiError(422, 'INVALID_CHALLENGE', '请选择本周挑战和有效目标');

function target(kind: unknown, goal: unknown): Target {
  if ((kind !== 'score' && kind !== 'combo' && kind !== 'boss')
    || typeof goal !== 'number' || !Number.isInteger(goal) || goal < 1 || goal > 99999) throw invalid();
  return { kind, goal };
}

export function challengeInput(kind: unknown, goal: unknown, weekStartsAt: unknown, previous?: unknown): ChallengeAction {
  if (typeof weekStartsAt !== 'string' || !Number.isFinite(Date.parse(weekStartsAt))
    || new Date(weekStartsAt).toISOString() !== weekStartsAt) throw invalid();
  const action: ChallengeAction = kind === null ? { kind, weekStartsAt } : { ...target(kind, goal), weekStartsAt };
  if (previous === null) action.previous = null;
  else if (previous !== undefined) {
    if (typeof previous !== 'object' || Array.isArray(previous) || Object.keys(previous).length !== 2
      || !('kind' in previous) || !('goal' in previous)) throw invalid();
    action.previous = target(previous.kind, previous.goal);
  }
  return action;
}

export function challengeStatus(choice: Choice, week: Pick<GrowthStats, 'bestScore' | 'maxCombo' | 'bossCleared'>): Challenge {
  const value = choice.kind === 'score' ? week.bestScore : choice.kind === 'combo' ? week.maxCombo : week.bossCleared;
  return { kind: choice.kind, goal: choice.goal, weekStartsAt: choice.weekStartsAt, value };
}

export function resolveChallenge(growth: Growth, saved?: Choice, action?: ChallengeAction): Challenge | null {
  const current = saved?.weekStartsAt === growth.weekStartsAt ? saved : undefined;
  if (!action) return current ? challengeStatus(current, growth.week) : null;
  if (action.weekStartsAt !== growth.weekStartsAt)
    throw new ApiError(409, 'CHALLENGE_WEEK_CHANGED', '已进入新的一周，请刷新后再选择');
  // Called under the same account lock as settlement. Compare the selected
  // target only, so another run advancing its value never invalidates an edit.
  const matches = (expected: Target | null) => expected === null ? !current
    : current?.kind === expected.kind && current.goal === expected.goal;
  if (matches(action.kind === null ? null : action)) return current ? challengeStatus(current, growth.week) : null;
  if (action.previous !== undefined && !matches(action.previous))
    throw new ApiError(409, 'CHALLENGE_CHANGED', '本周目标已变更，请刷新后再选择');
  if (action.kind === null) return null;
  const status = challengeStatus(action, growth.week);
  if (action.goal <= status.value)
    throw new ApiError(409, 'CHALLENGE_GOAL_REACHED', '已达到这个目标，请刷新并选择更高目标');
  return status;
}
