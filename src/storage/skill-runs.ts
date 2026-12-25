import type { SkillOrigin } from '../metrics/skill-identity.js';
import type { ClosedSkillRun } from '../metrics/skill-run-ledger.js';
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

/** Runs one session summary keeps; the oldest go first past it. */
export const MAX_PERSISTED_SKILL_RUNS = 500;

const OUTCOMES: readonly SkillRunOutcomeValue[] = ['succeeded', 'partial', 'failed', 'unknown'];
const OUTCOME_SOURCES: readonly SkillRunOutcomeSource[] = ['inferred', 'reported'];
const SOURCES: readonly SkillSource[] = ['tool', 'slash'];
const ORIGINS: readonly SkillOrigin[] = ['plugin', 'repo', 'user'];

export function toPersistedSkillRun(
  run: ClosedSkillRun,
  outcome: SkillRunOutcome,
): PersistedSkillRun {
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
    endedAt: run.endedAt,
    toolCallCount: run.toolCallCount,
    errorCount: run.errorCount,
    retryAlertCount: run.retryAlertCount,
    antiPatternCount: run.antiPatternCount,
    costUsd: run.costUsd,
    inputTokens: run.inputTokens,
    outputTokens: run.outputTokens,
    outcome: outcome.outcome,
    outcomeSource: outcome.outcomeSource,
    inferredOutcome: outcome.inferredOutcome,
    ...(outcome.reason !== undefined && { reason: outcome.reason }),
  };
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
  const byId = new Map<string, PersistedSkillRun>();
  for (const run of [...(a ?? []), ...(b ?? [])]) byId.set(run.runId, run);
  return [...byId.values()].sort((x, y) => x.endedAt - y.endedAt).slice(-MAX_PERSISTED_SKILL_RUNS);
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
  reason: 64,
};
const COUNTS = [
  'toolCallCount',
  'errorCount',
  'retryAlertCount',
  'antiPatternCount',
  'costUsd',
  'inputTokens',
  'outputTokens',
] as const;

function parseRun(raw: unknown): PersistedSkillRun | null {
  if (typeof raw !== 'object' || raw === null) return null;
  const r = raw as Record<string, unknown>;
  const required = {
    runId: text(r.runId, 200),
    skillName: text(r.skillName, 256),
    source: oneOf(SOURCES, r.source),
    outcome: oneOf(OUTCOMES, r.outcome),
    outcomeSource: oneOf(OUTCOME_SOURCES, r.outcomeSource),
    inferredOutcome: oneOf(OUTCOMES, r.inferredOutcome),
    startedAt: count(r.startedAt),
    endedAt: count(r.endedAt),
  };
  if (Object.values(required).some((v) => v === undefined)) return null;
  const run: Record<string, unknown> = { ...required };
  for (const [key, max] of Object.entries(OPTIONAL_TEXT)) {
    const v = text(r[key], max);
    if (v) run[key] = v;
  }
  const origin = oneOf(ORIGINS, r.origin);
  if (origin) run.origin = origin;
  for (const key of COUNTS) run[key] = count(r[key]) ?? 0;
  return run as unknown as PersistedSkillRun;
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
