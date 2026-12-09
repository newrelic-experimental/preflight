import type { ClosedSkillRun } from './skill-run-ledger.js';

export type SkillRunOutcomeValue = 'succeeded' | 'partial' | 'failed' | 'unknown';

/** `inferred` is Preflight's reading of the run's signals; a run's author never said so. */
export type SkillRunOutcomeSource = 'inferred';

export interface SkillRunOutcome {
  readonly outcome: SkillRunOutcomeValue;
  readonly outcomeSource: SkillRunOutcomeSource;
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
  const outcomeSource = 'inferred';
  if (run.toolCallCount === 0) {
    return { outcome: reran ? 'partial' : 'unknown', outcomeSource };
  }
  const errorRate = run.errorCount / run.toolCallCount;
  if (errorRate >= FAILED_ERROR_RATE) return { outcome: 'failed', outcomeSource };
  const troubled =
    errorRate >= PARTIAL_ERROR_RATE || run.retryAlertCount > 0 || run.antiPatternCount > 0 || reran;
  return { outcome: troubled ? 'partial' : 'succeeded', outcomeSource };
}
