/**
 * `nr_observe_report_skill_outcome` — lets a skill's own instructions have the
 * model say how the run went. The outcome reaches that run's `AiSkillRunSummary`
 * with `outcome_source: reported`, beside the outcome Preflight inferred.
 */

import { z } from 'zod';

import type { ReportedOutcomeResult } from '../metrics/skill-run-ledger.js';
import type { ReportedSkillOutcome } from '../metrics/skill-run-outcome.js';
import { redactSensitive, type McpServerConfig } from '../config.js';
import type { NrIngestManager } from '../transport/nr-ingest.js';
import { errorResult, type ToolCallResult } from './tool-registry.js';

/** What the tool needs from the process that holds the skill run ledger. */
export interface SkillOutcomeReporter {
  /** The run the main agent has open in this process's own session. */
  openRun(): { readonly runId: string; readonly skillName: string } | null;
  record(runId: string, reported: ReportedSkillOutcome): ReportedOutcomeResult;
  /** Sends the notes when content recording allows it; returns whether they were kept. */
  recordNotes(runId: string, notes: string): boolean;
}

/**
 * The live process's `recordNotes`. Notes are free text, so they are sent only
 * when `recordContent` is on, which config loading forces off under highSecurity.
 */
export function createSkillNotesRecorder(
  getConfig: () => Pick<McpServerConfig, 'recordContent'> | undefined,
  getSink: () => Pick<NrIngestManager, 'ingestSkillRunNote'> | undefined,
): SkillOutcomeReporter['recordNotes'] {
  return (runId, notes) => {
    if (!getConfig()?.recordContent) return false;
    const sink = getSink();
    if (!sink) return false;
    sink.ingestSkillRunNote({ skillRunId: runId, notes, timestamp: Date.now() });
    return true;
  };
}

export const MAX_SKILL_OUTCOME_NOTES_CHARS = 1024;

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

/** How much of an unlisted reason the reply echoes back, after redaction. */
const MAX_ECHOED_REASON_CHARS = 64;

export const REPORT_SKILL_OUTCOME_TOOL = {
  name: 'nr_observe_report_skill_outcome',
  description:
    'Report how the skill run you are in went, as the skill author defines success. ' +
    'Call it once, at the end of the run, while the skill is still active. ' +
    "Pass skill, the name of the skill you are running. The report applies to the main agent's open skill run and fails " +
    "when that run is another skill, when no run is open, or when the run's summary has already been sent. " +
    'Preflight keeps its own inferred outcome beside the reported one.',
  inputSchema: {
    type: 'object' as const,
    properties: {
      skill: {
        type: 'string',
        description: 'Name of the skill you are running, as the open run has it',
      },
      outcome: {
        type: 'string',
        enum: ['succeeded', 'partial', 'failed'],
        description: 'How the run went',
      },
      reason: {
        type: 'string',
        enum: SKILL_OUTCOME_REASON_CODES,
        description:
          'Optional reason code, usually for a partial or failed run. Any other value is recorded as other.',
      },
      notes: {
        type: 'string',
        description:
          'Optional free-text notes. Redacted, and only sent when content recording is enabled.',
      },
      skill_run_id: {
        type: 'string',
        description:
          "Run to report on instead of the main agent's open run; skill is then not checked against it",
      },
    },
    required: ['skill', 'outcome'],
  },
  annotations: { readOnlyHint: false },
};

const ReportSkillOutcomeSchema = z.object({
  skill: z.string().min(1).max(256),
  outcome: z.enum(['succeeded', 'partial', 'failed']),
  // A plain string, so an unlisted code maps to `other` instead of losing the whole report.
  reason: z.string().optional(),
  notes: z.string().optional(),
  skill_run_id: z.string().min(1).max(128).optional(),
});

function json(body: Record<string, unknown>): ToolCallResult {
  return { content: [{ type: 'text', text: JSON.stringify(body, null, 2) }] };
}

function isReasonCode(value: string): value is SkillOutcomeReasonCode {
  return (SKILL_OUTCOME_REASON_CODES as readonly string[]).includes(value);
}

/** `/review`, `review` and `plugin:review` all name the same skill. */
function sameSkill(reported: string, open: string): boolean {
  const base = (name: string): string =>
    name.trim().replace(/^\//, '').split(':').pop()!.toLowerCase();
  return base(reported) === base(open);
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
  const { skill, outcome, reason: rawReason, notes, skill_run_id: explicitRunId } = parsed.data;
  const reason =
    rawReason === undefined ? undefined : isReasonCode(rawReason) ? rawReason : 'other';

  let runId = explicitRunId;
  if (runId === undefined) {
    const open = reporter.openRun();
    if (open === null) {
      return errorResult(
        'No skill run is open in this session, so nothing was recorded. Call this while the skill is active, or pass skill_run_id.',
      );
    }
    if (!sameSkill(skill, open.skillName)) {
      return errorResult(
        `The open skill run is "${open.skillName.slice(0, 128)}", not "${skill.slice(0, 128)}", so nothing was recorded. A subagent's run can be reported only with its skill_run_id.`,
      );
    }
    runId = open.runId;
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

  // Redact before cutting, so a key that straddles the cut is not left half-visible.
  const trimmed =
    notes === undefined
      ? undefined
      : redactSensitive(notes).trim().slice(0, MAX_SKILL_OUTCOME_NOTES_CHARS);
  const notesRecorded = trimmed ? reporter.recordNotes(runId, trimmed) : false;
  return json({
    recorded: true,
    skill_run_id: runId,
    outcome,
    reason: reason ?? null,
    ...(rawReason !== undefined &&
      rawReason !== reason && {
        reason_note: `"${redactSensitive(rawReason).slice(0, MAX_ECHOED_REASON_CHARS)}" is not a known reason code, so it was recorded as other. Known codes: ${SKILL_OUTCOME_REASON_CODES.join(', ')}.`,
      }),
    notes_recorded: notesRecorded,
  });
}
