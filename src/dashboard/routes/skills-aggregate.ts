import type { SkillOrigin } from '../../metrics/skill-identity.js';
import type {
  SkillRunOutcomeSource,
  SkillRunOutcomeValue,
} from '../../metrics/skill-run-outcome.js';
import type { FullSessionSummary } from '../../storage/session-store.js';
import type { OpenSkillRun, PersistedSkillRun } from '../../storage/skill-runs.js';

export type OutcomeCounts = Record<SkillRunOutcomeValue, number>;

/** Run outcomes, split by whether the run's model reported them or Preflight inferred them. */
export type OutcomeMix = Record<SkillRunOutcomeSource, OutcomeCounts>;

/**
 * Outcomes, cost and calls are the finished runs' alone, so a run with no
 * outcome yet never skews them; `openRuns` counts the others.
 */
interface RunTotals {
  /** Finished runs, whose outcome is known. */
  readonly runs: number;
  /** Runs whose outcome is not known yet. */
  readonly openRuns: number;
  readonly costUsd: number;
  /** Null when there are no finished runs. */
  readonly costPerRunUsd: number | null;
  readonly toolCallCount: number;
  readonly errorCount: number;
  readonly outcomes: OutcomeMix;
  /** The latest end of a finished run or activity of an open one. */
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
  /** Finished runs. */
  readonly totalRuns: number;
  /** Runs whose outcome is not known yet. */
  readonly openRuns: number;
  /** By run count, most first. */
  readonly skills: readonly SkillRow[];
}

export interface SkillRunRow extends PersistedSkillRun {
  readonly sessionId: string;
}

export interface OpenSkillRunRow extends OpenSkillRun {
  readonly sessionId: string;
}

export interface SkillDetail {
  readonly windowDays: number;
  readonly skill: SkillRow | null;
  /** By the newest run first. */
  readonly versions: readonly SkillVersionRow[];
  /** The newest `MAX_DETAIL_RUNS` finished runs, newest first. */
  readonly runs: readonly SkillRunRow[];
  /** The newest `MAX_DETAIL_RUNS` runs with no outcome yet, by the latest start first. */
  readonly openRuns: readonly OpenSkillRunRow[];
}

export const MAX_DETAIL_RUNS = 100;

function zeroCounts(): OutcomeCounts {
  return { succeeded: 0, partial: 0, failed: 0, unknown: 0 };
}

function totalsOf(runs: readonly PersistedSkillRun[], open: readonly OpenSkillRun[]): RunTotals {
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
  for (const run of open) lastRunAt = Math.max(lastRunAt, run.lastActivityAt);
  return {
    runs: runs.length,
    openRuns: open.length,
    costUsd,
    costPerRunUsd: runs.length > 0 ? costUsd / runs.length : null,
    toolCallCount,
    errorCount,
    outcomes,
    lastRunAt,
  };
}

interface WindowRuns {
  readonly runs: readonly SkillRunRow[];
  readonly open: readonly OpenSkillRunRow[];
}

/**
 * The window's runs, each once, with the session that holds it. A run with a
 * finished copy in any session is finished, so an open copy of it is dropped.
 */
function runsIn(
  sessions: readonly FullSessionSummary[],
  startMs: number,
): WindowRuns & { sessionCount: number } {
  const byId = new Map<string, SkillRunRow>();
  const closedIds = new Set<string>();
  for (const session of sessions) {
    for (const run of session.skillRuns ?? []) {
      closedIds.add(run.runId);
      if (run.endedAt < startMs) continue;
      byId.set(run.runId, { ...run, sessionId: session.sessionId });
    }
  }
  const openById = new Map<string, OpenSkillRunRow>();
  for (const session of sessions) {
    for (const run of session.openSkillRuns ?? []) {
      if (closedIds.has(run.runId) || run.lastActivityAt < startMs) continue;
      const seen = openById.get(run.runId);
      if (seen && seen.lastActivityAt > run.lastActivityAt) continue;
      openById.set(run.runId, { ...run, sessionId: session.sessionId });
    }
  }
  return {
    runs: [...byId.values()],
    open: [...openById.values()],
    sessionCount: new Set(sessions.map((s) => s.sessionId)).size,
  };
}

function groupBy<K, R>(runs: readonly R[], key: (r: R) => K): Map<K, R[]> {
  const out = new Map<K, R[]>();
  for (const run of runs) {
    const k = key(run);
    const list = out.get(k);
    if (list) list.push(run);
    else out.set(k, [run]);
  }
  return out;
}

/** Each group's finished and open runs, by `key`. */
function groupRuns<K>(
  { runs, open }: WindowRuns,
  key: (r: SkillRunRow | OpenSkillRunRow) => K,
): Map<K, WindowRuns> {
  const closedBy = groupBy(runs, key);
  const openBy = groupBy(open, key);
  return new Map(
    [...new Set([...closedBy.keys(), ...openBy.keys()])].map((k) => [
      k,
      { runs: closedBy.get(k) ?? [], open: openBy.get(k) ?? [] },
    ]),
  );
}

function skillRow(skillName: string, { runs, open }: WindowRuns): SkillRow {
  const at = (r: SkillRunRow | OpenSkillRunRow): number =>
    'endedAt' in r ? r.endedAt : r.lastActivityAt;
  const newest = [...open, ...runs].sort((a, b) => at(b) - at(a));
  return {
    skillName,
    ...totalsOf(runs, open),
    sessionCount: new Set(newest.map((r) => r.sessionId)).size,
    origin: newest.find((r) => r.origin)?.origin ?? null,
    // A run that read the skill's file, or names an owner, reports the current
    // owner. One with only an origin (an ambiguous plugin) knows nothing of it.
    owner: newest.find((r) => r.hash !== undefined || r.owner !== undefined)?.owner ?? null,
  };
}

/** Per-skill runs, adoption, cost per run and outcome mix over the sessions active in a window. */
export function buildSkillsAggregate(
  sessions: readonly FullSessionSummary[],
  window: { readonly startMs: number; readonly days: number },
): SkillsAggregate {
  const inWindow = runsIn(sessions, window.startMs);
  const skills = [...groupRuns(inWindow, (r) => r.skillName)]
    .map(([name, group]) => skillRow(name, group))
    .sort((a, b) => b.runs + b.openRuns - (a.runs + a.openRuns) || b.lastRunAt - a.lastRunAt);
  return {
    windowDays: window.days,
    sessionCount: inWindow.sessionCount,
    totalRuns: inWindow.runs.length,
    openRuns: inWindow.open.length,
    skills,
  };
}

/** One skill's totals, its versions and its newest runs. */
export function buildSkillDetail(
  sessions: readonly FullSessionSummary[],
  window: { readonly startMs: number; readonly days: number },
  skillName: string,
): SkillDetail {
  const inWindow = runsIn(sessions, window.startMs);
  const own: WindowRuns = {
    runs: inWindow.runs
      .filter((r) => r.skillName === skillName)
      .sort((a, b) => b.endedAt - a.endedAt),
    open: inWindow.open
      .filter((r) => r.skillName === skillName)
      .sort((a, b) => b.startedAt - a.startedAt),
  };
  return {
    windowDays: window.days,
    skill: own.runs.length + own.open.length > 0 ? skillRow(skillName, own) : null,
    versions: [...groupRuns(own, (r) => r.hash ?? null)]
      .map(([hash, group]): SkillVersionRow => ({ hash, ...totalsOf(group.runs, group.open) }))
      .sort((a, b) => b.lastRunAt - a.lastRunAt),
    runs: own.runs.slice(0, MAX_DETAIL_RUNS),
    openRuns: own.open.slice(0, MAX_DETAIL_RUNS),
  };
}
