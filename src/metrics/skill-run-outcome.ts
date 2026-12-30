import type { ClosedSkillRun } from './skill-run-ledger.js';

export type SkillRunOutcomeValue = 'succeeded' | 'partial' | 'failed' | 'unknown';

/**
 * `inferred` is Preflight's reading of the run's signals. `reported` is what the
 * run's own model said through `nr_observe_report_skill_outcome`, which skews optimistic.
 */
export type SkillRunOutcomeSource = 'inferred' | 'reported';

/** The reason codes a report may carry. Anything else is recorded as `other`. */
export const SKILL_OUTCOME_REASON_CODES = [
  'tests_failed',
  'build_failed',
  'lint_failed',
  'missing_input',
  'permission_denied',
  'tool_error',
  'external_service_error',
  'timeout',
  'user_cancelled',
  'user_rejected',
  'blocked_by_dependency',
  'not_applicable',
  'other',
] as const;

export type SkillOutcomeReasonCode = (typeof SKILL_OUTCOME_REASON_CODES)[number];

/** What a run's model reported about it. */
export interface ReportedSkillOutcome {
  readonly outcome: Exclude<SkillRunOutcomeValue, 'unknown'>;
  readonly reason?: SkillOutcomeReasonCode;
}

export interface SkillRunOutcome {
  /** The reported outcome when there is one, else the inferred one. */
  readonly outcome: SkillRunOutcomeValue;
  readonly outcomeSource: SkillRunOutcomeSource;
  /** Preflight's own reading, kept beside a reported outcome so the two can be compared. */
  readonly inferredOutcome: SkillRunOutcomeValue;
  readonly reason?: SkillOutcomeReasonCode;
}

/** Lets a reported outcome win while keeping the inferred one. */
export function withReportedOutcome(
  inferred: SkillRunOutcome,
  reported: ReportedSkillOutcome | undefined,
): SkillRunOutcome {
  if (!reported) return inferred;
  return {
    outcome: reported.outcome,
    outcomeSource: 'reported',
    inferredOutcome: inferred.inferredOutcome,
    ...(reported.reason !== undefined && { reason: reported.reason }),
  };
}

/** At or above this share of failed calls a run counts as failed. */
export const FAILED_ERROR_RATE = 0.5;
/** At or above this share of failed calls a run is at best partial. */
export const PARTIAL_ERROR_RATE = 0.2;

/**
 * Reads how a run went from what Preflight already measured about it. It is a
 * heuristic, not the author's verdict:
 *
 * - `unknown`: the run made no calls and the skill did not run again, so there is no evidence.
 * - `failed`: half or more of its calls failed.
 * - `partial`: a fifth or more of its calls failed, it raised a retry or thrash
 *   alert, it hit an anti-pattern, or the same skill ran again straight after it.
 * - `succeeded`: none of the above.
 *
 * `reran`: the next skill the same agent opened, in the same session, was this skill again.
 */
export function inferSkillRunOutcome(
  run: Pick<
    ClosedSkillRun,
    'toolCallCount' | 'errorCount' | 'retryAlertCount' | 'antiPatternCount'
  >,
  reran: boolean,
): SkillRunOutcome {
  const inferred = (outcome: SkillRunOutcomeValue): SkillRunOutcome => ({
    outcome,
    outcomeSource: 'inferred',
    inferredOutcome: outcome,
  });
  if (run.toolCallCount === 0) return inferred(reran ? 'partial' : 'unknown');
  const errorRate = run.errorCount / run.toolCallCount;
  if (errorRate >= FAILED_ERROR_RATE) return inferred('failed');
  const troubled =
    errorRate >= PARTIAL_ERROR_RATE || run.retryAlertCount > 0 || run.antiPatternCount > 0 || reran;
  return inferred(troubled ? 'partial' : 'succeeded');
}
