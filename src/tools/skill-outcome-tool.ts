/**
 * `nr_observe_report_skill_outcome` — lets a skill's own instructions have the
 * model say how the run went. The outcome reaches that run's `AiSkillRunSummary`
 * with `outcome_source: reported`, beside the outcome Preflight inferred.
 */

import { z } from 'zod';

import type { ReportedOutcomeResult } from '../metrics/skill-run-ledger.js';
import type { ReportedSkillOutcome } from '../metrics/skill-run-outcome.js';
import { redactSensitive } from '../config.js';
import { errorResult, type ToolCallResult } from './tool-registry.js';

/** What the tool needs from the process that holds the skill run ledger. */
export interface SkillOutcomeReporter {
  /** The run the main agent has open in this process's own session. */
  openRunId(): string | null;
  record(runId: string, reported: ReportedSkillOutcome): ReportedOutcomeResult;
  /** Sends the notes when content recording allows it; returns whether they were kept. */
  recordNotes(runId: string, notes: string): boolean;
}

export const MAX_SKILL_OUTCOME_NOTES_CHARS = 1024;

export const REPORT_SKILL_OUTCOME_TOOL = {
  name: 'nr_observe_report_skill_outcome',
  description:
    'Report how the skill run you are in went, as the skill author defines success. ' +
    'Call it once, at the end of the run, while the skill is still active. ' +
    "It applies to the main agent's open skill run unless skill_run_id is given, and fails when no run is open " +
    "or the run's summary has already been sent. Preflight keeps its own inferred outcome beside the reported one.",
  inputSchema: {
    type: 'object' as const,
    properties: {
      outcome: {
        type: 'string',
        enum: ['succeeded', 'partial', 'failed'],
        description: 'How the run went',
      },
      reason: {
        type: 'string',
        description:
          'Optional short reason code in snake_case, such as tests_failed or missing_input. Not free text.',
      },
      notes: {
        type: 'string',
        description:
          'Optional free-text notes. Redacted, and only sent when content recording is enabled.',
      },
      skill_run_id: {
        type: 'string',
        description: "Run to report on (default: the main agent's open skill run)",
      },
    },
    required: ['outcome'],
  },
  annotations: { readOnlyHint: false },
};

const ReportSkillOutcomeSchema = z.object({
  outcome: z.enum(['succeeded', 'partial', 'failed']),
  reason: z
    .string()
    .regex(/^[a-z][a-z0-9_]{0,63}$/, 'must be a snake_case code of at most 64 characters')
    .optional(),
  notes: z.string().optional(),
  skill_run_id: z.string().min(1).max(128).optional(),
});

function json(body: Record<string, unknown>): ToolCallResult {
  return { content: [{ type: 'text', text: JSON.stringify(body, null, 2) }] };
}

export function handleReportSkillOutcome(
  reporter: SkillOutcomeReporter,
  args: unknown,
): ToolCallResult {
  const parsed = ReportSkillOutcomeSchema.safeParse(args);
  if (!parsed.success) {
    const message = parsed.error.issues.map((e) => `${e.path.join('.')}: ${e.message}`).join('; ');
    return errorResult(`Invalid skill outcome: ${message}`);
  }
  const { outcome, reason, notes, skill_run_id: explicitRunId } = parsed.data;
  if (reason !== undefined && redactSensitive(reason) !== reason) {
    return errorResult(
      'Invalid skill outcome: reason: looks like a secret, so nothing was recorded',
    );
  }

  const runId = explicitRunId ?? reporter.openRunId();
  if (runId === null) {
    return errorResult(
      'No skill run is open in this session, so nothing was recorded. Call this while the skill is active, or pass skill_run_id.',
    );
  }

  const result = reporter.record(runId, { outcome, ...(reason !== undefined && { reason }) });
  if (result === 'unknown-run') {
    return errorResult(
      `No skill run with id "${runId.slice(0, 128)}" is known, so nothing was recorded.`,
    );
  }
  if (result === 'already-sent') {
    return errorResult(
      `The summary for skill run "${runId}" was already sent, so nothing was recorded. Report before the run ends.`,
    );
  }

  const trimmed = notes?.trim().slice(0, MAX_SKILL_OUTCOME_NOTES_CHARS);
  const notesRecorded = trimmed ? reporter.recordNotes(runId, trimmed) : false;
  return json({
    recorded: true,
    skill_run_id: runId,
    outcome,
    reason: reason ?? null,
    notes_recorded: notesRecorded,
  });
}
