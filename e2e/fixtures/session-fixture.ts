// The one persisted session the seeded e2e server starts with. Specs assert against these
// values, so they are exported rather than repeated.

import type { FullSessionSummary } from '../../src/storage/session-store.js';
import type { SessionSummary } from '../../src/storage/types.js';

export const FIXTURE_SESSION_ID = 'e2e-fixture-session-0001';
export const FIXTURE_SESSION_NAME = 'e2e fixture session';
export const FIXTURE_MODEL = 'claude-sonnet-4-5';
export const FIXTURE_SKILL_NAME = 'e2e-fixture-skill';

const DAY_MS = 24 * 60 * 60 * 1000;

/**
 * A session summary in the on-disk shape `SessionStore` reads. Started two days ago, so it
 * falls inside History's default window (30 days) without ever counting as today — the Today
 * view's empty-state gate reads today's totals, and a run just after midnight would
 * otherwise flip between the two.
 */
export function buildFixtureSession(
  now: number,
): SessionSummary & Pick<FullSessionSummary, 'skillRuns' | 'attribution'> {
  const startTime = now - 2 * DAY_MS;
  const durationMs = 20 * 60 * 1000;
  return {
    sessionId: FIXTURE_SESSION_ID,
    sessionName: FIXTURE_SESSION_NAME,
    startTime,
    endTime: startTime + durationMs,
    durationMs,
    developer: 'e2e',
    model: FIXTURE_MODEL,
    // /api/sessions drops sessions with no tool calls, so this has to be non-zero.
    toolCallCount: 12,
    toolBreakdown: { Read: 6, Edit: 4, Bash: 2 },
    estimatedCostUsd: 0.42,
    tokensInput: 12_000,
    tokensOutput: 3_000,
    // The skill's share of spend, so History's usage panel lists it in its Skills table.
    attribution: {
      buckets: {
        skill: { [FIXTURE_SKILL_NAME]: { costUsd: 0.12, tokens: 5_000, count: 4, durationMs: 0 } },
      },
      highContextCostUsd: 0,
      apiDurationMs: null,
    },
    skillRuns: [
      {
        runId: 'e2e-fixture-run-0001',
        skillName: FIXTURE_SKILL_NAME,
        source: 'tool',
        hash: 'e2e0fixture0hash',
        startedAt: startTime + 60_000,
        endedAt: startTime + 5 * 60_000,
        toolCallCount: 4,
        errorCount: 0,
        retryAlertCount: 0,
        antiPatternCount: 0,
        costUsd: 0.12,
        inputTokens: 4_000,
        outputTokens: 1_000,
        outcome: 'succeeded',
        outcomeSource: 'reported',
        inferredOutcome: 'succeeded',
      },
    ],
  };
}
