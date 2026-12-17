/**
 * Cross-Session Trend Analysis — computes longitudinal metrics from stored
 * session data for weekly trends, comparisons, and text summaries.
 *
 * Operates on `FullSessionSummary[]` loaded from `SessionStore`, grouping
 * by ISO week to compute efficiency, cost, task success, tool call, and
 * anti-pattern trends over time.
 */

import type { MetricAggregator } from '../core/index.js';
import { createLogger } from '../core/index.js';
import type { SessionStore } from '../storage/session-store.js';
import type { FullSessionSummary, LoadSessionsOptions } from '../storage/session-store.js';
import {
  dayStartOfKey,
  lastActivityMs,
  loadSessionsActiveIn,
  loadSessionsActiveSince,
  wholeSession,
  windowedSessions,
  type WindowedSession,
} from '../storage/session-window.js';
import { getIsoWeekId, getWeekDateRange, weekWindow } from '../storage/weekly-summary.js';
import { classifySessionOutcome, type OutcomeType } from './cost-per-outcome.js';

// Canonical display order for outcome breakdowns — matches the order
// OutcomeType is declared in cost-per-outcome.ts, not session iteration order.
const OUTCOME_ORDER: readonly OutcomeType[] = [
  'bug_fix',
  'feature',
  'refactor',
  'investigation',
  'configuration',
  'documentation',
  'failed_attempt',
];

const logger = createLogger('trend-analyzer');

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

export interface WeeklyDataPoint {
  readonly week: string;
  readonly value: number;
  /** Number of sessions this week's value was aggregated from. */
  readonly sessionCount: number;
}

export interface AntiPatternWeeklyPoint {
  readonly week: string;
  readonly counts: Record<string, number>;
}

export interface TrendData {
  readonly weeklyEfficiencyTrend: WeeklyDataPoint[];
  readonly weeklyCostTrend: WeeklyDataPoint[];
  readonly weeklyTaskSuccessTrend: WeeklyDataPoint[];
  readonly weeklyToolCallTrend: WeeklyDataPoint[];
  readonly weeklyAntiPatternTrend: AntiPatternWeeklyPoint[];
  readonly weeklyCacheHitRateTrend: WeeklyDataPoint[];
}

export interface WeekComparison {
  readonly weekA: string;
  readonly weekB: string;
  readonly efficiencyDelta: number | null;
  readonly efficiencyPctChange: number | null;
  readonly costDelta: number;
  readonly costPctChange: number | null;
  readonly taskSuccessDelta: number;
  readonly taskSuccessPctChange: number | null;
  readonly toolCallDelta: number;
  readonly toolCallPctChange: number | null;
}

export interface DeveloperComparison {
  readonly developer: string;
  readonly week: string;
  readonly developerEfficiency: number | null;
  readonly teamEfficiency: number | null;
  readonly developerCost: number;
  readonly teamCost: number;
  readonly developerTaskSuccess: number;
  readonly teamTaskSuccess: number;
}

export interface ModelComparison {
  readonly modelA: string;
  readonly modelB: string;
  readonly modelACost: number;
  readonly modelBCost: number;
  readonly modelAEfficiency: number | null;
  readonly modelBEfficiency: number | null;
  readonly modelASessionCount: number;
  readonly modelBSessionCount: number;
}

export interface ModelOutcomeStats {
  readonly model: string;
  readonly sessionCount: number;
  readonly avgCostUsd: number;
  readonly avgEfficiencyScore: number | null;
  readonly avgTaskSuccessRate: number;
}

export type ModelRecommendationConfidence = 'high' | 'medium' | 'low' | 'insufficient_data';

export interface OutcomeModelRanking {
  readonly outcome: OutcomeType;
  readonly ranked: readonly ModelOutcomeStats[];
  readonly recommendedModel: string | null;
  readonly confidence: ModelRecommendationConfidence;
}

export interface ModelRecommendationReport {
  readonly ranked: readonly ModelOutcomeStats[];
  readonly recommendedModel: string | null;
  readonly confidence: ModelRecommendationConfidence;
  readonly byOutcome: readonly OutcomeModelRanking[];
  readonly generatedAt: number;
}

// ---------------------------------------------------------------------------
// Statistical helpers
// ---------------------------------------------------------------------------

/**
 * Simple moving average over a series of values.
 * For indices where the full window is not available, uses whatever
 * values are available (partial window at the start).
 */
export function movingAverage(values: number[], windowSize: number): number[] {
  if (values.length === 0 || windowSize <= 0) return [];

  const result: number[] = [];
  for (let i = 0; i < values.length; i++) {
    const start = Math.max(0, i - windowSize + 1);
    let sum = 0;
    for (let j = start; j <= i; j++) {
      sum += values[j]!;
    }
    result.push(round(sum / (i - start + 1), 4));
  }
  return result;
}

/**
 * Percentage change from old to new value.
 * Returns null when oldValue is 0 and newValue is non-zero (undefined growth from zero baseline).
 * Returns 0 when both are 0.
 */
export function percentChange(oldValue: number, newValue: number): number | null {
  if (oldValue === 0) return newValue === 0 ? 0 : null;
  return round(((newValue - oldValue) / Math.abs(oldValue)) * 100, 1);
}

/**
 * Detects whether the last value in the array is a significant outlier.
 * Uses z-score: computes mean and std of all values except the last,
 * then checks if the last value is beyond `threshold` standard deviations.
 */
export function significantChange(values: number[], threshold = 2.0): boolean {
  if (values.length < 3) return false;

  const previous = values.slice(0, -1);
  const last = values[values.length - 1]!;

  let sum = 0;
  for (const v of previous) sum += v;
  const mean = sum / previous.length;

  let sqDiffSum = 0;
  for (const v of previous) sqDiffSum += (v - mean) ** 2;
  const stdDev = Math.sqrt(sqDiffSum / previous.length);

  if (stdDev === 0) return last !== mean;

  const zScore = Math.abs(last - mean) / stdDev;
  return zScore >= threshold;
}

// ---------------------------------------------------------------------------
// Weekly aggregation helpers
// ---------------------------------------------------------------------------

interface WeekAggregates {
  efficiency: number | null;
  cost: number;
  taskSuccess: number;
  /**
   * Raw tool-calls-per-task rate — descriptive only. Unlike cost or task
   * success, this has no reliable "higher/lower is better" direction:
   * prompt-cache reads dominate real cost, not raw call count, and a
   * CLAUDE.md change that makes the agent verify more thoroughly or
   * delegate to subagents legitimately raises it. Do not derive an
   * improved/degraded signal from `weeklyToolCallTrend` or
   * `WeekComparison.toolCallDelta`/`toolCallPctChange` below.
   */
  toolCallsPerTask: number;
  antiPatterns: Record<string, number>;
}

/**
 * Cost and tool calls come from each session's in-window share, and the other
 * counts and efficiency scale by its weight.
 */
function aggregateWeek(sessions: readonly WindowedSession[]): WeekAggregates {
  let totalCost = 0;
  let totalTestsRun = 0;
  let totalTestsPassed = 0;
  let totalToolCalls = 0;
  let totalTasks = 0;
  let efficiencySum = 0;
  let efficiencyCount = 0;
  const antiPatterns: Record<string, number> = {};

  for (const { session: s, share } of sessions) {
    totalCost += share.costUsd;
    totalTestsRun += s.testRunCount * share.weight;
    totalTestsPassed += s.testPassCount * share.weight;
    totalToolCalls += share.toolCalls;
    totalTasks += s.taskCount * share.weight;

    if (s.efficiencyScore !== null) {
      efficiencySum += s.efficiencyScore * share.weight;
      efficiencyCount += share.weight;
    }

    for (const ap of s.antiPatterns) {
      antiPatterns[ap.type] = (antiPatterns[ap.type] ?? 0) + share.weight;
    }
  }

  return {
    efficiency: efficiencyCount > 0 ? round(efficiencySum / efficiencyCount, 3) : null,
    cost: round(totalCost, 4),
    taskSuccess: totalTestsRun > 0 ? round(totalTestsPassed / totalTestsRun, 3) : 0,
    toolCallsPerTask: totalTasks > 0 ? round(totalToolCalls / totalTasks, 1) : 0,
    antiPatterns: Object.fromEntries(
      Object.entries(antiPatterns)
        .map(([type, n]) => [type, round(n, 2)] as const)
        .filter(([, n]) => n > 0),
    ),
  };
}

function aggregateWeekCacheHitRate(sessions: readonly WindowedSession[]): number | null {
  let totalCacheRead = 0;
  let totalCacheCreation = 0;
  let totalInput = 0;
  for (const { session: s, share } of sessions) {
    totalCacheRead += (s.tokensCacheRead ?? 0) * share.weight;
    totalCacheCreation += (s.tokensCacheCreation ?? 0) * share.weight;
    totalInput += (s.tokensInput ?? 0) * share.weight;
  }
  const denominator = totalInput + totalCacheRead + totalCacheCreation;
  if (denominator === 0 || totalCacheRead === 0) return null;
  return totalCacheRead / denominator;
}

const DAY_MS = 86_400_000;

/**
 * Puts each session in every ISO week it was active in, with its share of
 * that week. A week that begins before `sinceMs` counts only from `sinceMs`.
 */
function groupByWeek(
  sessions: readonly FullSessionSummary[],
  sinceMs: number,
): Map<string, WindowedSession[]> {
  const groups = new Map<string, WindowedSession[]>();
  for (const s of sessions) {
    // Cost can be booked to a day outside the recorded span, so its days count too.
    const last = lastActivityMs(s);
    const times = [last, ...Object.keys(s.costByDayUsd ?? {}).map(dayStartOfKey)];
    for (let t = Math.max(s.startTime, sinceMs); t < last; t += DAY_MS) times.push(t);
    const weeks = new Set(times.map((t) => getIsoWeekId(new Date(t))));
    for (const week of weeks) {
      const w = weekWindow(week);
      for (const windowed of windowedSessions([s], {
        ...w,
        startMs: Math.max(w.startMs, sinceMs),
      })) {
        const list = groups.get(week) ?? [];
        list.push(windowed);
        groups.set(week, list);
      }
    }
  }
  return groups;
}

// Minimum sessions-on-the-top-ranked-model before a recommendation is
// trusted at each confidence tier. Hand-picked judgment calls, not derived
// from data — tune here if this fires too often or too rarely in practice.
const MIN_SESSIONS_LOW_CONFIDENCE = 3;
const MIN_SESSIONS_MEDIUM_CONFIDENCE = 8;
const MIN_SESSIONS_HIGH_CONFIDENCE = 20;

// A model only "wins" if it beats the runner-up by a real margin, not just
// noise — same hand-picked-judgment-call caveat as the sample thresholds
// above. On the [0,1] efficiency scale, 0.05 is treated as the smallest gap
// worth acting on.
const MIN_MEANINGFUL_EFFICIENCY_GAP = 0.05;

function confidenceForSampleSize(n: number): ModelRecommendationConfidence {
  if (n >= MIN_SESSIONS_HIGH_CONFIDENCE) return 'high';
  if (n >= MIN_SESSIONS_MEDIUM_CONFIDENCE) return 'medium';
  if (n >= MIN_SESSIONS_LOW_CONFIDENCE) return 'low';
  return 'insufficient_data';
}

/**
 * The model a session's efficiency score can be attributed to, or `null`
 * when it can't be attributed to exactly one. A session that ran more than
 * one model (e.g. an orchestrator model plus one or more subagent models,
 * per `modelBreakdown`) can't have its single session-level score credited
 * or blamed on any one of them without misattributing it — so such sessions
 * are excluded from the per-model ranking below rather than collapsed onto
 * `s.model`. Falls back to the legacy single `s.model` label when
 * `modelBreakdown` is empty (sessions persisted before per-model breakdown
 * tracking existed).
 */
function getSessionModelKey(s: FullSessionSummary): string | null {
  const breakdownModels = Object.keys(s.modelBreakdown);
  if (breakdownModels.length > 1) return null;
  if (breakdownModels.length === 1) return breakdownModels[0]!;
  return s.model;
}

// NOTE: this ranking is also confounded by task-difficulty selection bias —
// harder work tends to get routed to a stronger model, which lowers that
// model's apparent efficiency score independent of the model itself. There's
// no task-difficulty signal available to stratify on today, so this isn't
// corrected here; the caveat is surfaced in the recommendation text instead
// (see RecommendationEngine.getModelRecommendations()).
function rankModelsForSessions(sessions: readonly WindowedSession[]): {
  ranked: ModelOutcomeStats[];
  recommendedModel: string | null;
  confidence: ModelRecommendationConfidence;
} {
  const byModel = new Map<string, WindowedSession[]>();
  for (const windowed of sessions) {
    const model = getSessionModelKey(windowed.session);
    if (!model) continue;
    const group = byModel.get(model) ?? [];
    group.push(windowed);
    byModel.set(model, group);
  }

  const ranked: ModelOutcomeStats[] = [];
  for (const [model, group] of byModel) {
    const agg = aggregateWeek(group);
    ranked.push({
      model,
      sessionCount: group.length,
      avgCostUsd: round(agg.cost / group.length, 4),
      avgEfficiencyScore: agg.efficiency,
      avgTaskSuccessRate: agg.taskSuccess,
    });
  }

  // Higher efficiency first; sessions with no scored tasks (null) sort last;
  // ties broken by lower cost.
  ranked.sort((a, b) => {
    if (a.avgEfficiencyScore === null && b.avgEfficiencyScore === null) {
      return a.avgCostUsd - b.avgCostUsd;
    }
    if (a.avgEfficiencyScore === null) return 1;
    if (b.avgEfficiencyScore === null) return -1;
    if (b.avgEfficiencyScore !== a.avgEfficiencyScore) {
      return b.avgEfficiencyScore - a.avgEfficiencyScore;
    }
    return a.avgCostUsd - b.avgCostUsd;
  });

  const top = ranked[0];
  const runnerUp = ranked[1];

  // A recommendation requires a real comparison: a runner-up backed by
  // enough of its own sessions to not be noise, and a gap between the two
  // large enough to not be noise either. Without both, there's nothing
  // confidently recommendable — regardless of how many sessions the
  // leader alone has. This also correctly handles the case of only one
  // model ever being used: no runner-up means no comparison happened.
  const hasComparableRunnerUp =
    runnerUp != null && runnerUp.sessionCount >= MIN_SESSIONS_LOW_CONFIDENCE;
  const hasMeaningfulGap =
    hasComparableRunnerUp &&
    top!.avgEfficiencyScore !== null &&
    runnerUp!.avgEfficiencyScore !== null &&
    top!.avgEfficiencyScore - runnerUp!.avgEfficiencyScore >= MIN_MEANINGFUL_EFFICIENCY_GAP;

  const confidence =
    top && hasMeaningfulGap ? confidenceForSampleSize(top.sessionCount) : 'insufficient_data';

  return {
    ranked,
    recommendedModel: confidence === 'insufficient_data' ? null : (top?.model ?? null),
    confidence,
  };
}

// ---------------------------------------------------------------------------
// TrendAnalyzer
// ---------------------------------------------------------------------------

export class TrendAnalyzer {
  private readonly sessionStore: SessionStore;

  constructor(options: { sessionStore: SessionStore }) {
    this.sessionStore = options.sessionStore;
  }

  computeTrends(options?: { since?: Date; developer?: string }): TrendData {
    const load = (o: LoadSessionsOptions) =>
      this.sessionStore.loadAllSessions({ ...o, developer: options?.developer });
    const sessions = loadSessionsActiveSince(load, options?.since).map((w) => w.session);

    const weekGroups = groupByWeek(sessions, options?.since?.getTime() ?? -Infinity);
    const sortedWeeks = [...weekGroups.keys()].sort();

    const weeklyEfficiencyTrend: WeeklyDataPoint[] = [];
    const weeklyCostTrend: WeeklyDataPoint[] = [];
    const weeklyTaskSuccessTrend: WeeklyDataPoint[] = [];
    const weeklyToolCallTrend: WeeklyDataPoint[] = [];
    const weeklyAntiPatternTrend: AntiPatternWeeklyPoint[] = [];
    const weeklyCacheHitRateTrend: WeeklyDataPoint[] = [];

    for (const week of sortedWeeks) {
      const weekSessions = weekGroups.get(week)!;
      const sessionCount = weekSessions.length;
      const agg = aggregateWeek(weekSessions);

      if (agg.efficiency !== null) {
        weeklyEfficiencyTrend.push({ week, value: agg.efficiency, sessionCount });
      }
      weeklyCostTrend.push({ week, value: agg.cost, sessionCount });
      weeklyTaskSuccessTrend.push({ week, value: agg.taskSuccess, sessionCount });
      weeklyToolCallTrend.push({ week, value: agg.toolCallsPerTask, sessionCount });
      weeklyAntiPatternTrend.push({ week, counts: agg.antiPatterns });

      const cacheHitRate = aggregateWeekCacheHitRate(weekSessions);
      if (cacheHitRate !== null) {
        weeklyCacheHitRateTrend.push({ week, value: round(cacheHitRate, 4), sessionCount });
      }
    }

    return {
      weeklyEfficiencyTrend,
      weeklyCostTrend,
      weeklyTaskSuccessTrend,
      weeklyToolCallTrend,
      weeklyAntiPatternTrend,
      weeklyCacheHitRateTrend,
    };
  }

  compareWeeks(weekA: string, weekB: string): WeekComparison {
    const aggA = this.loadWeekAggregate(weekA);
    const aggB = this.loadWeekAggregate(weekB);

    const effA = aggA.efficiency;
    const effB = aggB.efficiency;
    return {
      weekA,
      weekB,
      efficiencyDelta: effA !== null && effB !== null ? round(effB - effA, 3) : null,
      efficiencyPctChange: effA !== null && effB !== null ? percentChange(effA, effB) : null,
      costDelta: round(aggB.cost - aggA.cost, 4),
      costPctChange: percentChange(aggA.cost, aggB.cost),
      taskSuccessDelta: round(aggB.taskSuccess - aggA.taskSuccess, 3),
      taskSuccessPctChange: percentChange(aggA.taskSuccess, aggB.taskSuccess),
      toolCallDelta: round(aggB.toolCallsPerTask - aggA.toolCallsPerTask, 1),
      toolCallPctChange: percentChange(aggA.toolCallsPerTask, aggB.toolCallsPerTask),
    };
  }

  compareDeveloperToTeam(developer: string, weekId: string): DeveloperComparison {
    const weekSessions = this.loadWeek(weekId);

    const devSessions = weekSessions.filter((w) => w.session.developer === developer);
    const teamSessions = weekSessions;

    const devAgg = aggregateWeek(devSessions);
    const teamAgg = aggregateWeek(teamSessions);

    return {
      developer,
      week: weekId,
      developerEfficiency: devAgg.efficiency,
      teamEfficiency: teamAgg.efficiency,
      developerCost: devAgg.cost,
      teamCost: teamAgg.cost,
      developerTaskSuccess: devAgg.taskSuccess,
      teamTaskSuccess: teamAgg.taskSuccess,
    };
  }

  detectModelMigrationImpact(modelA: string, modelB: string): ModelComparison {
    const allSessions = this.sessionStore.loadAllSessions();

    const sessionsA = allSessions.filter((s) => s.model !== null && s.model.includes(modelA));
    const sessionsB = allSessions.filter((s) => s.model !== null && s.model.includes(modelB));

    const aggA = aggregateWeek(sessionsA.map(wholeSession));
    const aggB = aggregateWeek(sessionsB.map(wholeSession));

    // Per-session average cost
    const avgCostA = sessionsA.length > 0 ? round(aggA.cost / sessionsA.length, 4) : 0;
    const avgCostB = sessionsB.length > 0 ? round(aggB.cost / sessionsB.length, 4) : 0;

    return {
      modelA,
      modelB,
      modelACost: avgCostA,
      modelBCost: avgCostB,
      modelAEfficiency: aggA.efficiency,
      modelBEfficiency: aggB.efficiency,
      modelASessionCount: sessionsA.length,
      modelBSessionCount: sessionsB.length,
    };
  }

  generateWeekSummary(weekId: string): string {
    const agg = this.loadWeekAggregate(weekId);

    // Try to load previous week for comparison
    const prevWeekId = getPreviousWeekId(weekId);
    const prevAgg = this.loadWeekAggregate(prevWeekId);
    const hasPrev = prevAgg.cost > 0 || prevAgg.efficiency !== null;

    const parts: string[] = [`Week ${weekId}:`];

    // Efficiency
    if (agg.efficiency !== null) {
      let effStr = `avg efficiency ${agg.efficiency}`;
      if (hasPrev && prevAgg.efficiency !== null) {
        const pct = percentChange(prevAgg.efficiency, agg.efficiency);
        if (pct !== null) {
          const arrow = pct >= 0 ? '\u2191' : '\u2193';
          effStr += ` (${arrow}${Math.abs(pct)}% vs prev)`;
        }
      }
      parts.push(effStr);
    }

    // Cost
    {
      let costStr = `total cost $${agg.cost}`;
      if (hasPrev && prevAgg.cost > 0) {
        const pct = percentChange(prevAgg.cost, agg.cost);
        if (pct !== null) {
          const arrow = pct >= 0 ? '\u2191' : '\u2193';
          costStr += ` (${arrow}${Math.abs(pct)}% vs prev)`;
        }
      }
      parts.push(costStr);
    }

    // Task success
    {
      const rate = round(agg.taskSuccess * 100, 1);
      let successStr = `task success ${rate}%`;
      if (hasPrev) {
        const deltaPp = round((agg.taskSuccess - prevAgg.taskSuccess) * 100, 1);
        const arrow = deltaPp >= 0 ? '\u2191' : '\u2193';
        successStr += ` (${arrow}${Math.abs(deltaPp)}pp vs prev)`;
      }
      parts.push(successStr);
    }

    return parts.join(', ');
  }

  emitWeeklySummaryEvent(weekId: string, aggregator: MetricAggregator): void {
    // Group by developer
    const byDeveloper = new Map<string, WindowedSession[]>();
    for (const w of this.loadWeek(weekId)) {
      const list = byDeveloper.get(w.session.developer) ?? [];
      list.push(w);
      byDeveloper.set(w.session.developer, list);
    }

    for (const [developer, sessions] of byDeveloper) {
      const agg = aggregateWeek(sessions);
      const attrs = { developer, week: weekId };

      if (agg.efficiency !== null) {
        aggregator.record('ai.trend.efficiency_score_weekly', agg.efficiency, attrs);
      }
      aggregator.record('ai.trend.cost_weekly', agg.cost, attrs);
      aggregator.record('ai.trend.task_success_rate_weekly', agg.taskSuccess, attrs);
    }

    logger.debug('Weekly trend metrics emitted', { weekId, developers: byDeveloper.size });
  }

  rankModelsByOutcome(options?: { developer?: string; since?: Date }): ModelRecommendationReport {
    // A session resumed after `since` counts whole, like one that started after it.
    let sessions = loadSessionsActiveSince(
      (o) => this.sessionStore.loadAllSessions(o),
      options?.since,
    ).map((w) => w.session);
    if (options?.developer) {
      sessions = sessions.filter((s) => s.developer === options.developer);
    }

    const overall = rankModelsForSessions(sessions.map(wholeSession));

    const byOutcomeSessions = new Map<OutcomeType, FullSessionSummary[]>();
    for (const s of sessions) {
      const outcome = classifySessionOutcome(s);
      const group = byOutcomeSessions.get(outcome) ?? [];
      group.push(s);
      byOutcomeSessions.set(outcome, group);
    }

    const byOutcome: OutcomeModelRanking[] = OUTCOME_ORDER.filter((outcome) =>
      byOutcomeSessions.has(outcome),
    ).map((outcome) => ({
      outcome,
      ...rankModelsForSessions(byOutcomeSessions.get(outcome)!.map(wholeSession)),
    }));

    return {
      ranked: overall.ranked,
      recommendedModel: overall.recommendedModel,
      confidence: overall.confidence,
      byOutcome,
      generatedAt: Date.now(),
    };
  }

  // ---------------------------------------------------------------------------
  // Private
  // ---------------------------------------------------------------------------

  private loadWeekAggregate(weekId: string): WeekAggregates {
    return aggregateWeek(this.loadWeek(weekId));
  }

  private loadWeek(weekId: string): WindowedSession[] {
    return loadSessionsActiveIn((o) => this.sessionStore.loadAllSessions(o), weekWindow(weekId));
  }
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function round(value: number, decimals: number): number {
  const factor = Math.pow(10, decimals);
  return Math.round(value * factor) / factor;
}

function getPreviousWeekId(weekId: string): string {
  const { start } = getWeekDateRange(weekId);
  // Subtract 7 days and add 12 h to land at noon UTC, keeping the result inside
  // the previous ISO week regardless of the local timezone offset.
  const prevDate = new Date(start.getTime() - 7 * 86_400_000 + 43_200_000);
  return getIsoWeekId(prevDate);
}
