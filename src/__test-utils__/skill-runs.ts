import type { ClosedSkillRun } from '../metrics/skill-run-ledger.js';
import {
  toOpenSkillRun,
  toPersistedSkillRun,
  type OpenSkillRun,
  type PersistedSkillRun,
} from '../storage/skill-runs.js';

export const SKILL_RUN_SESSION_ID = 'a143754c-f742-40b7-bf1a-7dc01ad1932f';

export function makeClosedRun(overrides: Partial<ClosedSkillRun> = {}): ClosedSkillRun {
  return {
    stamp: { name: 'review', source: 'tool', runId: 'run-1' },
    sessionId: SKILL_RUN_SESSION_ID,
    startedAt: 20_000,
    endedAt: 21_000,
    toolCallCount: 4,
    pricedCallCount: 4,
    errorCount: 1,
    retryAlertCount: 0,
    antiPatternCount: 0,
    costUsd: 0.2,
    inputTokens: 100,
    outputTokens: 20,
    cacheReadTokens: 5,
    cacheCreationTokens: 1,
    ...overrides,
  };
}

/** An inferred `succeeded` run of `review`, as a session file keeps it. */
export function makePersistedRun(overrides: Partial<PersistedSkillRun> = {}): PersistedSkillRun {
  return {
    ...toPersistedSkillRun(makeClosedRun(), {
      outcome: 'succeeded',
      outcomeSource: 'inferred',
      inferredOutcome: 'succeeded',
    }),
    ...overrides,
  };
}

/** A `review` run with no outcome yet, as a session file keeps it. */
export function makeOpenRun(overrides: Partial<OpenSkillRun> = {}): OpenSkillRun {
  return { ...toOpenSkillRun({ ...makeClosedRun(), stopped: false }), ...overrides };
}
