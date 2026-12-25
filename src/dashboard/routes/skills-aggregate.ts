import type { SkillOrigin } from '../../metrics/skill-identity.js';
import type {
  SkillRunOutcomeSource,
  SkillRunOutcomeValue,
} from '../../metrics/skill-run-outcome.js';
import type { FullSessionSummary } from '../../storage/session-store.js';
import type { PersistedSkillRun } from '../../storage/skill-runs.js';

export type OutcomeCounts = Record<SkillRunOutcomeValue, number>;

/** Run outcomes, split by whether the run's model reported them or Preflight inferred them. */
export type OutcomeMix = Record<SkillRunOutcomeSource, OutcomeCounts>;

interface RunTotals {
  readonly runs: number;
  readonly costUsd: number;
  /** Null when there are no runs. */
  readonly costPerRunUsd: number | null;
  readonly toolCallCount: number;
  readonly errorCount: number;
  readonly outcomes: OutcomeMix;
  readonly lastRunAt: number;
}

/** One version of a skill, by the hash of its file when the run opened. */
export interface SkillVersionRow extends RunTotals {
  /** Null for runs with no file hash, such as a skill file Preflight could not find. */
  readonly hash: string | null;
}

export interface SkillRow extends RunTotals {
  readonly skillName: string;
  /** Sessions in the window that ran the skill at least once. */
  readonly sessionCount: number;
  readonly origin: SkillOrigin | null;
  readonly owner: string | null;
}

export interface SkillsAggregate {
  readonly windowDays: number;
  /** Sessions with any activity in the window, for an adoption share. */
  readonly sessionCount: number;
  readonly totalRuns: number;
  /** By run count, most first. */
  readonly skills: readonly SkillRow[];
}

export interface SkillRunRow extends PersistedSkillRun {
  readonly sessionId: string;
}

export interface SkillDetail {
  readonly windowDays: number;
  readonly skill: SkillRow | null;
  /** By the newest run first. */
  readonly versions: readonly SkillVersionRow[];
  /** The newest `MAX_DETAIL_RUNS` runs, newest first. */
  readonly runs: readonly SkillRunRow[];
}

export const MAX_DETAIL_RUNS = 100;

function zeroCounts(): OutcomeCounts {
  return { succeeded: 0, partial: 0, failed: 0, unknown: 0 };
}

function totalsOf(runs: readonly PersistedSkillRun[]): RunTotals {
  const outcomes: OutcomeMix = { reported: zeroCounts(), inferred: zeroCounts() };
  let costUsd = 0;
  let toolCallCount = 0;
  let errorCount = 0;
  let lastRunAt = 0;
  for (const run of runs) {
    outcomes[run.outcomeSource][run.outcome] += 1;
    costUsd += run.costUsd;
    toolCallCount += run.toolCallCount;
    errorCount += run.errorCount;
    lastRunAt = Math.max(lastRunAt, run.endedAt);
  }
  return {
    runs: runs.length,
    costUsd,
    costPerRunUsd: runs.length > 0 ? costUsd / runs.length : null,
    toolCallCount,
    errorCount,
    outcomes,
    lastRunAt,
  };
}

/** The window's runs, each once, with the session that holds it. */
function runsIn(
  sessions: readonly FullSessionSummary[],
  startMs: number,
): { runs: SkillRunRow[]; sessionCount: number } {
  const byId = new Map<string, SkillRunRow>();
  for (const session of sessions) {
    for (const run of session.skillRuns ?? []) {
      if (run.endedAt < startMs) continue;
      byId.set(run.runId, { ...run, sessionId: session.sessionId });
    }
  }
  return { runs: [...byId.values()], sessionCount: new Set(sessions.map((s) => s.sessionId)).size };
}

function groupBy<K>(
  runs: readonly SkillRunRow[],
  key: (r: SkillRunRow) => K,
): Map<K, SkillRunRow[]> {
  const out = new Map<K, SkillRunRow[]>();
  for (const run of runs) {
    const k = key(run);
    const list = out.get(k);
    if (list) list.push(run);
    else out.set(k, [run]);
  }
  return out;
}

function skillRow(skillName: string, runs: readonly SkillRunRow[]): SkillRow {
  const newest = [...runs].sort((a, b) => b.endedAt - a.endedAt);
  return {
    skillName,
    ...totalsOf(runs),
    sessionCount: new Set(runs.map((r) => r.sessionId)).size,
    origin: newest.find((r) => r.origin)?.origin ?? null,
    owner: newest.find((r) => r.owner)?.owner ?? null,
  };
}

/** Per-skill runs, adoption, cost per run and outcome mix over the sessions active in a window. */
export function buildSkillsAggregate(
  sessions: readonly FullSessionSummary[],
  window: { readonly startMs: number; readonly days: number },
): SkillsAggregate {
  const { runs, sessionCount } = runsIn(sessions, window.startMs);
  const skills = [...groupBy(runs, (r) => r.skillName)]
    .map(([name, list]) => skillRow(name, list))
    .sort((a, b) => b.runs - a.runs || b.lastRunAt - a.lastRunAt);
  return { windowDays: window.days, sessionCount, totalRuns: runs.length, skills };
}

/** One skill's totals, its versions and its newest runs. */
export function buildSkillDetail(
  sessions: readonly FullSessionSummary[],
  window: { readonly startMs: number; readonly days: number },
  skillName: string,
): SkillDetail {
  const runs = runsIn(sessions, window.startMs)
    .runs.filter((r) => r.skillName === skillName)
    .sort((a, b) => b.endedAt - a.endedAt);
  return {
    windowDays: window.days,
    skill: runs.length > 0 ? skillRow(skillName, runs) : null,
    versions: [...groupBy(runs, (r) => r.hash ?? null)]
      .map(([hash, list]): SkillVersionRow => ({ hash, ...totalsOf(list) }))
      .sort((a, b) => b.lastRunAt - a.lastRunAt),
    runs: runs.slice(0, MAX_DETAIL_RUNS),
  };
}
