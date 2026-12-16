import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { jest, describe, it, expect, beforeEach, afterEach } from '@jest/globals';
import {
  handleReportTokens,
  REPORT_TOKENS_TOOL,
  handleGetPromptCacheHealth,
  handleGetBudgetStatus,
  handleGetCostForecast,
  COST_FORECAST_TOOL,
  handleGetCostBreakdown,
  registerCostTools,
} from './cost-tools.js';
import { CostTracker } from '../metrics/cost-tracker.js';
import { CursorAdapter } from '../platforms/cursor-adapter.js';
import { estimatedFromOf } from '../__test-utils__/estimated-from.js';
import { BudgetTracker } from '../metrics/budget-tracker.js';
import { SessionResumeTracker } from '../metrics/session-resume-tracker.js';
import { localDateKey } from '../lib/date.js';
import { buildCostForecastFromInputs } from '../metrics/cost-forecast.js';
import type { TokenReport } from './cost-tools.js';
import type { CostMetrics } from '../metrics/cost-tracker.js';

let stderrSpy: ReturnType<typeof jest.spyOn>;
let tempDir: string | undefined;

beforeEach(() => {
  stderrSpy = jest.spyOn(console, 'error').mockImplementation(() => undefined);
});

afterEach(() => {
  stderrSpy.mockRestore();
  if (tempDir) rmSync(tempDir, { recursive: true, force: true });
  tempDir = undefined;
});

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe('REPORT_TOKENS_TOOL', () => {
  it('has expected name and required fields', () => {
    expect(REPORT_TOKENS_TOOL.name).toBe('nr_observe_report_tokens');
    expect(REPORT_TOKENS_TOOL.inputSchema.required).toEqual([
      'input_tokens',
      'output_tokens',
      'model',
    ]);
    expect(REPORT_TOKENS_TOOL.annotations.readOnlyHint).toBe(false);
  });
});

describe('handleReportTokens() request ids', () => {
  const REPORT: TokenReport = { input_tokens: 1_000, output_tokens: 100, model: 'claude-sonnet-4' };
  const bodyOf = (result: ReturnType<typeof handleReportTokens>) =>
    JSON.parse(result.content[0]!.text) as Record<string, unknown>;
  const recordTranscriptTurn = (tracker: CostTracker, usageId: string): void => {
    tracker.recordTokenUsage(
      {
        inputTokens: 1_000,
        outputTokens: 100,
        thinkingTokens: 0,
        cacheReadTokens: 0,
        cacheCreationTokens: 0,
        totalTokens: 1_100,
      },
      'claude-sonnet-4',
      { replacesEstimates: true, usageId },
    );
  };

  it('counts a response the transcript already reported once when its id is passed', () => {
    const tracker = new CostTracker();
    recordTranscriptTurn(tracker, 'msg_1');
    const before = tracker.getMetrics().sessionTotalCostUsd;

    const body = bodyOf(handleReportTokens(tracker, { ...REPORT, request_id: 'msg_1' }));

    expect(body).toMatchObject({ recorded: false, reason: 'duplicate_request_id' });
    expect(tracker.getMetrics().sessionTotalCostUsd).toBe(before);
  });

  it('ignores an id-less report once the session is costed from its transcript', () => {
    const tracker = new CostTracker();
    recordTranscriptTurn(tracker, 'msg_1');
    const before = tracker.getMetrics().sessionTotalCostUsd;

    const body = bodyOf(handleReportTokens(tracker, REPORT));

    expect(body).toMatchObject({ recorded: false, reason: 'already_counted_from_transcript' });
    expect(tracker.getMetrics().sessionTotalCostUsd).toBe(before);
  });

  it('counts id-less reports when no watcher covers the session', () => {
    const tracker = new CostTracker();
    handleReportTokens(tracker, REPORT);
    handleReportTokens(tracker, REPORT);
    expect(tracker.getMetrics().reportCount).toBe(2);
  });

  it('counts a report whose id the transcript does not hold', () => {
    const tracker = new CostTracker();
    recordTranscriptTurn(tracker, 'msg_1');
    const body = bodyOf(handleReportTokens(tracker, { ...REPORT, request_id: 'req_other' }));
    expect(body.recorded).toBe(true);
    expect(tracker.getMetrics().reportCount).toBe(2);
  });

  it('rejects a malformed request id', () => {
    const result = handleReportTokens(new CostTracker(), { ...REPORT, request_id: 'a b' });
    expect(result.isError).toBe(true);
  });
});

describe('handleReportTokens()', () => {
  it('records token usage and returns cost data', () => {
    const tracker = new CostTracker();
    const args: TokenReport = {
      input_tokens: 10_000,
      output_tokens: 2_000,
      model: 'claude-sonnet-4',
    };

    const result = handleReportTokens(tracker, args);

    expect(result.content).toHaveLength(1);
    expect(result.content[0].type).toBe('text');

    const body = JSON.parse(result.content[0].text);
    expect(body.recorded).toBe(true);
    expect(body.model).toBe('claude-sonnet-4');
    // claude-sonnet-4: 10k*3/1M + 2k*15/1M = 0.03+0.03 = 0.06
    expect(body.cost_this_report_usd).toBeCloseTo(0.06, 6);
    expect(body.session_total_cost_usd).toBeCloseTo(0.06, 6);
  });

  it('accumulates across multiple calls', () => {
    const tracker = new CostTracker();

    handleReportTokens(tracker, {
      input_tokens: 10_000,
      output_tokens: 2_000,
      model: 'claude-sonnet-4',
    });

    const result = handleReportTokens(tracker, {
      input_tokens: 5_000,
      output_tokens: 1_000,
      model: 'claude-sonnet-4',
    });

    const body = JSON.parse(result.content[0].text);
    // Second report: 5k*3/1M + 1k*15/1M = 0.015+0.015 = 0.03
    expect(body.cost_this_report_usd).toBeCloseTo(0.03, 6);
    // Session total: 0.06 + 0.03 = 0.09
    expect(body.session_total_cost_usd).toBeCloseTo(0.09, 6);
  });

  it('handles optional thinking and cache tokens', () => {
    const tracker = new CostTracker();
    const args: TokenReport = {
      input_tokens: 1_000,
      output_tokens: 500,
      thinking_tokens: 2_000,
      cache_read_tokens: 3_000,
      cache_creation_tokens: 500,
      model: 'claude-sonnet-4',
    };

    const result = handleReportTokens(tracker, args);
    const body = JSON.parse(result.content[0].text);

    expect(body.recorded).toBe(true);
    expect(body.cost_this_report_usd).toBeGreaterThan(0);

    // Verify tracker state includes all token types
    const metrics = tracker.getMetrics();
    expect(metrics.totalThinkingTokens).toBe(2_000);
    expect(metrics.totalCacheReadTokens).toBe(3_000);
    expect(metrics.totalCacheCreationTokens).toBe(500);
  });

  it('totalTokens excludes cache tokens to match Anthropic dashboard convention', () => {
    const tracker = new CostTracker();
    const args: TokenReport = {
      input_tokens: 1_000,
      output_tokens: 500,
      thinking_tokens: 200,
      cache_read_tokens: 3_000,
      cache_creation_tokens: 400,
      model: 'claude-sonnet-4',
    };

    handleReportTokens(tracker, args);

    const metrics = tracker.getMetrics();
    // totalTokens should be input + output + thinking only (not cache)
    expect(metrics.totalInputTokens + metrics.totalOutputTokens + metrics.totalThinkingTokens).toBe(
      1_700,
    );
    // Cache tokens are still tracked individually for accurate cost calculation
    expect(metrics.totalCacheReadTokens).toBe(3_000);
    expect(metrics.totalCacheCreationTokens).toBe(400);
  });

  it('defaults optional tokens to 0', () => {
    const tracker = new CostTracker();
    const args: TokenReport = {
      input_tokens: 1_000,
      output_tokens: 500,
      model: 'claude-sonnet-4',
    };

    handleReportTokens(tracker, args);

    const metrics = tracker.getMetrics();
    expect(metrics.totalThinkingTokens).toBe(0);
    expect(metrics.totalCacheReadTokens).toBe(0);
    expect(metrics.totalCacheCreationTokens).toBe(0);
  });

  // token clamping and model truncation
  describe('unbounded token validation', () => {
    it('clamps negative token counts to 0', () => {
      const tracker = new CostTracker();
      handleReportTokens(tracker, { input_tokens: -999, output_tokens: -1, model: 'x' });
      const metrics = tracker.getMetrics();
      expect(metrics.totalInputTokens).toBe(0);
      expect(metrics.totalOutputTokens).toBe(0);
    });

    it('clamps token counts above 10_000_000 to 10_000_000', () => {
      const tracker = new CostTracker();
      handleReportTokens(tracker, {
        input_tokens: 999_999_999,
        output_tokens: 500_000_000,
        model: 'x',
      });
      const metrics = tracker.getMetrics();
      expect(metrics.totalInputTokens).toBe(10_000_000);
      expect(metrics.totalOutputTokens).toBe(10_000_000);
    });

    it('floors fractional token counts to integers', () => {
      const tracker = new CostTracker();
      handleReportTokens(tracker, { input_tokens: 1000.9, output_tokens: 500.1, model: 'x' });
      const metrics = tracker.getMetrics();
      expect(metrics.totalInputTokens).toBe(1000);
      expect(metrics.totalOutputTokens).toBe(500);
    });

    it('clamps NaN token counts to 0', () => {
      const tracker = new CostTracker();
      handleReportTokens(tracker, { input_tokens: NaN, output_tokens: NaN, model: 'x' });
      const metrics = tracker.getMetrics();
      expect(metrics.totalInputTokens).toBe(0);
      expect(metrics.totalOutputTokens).toBe(0);
    });

    it('truncates model string longer than 256 chars', () => {
      const tracker = new CostTracker();
      const longModel = 'a'.repeat(300);
      const result = handleReportTokens(tracker, {
        input_tokens: 100,
        output_tokens: 50,
        model: longModel,
      });
      const body = JSON.parse(result.content[0].text);
      expect(body.model.length).toBe(256);
    });
  });
});

// ---------------------------------------------------------------------------
// handleGetCostBreakdown
// ---------------------------------------------------------------------------

describe('handleGetCostBreakdown()', () => {
  it('includes cost_per_million_tokens in the response', () => {
    const tracker = new CostTracker();
    handleReportTokens(tracker, {
      input_tokens: 500_000,
      output_tokens: 500_000,
      model: 'claude-sonnet-4',
    });

    const result = handleGetCostBreakdown(tracker);
    const body = JSON.parse(result.content[0].text);

    expect(body.cost_per_million_tokens).toBeCloseTo(9.0, 2);
  });

  it('returns null cost_per_million_tokens when no tokens reported', () => {
    const tracker = new CostTracker();
    const result = handleGetCostBreakdown(tracker);
    const body = JSON.parse(result.content[0].text);

    expect(body.cost_per_million_tokens).toBeNull();
  });

  it('lists models Preflight cannot price in unpriced_models', () => {
    const tracker = new CostTracker();
    handleReportTokens(tracker, {
      input_tokens: 1000,
      output_tokens: 1000,
      model: 'claude-sonnet-4',
    });
    handleReportTokens(tracker, { input_tokens: 1000, output_tokens: 1000, model: 'gw-mystery' });

    const body = JSON.parse(handleGetCostBreakdown(tracker).content[0].text);

    expect(body.unpriced_models).toEqual(['gw-mystery']);
  });

  it('includes rate_multiplier_applied, defaulting to 1', () => {
    const tracker = new CostTracker();
    const result = handleGetCostBreakdown(tracker);
    const body = JSON.parse(result.content[0].text);

    expect(body.rate_multiplier_applied).toBe(1);
  });

  it('reflects a configured rateMultiplier in rate_multiplier_applied and total_usd', () => {
    const tracker = new CostTracker(undefined, { rateMultiplier: 0.85 });
    handleReportTokens(tracker, {
      input_tokens: 500_000,
      output_tokens: 500_000,
      model: 'claude-sonnet-4',
    });

    const result = handleGetCostBreakdown(tracker);
    const body = JSON.parse(result.content[0].text);

    expect(body.rate_multiplier_applied).toBe(0.85);
    expect(body.total_usd).toBeCloseTo(9.0 * 0.85, 2);
  });

  it('includes by_agent_type breakdown from subagent token usage', () => {
    const tracker = new CostTracker();
    tracker.recordTokenUsage(
      {
        inputTokens: 10_000,
        outputTokens: 2_000,
        thinkingTokens: 0,
        cacheReadTokens: 0,
        cacheCreationTokens: 0,
        totalTokens: 12_000,
      },
      'claude-sonnet-4',
      { agentId: 'agent-1', agentType: 'general-purpose' },
    );

    const result = handleGetCostBreakdown(tracker);
    const body = JSON.parse(result.content[0].text);

    expect(body.by_agent_type).toHaveProperty('general-purpose');
    expect(body.by_agent_type['general-purpose']).toBeGreaterThan(0);
  });

  it('returns an empty by_agent_type when no subagent token usage has ctx.agentType', () => {
    const tracker = new CostTracker();
    const result = handleGetCostBreakdown(tracker);
    const body = JSON.parse(result.content[0].text);

    expect(body.by_agent_type).toEqual({});
  });

  it('reports calls on a model with no price in unpriced_by_model', () => {
    const tracker = new CostTracker();
    handleReportTokens(tracker, {
      input_tokens: 1_000,
      output_tokens: 200,
      model: 'claude-foo-9-9',
    });
    handleReportTokens(tracker, {
      input_tokens: 1_000,
      output_tokens: 200,
      model: 'claude-sonnet-4',
    });

    const body = JSON.parse(handleGetCostBreakdown(tracker).content[0].text);

    expect(body.unpriced_by_model).toEqual({ 'claude-foo-9-9': { calls: 1, tokens: 1_200 } });
  });

  it('reports family-priced calls in estimated_by_model', () => {
    const tracker = new CostTracker();
    handleReportTokens(tracker, {
      input_tokens: 1_000,
      output_tokens: 200,
      model: 'claude-opus-5-9',
    });

    const body = JSON.parse(handleGetCostBreakdown(tracker).content[0].text);

    expect(body.estimated_by_model).toEqual({
      'claude-opus-5-9': {
        calls: 1,
        tokens: 1_200,
        estimatedFrom: estimatedFromOf('claude-opus-5-9'),
      },
    });
    expect(body.unpriced_by_model).toEqual({});
  });
});

// ---------------------------------------------------------------------------
// handleGetPromptCacheHealth
// ---------------------------------------------------------------------------

describe('handleGetPromptCacheHealth()', () => {
  function makeTracker(overrides?: Partial<CostMetrics>): CostTracker {
    const tracker = new CostTracker();
    // Inject via recordTokenUsage to set real state — but for handler tests
    // we need precise control, so spy on getMetrics instead.
    jest.spyOn(tracker, 'getMetrics').mockReturnValue({
      sessionTotalCostUsd: null,
      costByModel: {},
      costPerLineOfCode: null,
      costPerFileModified: null,
      costPerMillionTokens: null,
      model: null,
      totalInputTokens: 0,
      totalOutputTokens: 0,
      totalThinkingTokens: 0,
      totalCacheReadTokens: 0,
      totalCacheCreationTokens: 0,
      cacheHitRate: null,
      totalCacheSavingsUsd: 0,
      reportCount: 0,
      estimationCount: 0,
      latestCostBreakdown: null,
      subagentCostUsd: 0,
      parentCostUsd: 0,
      costByWorkflowRunId: {},
      costByDayUsd: {},
      firstActivityByDayMs: {},
      subagentCostByDayUsd: {},
      unpricedByModel: {},
      estimatedByModel: {},
      unpricedByDay: {},
      estimatedByDay: {},
      subagentByAgentType: {},
      highContextCostUsd: 0,
      apiDurationMs: null,
      costRateMultiplierApplied: 1,
      ...overrides,
    } satisfies CostMetrics);
    return tracker;
  }

  it('returns no_cache_activity status when cacheHitRate is null and no cache tokens', () => {
    const tracker = makeTracker({ reportCount: 3 });
    const result = handleGetPromptCacheHealth(tracker);
    const body = JSON.parse(result.content[0].text);
    expect(body.status).toBe('no_cache_activity');
    expect(body.recommendation).toMatch(/No cache activity detected/);
  });

  it('returns excellent status for hit rate >= 0.6', () => {
    const tracker = makeTracker({
      totalInputTokens: 2_000,
      totalCacheReadTokens: 6_000,
      totalCacheCreationTokens: 2_000,
      totalThinkingTokens: 0,
      cacheHitRate: 0.6,
      totalCacheSavingsUsd: 0.12,
      reportCount: 5,
    });
    const result = handleGetPromptCacheHealth(tracker);
    const body = JSON.parse(result.content[0].text);
    expect(body.status).toBe('excellent');
    expect(body.cache_hit_rate_pct).toBe(60);
  });

  it('returns needs_attention status for hit rate < 0.3', () => {
    const tracker = makeTracker({
      totalInputTokens: 9_000,
      totalCacheReadTokens: 500,
      totalCacheCreationTokens: 500,
      totalThinkingTokens: 0,
      cacheHitRate: 0.05,
      totalCacheSavingsUsd: 0.001,
      reportCount: 5,
    });
    const result = handleGetPromptCacheHealth(tracker);
    const body = JSON.parse(result.content[0].text);
    expect(body.status).toBe('needs_attention');
    expect(body.recommendation).toMatch(/restructure/i);
  });

  it('returns can_improve status for hit rate 0.3–0.59', () => {
    const tracker = makeTracker({
      totalInputTokens: 5_000,
      totalCacheReadTokens: 3_000,
      totalCacheCreationTokens: 2_000,
      totalThinkingTokens: 0,
      cacheHitRate: 0.3,
      totalCacheSavingsUsd: 0.05,
      reportCount: 5,
    });
    const result = handleGetPromptCacheHealth(tracker);
    const body = JSON.parse(result.content[0].text);
    expect(body.status).toBe('can_improve');
  });

  it('recommends a generic "instruction file", not a hardcoded CLAUDE.md reference', () => {
    const tracker = makeTracker({
      totalInputTokens: 5_000,
      totalCacheReadTokens: 3_000,
      totalCacheCreationTokens: 2_000,
      totalThinkingTokens: 0,
      cacheHitRate: 0.3,
      totalCacheSavingsUsd: 0.05,
      reportCount: 5,
    });
    const result = handleGetPromptCacheHealth(tracker);
    const body = JSON.parse(result.content[0].text);

    expect(body.recommendation).not.toContain('CLAUDE.md');
    expect(body.recommendation).toContain('instruction file');
  });

  it('includes total_savings_usd and token counts', () => {
    const tracker = makeTracker({
      totalInputTokens: 3_000,
      totalCacheReadTokens: 6_000,
      totalCacheCreationTokens: 1_000,
      totalThinkingTokens: 0,
      cacheHitRate: 0.6,
      totalCacheSavingsUsd: 0.25,
      reportCount: 3,
    });
    const result = handleGetPromptCacheHealth(tracker);
    const body = JSON.parse(result.content[0].text);
    expect(body.total_savings_usd).toBe(0.25);
    expect(body.total_cache_read_tokens).toBe(6_000);
    expect(body.total_cache_creation_tokens).toBe(1_000);
  });
});

// ---------------------------------------------------------------------------
// handleGetBudgetStatus
// ---------------------------------------------------------------------------

describe('handleGetBudgetStatus()', () => {
  it('returns the budget tracker status as JSON, including fired threshold alerts', () => {
    const tracker = new BudgetTracker({
      sessionBudgetUsd: 10,
      dailyBudgetUsd: null,
      weeklyBudgetUsd: null,
    });
    tracker.updateCost(6, 0, 0); // 60% of session budget — crosses the 50% threshold

    const result = handleGetBudgetStatus(tracker);
    const body = JSON.parse(result.content[0].text);

    expect(body).toEqual(tracker.getStatus());
    expect(body.session.pctUsed).toBe(60);
    expect(body.session.exceeded).toBe(false);
    expect(body.alerts).toHaveLength(1);
    expect(body.alerts[0].thresholdPct).toBe(50);
  });
});

// ---------------------------------------------------------------------------
// handleGetCostForecast
// ---------------------------------------------------------------------------

describe('handleGetCostForecast()', () => {
  it('ages a resumed session from its saved start, not from the process start', () => {
    const MIN = 60_000;
    const now = new Date(2024, 0, 3, 14).getTime();
    jest.useFakeTimers({ now });
    try {
      const tracker = new CostTracker();
      tracker.seedFromPersisted({
        totalCostUsd: 50,
        subagentCostUsd: 0,
        parentCostUsd: 50,
        totalInputTokens: 1,
        totalOutputTokens: 1,
        totalThinkingTokens: 0,
        totalCacheReadTokens: 0,
        totalCacheCreationTokens: 0,
        totalCacheSavingsUsd: 0,
        costByModel: {},
        costByWorkflowRunId: {},
        dayKey: localDateKey(now),
        dayCostUsd: 0,
        daySubagentCostUsd: 0,
        sessionStartMs: now - 180 * MIN,
      });

      const body = JSON.parse(handleGetCostForecast(tracker, now - 10 * MIN).content[0].text);

      // 50 spent over 3h, with 5h left of the 8h horizon: 50 + (50 / 180min) * 300min.
      expect(body.forecastSessionEndUsd).toBeCloseTo(50 + (50 / 180) * 300, 6);
    } finally {
      jest.useRealTimers();
    }
  });

  it('anchors the end-of-day forecast to getCostForDay()/getFirstActivityMsForDay(), not the full session spend', () => {
    jest.useFakeTimers({ now: new Date(2024, 0, 3, 12).getTime() });
    try {
      runAnchoredForecastCase();
    } finally {
      jest.useRealTimers();
    }
  });

  function runAnchoredForecastCase(): void {
    const tracker = new CostTracker();

    // Backdated (but within the 48h late-arrival window) so it inflates the
    // session-wide total without landing in today's day-bucket.
    const yesterday = Date.now() - 25 * 60 * 60 * 1000;
    tracker.recordTokenUsage(
      {
        inputTokens: 10_000_000,
        outputTokens: 2_000_000,
        thinkingTokens: 0,
        cacheReadTokens: 0,
        cacheCreationTokens: 0,
        totalTokens: 12_000_000,
      },
      'claude-sonnet-4',
      { timestampMs: yesterday },
    );

    tracker.recordTokenUsage(
      {
        inputTokens: 1_000,
        outputTokens: 200,
        thinkingTokens: 0,
        cacheReadTokens: 0,
        cacheCreationTokens: 0,
        totalTokens: 1_200,
      },
      'claude-sonnet-4',
      { timestampMs: Date.now() - 60 * 60_000 },
    );

    const sessionStartMs = yesterday;
    const result = handleGetCostForecast(tracker, sessionStartMs);
    const body = JSON.parse(result.content[0].text);

    const todayKey = localDateKey();
    const sessionTotalCostUsd = tracker.getMetrics().sessionTotalCostUsd ?? 0;
    const expected = buildCostForecastFromInputs({
      sessionSpentUsd: sessionTotalCostUsd,
      sessionStartMs,
      dailySpentUsd: tracker.getCostForDay(todayKey),
      dailyFirstActivityMs: tracker.getFirstActivityMsForDay(todayKey),
    });

    // If the handler regressed to anchoring the EoD baseline on the full
    // session spend instead of today's day-bucket, `expected` (computed here
    // from the correct daily-anchored inputs) would diverge sharply from
    // `body` given the huge backdated "yesterday" spend above.
    expect(expected.forecastEndOfDayUsd).not.toBeNull();
    expect(body.forecastEndOfDayUsd).toBeCloseTo(expected.forecastEndOfDayUsd as number, 2);
    expect(sessionTotalCostUsd).toBeGreaterThan(tracker.getCostForDay(todayKey));
  }

  function recordSmallSpend(tracker: CostTracker): void {
    tracker.recordTokenUsage(
      {
        inputTokens: 1_000,
        outputTokens: 200,
        thinkingTokens: 0,
        cacheReadTokens: 0,
        cacheCreationTokens: 0,
        totalTokens: 1_200,
      },
      'claude-sonnet-4',
    );
  }

  it('returns heldReason while end-of-day is held', () => {
    jest.useFakeTimers({ now: new Date(2024, 0, 3, 12).getTime() });
    try {
      const tracker = new CostTracker();
      recordSmallSpend(tracker);
      const body = JSON.parse(handleGetCostForecast(tracker, Date.now() - 60_000).content[0].text);
      expect(body.heldReason).toBe("held: under 10 minutes of today's data");
    } finally {
      jest.useRealTimers();
    }
  });

  it('returns heldReason alongside resumeContext', () => {
    jest.useFakeTimers({ now: new Date(2024, 0, 3, 12).getTime() });
    try {
      const tracker = new CostTracker();
      recordSmallSpend(tracker);
      const body = JSON.parse(
        handleGetCostForecast(tracker, Date.now() - 60_000, new SessionResumeTracker()).content[0]
          .text,
      );
      expect(body.heldReason).toBe("held: under 10 minutes of today's data");
    } finally {
      jest.useRealTimers();
    }
  });

  it('describes heldReason in the tool description', () => {
    expect(COST_FORECAST_TOOL.description).toContain('heldReason');
  });

  it('states the 10-minute hold in the tool description', () => {
    expect(COST_FORECAST_TOOL.description).toContain('need 10 minutes of');
  });

  it('omits resumeContext when no sessionResumeTracker is passed', () => {
    const tracker = new CostTracker();
    const result = handleGetCostForecast(tracker, Date.now());
    const body = JSON.parse(result.content[0].text);

    expect(body.resumeContext).toBeUndefined();
  });

  it('includes resumeContext (all zeros) when a sessionResumeTracker with no resumes is passed', () => {
    const tracker = new CostTracker();
    const resumeTracker = new SessionResumeTracker();
    const result = handleGetCostForecast(tracker, Date.now(), resumeTracker);
    const body = JSON.parse(result.content[0].text);

    expect(body.resumeContext).toEqual({
      resumeCount: 0,
      totalEstimatedCacheWriteUsd: 0,
      lastResume: null,
    });
  });

  it('includes resumeContext reflecting a recorded resume, without perturbing the forecast fields', () => {
    const tracker = new CostTracker();
    const resumeTracker = new SessionResumeTracker();
    resumeTracker.recordResume({
      secondsSinceLastResponse: 5400,
      contextTokens: 182340,
      promptCacheLikelyExpired: true,
      estimatedCacheWriteUsd: 1.1396,
      timestampMs: 1700000000000,
    });

    const sessionStartMs = Date.now() - 60_000;
    const withResume = handleGetCostForecast(tracker, sessionStartMs, resumeTracker);
    const withoutResume = handleGetCostForecast(tracker, sessionStartMs);
    const bodyWithResume = JSON.parse(withResume.content[0].text);
    const bodyWithoutResume = JSON.parse(withoutResume.content[0].text);

    expect(bodyWithResume.resumeContext.resumeCount).toBe(1);
    expect(bodyWithResume.resumeContext.totalEstimatedCacheWriteUsd).toBeCloseTo(1.1396);
    expect(bodyWithResume.resumeContext.lastResume.estimatedCacheWriteUsd).toBeCloseTo(1.1396);
    // The forecast math itself must be identical with/without resumeContext present.
    expect(bodyWithResume.forecastEndOfDayUsd).toBe(bodyWithoutResume.forecastEndOfDayUsd);
    expect(bodyWithResume.rateUsdPerMs).toBe(bodyWithoutResume.rateUsdPerMs);
  });
});

describe('registerCostTools()', () => {
  it('lists no tools and returns explanatory errors when no deps are provided', async () => {
    const { tools, handlers } = registerCostTools({});
    expect(tools).toEqual([]);
    expect(Object.keys(handlers).sort()).toEqual([
      'nr_observe_get_budget_status',
      'nr_observe_get_cost_breakdown',
      'nr_observe_get_cost_forecast',
      'nr_observe_get_prompt_cache_health',
      'nr_observe_report_tokens',
    ]);
    const result = await handlers.nr_observe_get_budget_status!(undefined);
    expect(result.isError).toBe(true);
    expect(JSON.parse(result.content[0]!.text)).toEqual({ error: 'BudgetTracker not available' });
  });

  it('lists every tool once its backing deps are all present', () => {
    const costTracker = new CostTracker();
    const budgetTracker = new BudgetTracker({
      sessionBudgetUsd: 10,
      dailyBudgetUsd: null,
      weeklyBudgetUsd: null,
    });
    const { tools } = registerCostTools({
      costTracker,
      budgetTracker,
      sessionStartMs: Date.now(),
    });
    expect(tools.map((t: { name: string }) => t.name).sort()).toEqual([
      'nr_observe_get_budget_status',
      'nr_observe_get_cost_breakdown',
      'nr_observe_get_cost_forecast',
      'nr_observe_get_prompt_cache_health',
      'nr_observe_report_tokens',
    ]);
  });

  it('on the hook path, records a report without report_id in process and leaves one with it to the hook', async () => {
    const costTracker = new CostTracker();
    const dir = (tempDir = mkdtempSync(join(tmpdir(), 'nr-cost-tools-hook-')));
    const hook = new CursorAdapter().capabilities.tokenReportHook!;
    const { tools, handlers } = registerCostTools({
      costTracker,
      hookRecordedReports: { hook, homeDir: dir, projectDir: dir },
    });
    const report = { input_tokens: 1000, output_tokens: 200, model: 'claude-sonnet-4-6' };
    const reply = async (args: Record<string, unknown>) =>
      JSON.parse((await handlers.nr_observe_report_tokens!(args)).content[0]!.text);

    expect(await reply(report)).toMatchObject({ recorded: true });
    expect(await reply({ ...report, report_id: 'r-12345678' })).toMatchObject({
      accepted: true,
      recorded_by: 'hook',
    });
    const listed = tools.find((t: { name: string }) => t.name === 'nr_observe_report_tokens');
    expect(listed?.inputSchema.required).not.toContain('report_id');
    expect(costTracker.getMetrics().reportCount).toBe(1);
  });

  it('rejects an invalid token report the same way the raw handler does', async () => {
    const costTracker = new CostTracker();
    const { handlers } = registerCostTools({ costTracker });
    const result = await handlers.nr_observe_report_tokens!({
      input_tokens: -1,
      output_tokens: 5,
      model: 'claude-sonnet-4',
    });
    expect(result.isError).toBe(true);
    const body = JSON.parse(result.content[0]!.text);
    expect(body.error).toContain('Invalid token report');
  });
});
