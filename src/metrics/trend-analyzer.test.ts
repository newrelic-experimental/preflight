import { jest, describe, it, expect, beforeEach, afterEach } from '@jest/globals';
import { existsSync, mkdirSync, rmSync } from 'node:fs';
import { resolve } from 'node:path';
import { tmpdir } from 'node:os';
import type { MetricAggregator } from '../core/index.js';
import { SessionStore } from '../storage/session-store.js';
import type { FullSessionSummary } from '../storage/session-store.js';
import {
  WeeklySummaryGenerator,
  getIsoWeekId,
  getWeekDateRange,
} from '../storage/weekly-summary.js';
import {
  TrendAnalyzer,
  movingAverage,
  percentChange,
  significantChange,
} from './trend-analyzer.js';
import { ZERO_QUALITY_PROXY_COUNTS } from './quality-proxy-tracker.js';
import { localDateKey } from '../lib/date.js';
import { saveAsWriter } from '../__test-utils__/save-as-writer.js';

let stderrSpy: ReturnType<typeof jest.spyOn>;
let tmpDir: string;
let store: SessionStore;

beforeEach(() => {
  stderrSpy = jest.spyOn(console, 'error').mockImplementation(() => undefined);
  tmpDir = resolve(tmpdir(), `nr-trend-test-${Date.now()}-${Math.random().toString(36).slice(2)}`);
  mkdirSync(resolve(tmpDir, 'sessions'), { recursive: true });
  store = new SessionStore({ storagePath: tmpDir });
});

afterEach(() => {
  stderrSpy.mockRestore();
  if (existsSync(tmpDir)) {
    rmSync(tmpDir, { recursive: true, force: true });
  }
});

function makeSummary(overrides?: Partial<FullSessionSummary>): FullSessionSummary {
  const now = Date.now();
  // A session ends a minute after it starts unless the test says otherwise.
  const startTime = overrides?.startTime ?? now - 60_000;
  return {
    sessionId: `sess-${now}-${Math.random().toString(36).slice(2)}`,
    sessionName: null,
    sessionNameSource: null,
    sessionIntent: null,
    repoName: null,
    startTime,
    endTime: startTime + 60_000,
    durationMs: 60_000,
    toolCallCount: 10,
    developer: 'alice',
    model: 'claude-sonnet-4-20250514',
    toolBreakdown: { Read: 5, Edit: 3, Bash: 2 },
    skillBreakdown: {},
    filesRead: ['/src/index.ts'],
    filesModified: ['/src/index.ts'],
    linesAdded: 20,
    linesRemoved: 0,
    bashCommandCount: 2,
    testRunCount: 2,
    testPassCount: 2,
    buildRunCount: 1,
    buildPassCount: 1,
    estimatedCostUsd: 0.05,
    subagentCostUsd: 0,
    tokensInput: 5000,
    tokensOutput: 2000,
    tokensThinking: 1000,
    tokensCacheRead: 0,
    tokensCacheCreation: 0,
    cacheSavingsUsd: 0,
    efficiencyScore: 0.75,
    toolSelectionMetrics: null,
    modelBreakdown: {},
    costByWorkflowRunId: {},
    qualityProxy: { ...ZERO_QUALITY_PROXY_COUNTS },
    antiPatterns: [],
    taskCount: 1,
    taskSuccessRate: 1,
    toolSuccessRate: 1,
    contextCompressions: 0,
    agentSpawns: 0,
    userMessages: 0,
    assistantMessages: 0,
    userCorrections: 0,
    outcome: 'completed',
    ...overrides,
  };
}

// ---------------------------------------------------------------------------
// computeTrends
// ---------------------------------------------------------------------------

describe('TrendAnalyzer', () => {
  it('computes correct weekly efficiency trend from 4 weeks of data', () => {
    const analyzer = new TrendAnalyzer({ sessionStore: store });

    // Create sessions in 4 consecutive weeks: W13-W16 of 2026
    const weeks = ['2026-W13', '2026-W14', '2026-W15', '2026-W16'];
    const scores = [0.6, 0.65, 0.7, 0.8];

    for (let i = 0; i < weeks.length; i++) {
      const { start } = getWeekDateRange(weeks[i]!);
      // Offset by 12h to avoid UTC/local timezone edge cases
      saveAsWriter(
        store,
        makeSummary({
          sessionId: `s-w${i}`,
          startTime: start.getTime() + 43_200_000,
          efficiencyScore: scores[i]!,
        }),
      );
    }

    const trends = analyzer.computeTrends();

    expect(trends.weeklyEfficiencyTrend).toHaveLength(4);
    expect(trends.weeklyEfficiencyTrend.map((d) => d.week)).toEqual(weeks);
    expect(trends.weeklyEfficiencyTrend.map((d) => d.value)).toEqual(scores);
  });

  it('aggregates weekly cost correctly across multiple sessions per week', () => {
    const analyzer = new TrendAnalyzer({ sessionStore: store });

    const { start } = getWeekDateRange('2026-W16');

    // 3 sessions in the same week with different costs
    saveAsWriter(
      store,
      makeSummary({
        sessionId: 's1',
        startTime: start.getTime() + 43_200_000,
        estimatedCostUsd: 0.1,
      }),
    );
    saveAsWriter(
      store,
      makeSummary({
        sessionId: 's2',
        startTime: start.getTime() + 43_201_000,
        estimatedCostUsd: 0.25,
      }),
    );
    saveAsWriter(
      store,
      makeSummary({
        sessionId: 's3',
        startTime: start.getTime() + 43_202_000,
        estimatedCostUsd: 0.15,
      }),
    );

    const trends = analyzer.computeTrends();

    expect(trends.weeklyCostTrend).toHaveLength(1);
    expect(trends.weeklyCostTrend[0]!.week).toBe('2026-W16');
    expect(trends.weeklyCostTrend[0]!.value).toBe(0.5);
  });

  // ---------------------------------------------------------------------------
  // compareWeeks
  // ---------------------------------------------------------------------------

  it('compareWeeks returns correct deltas and percentage changes', () => {
    const analyzer = new TrendAnalyzer({ sessionStore: store });

    const { start: startA } = getWeekDateRange('2026-W15');
    const { start: startB } = getWeekDateRange('2026-W16');

    // Week A: efficiency 0.6, cost $0.50, 4 tests run / 3 passed, 20 tool calls / 2 tasks
    saveAsWriter(
      store,
      makeSummary({
        sessionId: 'a1',
        startTime: startA.getTime() + 43_200_000,
        efficiencyScore: 0.6,
        estimatedCostUsd: 0.5,
        testRunCount: 4,
        testPassCount: 3,
        toolCallCount: 20,
        taskCount: 2,
      }),
    );

    // Week B: efficiency 0.8, cost $0.40, 5 tests run / 5 passed, 15 tool calls / 3 tasks
    saveAsWriter(
      store,
      makeSummary({
        sessionId: 'b1',
        startTime: startB.getTime() + 43_200_000,
        efficiencyScore: 0.8,
        estimatedCostUsd: 0.4,
        testRunCount: 5,
        testPassCount: 5,
        toolCallCount: 15,
        taskCount: 3,
      }),
    );

    const comparison = analyzer.compareWeeks('2026-W15', '2026-W16');

    expect(comparison.weekA).toBe('2026-W15');
    expect(comparison.weekB).toBe('2026-W16');

    // Efficiency: 0.8 - 0.6 = +0.2
    expect(comparison.efficiencyDelta).toBe(0.2);
    expect(comparison.efficiencyPctChange).toBeCloseTo(33.3, 0);

    // Cost: 0.40 - 0.50 = -0.10
    expect(comparison.costDelta).toBe(-0.1);
    expect(comparison.costPctChange).toBe(-20);

    // Task success: 1.0 - 0.75 = +0.25
    expect(comparison.taskSuccessDelta).toBe(0.25);
  });

  it('compareWeeks returns null efficiencyPctChange when week A has no efficiency data', () => {
    const analyzer = new TrendAnalyzer({ sessionStore: store });
    const { start: startA } = getWeekDateRange('2026-W15');
    const { start: startB } = getWeekDateRange('2026-W16');

    // Week A: no efficiency score (efficiencyScore: null)
    saveAsWriter(
      store,
      makeSummary({
        sessionId: 'a-null-eff',
        startTime: startA.getTime() + 43_200_000,
        efficiencyScore: null,
        estimatedCostUsd: 0.5,
      }),
    );
    // Week B: has real efficiency data
    saveAsWriter(
      store,
      makeSummary({
        sessionId: 'b-real-eff',
        startTime: startB.getTime() + 43_200_000,
        efficiencyScore: 0.8,
        estimatedCostUsd: 0.4,
      }),
    );

    const comparison = analyzer.compareWeeks('2026-W15', '2026-W16');
    // Both fields are null when one side has no data — no meaningful comparison is possible.
    expect(comparison.efficiencyPctChange).toBeNull();
    expect(comparison.efficiencyDelta).toBeNull();
  });

  // ---------------------------------------------------------------------------
  // compareDeveloperToTeam
  // ---------------------------------------------------------------------------

  it('compareDeveloperToTeam correctly compares developer vs team average', () => {
    const analyzer = new TrendAnalyzer({ sessionStore: store });

    const { start } = getWeekDateRange('2026-W16');

    // Alice: high efficiency
    saveAsWriter(
      store,
      makeSummary({
        sessionId: 'alice-1',
        developer: 'alice',
        startTime: start.getTime() + 43_200_000,
        efficiencyScore: 0.8,
        estimatedCostUsd: 0.1,
      }),
    );

    // Bob: lower efficiency
    saveAsWriter(
      store,
      makeSummary({
        sessionId: 'bob-1',
        developer: 'bob',
        startTime: start.getTime() + 43_201_000,
        efficiencyScore: 0.4,
        estimatedCostUsd: 0.2,
      }),
    );

    const comparison = analyzer.compareDeveloperToTeam('alice', '2026-W16');

    expect(comparison.developer).toBe('alice');
    expect(comparison.developerEfficiency).toBe(0.8);
    // Team average: (0.8 + 0.4) / 2 = 0.6
    expect(comparison.teamEfficiency).toBe(0.6);
    expect(comparison.developerCost).toBe(0.1);
    // Team total cost: 0.10 + 0.20 = 0.30
    expect(comparison.teamCost).toBe(0.3);
  });

  // ---------------------------------------------------------------------------
  // detectModelMigrationImpact
  // ---------------------------------------------------------------------------

  it('detectModelMigrationImpact compares sessions by model', () => {
    const analyzer = new TrendAnalyzer({ sessionStore: store });

    // Opus sessions: expensive, high efficiency
    for (let i = 0; i < 3; i++) {
      saveAsWriter(
        store,
        makeSummary({
          sessionId: `opus-${i}`,
          model: 'claude-opus-4-20250514',
          estimatedCostUsd: 4.0,
          efficiencyScore: 0.9,
        }),
      );
    }

    // Sonnet sessions: cheaper, lower efficiency
    for (let i = 0; i < 2; i++) {
      saveAsWriter(
        store,
        makeSummary({
          sessionId: `sonnet-${i}`,
          model: 'claude-sonnet-4-20250514',
          estimatedCostUsd: 2.0,
          efficiencyScore: 0.7,
        }),
      );
    }

    const comparison = analyzer.detectModelMigrationImpact('opus', 'sonnet');

    expect(comparison.modelASessionCount).toBe(3);
    expect(comparison.modelBSessionCount).toBe(2);
    expect(comparison.modelACost).toBe(4.0); // avg per session
    expect(comparison.modelBCost).toBe(2.0);
    expect(comparison.modelAEfficiency).toBe(0.9);
    expect(comparison.modelBEfficiency).toBe(0.7);
  });

  // ---------------------------------------------------------------------------
  // generateWeekSummary
  // ---------------------------------------------------------------------------

  it('generateWeekSummary produces readable string with arrows', () => {
    const analyzer = new TrendAnalyzer({ sessionStore: store });

    // Previous week (W15)
    const { start: startPrev } = getWeekDateRange('2026-W15');
    saveAsWriter(
      store,
      makeSummary({
        sessionId: 'prev-1',
        startTime: startPrev.getTime() + 43_200_000,
        efficiencyScore: 0.6,
        estimatedCostUsd: 1.0,
        testRunCount: 10,
        testPassCount: 8,
      }),
    );

    // Current week (W16)
    const { start: startCur } = getWeekDateRange('2026-W16');
    saveAsWriter(
      store,
      makeSummary({
        sessionId: 'cur-1',
        startTime: startCur.getTime() + 43_200_000,
        efficiencyScore: 0.72,
        estimatedCostUsd: 0.84,
        testRunCount: 10,
        testPassCount: 9,
      }),
    );

    const summary = analyzer.generateWeekSummary('2026-W16');

    expect(summary).toContain('Week 2026-W16');
    expect(summary).toContain('avg efficiency 0.72');
    expect(summary).toContain('total cost $0.84');
    expect(summary).toContain('vs prev');
    // Efficiency went up → ↑ (value increased)
    expect(summary).toContain('efficiency 0.72 (↑');
    // Cost went DOWN (0.84 < 1.0) → directional arrow is ↓, not ↑ (old code flipped it).
    expect(summary).toContain('cost $0.84 (↓');
    expect(summary).not.toContain('cost $0.84 (↑');
  });

  // ---------------------------------------------------------------------------
  // emitWeeklySummaryEvent
  // ---------------------------------------------------------------------------

  it('emitWeeklySummaryEvent emits expected metric names per developer', () => {
    const analyzer = new TrendAnalyzer({ sessionStore: store });

    const { start } = getWeekDateRange('2026-W16');
    saveAsWriter(
      store,
      makeSummary({
        sessionId: 'emit-alice',
        developer: 'alice',
        startTime: start.getTime() + 43_200_000,
        efficiencyScore: 0.8,
        estimatedCostUsd: 0.5,
        testRunCount: 5,
        testPassCount: 4,
      }),
    );
    saveAsWriter(
      store,
      makeSummary({
        sessionId: 'emit-bob',
        developer: 'bob',
        startTime: start.getTime() + 43_201_000,
        efficiencyScore: 0.6,
        estimatedCostUsd: 0.3,
        testRunCount: 3,
        testPassCount: 3,
      }),
    );

    const recorded: Array<{
      name: string;
      value: number;
      attrs?: Record<string, string | number>;
    }> = [];
    const aggregator = {
      record(name: string, value: number, attrs?: Record<string, string | number>) {
        recorded.push({ name, value, attrs });
      },
    } as unknown as MetricAggregator;

    analyzer.emitWeeklySummaryEvent('2026-W16', aggregator);

    const metricNames = recorded.map((r) => r.name);
    expect(metricNames).toContain('ai.trend.efficiency_score_weekly');
    expect(metricNames).toContain('ai.trend.cost_weekly');
    expect(metricNames).toContain('ai.trend.task_success_rate_weekly');

    // Should have metrics for both developers
    const developers = recorded.map((r) => r.attrs?.developer);
    expect(developers).toContain('alice');
    expect(developers).toContain('bob');
  });
});

// ---------------------------------------------------------------------------
// weeklyCacheHitRateTrend
// ---------------------------------------------------------------------------

// Alias for the test suite pattern used in the brief
function makeSession(overrides?: Partial<FullSessionSummary>): FullSessionSummary {
  return makeSummary(overrides);
}

function makeSessionStore(sessions: FullSessionSummary[]): SessionStore {
  const tmpPath = resolve(
    tmpdir(),
    `nr-trend-cache-${Date.now()}-${Math.random().toString(36).slice(2)}`,
  );
  mkdirSync(resolve(tmpPath, 'sessions'), { recursive: true });
  const s = new SessionStore({ storagePath: tmpPath });
  for (const session of sessions) {
    saveAsWriter(s, session);
  }
  return s;
}

describe('weeklyCacheHitRateTrend', () => {
  it('computes weekly cache hit rate from sessions with cache data', () => {
    // Use getWeekDateRange to get timezone-portable timestamps (same pattern as other tests)
    const { start } = getWeekDateRange('2026-W27');
    const sessions: FullSessionSummary[] = [
      makeSession({
        startTime: start.getTime() + 43_200_000, // noon Monday
        tokensCacheRead: 6_000,
        tokensCacheCreation: 1_000,
        tokensInput: 3_000,
      }),
      makeSession({
        startTime: start.getTime() + 43_200_000 + 86_400_000, // noon Tuesday
        tokensCacheRead: 3_000,
        tokensCacheCreation: 1_000,
        tokensInput: 6_000,
      }),
    ];
    // Both sessions fall in the same ISO week (2026-W27). Aggregated:
    //   totalCacheRead = 9000, totalCacheCreation = 2000, totalInput = 9000
    //   denominator = 9000 + 9000 + 2000 = 20000
    //   hitRate = 9000 / 20000 = 0.45
    const storeForTest = makeSessionStore(sessions);
    const analyzer = new TrendAnalyzer({ sessionStore: storeForTest });
    const trends = analyzer.computeTrends();
    expect(trends.weeklyCacheHitRateTrend).toHaveLength(1);
    expect(trends.weeklyCacheHitRateTrend[0]!.value).toBeCloseTo(0.45, 5);
  });

  it('omits weeks where no cache activity occurred', () => {
    const { start } = getWeekDateRange('2026-W27');
    const sessions: FullSessionSummary[] = [
      makeSession({
        startTime: start.getTime() + 43_200_000,
        tokensCacheRead: 0,
        tokensCacheCreation: 0,
        tokensInput: 5_000,
      }),
    ];
    const storeForTest = makeSessionStore(sessions);
    const analyzer = new TrendAnalyzer({ sessionStore: storeForTest });
    const trends = analyzer.computeTrends();
    expect(trends.weeklyCacheHitRateTrend).toHaveLength(0);
  });
});

// ---------------------------------------------------------------------------
// Statistical helpers
// ---------------------------------------------------------------------------

describe('percentChange', () => {
  it('correctly computes positive and negative changes', () => {
    expect(percentChange(50, 75)).toBe(50);
    expect(percentChange(100, 80)).toBe(-20);
    expect(percentChange(10, 20)).toBe(100);
  });

  it('returns null when oldValue is 0 and newValue is non-zero', () => {
    expect(percentChange(0, 50)).toBeNull();
    expect(percentChange(0, -1)).toBeNull();
  });

  it('returns 0 when both values are 0', () => {
    expect(percentChange(0, 0)).toBe(0);
  });
});

describe('significantChange', () => {
  it('detects significant outlier in otherwise stable series', () => {
    // 5 values around 0.7, then a jump to 0.9
    const values = [0.7, 0.71, 0.69, 0.72, 0.68, 0.9];
    expect(significantChange(values)).toBe(true);
  });

  it('does not flag minor variation as significant', () => {
    const values = [0.7, 0.71, 0.69, 0.72, 0.68, 0.71];
    expect(significantChange(values)).toBe(false);
  });
});

describe('rankModelsByOutcome', () => {
  it('returns insufficient_data when only 1-2 sessions exist', () => {
    const analyzer = new TrendAnalyzer({ sessionStore: store });

    saveAsWriter(store, makeSummary({ sessionId: 's1', model: 'sonnet' }));

    const report = analyzer.rankModelsByOutcome();

    expect(report.confidence).toBe('insufficient_data');
    expect(report.recommendedModel).toBeNull();
  });

  it('ranks models by efficiency score with high confidence when sufficient sessions', () => {
    const analyzer = new TrendAnalyzer({ sessionStore: store });

    // Model A: 20 sessions with high efficiency (0.9)
    for (let i = 0; i < 20; i++) {
      saveAsWriter(
        store,
        makeSummary({
          sessionId: `a-${i}`,
          model: 'sonnet',
          efficiencyScore: 0.9,
          estimatedCostUsd: 0.05,
        }),
      );
    }

    // Model B: 20 sessions with lower efficiency (0.6)
    for (let i = 0; i < 20; i++) {
      saveAsWriter(
        store,
        makeSummary({
          sessionId: `b-${i}`,
          model: 'opus',
          efficiencyScore: 0.6,
          estimatedCostUsd: 0.08,
        }),
      );
    }

    const report = analyzer.rankModelsByOutcome();

    expect(report.confidence).toBe('high');
    expect(report.recommendedModel).toBe('sonnet');
    expect(report.ranked[0]?.model).toBe('sonnet');
    expect(report.ranked[0]?.avgEfficiencyScore).toBeCloseTo(0.9, 1);
    // Every fixture session passed 2 of 2 test runs.
    expect(report.ranked[0]?.avgTaskSuccessRate).toBe(1);
    expect(report.ranked[1]?.model).toBe('opus');
    expect(report.ranked[1]?.avgEfficiencyScore).toBeCloseTo(0.6, 1);
  });

  it('excludes sessions with model: null from rankings', () => {
    const analyzer = new TrendAnalyzer({ sessionStore: store });

    // Sessions with null model
    for (let i = 0; i < 5; i++) {
      saveAsWriter(
        store,
        makeSummary({
          sessionId: `null-${i}`,
          model: null,
          efficiencyScore: 0.95,
        }),
      );
    }

    // Real model
    for (let i = 0; i < 20; i++) {
      saveAsWriter(
        store,
        makeSummary({
          sessionId: `sonnet-${i}`,
          model: 'sonnet',
          efficiencyScore: 0.8,
        }),
      );
    }

    const report = analyzer.rankModelsByOutcome();

    expect(report.ranked).toHaveLength(1);
    expect(report.ranked[0]?.model).toBe('sonnet');
  });

  it('separates outcomes correctly in byOutcome', () => {
    const analyzer = new TrendAnalyzer({ sessionStore: store });

    // Bug fix session (tests + files modified)
    for (let i = 0; i < 10; i++) {
      saveAsWriter(
        store,
        makeSummary({
          sessionId: `bug-${i}`,
          model: 'sonnet',
          efficiencyScore: 0.85,
          testRunCount: 2,
          testPassCount: 2,
          filesModified: ['/src/index.ts'],
        }),
      );
    }

    // Investigation session (mostly read/grep)
    for (let i = 0; i < 10; i++) {
      saveAsWriter(
        store,
        makeSummary({
          sessionId: `inv-${i}`,
          model: 'opus',
          efficiencyScore: 0.7,
          testRunCount: 0,
          filesModified: [],
          toolBreakdown: { Read: 8, Grep: 2 },
          skillBreakdown: {},
        }),
      );
    }

    const report = analyzer.rankModelsByOutcome();

    expect(report.byOutcome.length).toBeGreaterThan(0);

    const bugFixOutcome = report.byOutcome.find((o) => o.outcome === 'bug_fix');
    expect(bugFixOutcome?.ranked[0]?.model).toBe('sonnet');

    const investigationOutcome = report.byOutcome.find((o) => o.outcome === 'investigation');
    expect(investigationOutcome?.ranked[0]?.model).toBe('opus');
  });

  it('ties broken by lower cost when efficiency is equal', () => {
    const analyzer = new TrendAnalyzer({ sessionStore: store });

    // Model A: high efficiency, high cost
    for (let i = 0; i < 8; i++) {
      saveAsWriter(
        store,
        makeSummary({
          sessionId: `a-${i}`,
          model: 'sonnet',
          efficiencyScore: 0.8,
          estimatedCostUsd: 0.1,
        }),
      );
    }

    // Model B: same efficiency, lower cost
    for (let i = 0; i < 8; i++) {
      saveAsWriter(
        store,
        makeSummary({
          sessionId: `b-${i}`,
          model: 'haiku',
          efficiencyScore: 0.8,
          estimatedCostUsd: 0.02,
        }),
      );
    }

    const report = analyzer.rankModelsByOutcome();

    expect(report.ranked[0]?.model).toBe('haiku');
    expect(report.ranked[0]?.avgCostUsd).toBeLessThan(report.ranked[1]!.avgCostUsd);
  });

  it('respects developer filter', () => {
    const analyzer = new TrendAnalyzer({ sessionStore: store });

    // Alice with sonnet: high efficiency
    for (let i = 0; i < 10; i++) {
      saveAsWriter(
        store,
        makeSummary({
          sessionId: `alice-${i}`,
          developer: 'alice',
          model: 'sonnet',
          efficiencyScore: 0.9,
        }),
      );
    }

    // Bob with opus: low efficiency
    for (let i = 0; i < 10; i++) {
      saveAsWriter(
        store,
        makeSummary({
          sessionId: `bob-${i}`,
          developer: 'bob',
          model: 'opus',
          efficiencyScore: 0.5,
        }),
      );
    }

    const aliceReport = analyzer.rankModelsByOutcome({ developer: 'alice' });
    expect(aliceReport.ranked[0]?.model).toBe('sonnet');
    expect(aliceReport.ranked[0]?.avgEfficiencyScore).toBeCloseTo(0.9, 1);

    const bobReport = analyzer.rankModelsByOutcome({ developer: 'bob' });
    expect(bobReport.ranked[0]?.model).toBe('opus');
    expect(bobReport.ranked[0]?.avgEfficiencyScore).toBeCloseTo(0.5, 1);
  });

  it('close-gap case with ample samples on both sides still yields insufficient_data', () => {
    const analyzer = new TrendAnalyzer({ sessionStore: store });

    // Model A: 20 sessions with efficiency 0.80
    for (let i = 0; i < 20; i++) {
      saveAsWriter(
        store,
        makeSummary({
          sessionId: `a-${i}`,
          model: 'sonnet',
          efficiencyScore: 0.8,
          estimatedCostUsd: 0.05,
        }),
      );
    }

    // Model B: 20 sessions with efficiency 0.78 (gap = 0.02, below 0.05 threshold)
    for (let i = 0; i < 20; i++) {
      saveAsWriter(
        store,
        makeSummary({
          sessionId: `b-${i}`,
          model: 'opus',
          efficiencyScore: 0.78,
          estimatedCostUsd: 0.08,
        }),
      );
    }

    const report = analyzer.rankModelsByOutcome();

    // Despite having 20 sessions for both, the gap is too small
    expect(report.confidence).toBe('insufficient_data');
    expect(report.recommendedModel).toBeNull();
    // But ranked list is still populated and sorted
    expect(report.ranked[0]?.model).toBe('sonnet');
    expect(report.ranked[0]?.avgEfficiencyScore).toBeCloseTo(0.8, 1);
  });

  it('single model in entire history never gets a confident recommendation', () => {
    const analyzer = new TrendAnalyzer({ sessionStore: store });

    // 25 sessions with only one model
    for (let i = 0; i < 25; i++) {
      saveAsWriter(
        store,
        makeSummary({
          sessionId: `s-${i}`,
          model: 'sonnet',
          efficiencyScore: 0.9,
          estimatedCostUsd: 0.05,
        }),
      );
    }

    const report = analyzer.rankModelsByOutcome();

    // No runner-up means no comparison, no recommendation
    expect(report.confidence).toBe('insufficient_data');
    expect(report.recommendedModel).toBeNull();
    // But the single model is still listed
    expect(report.ranked).toHaveLength(1);
    expect(report.ranked[0]?.model).toBe('sonnet');
  });

  it('excludes multi-model sessions from per-model ranking rather than misattributing them to s.model', () => {
    const analyzer = new TrendAnalyzer({ sessionStore: store });
    const modelBreakdownEntry = (requestCount: number) => ({
      requestCount,
      totalInputTokens: 0,
      totalOutputTokens: 0,
      totalCostUsd: 0,
      totalCacheReadTokens: 0,
      totalCacheCreationTokens: 0,
      totalThinkingTokens: 0,
    });

    // 20 single-model sonnet sessions with high efficiency.
    for (let i = 0; i < 20; i++) {
      saveAsWriter(
        store,
        makeSummary({
          sessionId: `sonnet-${i}`,
          model: 'sonnet',
          efficiencyScore: 0.9,
          modelBreakdown: { sonnet: modelBreakdownEntry(5) },
        }),
      );
    }

    // 20 multi-model sessions (an orchestrator model plus a subagent model)
    // labeled s.model='sonnet' but whose modelBreakdown shows two models —
    // these can't be attributed to sonnet alone, and must not be counted in
    // its ranking bucket.
    for (let i = 0; i < 20; i++) {
      saveAsWriter(
        store,
        makeSummary({
          sessionId: `mixed-${i}`,
          model: 'sonnet',
          efficiencyScore: 0.1,
          modelBreakdown: {
            sonnet: modelBreakdownEntry(3),
            haiku: modelBreakdownEntry(7),
          },
        }),
      );
    }

    const report = analyzer.rankModelsByOutcome();

    const sonnetStats = report.ranked.find((m) => m.model === 'sonnet');
    expect(sonnetStats).toBeDefined();
    // Only the 20 single-model sessions count — if the mixed sessions leaked
    // in via s.model, sessionCount would be 40 and avgEfficiencyScore would
    // be pulled down toward 0.5.
    expect(sonnetStats!.sessionCount).toBe(20);
    expect(sonnetStats!.avgEfficiencyScore).toBeCloseTo(0.9, 1);
  });

  it('meaningful gap still recommends even at low confidence tier', () => {
    const analyzer = new TrendAnalyzer({ sessionStore: store });

    // Model A: 3 sessions with efficiency 0.9 (meets MIN_SESSIONS_LOW_CONFIDENCE)
    for (let i = 0; i < 3; i++) {
      saveAsWriter(
        store,
        makeSummary({
          sessionId: `a-${i}`,
          model: 'sonnet',
          efficiencyScore: 0.9,
          estimatedCostUsd: 0.05,
        }),
      );
    }

    // Model B: 3 sessions with efficiency 0.5 (gap = 0.4, well above 0.05 threshold)
    for (let i = 0; i < 3; i++) {
      saveAsWriter(
        store,
        makeSummary({
          sessionId: `b-${i}`,
          model: 'opus',
          efficiencyScore: 0.5,
          estimatedCostUsd: 0.08,
        }),
      );
    }

    const report = analyzer.rankModelsByOutcome();

    // With comparable runner-up AND meaningful gap, recommendation fires even at low confidence
    expect(report.confidence).toBe('low');
    expect(report.recommendedModel).toBe('sonnet');
    expect(report.ranked[0]?.model).toBe('sonnet');
  });
});

describe('movingAverage', () => {
  it('smooths correctly with window size 3', () => {
    const values = [2, 4, 6, 8, 10];
    const result = movingAverage(values, 3);

    // i=0: avg(2) = 2
    // i=1: avg(2,4) = 3
    // i=2: avg(2,4,6) = 4
    // i=3: avg(4,6,8) = 6
    // i=4: avg(6,8,10) = 8
    expect(result).toEqual([2, 3, 4, 6, 8]);
  });

  it('returns empty array for empty input', () => {
    expect(movingAverage([], 3)).toEqual([]);
  });
});

describe('TrendAnalyzer and resumed sessions', () => {
  const DAY_MS = 86_400_000;
  // Wednesday noon UTC, the same local date in almost every zone.
  const midweek = (week: string) => getWeekDateRange(week).start.getTime() + 2.5 * DAY_MS;
  const calls = (...at: number[]) =>
    at.map((timestamp) => ({ timestamp, toolName: 'Grep', durationMs: null, success: true }));
  const started = midweek('2026-W15');
  const resumed = midweek('2026-W16');

  // Alice's session: started in W15 with $3 and 3 calls, resumed in W16 with
  // $1 and 1 call, so its W16 counts scale by 0.25. Bob's session is all in W16.
  beforeEach(() => {
    saveAsWriter(
      store,
      makeSummary({
        sessionId: 'resumed',
        startTime: started,
        endTime: resumed + 3_600_000,
        estimatedCostUsd: 4,
        costByDayUsd: { [localDateKey(started)]: 3, [localDateKey(resumed)]: 1 },
        toolCallCount: 4,
        timeline: calls(started, started + 1, started + 2, resumed),
        taskCount: 4,
        testRunCount: 4,
        testPassCount: 4,
        tokensInput: 400,
        tokensCacheRead: 400,
        tokensCacheCreation: 400,
        efficiencyScore: 0.2,
        antiPatterns: [...Array(4).fill({ type: 'thrashing' }), { type: 'retry' }],
      }),
    );
    saveAsWriter(
      store,
      makeSummary({
        sessionId: 'fresh',
        developer: 'bob',
        startTime: resumed,
        estimatedCostUsd: 1,
        costByDayUsd: { [localDateKey(resumed)]: 1 },
        toolCallCount: 1,
        timeline: calls(resumed),
        taskCount: 1,
        testRunCount: 1,
        testPassCount: 0,
        tokensInput: 100,
        tokensCacheRead: 0,
      }),
    );
  });

  it('splits its cost and calls across the weeks it was active in', () => {
    const analyzer = new TrendAnalyzer({ sessionStore: store });

    const trends = analyzer.computeTrends();
    expect(trends.weeklyCostTrend).toEqual([
      { week: '2026-W15', value: 3, sessionCount: 1 },
      { week: '2026-W16', value: 2, sessionCount: 2 },
    ]);
    const w16 = (points: readonly { week: string; value: number }[]) =>
      points.find((p) => p.week === '2026-W16')?.value;
    // 1 + 1 calls over 4 × 0.25 + 1 tasks.
    expect(w16(trends.weeklyToolCallTrend)).toBe(1);
    // 4 × 0.25 + 0 passed of 4 × 0.25 + 1 runs.
    expect(w16(trends.weeklyTaskSuccessTrend)).toBe(0.5);
    // 400 × 0.25 cache reads over those, 400 × 0.25 cache writes and 400 × 0.25 + 100 input.
    expect(w16(trends.weeklyCacheHitRateTrend)).toBe(0.25);
    // 0.2 × 0.25 + 0.75 × 1 over 1.25; 4 thrashing and 1 retry, split 0.75 and 0.25.
    expect(w16(trends.weeklyEfficiencyTrend)).toBe(0.64);
    expect(trends.weeklyAntiPatternTrend.map((p) => p.counts)).toEqual([
      { thrashing: 3, retry: 0.75 },
      { thrashing: 1, retry: 0.25 },
    ]);
    expect(analyzer.compareWeeks('2026-W15', '2026-W16').costDelta).toBe(-1);
    const comparison = analyzer.compareDeveloperToTeam('alice', '2026-W16');
    expect([comparison.developerCost, comparison.teamCost]).toEqual([1, 2]);
  });

  it('counts a week that began before `since` only from `since`', () => {
    const analyzer = new TrendAnalyzer({ sessionStore: store });
    const since = new Date(started + DAY_MS);

    expect(analyzer.computeTrends({ since }).weeklyCostTrend).toEqual([
      { week: '2026-W16', value: 2, sessionCount: 2 },
    ]);
    expect(analyzer.computeTrends({ since, developer: 'alice' }).weeklyCostTrend).toEqual([
      { week: '2026-W16', value: 1, sessionCount: 1 },
    ]);
  });
});

describe('TrendAnalyzer weeks a session touched', () => {
  const DAY_MS = 86_400_000;
  const midweek = (week: string) => getWeekDateRange(week).start.getTime() + 2.5 * DAY_MS;
  const weeksOf = () =>
    new TrendAnalyzer({ sessionStore: store }).computeTrends().weeklyCostTrend.map((p) => p.week);

  it('includes a week where the session made calls but booked no cost', () => {
    const [w13, w14] = [midweek('2026-W13'), midweek('2026-W14')];
    saveAsWriter(
      store,
      makeSummary({
        startTime: w13,
        endTime: w14 + 60_000,
        costByDayUsd: { [localDateKey(w13)]: 0.05 },
        toolCallCount: 2,
        timeline: [w13, w14].map((timestamp) => ({
          timestamp,
          toolName: 'Read',
          durationMs: null,
          success: true,
        })),
      }),
    );

    expect(weeksOf()).toEqual(['2026-W13', '2026-W14']);
  });
});

describe('trends and the weekly summary split a session the same way', () => {
  const DAY_MS = 86_400_000;
  const storeOf = (sessions: FullSessionSummary[]) =>
    ({ loadAllSessions: () => sessions }) as unknown as SessionStore;
  const calls = (...at: number[]) =>
    at.map((timestamp) => ({ timestamp, toolName: 'Read', durationMs: null, success: true }));

  const addUp = (counts: Record<string, number>) =>
    Object.values(counts).reduce((a, b) => a + b, 0);
  // Each week's cost, or anti-pattern count, from both views, for every week within 8 days of it.
  function weekCosts(s: FullSessionSummary, antiPatterns = false) {
    const trend = new TrendAnalyzer({ sessionStore: storeOf([s]) }).computeTrends();
    const weekly = new WeeklySummaryGenerator({ storagePath: tmpDir, sessionStore: storeOf([s]) });
    const last = Math.max(s.startTime, s.endTime, ...(s.timeline ?? []).map((t) => t.timestamp));
    const weeks = new Set<string>();
    for (let t = s.startTime - 8 * DAY_MS; t <= last + 8 * DAY_MS; t += DAY_MS) {
      weeks.add(getIsoWeekId(new Date(t)));
    }
    const costs: Record<string, [number, number]> = {};
    for (const week of weeks) {
      const summary = weekly.generate(week, { persist: false });
      const trendCost = antiPatterns
        ? addUp(trend.weeklyAntiPatternTrend.find((p) => p.week === week)?.counts ?? {})
        : (trend.weeklyCostTrend.find((p) => p.week === week)?.value ?? 0);
      const weeklyCost = antiPatterns ? addUp(summary.antiPatternCounts) : summary.totalCostUsd;
      if (trendCost !== 0 || weeklyCost !== 0) costs[week] = [trendCost, weeklyCost];
    }
    return costs;
  }

  const [w49, w50] = [Date.UTC(2026, 11, 1, 12), Date.UTC(2026, 11, 8, 12)];
  it.each([
    [
      'counts an older record with nothing to split it by whole in the week it started',
      { startTime: Date.UTC(2026, 5, 3, 12), toolCallCount: 0, timeline: [], estimatedCostUsd: 5 },
      { '2026-W23': [5, 5] },
    ],
    [
      'keeps a cost day in its own week when the session starts the next day',
      {
        startTime: Date.UTC(2026, 11, 7, 9),
        costByDayUsd: { '2026-12-06': 0.6, '2026-12-07': 0.4 },
      },
      { '2026-W49': [0.6, 0.6], '2026-W50': [0.4, 0.4] },
    ],
    [
      'splits a record with no end time by its calls',
      { startTime: w49, endTime: 0, durationMs: 0, toolCallCount: 2, timeline: calls(w49, w50) },
      { '2026-W49': [0.5, 0.5], '2026-W50': [0.5, 0.5] },
    ],
  ] as const)('%s', (_name, overrides, expected) => {
    const s = makeSummary({ estimatedCostUsd: 1, ...overrides } as Partial<FullSessionSummary>);

    expect(weekCosts(s)).toEqual(expected);
  });

  it('finds every week of a session resumed across a UTC week boundary', () => {
    // Saturday 20:00 to Sunday 16:30 in Los Angeles: Sunday 04:00 to Monday 00:30 UTC.
    const [start, resumed] = [Date.UTC(2026, 11, 6, 4), Date.UTC(2026, 11, 7, 0, 30)];
    const costs = weekCosts(
      makeSummary({ startTime: start, endTime: resumed, timeline: calls(start, resumed) }),
    );

    const weeks = new Set([start, resumed].map((t) => getIsoWeekId(new Date(t))));
    expect(Object.keys(costs)).toEqual([...weeks]);
    for (const [trend, weekly] of Object.values(costs)) expect(trend).toBe(weekly);
  });

  it('keeps an anti-pattern spread over three equal weeks', () => {
    const days = [2, 9, 16].map((d) => Date.UTC(2026, 11, d, 12));
    const s = makeSummary({
      startTime: days[0],
      endTime: days[2],
      estimatedCostUsd: 3,
      costByDayUsd: Object.fromEntries(days.map((t) => [localDateKey(t), 1])),
      antiPatterns: [{ type: 'thrashing' }],
    } as Partial<FullSessionSummary>);

    const third = [0.33, 0.33];
    expect(weekCosts(s, true)).toEqual({ '2026-W49': third, '2026-W50': third, '2026-W51': third });
  });

  it("adds each session's week totals up to its lifetime cost and anti-patterns", () => {
    // A seeded generator, so a failure names a session that reproduces.
    let seed = 1023;
    const rand = () => {
      seed = (seed * 1_103_515_245 + 12_345) % 2_147_483_648;
      return seed / 2_147_483_648;
    };
    const cents = () => Math.round(rand() * 100) / 100 + 0.01;
    const mismatches: string[] = [];
    for (let i = 0; i < 300; i++) {
      const at0 = Date.UTC(2026, 11, 1) + Math.floor(rand() * 40 * DAY_MS);
      const start = i % 7 ? at0 : getWeekDateRange(getIsoWeekId(new Date(at0))).start.getTime();
      const span = [0, 600_000, rand() * 3 * DAY_MS, rand() * 20 * DAY_MS][i % 4]!;
      const at = Array.from({ length: Math.floor(rand() * 6) }, () =>
        Math.round(start + rand() * span),
      ).sort((a, b) => a - b);
      const costByDayUsd: Record<string, number> = {};
      for (const t of [start - DAY_MS, ...at, ...(i % 5 ? [] : [start + span + DAY_MS])]) {
        costByDayUsd[localDateKey(t)] = (costByDayUsd[localDateKey(t)] ?? 0) + cents();
      }
      const lifetime = Object.values(costByDayUsd).reduce((a, b) => a + b, 0);
      // Kinds: a day map, no day map, no day map and no end time, nothing to split by.
      const kind = Math.floor(rand() * 4);
      const s = makeSummary({
        sessionId: `random-${i}`,
        startTime: start,
        endTime: kind === 2 ? 0 : start + span,
        durationMs: kind === 2 ? 0 : span,
        estimatedCostUsd: lifetime,
        ...(kind === 0 ? { costByDayUsd } : {}),
        toolCallCount: kind === 3 ? 0 : at.length + (i % 3),
        timeline: kind === 3 ? [] : calls(...at),
        antiPatterns: Array.from({ length: i % 4 }, () => ({ type: 'thrashing' })),
      });
      const total = Object.values(weekCosts(s)).reduce((sum, [trend, weekly]) => {
        if (Math.abs(trend - weekly) > 1e-4)
          mismatches.push(`${s.sessionId} trend ${trend} weekly ${weekly}`);
        return sum + trend;
      }, 0);
      if (Math.abs(total - lifetime) > 1e-3) {
        mismatches.push(`${s.sessionId} kind ${kind}: ${total} of ${lifetime}`);
      }
      // Each week rounds its count to 2 places.
      const weeks = Object.values(weekCosts(s, true));
      const count = weeks.reduce((n, [trend, weekly]) => (trend === weekly ? n + trend : NaN), 0);
      if (!(Math.abs(count - (i % 4)) <= 0.005 * weeks.length + 1e-9))
        mismatches.push(`${s.sessionId} kind ${kind}: ${count} of ${i % 4} anti-patterns`);
    }

    expect(mismatches).toEqual([]);
  });
});
