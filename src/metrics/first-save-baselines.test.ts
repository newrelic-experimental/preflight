import { describe, it, expect } from '@jest/globals';
import {
  FirstSaveBaselines,
  costSeedOf,
  seedSavedRollups,
  toolCallSeedOf,
} from './first-save-baselines.js';
import {
  buildContribution,
  costFieldsOfLedger,
  type FullSessionSummary,
} from '../storage/session-store.js';
import { localDateKey } from '../lib/date.js';
import { UsageLedger } from './usage-ledger.js';
import { CostTracker } from './cost-tracker.js';
import { ModelUsageTracker } from './model-usage-tracker.js';
import { ZERO_QUALITY_PROXY_COUNTS } from './quality-proxy-tracker.js';
import { SessionTracker } from './session-tracker.js';

function makeSummary(overrides?: Partial<FullSessionSummary>): FullSessionSummary {
  const now = Date.now();
  return {
    sessionId: 'sess-a',
    sessionName: null,
    sessionNameSource: null,
    sessionIntent: null,
    repoName: null,
    startTime: now - 60_000,
    endTime: now,
    durationMs: 60_000,
    toolCallCount: 10,
    developer: 'alice',
    model: null,
    toolBreakdown: {},
    skillBreakdown: {},
    filesRead: [],
    filesModified: [],
    linesAdded: 0,
    linesRemoved: 0,
    bashCommandCount: 0,
    testRunCount: 0,
    testPassCount: 0,
    buildRunCount: 0,
    buildPassCount: 0,
    estimatedCostUsd: 1,
    subagentCostUsd: 0,
    tokensInput: 0,
    tokensOutput: 0,
    tokensThinking: 0,
    tokensCacheRead: 0,
    tokensCacheCreation: 0,
    cacheSavingsUsd: 0,
    efficiencyScore: null,
    toolSelectionMetrics: null,
    modelBreakdown: {},
    costByWorkflowRunId: {},
    qualityProxy: { ...ZERO_QUALITY_PROXY_COUNTS },
    antiPatterns: [],
    taskCount: 0,
    taskSuccessRate: null,
    toolSuccessRate: null,
    contextCompressions: 0,
    agentSpawns: 0,
    userMessages: 0,
    assistantMessages: 0,
    userCorrections: 0,
    outcome: 'completed',
    ...overrides,
  };
}

describe('FirstSaveBaselines', () => {
  const beforeSave = makeSummary({ toolCallCount: 2, estimatedCostUsd: 0.4 });
  const current = makeSummary({ toolCallCount: 6, estimatedCostUsd: 1.4 });

  it('seeds both families from the current file when this process saved nothing', () => {
    const seeds = new FirstSaveBaselines().take('sess-a', () => current);
    expect(seeds).toEqual({ toolCalls: toolCallSeedOf(current), cost: costSeedOf(current) });
  });

  it('seeds tool calls from before a rollup save and cost from the current file', () => {
    const baselines = new FirstSaveBaselines();
    baselines.recordSave({ sessionId: 'sess-a', previous: beforeSave, ownSession: false });

    const seeds = baselines.take('sess-a', () => current);

    expect(seeds).toEqual({ toolCalls: toolCallSeedOf(beforeSave), cost: costSeedOf(current) });
  });

  it('seeds both families from before the first save of its own summary', () => {
    const baselines = new FirstSaveBaselines();
    baselines.recordSave({ sessionId: 'sess-a', previous: beforeSave, ownSession: true });
    baselines.recordSave({ sessionId: 'sess-a', previous: current, ownSession: true });

    const seeds = baselines.take('sess-a', () => current);

    expect(seeds).toEqual({ toolCalls: toolCallSeedOf(beforeSave), cost: costSeedOf(beforeSave) });
  });

  it('seeds cost from before its own first save when a rollup save came earlier', () => {
    const baselines = new FirstSaveBaselines();
    const afterRollup = makeSummary({ toolCallCount: 4, estimatedCostUsd: 0.9 });
    baselines.recordSave({ sessionId: 'sess-a', previous: beforeSave, ownSession: false });
    baselines.recordSave({ sessionId: 'sess-a', previous: afterRollup, ownSession: true });

    const seeds = baselines.take('sess-a', () => current);

    expect(seeds).toEqual({ toolCalls: toolCallSeedOf(beforeSave), cost: costSeedOf(afterRollup) });
  });

  it('seeds nothing for a family whose first save created the file', () => {
    const baselines = new FirstSaveBaselines();
    baselines.recordSave({ sessionId: 'sess-a', previous: null, ownSession: false });

    expect(baselines.take('sess-a', () => current)).toEqual({
      toolCalls: null,
      cost: costSeedOf(current),
    });
  });

  it("keeps another session's snapshot when one session is taken", () => {
    const baselines = new FirstSaveBaselines();
    const beforeB = makeSummary({ sessionId: 'sess-b', toolCallCount: 3 });
    baselines.recordSave({ sessionId: 'sess-a', previous: beforeSave, ownSession: false });
    baselines.recordSave({ sessionId: 'sess-b', previous: beforeB, ownSession: false });

    baselines.take('sess-a', () => current);
    const seedsB = baselines.take('sess-b', () => current);

    expect(seedsB.toolCalls).toEqual(toolCallSeedOf(beforeB));
  });

  it('reports the file before its own first save, and nothing before any own save', () => {
    const baselines = new FirstSaveBaselines();
    baselines.recordSave({ sessionId: 'sess-a', previous: beforeSave, ownSession: false });
    expect(baselines.costSeedFile('sess-a')).toBeUndefined();

    baselines.recordSave({ sessionId: 'sess-a', previous: current, ownSession: true });
    baselines.recordSave({ sessionId: 'sess-a', previous: beforeSave, ownSession: true });
    expect(baselines.costSeedFile('sess-a')).toBe(current);

    baselines.take('sess-a', () => current);
    expect(baselines.costSeedFile('sess-a')).toBeUndefined();
  });

  it('seeds cost from before any save once its cost trackers count the rollups', () => {
    const baselines = new FirstSaveBaselines();
    const afterRollup = makeSummary({ toolCallCount: 4, estimatedCostUsd: 0.9 });
    baselines.recordSave({ sessionId: 'sess-a', previous: beforeSave, ownSession: false });
    baselines.recordSave({ sessionId: 'sess-a', previous: afterRollup, ownSession: true });
    baselines.countRollupCost('sess-a');

    expect(baselines.costSeedFile('sess-a')).toBe(beforeSave);
    expect(baselines.take('sess-a', () => current)).toEqual({
      toolCalls: toolCallSeedOf(beforeSave),
      cost: costSeedOf(beforeSave),
    });
  });

  it('seeds cost from the current file when its cost trackers count rollups it never saved', () => {
    const baselines = new FirstSaveBaselines();
    baselines.countRollupCost('sess-a');

    expect(baselines.costSeedFile('sess-a')).toBeUndefined();
    expect(baselines.take('sess-a', () => current).cost).toEqual(costSeedOf(current));
  });

  it('forgets a session once taken', () => {
    const baselines = new FirstSaveBaselines();
    baselines.recordSave({ sessionId: 'sess-a', previous: beforeSave, ownSession: true });
    baselines.countRollupCost('sess-a');
    baselines.take('sess-a', () => current);
    baselines.recordSave({ sessionId: 'sess-a', previous: beforeSave, ownSession: false });
    expect(baselines.costSeedFile('sess-a')).toBeUndefined();
    baselines.take('sess-a', () => current);

    expect(baselines.take('sess-a', () => current)).toEqual({
      toolCalls: toolCallSeedOf(current),
      cost: costSeedOf(current),
    });
  });
});

describe('costSeedOf', () => {
  it('carries the prior spend the budget thresholds seed from', () => {
    const seed = costSeedOf(makeSummary({ estimatedCostUsd: 6 }));
    expect(seed.estimatedCostUsd).toBe(6);
    expect(seed.costTracker.totalCostUsd).toBe(6);
  });
});

describe('toolCallSeedOf', () => {
  it('keeps the efficiency score only when it has samples', () => {
    const components = { speed: 50, correctness: 60, autonomy: 70, firstAttemptQuality: 80 };
    const scored = makeSummary({
      efficiencyScore: 60,
      efficiencyScoreComponents: components,
      efficiencyScoreSampleCount: 3,
    });

    expect(toolCallSeedOf(scored).efficiency).toEqual({ score: 60, components, sampleCount: 3 });
    expect(toolCallSeedOf({ ...scored, efficiencyScoreSampleCount: 0 }).efficiency).toBeNull();
  });
});

describe('toolCallSeedOf', () => {
  it('lets a tracker skip a saved Bash call it already counted', () => {
    const tracker = new SessionTracker('sess-a');
    tracker.recordToolCall({
      id: 'rec-bash',
      sessionId: 'sess-a',
      toolName: 'Bash',
      toolUseId: 'toolu_bash',
      timestamp: 1000,
      durationMs: 5,
      success: true,
    });
    const saved = makeSummary({
      toolCallCount: 1,
      bashCommandCount: 1,
      timeline: [
        {
          timestamp: 1000,
          toolUseId: 'toolu_bash',
          toolName: 'Bash',
          durationMs: 5,
          success: true,
        },
      ],
    });

    tracker.seedFromPersisted(toolCallSeedOf(saved).sessionTracker);

    const metrics = tracker.getMetrics();
    expect(metrics.toolCallCount).toBe(1);
    expect(metrics.bashCommandsRun).toBe(1);
  });
});

describe('seedSavedRollups', () => {
  const MODEL = 'claude-sonnet-4-6';
  // A rollup this process saved carries the ledger of the calls it drained.
  const rollupLedger = new UsageLedger();
  rollupLedger.insert({
    id: 'msg_rollup',
    provisional: false,
    replaces: true,
    ts: Date.now() - 1000,
    day: localDateKey(Date.now() - 1000),
    model: MODEL,
    inputTokens: 100_000,
    outputTokens: 0,
    thinkingTokens: 0,
    cacheReadTokens: 0,
    cacheCreationTokens: 0,
    costUsd: 0.6,
    cacheSavingsUsd: 0,
  });
  const rollup = makeSummary({
    ...costFieldsOfLedger(rollupLedger, false),
    modelBreakdown: {
      [MODEL]: {
        requestCount: 1,
        totalInputTokens: 100_000,
        totalOutputTokens: 0,
        totalCostUsd: 0.6,
        totalCacheReadTokens: 0,
        totalCacheCreationTokens: 0,
        totalThinkingTokens: 0,
      },
    },
  });

  it('shows a rollup this process drained and saved, but leaves it out of its own contribution', () => {
    const sessionTracker = new SessionTracker('sess-a');
    const costTracker = new CostTracker(sessionTracker);
    const modelUsageTracker = new ModelUsageTracker();
    const other = costSeedOf(makeSummary({ estimatedCostUsd: 2, tokensInput: 9_000 }));
    costTracker.seedFromPersisted(other.costTracker);

    seedSavedRollups([rollup], costTracker, modelUsageTracker);
    const own = buildContribution({
      sessionTracker,
      costTracker,
      modelUsageTracker,
      developer: 'alice',
    }).summary;

    expect(own.estimatedCostUsd).toBeNull();
    expect(own.tokensInput).toBe(0);
    expect(own.modelBreakdown).toEqual({});
    expect(costTracker.getMetrics().sessionTotalCostUsd).toBeCloseTo(2.6, 9);
    expect(modelUsageTracker.getRawBreakdown()[MODEL]).toMatchObject({ requestCount: 1 });
  });
});
