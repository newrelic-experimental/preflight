import type { SkillOrigin } from '../metrics/skill-identity.js';
import type { ClosedSkillRun, PendingSkillRun } from '../metrics/skill-run-ledger.js';
import type {
  SkillRunOutcome,
  SkillRunOutcomeSource,
  SkillRunOutcomeValue,
} from '../metrics/skill-run-outcome.js';
import type { SkillSource } from './types.js';

/**
 * One closed skill run as a session summary keeps it: the fields of its
 * `AiSkillRunSummary` plus the run's cost and tokens, so the dashboard can show
 * outcomes and cost per run without New Relic. Holds no free text: the reason
 * is a short code the outcome tool validated, and notes are never kept.
 */
export interface PersistedSkillRun {
  readonly runId: string;
  readonly skillName: string;
  readonly source: SkillSource;
  readonly parentRunId?: string;
  readonly agentId?: string;
  readonly platform?: string;
  readonly hash?: string;
  readonly origin?: SkillOrigin;
  readonly owner?: string;
  readonly startedAt: number;
  readonly endedAt: number;
  readonly toolCallCount: number;
  readonly errorCount: number;
  readonly retryAlertCount: number;
  readonly antiPatternCount: number;
  readonly costUsd: number;
  readonly inputTokens: number;
  readonly outputTokens: number;
  readonly outcome: SkillRunOutcomeValue;
  readonly outcomeSource: SkillRunOutcomeSource;
  readonly inferredOutcome: SkillRunOutcomeValue;
  readonly reason?: string;
}

/**
 * A skill run whose outcome is not known yet, with its totals so far: still
 * open, or closed and waiting on its last calls' pricing or on what its agent
 * does next. A session summary keeps the ones its writer held at save time.
 */
export interface OpenSkillRun {
  readonly runId: string;
  readonly skillName: string;
  readonly source: SkillSource;
  readonly parentRunId?: string;
  readonly agentId?: string;
  readonly platform?: string;
  readonly hash?: string;
  readonly origin?: SkillOrigin;
  readonly owner?: string;
  readonly startedAt: number;
  /** Its latest activity so far: the end of its latest call, its agent's Stop, or its start. */
  readonly lastActivityAt: number;
  /** Its agent finished its turn or the run closed, so only the outcome is to come. Absent while it works. */
  readonly stopped?: true;
  readonly toolCallCount: number;
  readonly errorCount: number;
  readonly costUsd: number;
  readonly inputTokens: number;
  readonly outputTokens: number;
}

/** Runs one session summary keeps; the oldest go first past it. */
export const MAX_PERSISTED_SKILL_RUNS = 500;

const OUTCOMES: readonly SkillRunOutcomeValue[] = ['succeeded', 'partial', 'failed', 'unknown'];
const OUTCOME_SOURCES: readonly SkillRunOutcomeSource[] = ['inferred', 'reported'];
const SOURCES: readonly SkillSource[] = ['tool', 'slash'];
const ORIGINS: readonly SkillOrigin[] = ['plugin', 'repo', 'user'];

type RunFields = Pick<
  OpenSkillRun,
  | 'runId'
  | 'skillName'
  | 'source'
  | 'parentRunId'
  | 'agentId'
  | 'platform'
  | 'hash'
  | 'origin'
  | 'owner'
  | 'startedAt'
  | 'toolCallCount'
  | 'errorCount'
  | 'costUsd'
  | 'inputTokens'
  | 'outputTokens'
>;

/** What a closed run and an open one both keep. */
function runFields(run: Omit<ClosedSkillRun, 'antiPatternCount'>): RunFields {
  return {
    runId: run.stamp.runId,
    skillName: run.stamp.name,
    source: run.stamp.source,
    ...(run.stamp.parentRunId !== undefined && { parentRunId: run.stamp.parentRunId }),
    ...(run.agentId !== undefined && { agentId: run.agentId }),
    ...(run.platform !== undefined && { platform: run.platform }),
    ...(run.identity?.hash !== undefined && { hash: run.identity.hash }),
    ...(run.identity?.origin !== undefined && { origin: run.identity.origin }),
    ...(run.identity?.owner !== undefined && { owner: run.identity.owner }),
    startedAt: run.startedAt,
    toolCallCount: run.toolCallCount,
    errorCount: run.errorCount,
    costUsd: run.costUsd,
    inputTokens: run.inputTokens,
    outputTokens: run.outputTokens,
  };
}

export function toPersistedSkillRun(
  run: ClosedSkillRun,
  outcome: SkillRunOutcome,
): PersistedSkillRun {
  return {
    ...runFields(run),
    endedAt: run.endedAt,
    retryAlertCount: run.retryAlertCount,
    antiPatternCount: run.antiPatternCount,
    outcome: outcome.outcome,
    outcomeSource: outcome.outcomeSource,
    inferredOutcome: outcome.inferredOutcome,
    ...(outcome.reason !== undefined && { reason: outcome.reason }),
  };
}

export function toOpenSkillRun(run: PendingSkillRun): OpenSkillRun {
  return { ...runFields(run), lastActivityAt: run.endedAt, ...(run.stopped && { stopped: true }) };
}

/** Both sides' runs that `keep` accepts, one per run id, `b`'s copy winning, ordered by `at` and capped. */
function unionById<R extends { readonly runId: string }>(
  a: readonly R[] | undefined,
  b: readonly R[] | undefined,
  at: (run: R) => number,
  keep: (run: R) => boolean = () => true,
): R[] {
  const byId = new Map<string, R>();
  for (const run of [...(a ?? []), ...(b ?? [])]) if (keep(run)) byId.set(run.runId, run);
  return [...byId.values()].sort((x, y) => at(x) - at(y)).slice(-MAX_PERSISTED_SKILL_RUNS);
}

/**
 * Both sides' runs, one per run id, `b`'s copy winning, oldest first and
 * capped. A run is the same record in every file that holds it, so merging two
 * views of a session and adding two writers' parts are both this union.
 */
export function unionSkillRuns(
  a: readonly PersistedSkillRun[] | undefined,
  b: readonly PersistedSkillRun[] | undefined,
): readonly PersistedSkillRun[] | undefined {
  if (!a?.length && !b?.length) return a ?? b;
  return unionById(a, b, (run) => run.endedAt);
}

/**
 * Both sides' open runs, one per run id, the copy with the latest activity
 * winning, oldest first, less any run `closed` holds: once a run's closed copy
 * is saved, an open copy of it in an older file is out of date.
 */
export function unionOpenSkillRuns(
  a: readonly OpenSkillRun[] | undefined,
  b: readonly OpenSkillRun[] | undefined,
  closed: readonly PersistedSkillRun[] | undefined,
): readonly OpenSkillRun[] | undefined {
  const closedIds = new Set(closed?.map((run) => run.runId));
  const byActivity = [...(a ?? []), ...(b ?? [])].sort(
    (x, y) => x.lastActivityAt - y.lastActivityAt,
  );
  const open = unionById(
    byActivity,
    undefined,
    (run) => run.startedAt,
    (run) => !closedIds.has(run.runId),
  );
  return open.length > 0 ? open : undefined;
}

function oneOf<T extends string>(allowed: readonly T[], v: unknown): T | undefined {
  return allowed.includes(v as T) ? (v as T) : undefined;
}

function count(v: unknown): number | undefined {
  return typeof v === 'number' && Number.isFinite(v) && v >= 0 ? v : undefined;
}

function text(v: unknown, max: number): string | undefined {
  return typeof v === 'string' && v.length > 0 && v.length <= max ? v : undefined;
}

const OPTIONAL_TEXT = {
  parentRunId: 200,
  agentId: 200,
  platform: 100,
  hash: 64,
  owner: 100,
};
const COUNTS = ['toolCallCount', 'errorCount', 'costUsd', 'inputTokens', 'outputTokens'] as const;

/** The fields both run shapes share plus `required`, or null when one of those is missing or malformed. */
function parseRunFields(
  r: Record<string, unknown>,
  required: Record<string, unknown>,
): Record<string, unknown> | null {
  const fields = {
    runId: text(r.runId, 200),
    skillName: text(r.skillName, 256),
    source: oneOf(SOURCES, r.source),
    startedAt: count(r.startedAt),
    ...required,
  };
  if (Object.values(fields).some((v) => v === undefined)) return null;
  const run: Record<string, unknown> = { ...fields };
  for (const [key, max] of Object.entries(OPTIONAL_TEXT)) {
    const v = text(r[key], max);
    if (v) run[key] = v;
  }
  const origin = oneOf(ORIGINS, r.origin);
  if (origin) run.origin = origin;
  for (const key of COUNTS) run[key] = count(r[key]) ?? 0;
  return run;
}

function asRecord(raw: unknown): Record<string, unknown> | null {
  return typeof raw === 'object' && raw !== null ? (raw as Record<string, unknown>) : null;
}

function parseRun(raw: unknown): PersistedSkillRun | null {
  const r = asRecord(raw);
  const run =
    r &&
    parseRunFields(r, {
      outcome: oneOf(OUTCOMES, r.outcome),
      outcomeSource: oneOf(OUTCOME_SOURCES, r.outcomeSource),
      inferredOutcome: oneOf(OUTCOMES, r.inferredOutcome),
      endedAt: count(r.endedAt),
    });
  if (!run) return null;
  const reason = text(r.reason, 64);
  if (reason) run.reason = reason;
  run.retryAlertCount = count(r.retryAlertCount) ?? 0;
  run.antiPatternCount = count(r.antiPatternCount) ?? 0;
  return run as unknown as PersistedSkillRun;
}

function parseOpenRun(raw: unknown): OpenSkillRun | null {
  const r = asRecord(raw);
  const run = r && parseRunFields(r, { lastActivityAt: count(r.lastActivityAt) });
  if (run && r.stopped === true) run.stopped = true;
  return run ? (run as unknown as OpenSkillRun) : null;
}

/**
 * Parses an on-disk `skillRuns` field. Undefined when it is absent, as in a
 * file written before runs were kept; a malformed run is dropped on its own.
 */
export function parseSkillRuns(raw: unknown): readonly PersistedSkillRun[] | undefined {
  if (!Array.isArray(raw)) return undefined;
  return unionSkillRuns(
    raw.map(parseRun).filter((r): r is PersistedSkillRun => r !== null),
    undefined,
  );
}

/** Parses an on-disk `openSkillRuns` field, less any run `closed` already holds. */
export function parseOpenSkillRuns(
  raw: unknown,
  closed: readonly PersistedSkillRun[] | undefined,
): readonly OpenSkillRun[] | undefined {
  if (!Array.isArray(raw)) return undefined;
  return unionOpenSkillRuns(
    raw.map(parseOpenRun).filter((r): r is OpenSkillRun => r !== null),
    undefined,
    closed,
  );
}
