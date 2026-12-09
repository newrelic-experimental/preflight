import { jest, describe, it, expect, beforeEach } from '@jest/globals';
import { CostTracker } from './cost-tracker.js';
import { makeUsage } from '../__test-utils__/token-usage.js';
import { estimatedFromOf } from '../__test-utils__/estimated-from.js';
import type { TokenRecordContext, CostTrackerSeed } from './cost-tracker.js';
import { localDateKey, localStartOfDay } from '../lib/date.js';
import { SessionTracker } from './session-tracker.js';
import { buildCostTrackerSeed } from './cost-tracker-seed.js';
import { buildSessionSummary, type FullSessionSummary } from '../storage/session-store.js';
import { MetricAggregator } from '../core/index.js';
import { ZERO_TOTALS, decodeUsageLedger } from './usage-ledger.js';
import type { ToolCallRecord } from '../storage/types.js';

let stderrSpy: ReturnType<typeof jest.spyOn>;

beforeEach(() => {
  stderrSpy = jest.spyOn(console, 'error').mockImplementation(() => undefined);
});

afterEach(() => {
  stderrSpy.mockRestore();
});

// ---------------------------------------------------------------------------
// Test helpers
// ---------------------------------------------------------------------------

let nextToolUseId = 0;
function makeRecord(overrides?: Partial<ToolCallRecord>): ToolCallRecord {
  return {
    id: 'rec-001',
    sessionId: 'sess-001',
    toolName: 'Read',
    toolUseId: `toolu_${++nextToolUseId}`,
    timestamp: Date.now(),
    durationMs: 50,
    success: true,
    ...overrides,
  };
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe('CostTracker', () => {
  describe('recordTokenUsage()', () => {
    it('calculates cost for 10k input + 2k output on claude-sonnet-4', () => {
      const tracker = new CostTracker();

      const usage = makeUsage({
        inputTokens: 10_000,
        outputTokens: 2_000,
        totalTokens: 12_000,
      });

      const breakdown = tracker.recordTokenUsage(usage, 'claude-sonnet-4');

      // claude-sonnet-4-20250514: input=$3/MTok, output=$15/MTok
      // input:  10000 * 3 / 1_000_000 = 0.03
      // output: 2000 * 15 / 1_000_000 = 0.03
      expect(breakdown.inputUsd).toBeCloseTo(0.03, 6);
      expect(breakdown.outputUsd).toBeCloseTo(0.03, 6);
      expect(breakdown.totalUsd).toBeCloseTo(0.06, 6);
    });

    it('accumulates cost across multiple reports', () => {
      const tracker = new CostTracker();

      const usage1 = makeUsage({ inputTokens: 10_000, outputTokens: 2_000, totalTokens: 12_000 });
      const usage2 = makeUsage({ inputTokens: 5_000, outputTokens: 1_000, totalTokens: 6_000 });

      tracker.recordTokenUsage(usage1, 'claude-sonnet-4');
      tracker.recordTokenUsage(usage2, 'claude-sonnet-4');

      const metrics = tracker.getMetrics();

      // First: 0.03 + 0.03 = 0.06
      // Second: 5000*3/1M + 1000*15/1M = 0.015 + 0.015 = 0.03
      // Total: 0.09
      expect(metrics.sessionTotalCostUsd).toBeCloseTo(0.09, 6);
      expect(metrics.totalInputTokens).toBe(15_000);
      expect(metrics.totalOutputTokens).toBe(3_000);
      expect(metrics.reportCount).toBe(2);
    });

    it('tracks per-model cost breakdown across multiple models', () => {
      const tracker = new CostTracker();

      // Sonnet: 10k input ($0.03) + 2k output ($0.03) = $0.06
      tracker.recordTokenUsage(
        makeUsage({ inputTokens: 10_000, outputTokens: 2_000, totalTokens: 12_000 }),
        'claude-sonnet-4',
      );

      // Opus: 10k input ($0.05) + 2k output ($0.05) = $0.10
      // claude-opus-4 → claude-opus-4-7: input=$5/MTok, output=$25/MTok
      tracker.recordTokenUsage(
        makeUsage({ inputTokens: 10_000, outputTokens: 2_000, totalTokens: 12_000 }),
        'claude-opus-4',
      );

      // Another Sonnet report: same as first = $0.06
      tracker.recordTokenUsage(
        makeUsage({ inputTokens: 10_000, outputTokens: 2_000, totalTokens: 12_000 }),
        'claude-sonnet-4',
      );

      const metrics = tracker.getMetrics();

      expect(Object.keys(metrics.costByModel)).toHaveLength(2);
      expect(metrics.costByModel['claude-sonnet-4']).toBeCloseTo(0.12, 4);
      expect(metrics.costByModel['claude-opus-4']).toBeCloseTo(0.1, 4);
      // Total should equal sum of models
      expect(metrics.sessionTotalCostUsd).toBeCloseTo(0.22, 4);
    });

    it('tracks thinking and cache tokens', () => {
      const tracker = new CostTracker();

      const usage = makeUsage({
        inputTokens: 1_000,
        outputTokens: 500,
        thinkingTokens: 2_000,
        cacheReadTokens: 3_000,
        cacheCreationTokens: 500,
        totalTokens: 7_000,
      });

      const breakdown = tracker.recordTokenUsage(usage, 'claude-sonnet-4');

      // claude-sonnet-4: thinking=$15/MTok, cacheRead=$0.3/MTok, cacheCreation=$3.75/MTok
      expect(breakdown.thinkingUsd).toBeCloseTo((2_000 * 15) / 1_000_000, 6);
      expect(breakdown.cacheReadUsd).toBeCloseTo((3_000 * 0.3) / 1_000_000, 6);
      expect(breakdown.cacheCreationUsd).toBeCloseTo((500 * 3.75) / 1_000_000, 6);

      const metrics = tracker.getMetrics();
      expect(metrics.totalThinkingTokens).toBe(2_000);
      expect(metrics.totalCacheReadTokens).toBe(3_000);
      expect(metrics.totalCacheCreationTokens).toBe(500);
    });

    it('sets model on metrics', () => {
      const tracker = new CostTracker();

      tracker.recordTokenUsage(makeUsage({ inputTokens: 100, totalTokens: 100 }), 'claude-opus-4');

      expect(tracker.getMetrics().model).toBe('claude-opus-4');
    });

    it('stores latest cost breakdown', () => {
      const tracker = new CostTracker();

      tracker.recordTokenUsage(
        makeUsage({ inputTokens: 1_000, totalTokens: 1_000 }),
        'claude-sonnet-4',
      );

      const metrics = tracker.getMetrics();
      expect(metrics.latestCostBreakdown).not.toBeNull();
      expect(metrics.latestCostBreakdown!.inputUsd).toBeCloseTo((1_000 * 3) / 1_000_000, 6);
    });
  });

  describe('recordEstimatedTokens()', () => {
    it('estimates ~1000 tokens from 4000 characters', () => {
      const tracker = new CostTracker();

      const breakdown = tracker.recordEstimatedTokens(4_000, 0, 'claude-sonnet-4');

      // 4000 / 4 = 1000 input tokens
      // cost: 1000 * 3 / 1_000_000 = 0.003
      expect(breakdown.inputUsd).toBeCloseTo(0.003, 6);
      expect(breakdown.outputUsd).toBe(0);

      const metrics = tracker.getMetrics();
      expect(metrics.totalInputTokens).toBe(1_000);
      expect(metrics.estimationCount).toBe(1);
      expect(metrics.reportCount).toBe(0);
    });

    it('estimates both input and output characters', () => {
      const tracker = new CostTracker();

      tracker.recordEstimatedTokens(2_000, 800, 'claude-sonnet-4');

      const metrics = tracker.getMetrics();
      // 2000/4 = 500 input, 800/4 = 200 output
      expect(metrics.totalInputTokens).toBe(500);
      expect(metrics.totalOutputTokens).toBe(200);
    });

    it('accumulated input+output tokens equal their sum (no double-rounding drift)', () => {
      const tracker = new CostTracker();

      // inputChars=1, outputChars=1: each rounds to 0 independently (0+0=0).
      // A naive re-round of the combined chars would give Math.round(2/4)=1,
      // producing a totalTokens that exceeds the sum of its components.
      // The fix pre-rounds into named variables so totalTokens = inputTokens + outputTokens.
      tracker.recordEstimatedTokens(1, 1, 'claude-sonnet-4');

      const metrics = tracker.getMetrics();
      // Both components round to 0; total must also be 0, not 1
      expect(metrics.totalInputTokens).toBe(0);
      expect(metrics.totalOutputTokens).toBe(0);
      expect(metrics.totalInputTokens + metrics.totalOutputTokens).toBe(0);
    });
  });

  describe('costPerLineOfCode', () => {
    it('computes $0.02/line for $2.00 cost and 100 lines', () => {
      const tracker = new CostTracker();

      // Generate $2.00 of cost
      // claude-sonnet-4: to get $2.00 total we need input cost + output cost = 2.00
      // Use: 400_000 input tokens at $3/MTok = $1.20, 53_333 output at $15/MTok ≈ $0.80
      // Simpler: just record multiple times to reach ~$2.00
      // 10k input + 2k output = $0.06 per report. 33.33 reports ≈ $2.00
      // Or use exact: 200_000 input at $3/MTok = $0.60, 93_333 output at $15/MTok = $1.40 ≈ $2.00
      // Cleanest: use a fixed known amount and scale
      const usage = makeUsage({
        inputTokens: 200_000,
        outputTokens: 93_334, // 93334 * 15/1M = 1.400010 → total ≈ 2.00001
        totalTokens: 293_334,
      });
      tracker.recordTokenUsage(usage, 'claude-sonnet-4');

      tracker.recordLinesChanged(100);

      const metrics = tracker.getMetrics();
      // Total cost ≈ $2.00, 100 lines → $0.02/line
      expect(metrics.costPerLineOfCode).toBeCloseTo(0.02, 2);
    });

    it('returns null when no lines changed', () => {
      const tracker = new CostTracker();

      tracker.recordTokenUsage(
        makeUsage({ inputTokens: 1_000, totalTokens: 1_000 }),
        'claude-sonnet-4',
      );

      expect(tracker.getMetrics().costPerLineOfCode).toBeNull();
    });
  });

  describe('getSubagentCostForDay', () => {
    it('buckets only subagent-attributed cost per local day', () => {
      const tracker = new CostTracker();
      const now = Date.now();
      const dayKey = localDateKey(now);
      // Parent event (no agentId) — must NOT land in the subagent day bucket.
      tracker.recordTokenUsage(
        makeUsage({ inputTokens: 100_000, totalTokens: 100_000 }),
        'claude-sonnet-4',
        { timestampMs: now } satisfies TokenRecordContext,
      );
      // Subagent event (agentId set) — SHOULD land in the subagent day bucket.
      tracker.recordTokenUsage(
        makeUsage({ inputTokens: 200_000, outputTokens: 100_000, totalTokens: 300_000 }),
        'claude-sonnet-4',
        { agentId: 'agent-1', timestampMs: now } satisfies TokenRecordContext,
      );

      const subToday = tracker.getSubagentCostForDay(dayKey);
      const allToday = tracker.getCostForDay(dayKey);
      // Subagent-day spend is positive but strictly less than the all-in day
      // total (which also includes the parent event).
      expect(subToday).toBeGreaterThan(0);
      expect(subToday).toBeLessThan(allToday);
      // With a single day, the subagent-day bucket equals the cumulative
      // subagent total — and the all-in day total is NOT double-counted.
      expect(subToday).toBeCloseTo(tracker.getSubagentMetrics().subagentUsd, 6);
    });

    it('returns 0 for a day with no subagent activity', () => {
      const tracker = new CostTracker();
      tracker.recordTokenUsage(
        makeUsage({ inputTokens: 1_000, totalTokens: 1_000 }),
        'claude-sonnet-4',
      );
      expect(tracker.getSubagentCostForDay(localDateKey(Date.now()))).toBe(0);
    });
  });

  describe('getMetrics() per-day cost buckets', () => {
    // These maps are persisted onto the session summary so the dashboard's
    // "Spend Today" can sum a session's real today-bucket instead of pro-rating
    // its lifetime total. They must reflect the same day-attribution the live
    // getCostForDay()/getSubagentCostForDay() accessors use.
    it('exposes costByDayUsd / subagentCostByDayUsd bucketed by transcript timestamp', () => {
      const tracker = new CostTracker();
      const now = Date.now();
      const todayKey = localDateKey(now);
      // A day well within the 48h late-arrival window so it is NOT dropped.
      const earlierMs = now - 12 * 60 * 60 * 1000;
      const earlierKey = localDateKey(earlierMs);

      // Parent spend today.
      tracker.recordTokenUsage(
        makeUsage({ inputTokens: 100_000, totalTokens: 100_000 }),
        'claude-sonnet-4',
        { timestampMs: now } satisfies TokenRecordContext,
      );
      // Subagent spend today.
      tracker.recordTokenUsage(
        makeUsage({ inputTokens: 50_000, outputTokens: 50_000, totalTokens: 100_000 }),
        'claude-sonnet-4',
        { agentId: 'agent-1', timestampMs: now } satisfies TokenRecordContext,
      );
      // Parent spend earlier (distinct day when run near midnight; otherwise
      // same key — either way the accessor and the map must agree).
      tracker.recordTokenUsage(
        makeUsage({ inputTokens: 30_000, totalTokens: 30_000 }),
        'claude-sonnet-4',
        { timestampMs: earlierMs } satisfies TokenRecordContext,
      );

      const m = tracker.getMetrics();
      // The serialized map must agree with the live per-day accessors.
      expect(m.costByDayUsd[todayKey]).toBeCloseTo(tracker.getCostForDay(todayKey), 6);
      expect(m.costByDayUsd[earlierKey]).toBeCloseTo(tracker.getCostForDay(earlierKey), 6);
      expect(m.subagentCostByDayUsd[todayKey]).toBeCloseTo(
        tracker.getSubagentCostForDay(todayKey),
        6,
      );
      // Subagent bucket is strictly less than the all-in bucket for the same day.
      expect(m.subagentCostByDayUsd[todayKey]).toBeLessThan(m.costByDayUsd[todayKey]!);
    });

    it('returns empty day maps for a tracker with no activity', () => {
      const m = new CostTracker().getMetrics();
      expect(m.costByDayUsd).toEqual({});
      expect(m.subagentCostByDayUsd).toEqual({});
    });
  });

  describe('costPerFileModified', () => {
    it('computes $0.50/file for $2.00 cost and 4 files', () => {
      const sessionTracker = new SessionTracker('test-session');
      const tracker = new CostTracker(sessionTracker);

      // Record 4 unique file writes in SessionTracker
      sessionTracker.recordToolCall(makeRecord({ toolName: 'Write', filePath: '/a.ts' }));
      sessionTracker.recordToolCall(makeRecord({ toolName: 'Write', filePath: '/b.ts' }));
      sessionTracker.recordToolCall(makeRecord({ toolName: 'Edit', filePath: '/c.ts' }));
      sessionTracker.recordToolCall(makeRecord({ toolName: 'Edit', filePath: '/d.ts' }));

      // Generate ~$2.00 of cost
      const usage = makeUsage({
        inputTokens: 200_000,
        outputTokens: 93_334,
        totalTokens: 293_334,
      });
      tracker.recordTokenUsage(usage, 'claude-sonnet-4');

      const metrics = tracker.getMetrics();
      expect(metrics.costPerFileModified).toBeCloseTo(0.5, 2);
    });

    it('returns null when no files written', () => {
      const sessionTracker = new SessionTracker('test-session');
      const tracker = new CostTracker(sessionTracker);

      tracker.recordTokenUsage(
        makeUsage({ inputTokens: 1_000, totalTokens: 1_000 }),
        'claude-sonnet-4',
      );

      expect(tracker.getMetrics().costPerFileModified).toBeNull();
    });

    it('returns null when no session tracker provided and cost exists', () => {
      const tracker = new CostTracker();

      tracker.recordTokenUsage(
        makeUsage({ inputTokens: 1_000, totalTokens: 1_000 }),
        'claude-sonnet-4',
      );

      expect(tracker.getMetrics().costPerFileModified).toBeNull();
    });
  });

  describe('costPerMillionTokens', () => {
    it('computes the blended session rate across input/output tokens', () => {
      const tracker = new CostTracker();

      // claude-sonnet-4: 500k*3/1M + 500k*15/1M = 1.5 + 7.5 = 9.0 for 1M tokens
      tracker.recordTokenUsage(
        makeUsage({ inputTokens: 500_000, outputTokens: 500_000, totalTokens: 1_000_000 }),
        'claude-sonnet-4',
      );

      expect(tracker.getMetrics().costPerMillionTokens).toBeCloseTo(9.0, 2);
    });

    it('returns null when no tokens have been reported', () => {
      const tracker = new CostTracker();
      expect(tracker.getMetrics().costPerMillionTokens).toBeNull();
    });

    it('includes thinking, cache-read, and cache-creation tokens in the blended denominator', () => {
      const tracker = new CostTracker();
      tracker.recordTokenUsage(
        makeUsage({
          inputTokens: 100_000,
          outputTokens: 50_000,
          thinkingTokens: 20_000,
          cacheReadTokens: 30_000,
          cacheCreationTokens: 10_000,
          totalTokens: 210_000,
        }),
        'claude-sonnet-4',
      );

      const metrics = tracker.getMetrics();
      const totalTokensAllTypes =
        metrics.totalInputTokens +
        metrics.totalOutputTokens +
        metrics.totalThinkingTokens +
        metrics.totalCacheReadTokens +
        metrics.totalCacheCreationTokens;

      expect(totalTokensAllTypes).toBe(210_000);
      expect(metrics.costPerMillionTokens).toBeCloseTo(
        (metrics.sessionTotalCostUsd! / totalTokensAllTypes) * 1_000_000,
        6,
      );
    });
  });

  describe('null fields when no data', () => {
    it('returns null for cost fields when no tokens reported', () => {
      const tracker = new CostTracker();
      const metrics = tracker.getMetrics();

      expect(metrics.sessionTotalCostUsd).toBeNull();
      expect(metrics.costPerLineOfCode).toBeNull();
      expect(metrics.costPerFileModified).toBeNull();
      expect(metrics.costPerMillionTokens).toBeNull();
      expect(metrics.model).toBeNull();
      expect(metrics.latestCostBreakdown).toBeNull();
      expect(metrics.reportCount).toBe(0);
      expect(metrics.estimationCount).toBe(0);
    });
  });

  describe('reset()', () => {
    it('clears all counters back to initial state', () => {
      const tracker = new CostTracker();

      tracker.recordTokenUsage(
        makeUsage({ inputTokens: 10_000, outputTokens: 2_000, totalTokens: 12_000 }),
        'claude-sonnet-4',
      );
      tracker.recordLinesChanged(50);

      tracker.reset('test-session');

      const metrics = tracker.getMetrics();
      expect(metrics.sessionTotalCostUsd).toBeNull();
      expect(metrics.totalInputTokens).toBe(0);
      expect(metrics.totalOutputTokens).toBe(0);
      expect(metrics.totalThinkingTokens).toBe(0);
      expect(metrics.totalCacheReadTokens).toBe(0);
      expect(metrics.totalCacheCreationTokens).toBe(0);
      expect(metrics.model).toBeNull();
      expect(metrics.reportCount).toBe(0);
      expect(metrics.estimationCount).toBe(0);
      expect(metrics.latestCostBreakdown).toBeNull();
      expect(metrics.costPerLineOfCode).toBeNull();
    });
  });

  // -------------------------------------------------------------------------
  // cost calculation edge cases
  // -------------------------------------------------------------------------

  describe('cost calculation edge cases', () => {
    it('unknown model name returns all-zero cost breakdown without crashing', () => {
      const tracker = new CostTracker();
      const breakdown = tracker.recordTokenUsage(
        makeUsage({ inputTokens: 10_000, outputTokens: 2_000, totalTokens: 12_000 }),
        'fictional-model-9000',
      );
      // Unknown model → ZERO_COST fallback; no NaN, no throw
      expect(breakdown.totalUsd).toBe(0);
      expect(breakdown.inputUsd).toBe(0);
      expect(breakdown.outputUsd).toBe(0);
      expect(Number.isNaN(breakdown.totalUsd)).toBe(false);
      // reportCount incremented → sessionTotalCostUsd is 0 (not null)
      const metrics = tracker.getMetrics();
      expect(metrics.sessionTotalCostUsd).toBe(0);
      expect(metrics.model).toBe('fictional-model-9000');
    });

    it('cache-read tokens are charged at 10% of the input rate (claude-sonnet-4)', () => {
      const tracker = new CostTracker();
      // 1M input ($3.00/MTok → $3.00) + 1M cache-read ($0.30/MTok → $0.30)
      const breakdown = tracker.recordTokenUsage(
        makeUsage({ inputTokens: 1_000_000, cacheReadTokens: 1_000_000, totalTokens: 1_000_000 }),
        'claude-sonnet-4',
      );
      expect(breakdown.inputUsd).toBeCloseTo(3.0, 6);
      expect(breakdown.cacheReadUsd).toBeCloseTo(0.3, 6);
      // Ratio: cache-read is exactly 10% of input for the same token count
      expect(breakdown.cacheReadUsd).toBeCloseTo(breakdown.inputUsd * 0.1, 6);
    });

    it('cache-creation tokens are charged at 125% of the input rate (claude-sonnet-4: $3.75 vs $3.00/MTok)', () => {
      const tracker = new CostTracker();
      // 1M input ($3.00/MTok → $3.00) + 1M cache-creation ($3.75/MTok → $3.75)
      const breakdown = tracker.recordTokenUsage(
        makeUsage({
          inputTokens: 1_000_000,
          cacheCreationTokens: 1_000_000,
          totalTokens: 1_000_000,
        }),
        'claude-sonnet-4',
      );
      expect(breakdown.inputUsd).toBeCloseTo(3.0, 6);
      expect(breakdown.cacheCreationUsd).toBeCloseTo(3.75, 6);
      // Ratio: cache-creation is 1.25× the input rate
      expect(breakdown.cacheCreationUsd).toBeCloseTo(breakdown.inputUsd * 1.25, 6);
    });

    it('three-model session produces correct per-model costByModel and session total', () => {
      const tracker = new CostTracker();

      // claude-sonnet-4: 10k input ($0.03) + 2k output ($0.03) = $0.06
      tracker.recordTokenUsage(
        makeUsage({ inputTokens: 10_000, outputTokens: 2_000, totalTokens: 12_000 }),
        'claude-sonnet-4',
      );
      // claude-opus-4 → claude-opus-4-7: 10k input ($0.05) + 2k output ($0.05) = $0.10
      tracker.recordTokenUsage(
        makeUsage({ inputTokens: 10_000, outputTokens: 2_000, totalTokens: 12_000 }),
        'claude-opus-4',
      );
      // claude-haiku-4-5: 10k input ($0.01) + 2k output ($0.01) = $0.02
      tracker.recordTokenUsage(
        makeUsage({ inputTokens: 10_000, outputTokens: 2_000, totalTokens: 12_000 }),
        'claude-haiku-4-5',
      );

      const metrics = tracker.getMetrics();
      expect(Object.keys(metrics.costByModel)).toHaveLength(3);
      expect(metrics.costByModel['claude-sonnet-4']).toBeCloseTo(0.06, 4);
      expect(metrics.costByModel['claude-opus-4']).toBeCloseTo(0.1, 4);
      expect(metrics.costByModel['claude-haiku-4-5']).toBeCloseTo(0.02, 4);
      // Session total equals the sum of per-model costs
      const modelSum = Object.values(metrics.costByModel).reduce((a, b) => a + b, 0);
      expect(metrics.sessionTotalCostUsd).toBeCloseTo(modelSum, 6);
    });

    it('char-based estimation path populates sessionTotalCostUsd when no self-reported tokens exist', () => {
      const tracker = new CostTracker();
      // Only estimation, no reportTokenUsage call
      tracker.recordEstimatedTokens(4_000, 1_000, 'claude-sonnet-4');

      const metrics = tracker.getMetrics();
      expect(metrics.reportCount).toBe(0);
      expect(metrics.estimationCount).toBe(1);
      // Estimation counts as hasData → sessionTotalCostUsd must be non-null
      expect(metrics.sessionTotalCostUsd).not.toBeNull();
      expect(metrics.sessionTotalCostUsd).toBeGreaterThan(0);
    });
  });

  describe('unpricedByModel', () => {
    it('counts calls and tokens for a model with no price, across repeated records', () => {
      const tracker = new CostTracker();
      tracker.recordTokenUsage(
        makeUsage({ inputTokens: 100, outputTokens: 50, totalTokens: 150 }),
        'claude-foo-9-9',
      );
      tracker.recordTokenUsage(
        makeUsage({ inputTokens: 10, cacheReadTokens: 5, totalTokens: 15 }),
        'claude-foo-9-9',
      );
      expect(tracker.getMetrics().unpricedByModel['claude-foo-9-9']).toEqual({
        calls: 2,
        tokens: 165,
      });
    });

    it('also counts a late-arrival event for an unpriced model', () => {
      const tracker = new CostTracker();
      tracker.recordTokenUsage(
        makeUsage({ inputTokens: 100, totalTokens: 100 }),
        'claude-foo-9-9',
        { timestampMs: Date.now() - 72 * 60 * 60 * 1000 },
      );
      expect(tracker.getMetrics().unpricedByModel['claude-foo-9-9']).toEqual({
        calls: 1,
        tokens: 100,
      });
    });

    it('does not flag a Bedrock ARN or provider-prefixed id that resolves to a priced model', () => {
      const tracker = new CostTracker();
      for (const model of [
        'arn:aws:bedrock:us-east-1:123456789012:inference-profile/us.anthropic.claude-sonnet-4-6',
        'us.anthropic.claude-sonnet-4-6',
      ]) {
        tracker.recordTokenUsage(
          makeUsage({ inputTokens: 100, outputTokens: 50, totalTokens: 150 }),
          model,
        );
      }
      expect(tracker.getMetrics().unpricedByModel).toEqual({});
    });

    it('is empty for a priced model', () => {
      const tracker = new CostTracker();
      tracker.recordTokenUsage(
        makeUsage({ inputTokens: 100, outputTokens: 50, totalTokens: 150 }),
        'claude-sonnet-5',
      );
      expect(tracker.getMetrics().unpricedByModel).toEqual({});
    });

    it('does not count an unpriced call that carries no tokens', () => {
      const tracker = new CostTracker();
      tracker.recordTokenUsage(makeUsage(), 'claude-foo-9-9');
      expect(tracker.getMetrics().unpricedByModel).toEqual({});
    });

    it('returns a fresh record each call', () => {
      const tracker = new CostTracker();
      tracker.recordTokenUsage(makeUsage({ inputTokens: 1, totalTokens: 1 }), 'claude-foo-9-9');
      const first = tracker.getMetrics().unpricedByModel;
      tracker.recordTokenUsage(makeUsage({ inputTokens: 1, totalTokens: 1 }), 'claude-foo-9-9');
      expect(first['claude-foo-9-9']?.calls).toBe(1);
    });

    it('reset() clears it', () => {
      const tracker = new CostTracker();
      tracker.recordTokenUsage(makeUsage({ inputTokens: 1, totalTokens: 1 }), 'claude-foo-9-9');
      tracker.reset('s');
      expect(tracker.getMetrics().unpricedByModel).toEqual({});
    });

    it('emits ai.cost.unpriced_calls per model with a model attribute', () => {
      const tracker = new CostTracker();
      tracker.recordTokenUsage(makeUsage({ inputTokens: 1, totalTokens: 1 }), 'claude-foo-9-9');
      tracker.recordTokenUsage(makeUsage({ inputTokens: 1, totalTokens: 1 }), 'claude-foo-9-9');
      tracker.recordTokenUsage(makeUsage({ inputTokens: 1, totalTokens: 1 }), 'claude-sonnet-5');
      const aggregator = new MetricAggregator();
      tracker.emitMetrics(aggregator);
      const unpriced = aggregator
        .harvest(60_000)
        .filter((m) => m.name === 'ai.cost.unpriced_calls');
      expect(unpriced).toHaveLength(1);
      expect(unpriced[0]?.attributes?.model).toBe('claude-foo-9-9');
      expect(JSON.stringify(unpriced[0])).toContain('2');
    });
  });

  describe('estimatedByModel', () => {
    it('does not count a family-priced call that carries no tokens', () => {
      const tracker = new CostTracker();
      tracker.recordTokenUsage(makeUsage(), 'claude-opus-5-9');
      expect(tracker.getMetrics().estimatedByModel).toEqual({});
    });

    it('counts a family-priced model, still adds its cost, and keeps it out of unpriced', () => {
      const tracker = new CostTracker();
      const usage = makeUsage({ inputTokens: 100, outputTokens: 50, totalTokens: 150 });
      tracker.recordTokenUsage(usage, 'claude-opus-5-9');
      tracker.recordTokenUsage(usage, 'claude-opus-5-9');
      const metrics = tracker.getMetrics();
      expect(metrics.estimatedByModel['claude-opus-5-9']).toEqual({
        calls: 2,
        tokens: 300,
        estimatedFrom: estimatedFromOf('claude-opus-5-9'),
      });
      expect(metrics.unpricedByModel).toEqual({});
      expect(metrics.sessionTotalCostUsd).toBeGreaterThan(0);
    });

    it('is empty for a table-priced model', () => {
      const tracker = new CostTracker();
      tracker.recordTokenUsage(makeUsage({ inputTokens: 1, totalTokens: 1 }), 'claude-sonnet-5');
      expect(tracker.getMetrics().estimatedByModel).toEqual({});
    });

    it('seeds additively and reset() clears it', () => {
      const tracker = new CostTracker();
      tracker.recordTokenUsage(makeUsage({ inputTokens: 10, totalTokens: 10 }), 'claude-opus-5-9');
      tracker.seedFromPersisted(
        makeSeed({
          totalInputTokens: 500,
          estimatedByModel: {
            'claude-opus-5-9': { calls: 3, tokens: 400, estimatedFrom: 'claude-opus-5' },
          },
        }),
      );
      // The live call's stand-in comes from the current pricing table, so it wins.
      expect(tracker.getMetrics().estimatedByModel).toEqual({
        'claude-opus-5-9': {
          calls: 4,
          tokens: 410,
          estimatedFrom: estimatedFromOf('claude-opus-5-9'),
        },
      });
      tracker.reset('s');
      expect(tracker.getMetrics().estimatedByModel).toEqual({});
    });

    it('emits ai.cost.estimated_calls with model and estimatedFrom attributes', () => {
      const tracker = new CostTracker();
      tracker.recordTokenUsage(makeUsage({ inputTokens: 1, totalTokens: 1 }), 'claude-opus-5-9');
      tracker.recordTokenUsage(makeUsage({ inputTokens: 1, totalTokens: 1 }), 'claude-sonnet-5');
      const aggregator = new MetricAggregator();
      tracker.emitMetrics(aggregator);
      const estimated = aggregator
        .harvest(60_000)
        .filter((m) => m.name === 'ai.cost.estimated_calls');
      expect(estimated).toHaveLength(1);
      expect(estimated[0]?.attributes?.model).toBe('claude-opus-5-9');
      expect(estimated[0]?.attributes?.estimatedFrom).toBe(estimatedFromOf('claude-opus-5-9'));
    });
  });

  describe('emitMetrics()', () => {
    it('records expected metric names to aggregator', () => {
      const tracker = new CostTracker();

      tracker.recordTokenUsage(
        makeUsage({ inputTokens: 10_000, outputTokens: 2_000, totalTokens: 12_000 }),
        'claude-sonnet-4',
      );
      tracker.recordLinesChanged(10);

      const aggregator = new MetricAggregator();
      tracker.emitMetrics(aggregator);

      const metrics = aggregator.harvest(60_000);
      const names = metrics.map((m) => m.name);

      expect(names).toContain('ai.cost.session_total_usd');
      expect(names).toContain('ai.cost.tokens_input');
      expect(names).toContain('ai.cost.tokens_output');
      expect(names).toContain('ai.cost.tokens_thinking');
      expect(names).toContain('ai.cost.tokens_cache_read');
      expect(names).toContain('ai.cost.cost_per_line_of_code');
      expect(names).toContain('ai.cost.report_count');
      expect(names).toContain('ai.cost.estimation_count');
    });

    it('never emits a per_million_tokens metric — it is derivable in NRQL from session_total_usd and the tokens_* counts already emitted', () => {
      const tracker = new CostTracker();

      tracker.recordTokenUsage(
        makeUsage({ inputTokens: 10_000, outputTokens: 2_000, totalTokens: 12_000 }),
        'claude-sonnet-4',
      );

      const aggregator = new MetricAggregator();
      tracker.emitMetrics(aggregator);

      const names = aggregator.harvest(60_000).map((m) => m.name);
      expect(names).not.toContain('ai.cost.per_million_tokens');
    });

    it('emits cost_per_file_modified when session tracker has file data', () => {
      const sessionTracker = new SessionTracker('test-session');
      const tracker = new CostTracker(sessionTracker);

      sessionTracker.recordToolCall(makeRecord({ toolName: 'Write', filePath: '/a.ts' }));
      tracker.recordTokenUsage(
        makeUsage({ inputTokens: 1_000, totalTokens: 1_000 }),
        'claude-sonnet-4',
      );

      const aggregator = new MetricAggregator();
      tracker.emitMetrics(aggregator);

      const names = aggregator.harvest(60_000).map((m) => m.name);
      expect(names).toContain('ai.cost.cost_per_file_modified');
    });

    it('includes model attribute on metrics', () => {
      const tracker = new CostTracker();

      tracker.recordTokenUsage(
        makeUsage({ inputTokens: 1_000, totalTokens: 1_000 }),
        'claude-sonnet-4',
      );

      const aggregator = new MetricAggregator();
      tracker.emitMetrics(aggregator);

      const metrics = aggregator.harvest(60_000);
      // All metrics should have the model attribute
      const costMetric = metrics.find((m) => m.name === 'ai.cost.session_total_usd');
      expect(costMetric?.attributes).toEqual(expect.objectContaining({ model: 'claude-sonnet-4' }));
    });
  });

  describe('cache health fields', () => {
    it('cacheHitRate is null when no token data', () => {
      const tracker = new CostTracker();
      expect(tracker.getMetrics().cacheHitRate).toBeNull();
      expect(tracker.getMetrics().totalCacheSavingsUsd).toBe(0);
    });

    it('cacheHitRate is null when only input/output tokens (no cache activity)', () => {
      const tracker = new CostTracker();
      tracker.recordTokenUsage(
        makeUsage({ inputTokens: 10_000, outputTokens: 2_000, totalTokens: 12_000 }),
        'claude-sonnet-4-6',
      );
      expect(tracker.getMetrics().cacheHitRate).toBeNull();
    });

    it('computes cacheHitRate correctly with cache reads', () => {
      const tracker = new CostTracker();
      tracker.recordTokenUsage(
        makeUsage({
          inputTokens: 3_000,
          outputTokens: 1_000,
          cacheReadTokens: 6_000,
          cacheCreationTokens: 1_000,
          totalTokens: 4_000,
        }),
        'claude-sonnet-4-6',
      );
      const metrics = tracker.getMetrics();
      // cacheHitRate = 6000 / (3000 + 6000 + 1000) = 0.6
      expect(metrics.cacheHitRate).toBeCloseTo(0.6, 5);
    });

    it('accumulates totalCacheSavingsUsd across multiple reports', () => {
      const tracker = new CostTracker();
      // Two identical reports with cache reads
      const usage = makeUsage({
        inputTokens: 1_000,
        outputTokens: 500,
        cacheReadTokens: 5_000,
        cacheCreationTokens: 0,
        totalTokens: 1_500,
      });
      tracker.recordTokenUsage(usage, 'claude-sonnet-4-6');
      tracker.recordTokenUsage(usage, 'claude-sonnet-4-6');
      // savingsFromCacheUsd should be > 0 and double that of a single report
      const after1 = new CostTracker();
      after1.recordTokenUsage(usage, 'claude-sonnet-4-6');
      const single = after1.getMetrics().totalCacheSavingsUsd;
      expect(tracker.getMetrics().totalCacheSavingsUsd).toBeCloseTo(single * 2, 8);
      expect(tracker.getMetrics().totalCacheSavingsUsd).toBeGreaterThan(0);
    });

    it('reset() clears cache savings and hit rate', () => {
      const tracker = new CostTracker();
      tracker.recordTokenUsage(
        makeUsage({ inputTokens: 1_000, cacheReadTokens: 2_000, totalTokens: 1_000 }),
        'claude-sonnet-4-6',
      );
      tracker.reset('test-session');
      expect(tracker.getMetrics().cacheHitRate).toBeNull();
      expect(tracker.getMetrics().totalCacheSavingsUsd).toBe(0);
    });
  });

  describe('per-day cost attribution', () => {
    // Each token event is bucketed by the *local* day at the moment it was
    // recorded. Without this bucket the dashboard's "Today Spend" credits
    // pre-midnight tokens to today when a session crosses midnight.
    it('attributes a token event to the local day at time of record', () => {
      const tracker = new CostTracker();
      const noonToday = new Date();
      noonToday.setHours(12, 0, 0, 0);
      jest.useFakeTimers().setSystemTime(noonToday);
      try {
        tracker.recordTokenUsage(
          makeUsage({ inputTokens: 1000, outputTokens: 500, totalTokens: 1500 }),
          'claude-sonnet-4',
        );
        const dayKey = `${noonToday.getFullYear()}-${String(noonToday.getMonth() + 1).padStart(2, '0')}-${String(noonToday.getDate()).padStart(2, '0')}`;
        expect(tracker.getCostForDay(dayKey)).toBeGreaterThan(0);
      } finally {
        jest.useRealTimers();
      }
    });

    it('keeps yesterday and today buckets separate when a session crosses midnight', () => {
      const tracker = new CostTracker();
      const yesterday11pm = new Date();
      yesterday11pm.setDate(yesterday11pm.getDate() - 1);
      yesterday11pm.setHours(23, 0, 0, 0);
      const today1am = new Date(yesterday11pm.getTime() + 2 * 3_600_000);
      const yKey = `${yesterday11pm.getFullYear()}-${String(yesterday11pm.getMonth() + 1).padStart(2, '0')}-${String(yesterday11pm.getDate()).padStart(2, '0')}`;
      const tKey = `${today1am.getFullYear()}-${String(today1am.getMonth() + 1).padStart(2, '0')}-${String(today1am.getDate()).padStart(2, '0')}`;

      jest.useFakeTimers();
      try {
        jest.setSystemTime(yesterday11pm);
        tracker.recordTokenUsage(
          makeUsage({ inputTokens: 1000, outputTokens: 500, totalTokens: 1500 }),
          'claude-sonnet-4',
        );
        const yesterdayCost = tracker.getCostForDay(yKey);
        expect(yesterdayCost).toBeGreaterThan(0);

        jest.setSystemTime(today1am);
        tracker.recordTokenUsage(
          makeUsage({ inputTokens: 2000, outputTokens: 1000, totalTokens: 3000 }),
          'claude-sonnet-4',
        );
        const todayCost = tracker.getCostForDay(tKey);
        expect(todayCost).toBeGreaterThan(0);

        // Today cost is roughly 2x yesterday (same model, 2x tokens). Crucial
        // assertion: yesterday's bucket did NOT grow when today's tokens landed.
        expect(tracker.getCostForDay(yKey)).toBe(yesterdayCost);
        expect(todayCost).toBeGreaterThan(yesterdayCost);
        expect(yesterdayCost + todayCost).toBeCloseTo(
          tracker.getMetrics().sessionTotalCostUsd ?? 0,
          10,
        );
      } finally {
        jest.useRealTimers();
      }
    });

    it('records first-activity-of-day so forecast can compute today-only burn rate', () => {
      const tracker = new CostTracker();
      const morning = new Date();
      morning.setHours(9, 0, 0, 0);
      const afternoon = new Date(morning.getTime() + 4 * 3_600_000);
      const dayKey = `${morning.getFullYear()}-${String(morning.getMonth() + 1).padStart(2, '0')}-${String(morning.getDate()).padStart(2, '0')}`;

      jest.useFakeTimers();
      try {
        jest.setSystemTime(morning);
        tracker.recordTokenUsage(
          makeUsage({ inputTokens: 100, outputTokens: 50, totalTokens: 150 }),
          'claude-sonnet-4',
        );
        const firstAt = tracker.getFirstActivityMsForDay(dayKey);
        expect(firstAt).toBe(morning.getTime());

        // A second event later the same day must NOT move first-activity
        // (otherwise the forecast denominator shrinks and rate spikes).
        jest.setSystemTime(afternoon);
        tracker.recordTokenUsage(
          makeUsage({ inputTokens: 100, outputTokens: 50, totalTokens: 150 }),
          'claude-sonnet-4',
        );
        expect(tracker.getFirstActivityMsForDay(dayKey)).toBe(morning.getTime());
      } finally {
        jest.useRealTimers();
      }
    });

    it('records first activity only for usage that costs something', () => {
      const tracker = new CostTracker();
      const firstSpend = Date.now() - 60 * 60 * 1000;
      const dayKey = localDateKey(firstSpend);
      const usage = makeUsage({ inputTokens: 1000, outputTokens: 500, totalTokens: 1500 });
      tracker.recordTokenUsage(usage, 'claude-foo-9-9', { timestampMs: firstSpend - 30 * 60_000 });
      tracker.recordTokenUsage(makeUsage(), 'claude-sonnet-4', {
        timestampMs: firstSpend - 20 * 60_000,
      });
      tracker.recordTokenUsage(usage, 'claude-sonnet-4', { timestampMs: firstSpend });
      expect(tracker.getFirstActivityMsForDay(dayKey)).toBe(firstSpend);
    });

    it('returns 0 for days with no recorded activity', () => {
      const tracker = new CostTracker();
      expect(tracker.getCostForDay('2026-01-01')).toBe(0);
      expect(tracker.getFirstActivityMsForDay('2026-01-01')).toBeNull();
    });

    it('clears day buckets on reset', () => {
      const tracker = new CostTracker();
      tracker.recordTokenUsage(
        makeUsage({ inputTokens: 1000, outputTokens: 500, totalTokens: 1500 }),
        'claude-sonnet-4',
      );
      const today = new Date();
      const dayKey = `${today.getFullYear()}-${String(today.getMonth() + 1).padStart(2, '0')}-${String(today.getDate()).padStart(2, '0')}`;
      expect(tracker.getCostForDay(dayKey)).toBeGreaterThan(0);

      tracker.reset('test-session');

      expect(tracker.getCostForDay(dayKey)).toBe(0);
      expect(tracker.getFirstActivityMsForDay(dayKey)).toBeNull();
    });
  });

  describe('PRD ctx — timestampMs override + per-run attribution', () => {
    it('honors ctx.timestampMs for day bucketing instead of Date.now()', () => {
      const tracker = new CostTracker();
      // Pick a timestamp from 2025-01-15 in local-day terms.
      const earlyTs = new Date(2025, 0, 15, 12, 0, 0).getTime();
      tracker.recordTokenUsage(
        makeUsage({ inputTokens: 10_000, outputTokens: 2_000, totalTokens: 12_000 }),
        'claude-sonnet-4',
        { timestampMs: earlyTs },
      );
      // Late-arrival window: a >48h backdated ts should NOT inflate today's bucket.
      const today = new Date();
      const todayKey = `${today.getFullYear()}-${String(today.getMonth() + 1).padStart(2, '0')}-${String(today.getDate()).padStart(2, '0')}`;
      // The 2025-01-15 ts is more than 48h ago, so it gets dropped from buckets.
      expect(tracker.getCostForDay('2025-01-15')).toBe(0);
      expect(tracker.getCostForDay(todayKey)).toBe(0);
      // …but session totals still update.
      expect(tracker.getMetrics().sessionTotalCostUsd).toBeGreaterThan(0);
    });

    it('attributes per-day spend to a backdated-but-recent timestamp', () => {
      const tracker = new CostTracker();
      // Use a timestamp 2h ago (within 48h window).
      const ts = Date.now() - 2 * 60 * 60 * 1000;
      tracker.recordTokenUsage(
        makeUsage({ inputTokens: 10_000, outputTokens: 2_000, totalTokens: 12_000 }),
        'claude-sonnet-4',
        { timestampMs: ts },
      );
      const dayKey = (() => {
        const d = new Date(ts);
        return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
      })();
      expect(tracker.getCostForDay(dayKey)).toBeGreaterThan(0);
      expect(tracker.getFirstActivityMsForDay(dayKey)).toBe(ts);
    });

    it('keeps the EARLIEST timestamp per day across multiple records', () => {
      const tracker = new CostTracker();
      const t1 = Date.now() - 2 * 60 * 60 * 1000;
      const t0 = t1 - 60 * 1000; // t0 is earlier
      tracker.recordTokenUsage(
        makeUsage({ inputTokens: 1000, outputTokens: 500, totalTokens: 1500 }),
        'claude-sonnet-4',
        { timestampMs: t1 },
      );
      tracker.recordTokenUsage(
        makeUsage({ inputTokens: 1000, outputTokens: 500, totalTokens: 1500 }),
        'claude-sonnet-4',
        { timestampMs: t0 },
      );
      const dayKey = (() => {
        const d = new Date(t0);
        return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
      })();
      expect(tracker.getFirstActivityMsForDay(dayKey)).toBe(t0);
    });

    it('records per-workflow-run cost when ctx.workflowRunId is present', () => {
      const tracker = new CostTracker();
      tracker.recordTokenUsage(
        makeUsage({ inputTokens: 10_000, outputTokens: 2_000, totalTokens: 12_000 }),
        'claude-sonnet-4',
        { workflowRunId: 'wf_abc' },
      );
      tracker.recordTokenUsage(
        makeUsage({ inputTokens: 5_000, outputTokens: 1_000, totalTokens: 6_000 }),
        'claude-sonnet-4',
        { workflowRunId: 'wf_abc' },
      );
      const cost = tracker.getCostForWorkflowRun('wf_abc');
      expect(cost).toBeGreaterThan(0);
      expect(tracker.getCostForWorkflowRun('wf_other')).toBe(0);
    });

    it('tracks subagentCostUsd and parentCostUsd via agentId split', () => {
      const tracker = new CostTracker();
      // No tokens recorded yet — both should be 0.
      expect(tracker.getSubagentMetrics().subagentUsd).toBe(0);
      expect(tracker.getSubagentMetrics().parentUsd).toBe(0);

      // agentId present → subagent bucket
      tracker.recordTokenUsage(
        makeUsage({ inputTokens: 10_000, outputTokens: 2_000, totalTokens: 12_000 }),
        'claude-sonnet-4',
        { workflowRunId: 'wf_a', agentId: 'agent-1' },
      );
      expect(tracker.getSubagentMetrics().subagentUsd).toBeGreaterThan(0);
      expect(tracker.getSubagentMetrics().parentUsd).toBe(0);

      // agentId absent → parent bucket
      tracker.recordTokenUsage(
        makeUsage({ inputTokens: 5_000, outputTokens: 1_000, totalTokens: 6_000 }),
        'claude-sonnet-4',
        { workflowRunId: 'wf_a' },
      );
      expect(tracker.getSubagentMetrics().parentUsd).toBeGreaterThan(0);
      // subagentSharePct should be between 0 and 100
      const pct = tracker.getSubagentMetrics().subagentSharePct;
      expect(pct).toBeGreaterThan(0);
      expect(pct).toBeLessThan(100);
      // reconciliationDeltaPct is null (not yet computed)
      expect(tracker.getSubagentMetrics().reconciliationDeltaPct).toBeNull();
    });

    it('reset() clears workflow-run cost and subagent totals', () => {
      const tracker = new CostTracker();
      tracker.recordTokenUsage(
        makeUsage({ inputTokens: 10_000, outputTokens: 2_000, totalTokens: 12_000 }),
        'claude-sonnet-4',
        { workflowRunId: 'wf_a' },
      );
      tracker.reset('test-session');
      expect(tracker.getCostForWorkflowRun('wf_a')).toBe(0);
      expect(tracker.getSubagentMetrics().subagentUsd).toBe(0);
      expect(tracker.getSubagentMetrics().parentUsd).toBe(0);
    });

    it('records last-mutation ms per day for cache invalidation', () => {
      const tracker = new CostTracker();
      const ts = Date.now() - 60 * 1000;
      tracker.recordTokenUsage(
        makeUsage({ inputTokens: 1000, outputTokens: 500, totalTokens: 1500 }),
        'claude-sonnet-4',
        { timestampMs: ts },
      );
      const dayKey = (() => {
        const d = new Date(ts);
        return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
      })();
      const last = tracker.getLastMutationMsForDay(dayKey);
      expect(last).not.toBeNull();
      expect(last!).toBeGreaterThanOrEqual(ts);
    });
  });
});

describe('rateMultiplier option', () => {
  it('defaults to no correction — costRateMultiplierApplied is 1', () => {
    const tracker = new CostTracker();
    expect(tracker.getMetrics().costRateMultiplierApplied).toBe(1);
  });

  it('scales every dollar field of the breakdown by the configured multiplier', () => {
    const tracker = new CostTracker(undefined, { rateMultiplier: 0.85 });

    const usage = makeUsage({ inputTokens: 10_000, outputTokens: 2_000, totalTokens: 12_000 });
    const breakdown = tracker.recordTokenUsage(usage, 'claude-sonnet-4');

    // Unscaled: input=0.03, output=0.03, total=0.06 (see the base test above)
    expect(breakdown.inputUsd).toBeCloseTo(0.03 * 0.85, 6);
    expect(breakdown.outputUsd).toBeCloseTo(0.03 * 0.85, 6);
    expect(breakdown.totalUsd).toBeCloseTo(0.06 * 0.85, 6);
  });

  it('applies the same factor to accumulated session totals and costByModel', () => {
    const tracker = new CostTracker(undefined, { rateMultiplier: 0.5 });

    tracker.recordTokenUsage(
      makeUsage({ inputTokens: 10_000, outputTokens: 2_000, totalTokens: 12_000 }),
      'claude-sonnet-4',
    );

    const metrics = tracker.getMetrics();
    expect(metrics.sessionTotalCostUsd).toBeCloseTo(0.03, 6); // 0.06 * 0.5
    expect(metrics.costByModel['claude-sonnet-4']).toBeCloseTo(0.03, 6);
    expect(metrics.costRateMultiplierApplied).toBe(0.5);
  });

  it('scales savingsFromCacheUsd by the same factor', () => {
    const unscaled = new CostTracker();
    const scaled = new CostTracker(undefined, { rateMultiplier: 0.4 });

    const usage = makeUsage({
      inputTokens: 1_000,
      outputTokens: 500,
      cacheReadTokens: 10_000,
      totalTokens: 1_500,
    });

    const unscaledBreakdown = unscaled.recordTokenUsage(usage, 'claude-sonnet-4');
    const scaledBreakdown = scaled.recordTokenUsage(usage, 'claude-sonnet-4');

    expect(unscaledBreakdown.savingsFromCacheUsd).toBeGreaterThan(0);
    expect(scaledBreakdown.savingsFromCacheUsd).toBeCloseTo(
      unscaledBreakdown.savingsFromCacheUsd * 0.4,
      6,
    );
  });

  it('a multiplier of 1 behaves identically to the default (no scaling branch)', () => {
    const tracker = new CostTracker(undefined, { rateMultiplier: 1 });
    const usage = makeUsage({ inputTokens: 10_000, outputTokens: 2_000, totalTokens: 12_000 });

    const breakdown = tracker.recordTokenUsage(usage, 'claude-sonnet-4');

    expect(breakdown.totalUsd).toBeCloseTo(0.06, 6);
    expect(tracker.getMetrics().costRateMultiplierApplied).toBe(1);
  });
});

// ---------------------------------------------------------------------------
// Subagent token support
// ---------------------------------------------------------------------------

/** Helper: produce a YYYY-MM-DD key from any epoch-ms value. */
function dayKeyFromMs(ms: number): string {
  const d = new Date(ms);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

describe('subagent token support', () => {
  it('ctx.timestampMs attributes cost to the correct dayKey (not Date.now())', () => {
    const tracker = new CostTracker();
    // Use a timestamp 6 hours ago — within the 48h window so it is not dropped.
    const sixHoursAgo = Date.now() - 6 * 60 * 60 * 1000;
    const ctx: TokenRecordContext = { timestampMs: sixHoursAgo };

    tracker.recordTokenUsage(
      makeUsage({ inputTokens: 1_000, outputTokens: 500, totalTokens: 1_500 }),
      'claude-sonnet-4',
      ctx,
    );

    const expectedDayKey = dayKeyFromMs(sixHoursAgo);
    expect(tracker.getCostForDay(expectedDayKey)).toBeGreaterThan(0);
    expect(tracker.getFirstActivityMsForDay(expectedDayKey)).toBe(sixHoursAgo);
  });

  it('cross-midnight: entries from yesterday go to yesterday bucket, today to today bucket', () => {
    const tracker = new CostTracker();

    // Build two timestamps around midnight using fake timers so the test is
    // date-independent: yesterday at 23:00 and today at 01:00.
    const yesterday11pm = new Date();
    yesterday11pm.setDate(yesterday11pm.getDate() - 1);
    yesterday11pm.setHours(23, 0, 0, 0);
    const today1am = new Date(yesterday11pm.getTime() + 2 * 3_600_000);

    const yKey = dayKeyFromMs(yesterday11pm.getTime());
    const tKey = dayKeyFromMs(today1am.getTime());

    jest.useFakeTimers();
    try {
      // Record a token event attributed to yesterday (fake wall clock at yesterday).
      jest.setSystemTime(yesterday11pm);
      tracker.recordTokenUsage(
        makeUsage({ inputTokens: 1_000, outputTokens: 500, totalTokens: 1_500 }),
        'claude-sonnet-4',
        { timestampMs: yesterday11pm.getTime() },
      );
      const yesterdayCost = tracker.getCostForDay(yKey);
      expect(yesterdayCost).toBeGreaterThan(0);

      // Record a token event attributed to today.
      jest.setSystemTime(today1am);
      tracker.recordTokenUsage(
        makeUsage({ inputTokens: 2_000, outputTokens: 1_000, totalTokens: 3_000 }),
        'claude-sonnet-4',
        { timestampMs: today1am.getTime() },
      );
      const todayCost = tracker.getCostForDay(tKey);
      expect(todayCost).toBeGreaterThan(0);

      // Yesterday's bucket must not have grown when today's tokens landed.
      expect(tracker.getCostForDay(yKey)).toBe(yesterdayCost);
      expect(todayCost).toBeGreaterThan(yesterdayCost);
    } finally {
      jest.useRealTimers();
    }
  });

  it('late arrival (>48h): day bucket skipped, session total still accumulates', () => {
    const tracker = new CostTracker();
    const oldTs = Date.now() - 49 * 60 * 60 * 1000; // 49h ago
    const ctx: TokenRecordContext = { timestampMs: oldTs };

    const breakdown = tracker.recordTokenUsage(
      makeUsage({ inputTokens: 10_000, outputTokens: 2_000, totalTokens: 12_000 }),
      'claude-sonnet-4',
      ctx,
    );

    // The CostBreakdown return value must be valid (not zeroed — cost is real).
    expect(breakdown.totalUsd).toBeGreaterThan(0);

    // Day bucket for the backdated key must remain 0 (rejected).
    const oldDayKey = dayKeyFromMs(oldTs);
    expect(tracker.getCostForDay(oldDayKey)).toBe(0);

    // Session-level total still captures the cost.
    expect(tracker.getMetrics().sessionTotalCostUsd).toBeGreaterThan(0);
    expect(tracker.getMetrics().reportCount).toBe(1);
  });

  it('late arrival (>48h): keeps the turn out of its workflow run', () => {
    const tracker = new CostTracker();
    tracker.recordTokenUsage(
      makeUsage({ inputTokens: 10_000, outputTokens: 2_000, totalTokens: 12_000 }),
      'claude-sonnet-4',
      { timestampMs: Date.now() - 49 * 60 * 60 * 1000, workflowRunId: 'wf-late', agentId: 'a1' },
    );
    expect(tracker.hasCostForWorkflowRun('wf-late')).toBe(false);
    expect(tracker.getTokensForWorkflowRun('wf-late')).toBe(0);
  });

  it('late arrival (>48h): totalCacheSavingsUsd still accumulates like every other session total', () => {
    const tracker = new CostTracker();
    const oldTs = Date.now() - 49 * 60 * 60 * 1000; // 49h ago
    const ctx: TokenRecordContext = { timestampMs: oldTs };

    // A cache-heavy usage shape guarantees savingsFromCacheUsd > 0 for a
    // real model (mirrors the 'accumulates totalCacheSavingsUsd' test above).
    tracker.recordTokenUsage(
      makeUsage({
        inputTokens: 1_000,
        outputTokens: 500,
        cacheReadTokens: 5_000,
        cacheCreationTokens: 0,
        totalTokens: 1_500,
      }),
      'claude-sonnet-4-6',
      ctx,
    );

    // Every other session-level total accumulates on the late-arrival path
    // (asserted by the sibling test above); totalCacheSavingsUsd must too.
    expect(tracker.getMetrics().totalCacheSavingsUsd).toBeGreaterThan(0);
  });

  it('ctx.agentId set → cost attributed to subagentCostUsd in getMetrics()', () => {
    const tracker = new CostTracker();
    tracker.recordTokenUsage(
      makeUsage({ inputTokens: 10_000, outputTokens: 2_000, totalTokens: 12_000 }),
      'claude-sonnet-4',
      { agentId: 'agent-abc' },
    );

    const metrics = tracker.getMetrics();
    expect(metrics.subagentCostUsd).toBeGreaterThan(0);
    expect(metrics.parentCostUsd).toBe(0);
  });

  it('ctx.agentId absent → cost attributed to parentCostUsd in getMetrics()', () => {
    const tracker = new CostTracker();
    tracker.recordTokenUsage(
      makeUsage({ inputTokens: 10_000, outputTokens: 2_000, totalTokens: 12_000 }),
      'claude-sonnet-4',
      { workflowRunId: 'wf_x' }, // workflowRunId present but no agentId
    );

    const metrics = tracker.getMetrics();
    expect(metrics.parentCostUsd).toBeGreaterThan(0);
    expect(metrics.subagentCostUsd).toBe(0);
  });

  it('subagentByAgentType carries per-category dollars priced per call, across models', () => {
    const tracker = new CostTracker();
    tracker.recordTokenUsage(
      makeUsage({ inputTokens: 10_000, cacheReadTokens: 100_000, totalTokens: 10_000 }),
      'claude-haiku-4-5',
      { agentId: 'agent-1', agentType: 'Explore' },
    );
    tracker.recordTokenUsage(
      makeUsage({ inputTokens: 10_000, cacheReadTokens: 100_000, totalTokens: 10_000 }),
      'claude-opus-4-5',
      { agentId: 'agent-2', agentType: 'Explore' },
    );

    const usd = tracker.getMetrics().subagentByAgentType['Explore']!.breakdownUsd!;

    expect(usd.inputUsd).toBeCloseTo(0.06, 10);
    expect(usd.cacheReadUsd).toBeCloseTo(0.06, 10);
    expect(usd.outputUsd).toBe(0);
    expect(usd.cacheCreationUsd).toBe(0);
  });

  it('ctx.agentId + ctx.agentType set → cost/tokens/count accumulate in subagentByAgentType[agentType]', () => {
    const tracker = new CostTracker();
    tracker.recordTokenUsage(
      makeUsage({ inputTokens: 10_000, outputTokens: 2_000, totalTokens: 12_000 }),
      'claude-sonnet-4',
      { agentId: 'agent-abc', agentType: 'general-purpose' },
    );
    tracker.recordTokenUsage(
      makeUsage({ inputTokens: 5_000, outputTokens: 1_000, totalTokens: 6_000 }),
      'claude-sonnet-4',
      { agentId: 'agent-def', agentType: 'general-purpose' },
    );
    tracker.recordTokenUsage(
      makeUsage({ inputTokens: 1_000, outputTokens: 500, totalTokens: 1_500 }),
      'claude-sonnet-4',
      { agentId: 'agent-ghi', agentType: 'Explore' },
    );

    const metrics = tracker.getMetrics();
    expect(metrics.subagentByAgentType).toHaveProperty('general-purpose');
    expect(metrics.subagentByAgentType).toHaveProperty('Explore');
    expect(metrics.subagentByAgentType['general-purpose']!.count).toBe(2);
    expect(metrics.subagentByAgentType['general-purpose']!.tokens).toBe(18_000);
    expect(metrics.subagentByAgentType['general-purpose']!.durationMs).toBe(0);
    expect(metrics.subagentByAgentType['general-purpose']!.costUsd).toBeGreaterThan(
      metrics.subagentByAgentType['Explore']!.costUsd,
    );
  });

  it('subagentByAgentType[agentType].breakdown accumulates per-category tokens across calls', () => {
    const tracker = new CostTracker();
    tracker.recordTokenUsage(
      makeUsage({
        inputTokens: 10_000,
        outputTokens: 2_000,
        cacheReadTokens: 500,
        cacheCreationTokens: 300,
        totalTokens: 12_000,
      }),
      'claude-sonnet-4',
      { agentId: 'agent-abc', agentType: 'general-purpose' },
    );
    tracker.recordTokenUsage(
      makeUsage({
        inputTokens: 5_000,
        outputTokens: 1_000,
        cacheReadTokens: 100,
        cacheCreationTokens: 50,
        totalTokens: 6_000,
      }),
      'claude-sonnet-4',
      { agentId: 'agent-def', agentType: 'general-purpose' },
    );

    const entry = tracker.getMetrics().subagentByAgentType['general-purpose']!;
    const breakdown = entry.breakdown;
    expect(breakdown).toEqual({
      inputTokens: 15_000,
      outputTokens: 3_000,
      cacheReadTokens: 600,
      cacheCreationTokens: 350,
    });
    expect(
      breakdown!.inputTokens +
        breakdown!.outputTokens +
        breakdown!.cacheReadTokens +
        breakdown!.cacheCreationTokens,
    ).toBe(entry.tokens);
  });

  it('ctx.agentId set but ctx.agentType absent → no entry added to subagentByAgentType', () => {
    const tracker = new CostTracker();
    tracker.recordTokenUsage(
      makeUsage({ inputTokens: 10_000, outputTokens: 2_000, totalTokens: 12_000 }),
      'claude-sonnet-4',
      { agentId: 'agent-abc' },
    );

    const metrics = tracker.getMetrics();
    expect(metrics.subagentByAgentType).toEqual({});
    expect(metrics.subagentCostUsd).toBeGreaterThan(0);
  });

  it('late arrival (>48h) with ctx.agentType: subagentByAgentType still accumulates', () => {
    const tracker = new CostTracker();
    const oldTs = Date.now() - 49 * 60 * 60 * 1000; // 49h ago

    tracker.recordTokenUsage(
      makeUsage({ inputTokens: 10_000, outputTokens: 2_000, totalTokens: 12_000 }),
      'claude-sonnet-4',
      { timestampMs: oldTs, agentId: 'agent-abc', agentType: 'general-purpose' },
    );

    const metrics = tracker.getMetrics();
    expect(metrics.subagentByAgentType['general-purpose']!.costUsd).toBeGreaterThan(0);
  });

  it('reset() clears subagentByAgentType', () => {
    const tracker = new CostTracker();
    tracker.recordTokenUsage(
      makeUsage({ inputTokens: 10_000, outputTokens: 2_000, totalTokens: 12_000 }),
      'claude-sonnet-4',
      { agentId: 'agent-abc', agentType: 'general-purpose' },
    );
    expect(tracker.getMetrics().subagentByAgentType).toHaveProperty('general-purpose');

    tracker.reset('session-1');

    expect(tracker.getMetrics().subagentByAgentType).toEqual({});
  });

  it('prompt of exactly HIGH_CONTEXT_TOKENS is NOT high context', () => {
    const tracker = new CostTracker();
    tracker.recordTokenUsage(
      makeUsage({ inputTokens: 150_000, outputTokens: 100, totalTokens: 150_100 }),
      'claude-sonnet-4',
    );

    expect(tracker.getMetrics().highContextCostUsd).toBe(0);
  });

  it('prompt of HIGH_CONTEXT_TOKENS + 1 IS high context', () => {
    const tracker = new CostTracker();
    tracker.recordTokenUsage(
      makeUsage({ inputTokens: 150_001, outputTokens: 100, totalTokens: 150_101 }),
      'claude-sonnet-4',
    );

    const metrics = tracker.getMetrics();
    expect(metrics.highContextCostUsd).toBeGreaterThan(0);
    expect(metrics.highContextCostUsd).toBe(metrics.sessionTotalCostUsd);
  });

  it('high-context threshold sums cacheReadTokens and cacheCreationTokens with inputTokens', () => {
    const tracker = new CostTracker();
    tracker.recordTokenUsage(
      makeUsage({
        inputTokens: 100_000,
        cacheReadTokens: 30_000,
        cacheCreationTokens: 20_001,
        outputTokens: 100,
        totalTokens: 150_101,
      }),
      'claude-sonnet-4',
    );

    expect(tracker.getMetrics().highContextCostUsd).toBeGreaterThan(0);
  });

  it('reset() clears highContextCostUsd', () => {
    const tracker = new CostTracker();
    tracker.recordTokenUsage(
      makeUsage({ inputTokens: 150_001, outputTokens: 100, totalTokens: 150_101 }),
      'claude-sonnet-4',
    );
    expect(tracker.getMetrics().highContextCostUsd).toBeGreaterThan(0);

    tracker.reset('session-1');

    expect(tracker.getMetrics().highContextCostUsd).toBe(0);
  });

  it('apiDurationMs is null until the first ctx.responseMs observation, then sums', () => {
    const tracker = new CostTracker();
    expect(tracker.getMetrics().apiDurationMs).toBeNull();

    tracker.recordTokenUsage(
      makeUsage({ inputTokens: 100, outputTokens: 100, totalTokens: 200 }),
      'claude-sonnet-4',
      { responseMs: 4_000 },
    );
    expect(tracker.getMetrics().apiDurationMs).toBe(4_000);

    tracker.recordTokenUsage(
      makeUsage({ inputTokens: 100, outputTokens: 100, totalTokens: 200 }),
      'claude-sonnet-4',
      { responseMs: 2_500 },
    );
    expect(tracker.getMetrics().apiDurationMs).toBe(6_500);
  });

  it('apiDurationMs stays unchanged when a token event carries no responseMs', () => {
    const tracker = new CostTracker();
    tracker.recordTokenUsage(
      makeUsage({ inputTokens: 100, outputTokens: 100, totalTokens: 200 }),
      'claude-sonnet-4',
      { responseMs: 4_000 },
    );
    tracker.recordTokenUsage(
      makeUsage({ inputTokens: 100, outputTokens: 100, totalTokens: 200 }),
      'claude-sonnet-4',
    );

    expect(tracker.getMetrics().apiDurationMs).toBe(4_000);
  });

  it('reset() clears apiDurationMs back to null', () => {
    const tracker = new CostTracker();
    tracker.recordTokenUsage(
      makeUsage({ inputTokens: 100, outputTokens: 100, totalTokens: 200 }),
      'claude-sonnet-4',
      { responseMs: 4_000 },
    );
    expect(tracker.getMetrics().apiDurationMs).toBe(4_000);

    tracker.reset('session-1');

    expect(tracker.getMetrics().apiDurationMs).toBeNull();
  });

  it('ctx.workflowRunId set → cost appears in costByWorkflowRunId[runId][dayKey]', () => {
    const tracker = new CostTracker();
    const ts = Date.now() - 30 * 60 * 1000; // 30 min ago
    const expectedDayKey = dayKeyFromMs(ts);

    tracker.recordTokenUsage(
      makeUsage({ inputTokens: 5_000, outputTokens: 1_000, totalTokens: 6_000 }),
      'claude-sonnet-4',
      { workflowRunId: 'wf_test_run', timestampMs: ts },
    );

    const metrics = tracker.getMetrics();
    expect(metrics.costByWorkflowRunId).toHaveProperty('wf_test_run');
    const runDays = metrics.costByWorkflowRunId['wf_test_run'];
    expect(runDays).toHaveProperty(expectedDayKey);
    expect(runDays![expectedDayKey]).toBeGreaterThan(0);
  });

  it("getTokensForWorkflowRun() sums each subagent's latest turn, matching the run rollup basis", () => {
    const tracker = new CostTracker();
    const turn = (agentId: string, runId: string, usage: ReturnType<typeof makeUsage>) =>
      tracker.recordTokenUsage(usage, 'claude-sonnet-4', { workflowRunId: runId, agentId });
    turn(
      'a1',
      'wf_a',
      makeUsage({
        inputTokens: 2,
        outputTokens: 53,
        cacheCreationTokens: 29_925,
        totalTokens: 29_980,
      }),
    );
    turn(
      'a1',
      'wf_a',
      makeUsage({
        inputTokens: 2,
        outputTokens: 37,
        cacheReadTokens: 35_852,
        cacheCreationTokens: 4_045,
        totalTokens: 39_936,
      }),
    );
    turn(
      'a2',
      'wf_a',
      makeUsage({
        inputTokens: 2,
        outputTokens: 102,
        cacheCreationTokens: 35_850,
        totalTokens: 35_954,
      }),
    );
    turn(
      'a2',
      'wf_a',
      makeUsage({
        inputTokens: 2,
        outputTokens: 11,
        cacheReadTokens: 35_850,
        cacheCreationTokens: 4_074,
        totalTokens: 39_937,
      }),
    );
    turn('b1', 'wf_b', makeUsage({ inputTokens: 70, outputTokens: 30, totalTokens: 100 }));

    expect(tracker.getTokensForWorkflowRun('wf_a')).toBe(79_873);
    expect(tracker.getTokensForWorkflowRun('wf_b')).toBe(100);
    expect(tracker.getTokensForWorkflowRun('wf_unknown')).toBe(0);
  });

  it('getTokensForWorkflowRun() reports 0 for a run restored from a checkpoint, even after live turns', () => {
    const tracker = new CostTracker();
    tracker.seedFromPersisted(
      makeSeed({
        totalCostUsd: 1,
        dayCostUsd: 1,
        costByWorkflowRunId: { wf_resumed: { '2026-08-14': 1 } },
      }),
    );
    tracker.recordTokenUsage(
      makeUsage({ inputTokens: 1_000, outputTokens: 500, totalTokens: 1_500 }),
      'claude-sonnet-4',
      { workflowRunId: 'wf_resumed' },
    );

    expect(tracker.getTokensForWorkflowRun('wf_resumed')).toBe(0);
  });

  it('getSubagentMetrics() returns correct subagent/parent split and share percentage', () => {
    const tracker = new CostTracker();

    // Subagent call: 10k input ($0.03) + 2k output ($0.03) = $0.06 on sonnet
    tracker.recordTokenUsage(
      makeUsage({ inputTokens: 10_000, outputTokens: 2_000, totalTokens: 12_000 }),
      'claude-sonnet-4',
      { agentId: 'sub-1' },
    );
    // Parent call: 5k input ($0.015) + 1k output ($0.015) = $0.03
    tracker.recordTokenUsage(
      makeUsage({ inputTokens: 5_000, outputTokens: 1_000, totalTokens: 6_000 }),
      'claude-sonnet-4',
    );

    const sub = tracker.getSubagentMetrics();
    expect(sub.subagentUsd).toBeCloseTo(0.06, 4);
    expect(sub.parentUsd).toBeCloseTo(0.03, 4);
    // 0.06 / (0.06 + 0.03) * 100 ≈ 66.7%
    expect(sub.subagentSharePct).toBeCloseTo(66.67, 1);
    expect(sub.reconciliationDeltaPct).toBeNull();
  });
});

// ---------------------------------------------------------------------------
// seedFromPersisted() — restart data-loss fix
// ---------------------------------------------------------------------------

function makeSeed(overrides?: Partial<CostTrackerSeed>): CostTrackerSeed {
  return {
    totalCostUsd: 0,
    subagentCostUsd: 0,
    parentCostUsd: 0,
    totalInputTokens: 0,
    totalOutputTokens: 0,
    totalThinkingTokens: 0,
    totalCacheReadTokens: 0,
    totalCacheCreationTokens: 0,
    totalCacheSavingsUsd: 0,
    costByModel: {},
    dayKey: localDateKey(),
    dayCostUsd: 0,
    daySubagentCostUsd: 0,
    costByWorkflowRunId: {},
    ...overrides,
  };
}

describe('seedFromPersisted()', () => {
  it('marks today changed only when the seed books spend on it', () => {
    const tracker = new CostTracker();
    tracker.seedFromPersisted(makeSeed({ totalCostUsd: 4, parentCostUsd: 4, dayCostUsd: 0 }));
    expect(tracker.getLastMutationMsForDay(localDateKey())).toBeNull();

    tracker.seedFromPersisted(makeSeed({ totalCostUsd: 1, parentCostUsd: 1, dayCostUsd: 1 }));
    expect(tracker.getLastMutationMsForDay(localDateKey())).not.toBeNull();
  });

  it('knows the cost of a workflow run the checkpoint booked at $0', () => {
    const tracker = new CostTracker();
    const base = { ...ZERO_TOTALS, costByWorkflowRunId: { runX: { [localDateKey()]: 0 } } };
    tracker.seedFromPersisted(makeSeed({ ledger: { entries: [], base } }));
    expect(tracker.hasCostForWorkflowRun('runX')).toBe(true);
    expect(tracker.getCostForWorkflowRun('runX')).toBe(0);
  });

  it('restores a fresh tracker from a persisted checkpoint at realistic multi-day scale', () => {
    const tracker = new CostTracker();

    tracker.seedFromPersisted(
      makeSeed({
        totalCostUsd: 56.02,
        subagentCostUsd: 0,
        parentCostUsd: 56.02,
        totalInputTokens: 143_758,
        totalOutputTokens: 383_743,
        totalCacheReadTokens: 171_800_083,
        totalCacheCreationTokens: 3_409_635,
        totalThinkingTokens: 0,
        costByModel: { 'claude-sonnet-5': 56.02 },
        dayCostUsd: 56.02,
      }),
    );

    const metrics = tracker.getMetrics();
    expect(metrics.sessionTotalCostUsd).toBeCloseTo(56.02, 4);
    expect(metrics.totalInputTokens).toBe(143_758);
    expect(metrics.totalOutputTokens).toBe(383_743);
    expect(metrics.totalCacheReadTokens).toBe(171_800_083);
    expect(metrics.totalCacheCreationTokens).toBe(3_409_635);
    expect(metrics.costByModel['claude-sonnet-5']).toBeCloseTo(56.02, 4);
    expect(tracker.getCostForDay(localDateKey())).toBeCloseTo(56.02, 4);
  });

  it('books seeded estimates on their own days once, and an exact report takes them off', () => {
    const tracker = new CostTracker();
    const today = localDateKey();
    const yesterday = localDateKey(Date.now() - 24 * 60 * 60 * 1000);
    tracker.seedFromPersisted(
      makeSeed({
        totalCostUsd: 5,
        parentCostUsd: 5,
        dayCostUsd: 3,
        byteEstimates: {
          costUsd: 2,
          inputTokens: 0,
          outputTokens: 0,
          costByModel: {},
          costByDayUsd: { [today]: 1, [yesterday]: 1 },
        },
      }),
    );
    expect(tracker.getCostForDay(today)).toBeCloseTo(3, 9);
    expect(tracker.getCostForDay(yesterday)).toBeCloseTo(1, 9);

    tracker.recordTokenUsage(
      {
        inputTokens: 0,
        outputTokens: 0,
        cacheReadTokens: 0,
        cacheCreationTokens: 0,
        thinkingTokens: 0,
        totalTokens: 0,
      },
      'claude-sonnet-5',
      { replacesEstimates: true },
    );
    expect(tracker.getMetrics().sessionTotalCostUsd).toBeCloseTo(3, 9);
    expect(tracker.getCostForDay(today)).toBeCloseTo(2, 9);
    expect(tracker.getCostForDay(yesterday)).toBe(0);
  });

  it('seeds unpricedByModel additively on top of live counts', () => {
    const tracker = new CostTracker();
    tracker.recordTokenUsage(makeUsage({ inputTokens: 10, totalTokens: 10 }), 'claude-foo-9-9');
    tracker.seedFromPersisted(
      makeSeed({
        totalInputTokens: 500,
        unpricedByModel: {
          'claude-foo-9-9': { calls: 3, tokens: 400 },
          'claude-bar-1': { calls: 1, tokens: 100 },
        },
      }),
    );
    expect(tracker.getMetrics().unpricedByModel).toEqual({
      'claude-foo-9-9': { calls: 4, tokens: 410 },
      'claude-bar-1': { calls: 1, tokens: 100 },
    });
  });

  it('adds on top of totals already recorded by this process, rather than overwriting', () => {
    const tracker = new CostTracker();
    tracker.recordTokenUsage(
      makeUsage({ inputTokens: 1_000, outputTokens: 500, totalTokens: 1_500 }),
      'claude-sonnet-4',
    );
    const beforeSeed = tracker.getMetrics().sessionTotalCostUsd!;

    tracker.seedFromPersisted(makeSeed({ totalCostUsd: 10, dayCostUsd: 10 }));

    expect(tracker.getMetrics().sessionTotalCostUsd).toBeCloseTo(beforeSeed + 10, 4);
  });

  it('books dayCostUsd/daySubagentCostUsd separately from the session-cumulative totals', () => {
    const tracker = new CostTracker();
    const yesterday = localDateKey(Date.now() - 86_400_000);

    // A persisted session whose $10 total is entirely from a prior day — the
    // caller (buildCostTrackerSeed) is expected to compute dayCostUsd as the
    // *today* portion only (0 here), even though the session-cumulative
    // total must still reflect the full $10.
    tracker.seedFromPersisted(
      makeSeed({
        totalCostUsd: 10,
        subagentCostUsd: 4,
        parentCostUsd: 6,
        dayKey: yesterday,
        dayCostUsd: 0,
        daySubagentCostUsd: 0,
      }),
    );

    expect(tracker.getMetrics().sessionTotalCostUsd).toBeCloseTo(10, 4);
    expect(tracker.getSubagentMetrics().subagentUsd).toBeCloseTo(4, 4);
    expect(tracker.getCostForDay(yesterday)).toBe(0);
    expect(tracker.getCostForDay(localDateKey())).toBe(0);
  });

  it('is a no-op for an all-zero seed (no persisted session found)', () => {
    const tracker = new CostTracker();
    tracker.seedFromPersisted(makeSeed());

    const metrics = tracker.getMetrics();
    expect(metrics.sessionTotalCostUsd).toBeNull();
    expect(metrics.reportCount).toBe(0);
  });

  it('makes sessionTotalCostUsd non-null even if no real activity has been recorded yet this process', () => {
    const tracker = new CostTracker();
    tracker.seedFromPersisted(makeSeed({ totalCostUsd: 3.1, dayCostUsd: 3.1 }));

    expect(tracker.getMetrics().sessionTotalCostUsd).toBeCloseTo(3.1, 4);
  });

  it('additively seeds costByWorkflowRunId from a persisted checkpoint', () => {
    const tracker = new CostTracker();
    tracker.recordTokenUsage(
      makeUsage({ inputTokens: 1_000, outputTokens: 500, totalTokens: 1_500 }),
      'claude-sonnet-4',
      { workflowRunId: 'wf_live_run' },
    );

    tracker.seedFromPersisted(
      makeSeed({
        totalCostUsd: 10,
        dayCostUsd: 10,
        costByWorkflowRunId: {
          wf_persisted_run: { '2026-08-13': 0.5, '2026-08-14': 1.25 },
        },
      }),
    );

    // The run this process already observed live is untouched...
    expect(tracker.getCostForWorkflowRun('wf_live_run')).toBeGreaterThan(0);
    // ...and the persisted run's total is restored, summed across its days.
    expect(tracker.getCostForWorkflowRun('wf_persisted_run')).toBeCloseTo(1.75, 4);
    expect(tracker.hasCostForWorkflowRun('wf_persisted_run')).toBe(true);
  });

  it('merges costByWorkflowRunId day-buckets for a run already partially observed by this process, same day', () => {
    const tracker = new CostTracker();
    tracker.recordTokenUsage(
      makeUsage({ inputTokens: 1_000, outputTokens: 500, totalTokens: 1_500 }),
      'claude-sonnet-4',
      { workflowRunId: 'wf_resumed_run' },
    );
    const liveCostBefore = tracker.getCostForWorkflowRun('wf_resumed_run');
    const today = localDateKey();

    tracker.seedFromPersisted(
      makeSeed({
        totalCostUsd: 2,
        dayCostUsd: 2,
        costByWorkflowRunId: { wf_resumed_run: { [today]: 2 } },
      }),
    );

    expect(tracker.getCostForWorkflowRun('wf_resumed_run')).toBeCloseTo(liveCostBefore + 2, 4);
    // Assert the actual day-bucket placement, not just the summed total —
    // a merge bug that filed the seeded amount under the wrong dayKey would
    // still pass the assertion above, since getCostForWorkflowRun() sums
    // across every day.
    const entries = [...tracker.iterCostByWorkflowRun()].filter(
      (e) => e.runId === 'wf_resumed_run',
    );
    expect(entries).toHaveLength(1);
    expect(entries[0]!.dayKey).toBe(today);
    expect(entries[0]!.usd).toBeCloseTo(liveCostBefore + 2, 4);
  });

  it('keeps a persisted run day-bucket separate from a different day already live-observed by this process', () => {
    const tracker = new CostTracker();
    const today = localDateKey();
    const otherDay = '2020-01-01'; // fixed past date used ONLY as a distinct key, not as "today" — never asserted to be relative to now

    tracker.recordTokenUsage(
      makeUsage({ inputTokens: 1_000, outputTokens: 500, totalTokens: 1_500 }),
      'claude-sonnet-4',
      { workflowRunId: 'wf_cross_day_run' },
    );
    const liveCostToday = tracker.getCostForWorkflowRun('wf_cross_day_run');

    tracker.seedFromPersisted(
      makeSeed({
        totalCostUsd: 5,
        dayCostUsd: 0, // the seed's day-portion for TODAY's costByDayUsd bucket is unrelated to this test
        costByWorkflowRunId: { wf_cross_day_run: { [otherDay]: 5 } },
      }),
    );

    const entries = [...tracker.iterCostByWorkflowRun()].filter(
      (e) => e.runId === 'wf_cross_day_run',
    );
    expect(entries).toHaveLength(2);
    const todayEntry = entries.find((e) => e.dayKey === today);
    const otherEntry = entries.find((e) => e.dayKey === otherDay);
    expect(todayEntry?.usd).toBeCloseTo(liveCostToday, 4);
    expect(otherEntry?.usd).toBeCloseTo(5, 4);
    // Total across both days still sums correctly.
    expect(tracker.getCostForWorkflowRun('wf_cross_day_run')).toBeCloseTo(liveCostToday + 5, 4);
  });
});

describe('priceUsage()', () => {
  const usage = makeUsage({ inputTokens: 10_000, outputTokens: 2_000, totalTokens: 12_000 });

  it('returns the same breakdown as recordTokenUsage without recording anything', () => {
    const tracker = new CostTracker();

    const priced = tracker.priceUsage(usage, 'claude-sonnet-4');

    expect(priced.totalUsd).toBeCloseTo(0.06, 6);
    expect(tracker.getMetrics().sessionTotalCostUsd).toBeNull();
    expect(tracker.getMetrics().reportCount).toBe(0);
  });

  it('applies the rate multiplier', () => {
    const tracker = new CostTracker(undefined, { rateMultiplier: 0.5 });

    expect(tracker.priceUsage(usage, 'claude-sonnet-4').totalUsd).toBeCloseTo(0.03, 6);
  });
});

describe('byte-estimate ledger', () => {
  const real = makeUsage({ inputTokens: 1_000, outputTokens: 500, totalTokens: 1_500 });
  const MODEL = 'claude-sonnet-4';
  const REPLAY = { replacesEstimates: true };

  it('removes the estimated share when the first real parent report arrives', () => {
    const tracker = new CostTracker();
    tracker.recordEstimatedTokens(4_000, 2_000, MODEL);
    tracker.recordEstimatedTokens(4_000, 2_000, MODEL);
    expect(tracker.getMetrics().sessionTotalCostUsd).toBeGreaterThan(0);

    const exact = tracker.recordTokenUsage(real, MODEL, REPLAY);

    const m = tracker.getMetrics();
    expect(m.sessionTotalCostUsd).toBeCloseTo(exact.totalUsd, 9);
    expect(m.parentCostUsd).toBeCloseTo(exact.totalUsd, 9);
    expect(m.totalInputTokens).toBe(1_000);
    expect(m.totalOutputTokens).toBe(500);
    expect(m.costByModel[MODEL]).toBeCloseTo(exact.totalUsd, 9);
    expect(Object.values(m.costByDayUsd).reduce((a, b) => a + b, 0)).toBeCloseTo(exact.totalUsd, 9);
  });

  it('retires an estimate the drain records after the turn that replaces it', () => {
    const tracker = new CostTracker();
    const toolCallMs = Date.now() - 60_000;
    // The tool call drained late: its estimate is recorded now, but the turn
    // that read its result happened right after the call.
    tracker.recordEstimatedTokens(4_000, 2_000, MODEL, toolCallMs);
    const exact = tracker.recordTokenUsage(real, MODEL, {
      ...REPLAY,
      timestampMs: toolCallMs + 1_000,
    });

    expect(tracker.getMetrics().sessionTotalCostUsd).toBeCloseTo(exact.totalUsd, 9);
  });

  it('keeps the estimate when no real report ever arrives', () => {
    const tracker = new CostTracker();
    const est = tracker.recordEstimatedTokens(4_000, 2_000, MODEL);

    expect(tracker.getMetrics().sessionTotalCostUsd).toBeCloseTo(est.totalUsd, 9);
  });

  it('keeps earlier estimates when a self-report arrives without the replay flag', () => {
    const tracker = new CostTracker();
    const est = tracker.recordEstimatedTokens(4_000, 2_000, MODEL);

    const reported = tracker.recordTokenUsage(real, MODEL);

    expect(tracker.getMetrics().sessionTotalCostUsd).toBeCloseTo(
      est.totalUsd + reported.totalUsd,
      9,
    );
  });

  it('does not discard parent estimates on a subagent report', () => {
    const tracker = new CostTracker();
    const est = tracker.recordEstimatedTokens(4_000, 2_000, MODEL);

    const sub = tracker.recordTokenUsage(real, MODEL, { agentId: 'agent-1' });

    expect(tracker.getMetrics().sessionTotalCostUsd).toBeCloseTo(est.totalUsd + sub.totalUsd, 9);
  });

  it('reports an all-zero ledger after a real report so a persisted copy is overwritten', () => {
    const tracker = new CostTracker();
    tracker.recordEstimatedTokens(4_000, 2_000, MODEL);
    tracker.recordTokenUsage(real, MODEL, REPLAY);

    expect(tracker.getMetrics().byteEstimates).toEqual({
      costUsd: 0,
      inputTokens: 0,
      outputTokens: 0,
      costByModel: {},
      costByDayUsd: {},
      unpricedByModel: {},
      estimatedByModel: {},
      unpricedByDay: {},
      estimatedByDay: {},
    });
  });

  it('omits the ledger for a session that never estimated', () => {
    const tracker = new CostTracker();
    tracker.recordTokenUsage(real, MODEL);

    expect(tracker.getMetrics().byteEstimates).toBeUndefined();
  });

  it('restores the ledger across a restart so the next real report still removes it', () => {
    const first = new CostTracker();
    const est = first.recordEstimatedTokens(4_000, 2_000, MODEL);
    const before = first.getMetrics();

    const second = new CostTracker();
    second.seedFromPersisted({
      totalCostUsd: est.totalUsd,
      subagentCostUsd: 0,
      parentCostUsd: est.totalUsd,
      totalInputTokens: before.totalInputTokens,
      totalOutputTokens: before.totalOutputTokens,
      totalThinkingTokens: 0,
      totalCacheReadTokens: 0,
      totalCacheCreationTokens: 0,
      totalCacheSavingsUsd: 0,
      costByModel: { [MODEL]: est.totalUsd },
      dayKey: Object.keys(before.costByDayUsd)[0] as string,
      dayCostUsd: est.totalUsd,
      daySubagentCostUsd: 0,
      costByWorkflowRunId: {},
      ...(before.byteEstimates && { byteEstimates: before.byteEstimates }),
    });

    const exact = second.recordTokenUsage(real, MODEL, REPLAY);

    expect(second.getMetrics().sessionTotalCostUsd).toBeCloseTo(exact.totalUsd, 9);
  });
});

describe('call counts and the byte-estimate ledger', () => {
  const real = makeUsage({ inputTokens: 1_000, outputTokens: 500, totalTokens: 1_500 });
  const UNPRICED = 'claude-foo-9-9';
  const todayKey = localDateKey(Date.now());

  it('takes the unpriced calls of byte estimates back out when a real report replaces them', () => {
    const tracker = new CostTracker();
    tracker.recordEstimatedTokens(4_000, 2_000, UNPRICED);
    tracker.recordEstimatedTokens(4_000, 2_000, UNPRICED);
    expect(tracker.getMetrics().unpricedByModel[UNPRICED]?.calls).toBe(2);

    tracker.recordTokenUsage(real, UNPRICED, { replacesEstimates: true });

    const m = tracker.getMetrics();
    expect(m.unpricedByModel[UNPRICED]).toEqual({ calls: 1, tokens: 1_500 });
    expect(m.unpricedByDay).toEqual({ [todayKey]: { [UNPRICED]: { calls: 1, tokens: 1_500 } } });
  });

  it('takes the estimated-price calls of byte estimates back out too', () => {
    const tracker = new CostTracker();
    tracker.recordEstimatedTokens(4_000, 2_000, 'claude-opus-5-9');
    expect(Object.keys(tracker.getMetrics().estimatedByModel)).toEqual(['claude-opus-5-9']);

    tracker.recordTokenUsage(real, 'claude-sonnet-4', { replacesEstimates: true });

    expect(tracker.getMetrics().estimatedByModel).toEqual({});
    expect(tracker.getMetrics().estimatedByDay).toEqual({});
  });

  it('keeps the calls of a self-report that does not replace the estimates', () => {
    const tracker = new CostTracker();
    tracker.recordEstimatedTokens(4_000, 2_000, UNPRICED);
    tracker.recordTokenUsage(real, UNPRICED);
    expect(tracker.getMetrics().unpricedByModel[UNPRICED]?.calls).toBe(2);
  });

  it('keeps exact calls recorded before the replay', () => {
    const tracker = new CostTracker();
    tracker.recordTokenUsage(real, UNPRICED, { agentId: 'sub-1' });
    tracker.recordEstimatedTokens(4_000, 2_000, UNPRICED);

    tracker.recordTokenUsage(real, UNPRICED, { replacesEstimates: true });

    expect(tracker.getMetrics().unpricedByModel[UNPRICED]?.calls).toBe(2);
  });

  it('removes the calls after a restart that restored the ledger', () => {
    const first = new CostTracker();
    first.recordEstimatedTokens(4_000, 2_000, UNPRICED);

    const second = new CostTracker();
    second.seedFromPersisted(seedOf(first.getMetrics()));
    expect(second.getMetrics().unpricedByModel[UNPRICED]?.calls).toBe(1);

    second.recordTokenUsage(real, 'claude-sonnet-4', { replacesEstimates: true });

    expect(second.getMetrics().unpricedByModel).toEqual({});
  });

  it('removes the estimated-price calls after a restart that restored the ledger', () => {
    const first = new CostTracker();
    first.recordEstimatedTokens(4_000, 2_000, 'claude-opus-5-9');
    const second = new CostTracker();
    second.seedFromPersisted(seedOf(first.getMetrics()));
    expect(Object.keys(second.getMetrics().estimatedByModel)).toEqual(['claude-opus-5-9']);

    second.recordTokenUsage(real, 'claude-sonnet-4', { replacesEstimates: true });

    expect(second.getMetrics().estimatedByModel).toEqual({});
    expect(second.getMetrics().estimatedByDay).toEqual({});
  });

  it('takes back an unpriced estimate that counted no input tokens', () => {
    const tracker = new CostTracker();
    tracker.recordEstimatedTokens(1, 4_000, UNPRICED);

    tracker.recordTokenUsage(
      makeUsage({ inputTokens: 10, outputTokens: 10, totalTokens: 20 }),
      UNPRICED,
      { replacesEstimates: true },
    );

    const m = tracker.getMetrics();
    expect(m.unpricedByModel).toEqual({ [UNPRICED]: { calls: 1, tokens: 20 } });
    expect(m.totalOutputTokens).toBe(10);
  });

  it('keeps totals and days in step for a ledger with counts but no day split', () => {
    const tracker = new CostTracker();
    tracker.seedFromPersisted({
      totalCostUsd: 0,
      subagentCostUsd: 0,
      parentCostUsd: 0,
      totalInputTokens: 200,
      totalOutputTokens: 0,
      totalThinkingTokens: 0,
      totalCacheReadTokens: 0,
      totalCacheCreationTokens: 0,
      totalCacheSavingsUsd: 0,
      costByModel: {},
      costByWorkflowRunId: {},
      dayKey: todayKey,
      dayCostUsd: 0,
      daySubagentCostUsd: 0,
      unpricedByModel: { [UNPRICED]: { calls: 3, tokens: 300 } },
      unpricedByDay: { [todayKey]: { [UNPRICED]: { calls: 3, tokens: 300 } } },
      byteEstimates: {
        costUsd: 0,
        inputTokens: 200,
        outputTokens: 0,
        costByModel: {},
        costByDayUsd: {},
        unpricedByModel: { [UNPRICED]: { calls: 2, tokens: 200 } },
      },
      hadExactReport: false,
    });

    tracker.recordTokenUsage(
      makeUsage({ inputTokens: 10, outputTokens: 10, totalTokens: 20 }),
      UNPRICED,
      { replacesEstimates: true },
    );

    const m = tracker.getMetrics();
    expect(m.unpricedByModel).toEqual({ [UNPRICED]: { calls: 2, tokens: 120 } });
    expect(m.unpricedByDay).toEqual({ [todayKey]: { [UNPRICED]: { calls: 2, tokens: 120 } } });
  });

  function seedOf(before: ReturnType<CostTracker['getMetrics']>): CostTrackerSeed {
    return {
      totalCostUsd: 0,
      subagentCostUsd: 0,
      parentCostUsd: 0,
      totalInputTokens: before.totalInputTokens,
      totalOutputTokens: before.totalOutputTokens,
      totalThinkingTokens: 0,
      totalCacheReadTokens: 0,
      totalCacheCreationTokens: 0,
      totalCacheSavingsUsd: 0,
      costByModel: {},
      dayKey: todayKey,
      dayCostUsd: 0,
      daySubagentCostUsd: 0,
      costByWorkflowRunId: {},
      unpricedByModel: before.unpricedByModel,
      estimatedByModel: before.estimatedByModel,
      unpricedByDay: before.unpricedByDay,
      estimatedByDay: before.estimatedByDay,
      ...(before.byteEstimates !== undefined && { byteEstimates: before.byteEstimates }),
      hadExactReport: false,
    };
  }
});

describe('call counts by day', () => {
  const UNPRICED = 'claude-foo-9-9';

  it('buckets each call under the day of its transcript timestamp', () => {
    const tracker = new CostTracker();
    const now = Date.now();
    const yesterdayMs = localStartOfDay(now) - 60_000;
    tracker.recordTokenUsage(makeUsage({ inputTokens: 10, totalTokens: 10 }), UNPRICED, {
      timestampMs: yesterdayMs,
    });
    tracker.recordTokenUsage(makeUsage({ inputTokens: 20, totalTokens: 20 }), UNPRICED, {
      timestampMs: now,
    });

    const m = tracker.getMetrics();
    expect(m.unpricedByModel[UNPRICED]).toEqual({ calls: 2, tokens: 30 });
    expect(m.unpricedByDay).toEqual({
      [localDateKey(yesterdayMs)]: { [UNPRICED]: { calls: 1, tokens: 10 } },
      [localDateKey(now)]: { [UNPRICED]: { calls: 1, tokens: 20 } },
    });
  });

  it('counts a late arrival in the totals but in no day', () => {
    const tracker = new CostTracker();
    tracker.recordTokenUsage(makeUsage({ inputTokens: 10, totalTokens: 10 }), UNPRICED, {
      timestampMs: Date.now() - 72 * 60 * 60 * 1000,
    });
    const m = tracker.getMetrics();
    expect(m.unpricedByModel[UNPRICED]?.calls).toBe(1);
    expect(m.unpricedByDay).toEqual({});
  });

  it('books a checkpoint written before day buckets to the seed day', () => {
    const tracker = new CostTracker();
    tracker.seedFromPersisted({
      totalCostUsd: 1,
      subagentCostUsd: 0,
      parentCostUsd: 1,
      totalInputTokens: 10,
      totalOutputTokens: 0,
      totalThinkingTokens: 0,
      totalCacheReadTokens: 0,
      totalCacheCreationTokens: 0,
      totalCacheSavingsUsd: 0,
      costByModel: {},
      dayKey: '2026-11-06',
      dayCostUsd: 1,
      daySubagentCostUsd: 0,
      costByWorkflowRunId: {},
      unpricedByModel: { [UNPRICED]: { calls: 3, tokens: 30 } },
    });
    expect(tracker.getMetrics().unpricedByDay).toEqual({
      '2026-11-06': { [UNPRICED]: { calls: 3, tokens: 30 } },
    });
  });
});

describe('getOwnMetrics()', () => {
  const MODEL = 'claude-sonnet-4';
  const turn = makeUsage({ inputTokens: 2_000, outputTokens: 400, totalTokens: 2_400 });
  const REPLAY = { replacesEstimates: true };

  const savedSessionOf = (tracker: CostTracker): FullSessionSummary =>
    buildSessionSummary({
      sessionTracker: new SessionTracker('sess-own'),
      costTracker: tracker,
      developer: 'dev',
    });

  it('leaves a restored session out of the restarted process own cost', () => {
    const before = new CostTracker();
    before.recordTokenUsage(makeUsage({ inputTokens: 1_000, cacheReadTokens: 9_000 }), MODEL);
    before.recordEstimatedTokens(8_000, 2_000, MODEL);
    const saved = savedSessionOf(before);

    const after = new CostTracker();
    after.seedFromPersisted(buildCostTrackerSeed(saved));
    const ownTurn = after.recordTokenUsage(turn, MODEL);

    const own = after.getOwnMetrics();
    expect(own.sessionTotalCostUsd).toBeCloseTo(ownTurn.totalUsd, 12);
    expect(own.totalInputTokens).toBe(2_000);
    expect(own.totalOutputTokens).toBe(400);
    expect(own.costByModel).toEqual({ [MODEL]: ownTurn.totalUsd });
    expect(own.costByDayUsd).toEqual({ [localDateKey()]: ownTurn.totalUsd });
    expect(own.reportCount).toBe(1);
    expect(own.estimationCount).toBe(0);
    expect(own.byteEstimates).toBeUndefined();
    expect(own.cacheHitRate).toBeNull();
    expect(after.getMetrics().sessionTotalCostUsd).toBeCloseTo(
      (saved.estimatedCostUsd ?? 0) + ownTurn.totalUsd,
      12,
    );
  });

  it('reports no cost of its own before the process records anything', () => {
    const before = new CostTracker();
    before.recordTokenUsage(turn, MODEL, { workflowRunId: 'wf-1' });
    const after = new CostTracker();
    after.seedFromPersisted(buildCostTrackerSeed(savedSessionOf(before)));

    const own = after.getOwnMetrics();
    expect(own.sessionTotalCostUsd).toBeNull();
    expect(own.totalInputTokens).toBe(0);
    expect(own.costByModel).toEqual({});
    expect(own.costByDayUsd).toEqual({});
    expect(own.costByWorkflowRunId).toEqual({});
    expect(after.getMetrics().sessionTotalCostUsd).toBeGreaterThan(0);
  });

  it('keeps only its own estimates in its own ledger until a replay takes them out', () => {
    const before = new CostTracker();
    before.recordEstimatedTokens(40_000, 8_000, MODEL);
    const after = new CostTracker();
    after.seedFromPersisted(buildCostTrackerSeed(savedSessionOf(before)));
    const estimate = after.recordEstimatedTokens(4_000, 2_000, MODEL);

    expect(after.getOwnMetrics().byteEstimates?.costUsd).toBeCloseTo(estimate.totalUsd, 12);
    expect(after.getOwnMetrics().sessionTotalCostUsd).toBeCloseTo(estimate.totalUsd, 12);

    const exact = after.recordTokenUsage(turn, MODEL, REPLAY);

    const own = after.getOwnMetrics();
    expect(own.sessionTotalCostUsd).toBeCloseTo(exact.totalUsd, 12);
    expect(own.byteEstimates?.costUsd).toBe(0);
    expect(after.getMetrics().sessionTotalCostUsd).toBeCloseTo(exact.totalUsd, 12);
  });

  it('drops every estimate, seeded ones included, and keeps its exact cost once marked retracted', () => {
    const before = new CostTracker();
    before.recordEstimatedTokens(40_000, 8_000, MODEL);
    const after = new CostTracker();
    after.seedFromPersisted(buildCostTrackerSeed(savedSessionOf(before)));
    after.recordEstimatedTokens(4_000, 2_000, MODEL);
    const exact = after.recordTokenUsage(turn, MODEL);

    after.markRetracted();

    expect(after.hasRetractedEstimates()).toBe(true);
    for (const metrics of [after.getMetrics(), after.getOwnMetrics()]) {
      expect(metrics.sessionTotalCostUsd).toBeCloseTo(exact.totalUsd, 12);
      expect(metrics.totalInputTokens).toBe(2_000);
      expect(metrics.byteEstimates?.costUsd ?? 0).toBe(0);
    }
  });

  it('anchors its own first spend today when the seed has none', () => {
    const tracker = new CostTracker();
    tracker.seedFromPersisted(
      makeSeed({ totalCostUsd: 2, parentCostUsd: 2, totalInputTokens: 10, dayCostUsd: 2 }),
    );
    const at = Date.now();
    tracker.recordTokenUsage(turn, MODEL, { timestampMs: at });

    expect(tracker.getOwnMetrics().firstActivityByDayMs).toEqual({ [localDateKey(at)]: at });
    expect(tracker.getMetrics().firstActivityByDayMs).toEqual({});
  });

  it('totals the seed and its own records, and keeps the seed out of its own share', () => {
    const tracker = new CostTracker();
    tracker.seedFromPersisted(
      makeSeed({ totalCostUsd: 0.1, parentCostUsd: 0.1, totalInputTokens: 1 }),
    );
    const small = makeUsage({ inputTokens: 100, totalTokens: 100 });
    const first = tracker.recordTokenUsage(small, MODEL).totalUsd;
    const second = tracker.recordTokenUsage(small, MODEL).totalUsd;

    expect(tracker.getMetrics().sessionTotalCostUsd).toBeCloseTo(0.1 + first + second, 12);
    expect(tracker.getOwnMetrics().sessionTotalCostUsd).toBeCloseTo(first + second, 12);
  });

  it('forgets its own cost on reset', () => {
    const tracker = new CostTracker();
    tracker.recordTokenUsage(turn, MODEL);
    tracker.reset('sess-own');
    expect(tracker.getOwnMetrics().sessionTotalCostUsd).toBeNull();
    expect(tracker.getOwnMetrics().costByModel).toEqual({});
  });
});

describe('CostTracker.getOwnUsageLedger()', () => {
  const MODEL_ID = 'claude-sonnet-4-5-20250929';
  const ownIds = (tracker: CostTracker): string[] => {
    const persisted = tracker.getOwnUsageLedger();
    return persisted ? decodeUsageLedger(persisted).entries.map((e) => e.id) : [];
  };

  it('holds only the calls this tracker recorded, not a seeded copy of the session', () => {
    const seeded = new CostTracker();
    seeded.recordUsage(makeUsage(), MODEL_ID, { usageId: 'msg_seeded' });
    const tracker = new CostTracker();
    tracker.seedFromPersisted({
      ...makeSeed(),
      ledger: decodeUsageLedger(seeded.getUsageLedger()!),
    });
    tracker.recordUsage(makeUsage(), MODEL_ID, { usageId: 'msg_own' });
    // A call the seed already holds is not this tracker's to save again.
    tracker.recordUsage(makeUsage(), MODEL_ID, { usageId: 'msg_seeded' });

    expect(ownIds(tracker)).toEqual(['msg_own']);
  });

  it('leaves out the estimates markRetracted retired, and keeps later ones', () => {
    jest.useFakeTimers();
    try {
      jest.setSystemTime(new Date(2026, 2, 1, 10));
      const tracker = new CostTracker();
      tracker.recordEstimatedTokens(4000, 1000, MODEL_ID);
      jest.setSystemTime(new Date(2026, 2, 1, 10, 1));
      tracker.markRetracted();
      jest.setSystemTime(new Date(2026, 2, 1, 10, 2));
      tracker.recordEstimatedTokens(4000, 1000, MODEL_ID);

      expect(ownIds(tracker)).toHaveLength(1);
      expect(tracker.getOwnMetrics().byteEstimates?.inputTokens).toBe(1000);
      expect(tracker.getMetrics().byteEstimates?.inputTokens).toBe(1000);
    } finally {
      jest.useRealTimers();
    }
  });
});

describe('CostTracker.hasRetractedEstimates()', () => {
  it('stays retracted after more estimates, until reset', () => {
    const tracker = new CostTracker();
    tracker.recordEstimatedTokens(4000, 1000, 'claude-sonnet-4-5-20250929');
    tracker.recordTokenUsage(makeUsage(), 'claude-sonnet-4-5-20250929', {
      replacesEstimates: true,
    });
    tracker.recordEstimatedTokens(4000, 1000, 'claude-sonnet-4-5-20250929');
    expect(tracker.hasRetractedEstimates()).toBe(true);

    tracker.reset('sess-1');

    expect(tracker.hasRetractedEstimates()).toBe(false);
  });

  it('does not retract on a subagent report', () => {
    const tracker = new CostTracker();
    tracker.recordEstimatedTokens(4000, 1000, 'claude-sonnet-4-5-20250929');
    tracker.recordTokenUsage(makeUsage(), 'claude-sonnet-4-5-20250929', {
      replacesEstimates: true,
      agentId: 'agent-1',
    });

    expect(tracker.hasRetractedEstimates()).toBe(false);
  });
});
