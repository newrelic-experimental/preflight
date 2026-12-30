import { jest, describe, it, expect, beforeEach, afterEach } from '@jest/globals';

// As in src/security/ssrf.test.ts and src/proxy/upstream-http.test.ts, the module
// must be replaced wholesale via jest.mock() before anything else imports it —
// this ESM/ts-jest setup can't jest.spyOn() a named export directly.
jest.mock('../security/index.js', () => ({ validateSsrfUrl: jest.fn() }));

import { validateSsrfUrl } from '../security/index.js';
import { stagingHost } from '../core/transport/http-client.js';
import { existsSync, mkdirSync, rmSync, readFileSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { tmpdir } from 'node:os';
import { SessionStore } from '../storage/session-store.js';
import type { FullSessionSummary } from '../storage/session-store.js';
import { saveAsWriter } from '../__test-utils__/save-as-writer.js';
import { localDateKey } from '../lib/date.js';
import { WeeklySummaryGenerator, getIsoWeekId } from '../storage/weekly-summary.js';
import { TrendAnalyzer } from '../metrics/trend-analyzer.js';
import { CollaborationProfiler } from '../metrics/collaboration-profile.js';
import { ClaudeMdTracker } from '../metrics/claudemd-tracker.js';
import { CostPerOutcomeAnalyzer } from '../metrics/cost-per-outcome.js';
import { TaskDetector } from '../metrics/task-detector.js';
import { PromptFeedbackEngine } from '../metrics/prompt-feedback.js';
import { RecommendationEngine } from '../metrics/recommendation-engine.js';
import { PersonalCoach } from '../metrics/personal-coach.js';
import { ZERO_QUALITY_PROXY_COUNTS } from '../metrics/quality-proxy-tracker.js';
import type { ToolCallRecord } from '../storage/types.js';
import {
  handleGetSessionHistory,
  handleGetAgentTeamCost,
  handleGetWeeklySummary,
  handleGetTrends,
  handleGetCollaborationProfile,
  handleGetClaudeMdImpact,
  handleGetCostPerOutcome,
  handleGetRecommendations,
  handleGetModelRecommendation,
  handleGetPlatformComparison,
  handleGetTeamSummary,
  handleSubscribeDigest,
  handleUnsubscribeDigest,
  handleSendDigest,
  handleGetPersonalInsights,
  toFiniteNumber,
  registerCrossSessionTools,
  getNerdgraphUrl,
  GET_DIGEST_PREVIEW_TOOL,
} from './cross-session-tools.js';

let stderrSpy: ReturnType<typeof jest.spyOn>;
let tmpDir: string;
let store: SessionStore;

beforeEach(() => {
  stderrSpy = jest.spyOn(console, 'error').mockImplementation(() => undefined);
  tmpDir = resolve(tmpdir(), `nr-xsess-test-${Date.now()}-${Math.random().toString(36).slice(2)}`);
  mkdirSync(resolve(tmpDir, 'sessions'), { recursive: true });
  store = new SessionStore({ storagePath: tmpDir });
});

afterEach(() => {
  stderrSpy.mockRestore();
  jest.mocked(validateSsrfUrl).mockReset();
  if (existsSync(tmpDir)) {
    rmSync(tmpDir, { recursive: true, force: true });
  }
});

function makeSummary(overrides?: Partial<FullSessionSummary>): FullSessionSummary {
  const now = Date.now();
  return {
    sessionId: `sess-${now}-${Math.random().toString(36).slice(2)}`,
    sessionName: null,
    sessionNameSource: null,
    sessionIntent: null,
    repoName: null,
    startTime: now - 60_000,
    endTime: now,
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
    userMessages: 10,
    assistantMessages: 10,
    userCorrections: 0,
    outcome: 'completed',
    ...overrides,
  };
}

function makeToolCall(overrides?: Partial<ToolCallRecord>): ToolCallRecord {
  return {
    id: `tc-${Date.now()}-${Math.random().toString(36).slice(2)}`,
    sessionId: 'sess-1',
    toolName: 'Read',
    toolUseId: `tu-${Date.now()}`,
    timestamp: Date.now(),
    durationMs: 100,
    success: true,
    ...overrides,
  } as ToolCallRecord;
}

describe('getNerdgraphUrl', () => {
  it('returns US endpoint by default', () => {
    expect(getNerdgraphUrl(null)).toBe('https://api.newrelic.com/graphql');
  });

  it('returns staging endpoint', () => {
    expect(getNerdgraphUrl('staging')).toBe(`https://${stagingHost('api')}/graphql`);
  });

  it('returns EU endpoint', () => {
    expect(getNerdgraphUrl('eu')).toBe('https://api.eu.newrelic.com/graphql');
  });

  it('returns JP endpoint', () => {
    expect(getNerdgraphUrl('jp')).toBe('https://api.jp.newrelic.com/graphql');
  });
});

describe('Cross-session tool handlers', () => {
  // -------------------------------------------------------------------------
  // 1. get_session_history
  // -------------------------------------------------------------------------

  it('handleGetAgentTeamCost sums a team from persisted sessions and rejects a bad date', () => {
    saveAsWriter(
      store,
      makeSummary({
        sessionId: '1a2b3c4d-lead',
        estimatedCostUsd: 1.5,
        startTime: Date.now() - 2000,
      }),
    );
    saveAsWriter(
      store,
      makeSummary({
        sessionId: 'tm-1',
        teamName: 'session-1a2b3c4d',
        teammateName: 'coder',
        estimatedCostUsd: 0.5,
        startTime: Date.now() - 1000,
      }),
    );

    const parsed = JSON.parse(handleGetAgentTeamCost(store, {}).content[0]!.text);
    expect(parsed.count).toBe(1);
    expect(parsed.teams[0]).toMatchObject({
      team_name: 'session-1a2b3c4d',
      lead_session_id: '1a2b3c4d-lead',
      total_cost_usd: 2,
    });
    expect(parsed.teams[0].members[1]).toMatchObject({ role: 'teammate', teammate_name: 'coder' });

    const bad = JSON.parse(
      handleGetAgentTeamCost(store, { limit: 'abc' as unknown as number }).content[0]!.text,
    );
    expect(bad.count).toBe(1);

    expect(handleGetAgentTeamCost(store, { since: 'nope' })).toMatchObject({ isError: true });
  });

  it('handleGetSessionHistory returns paginated session summaries', () => {
    for (let i = 0; i < 5; i++) {
      saveAsWriter(
        store,
        makeSummary({
          sessionId: `sess-${i}`,
          startTime: Date.now() - (5 - i) * 86_400_000,
        }),
      );
    }

    const result = handleGetSessionHistory(store, { limit: 3 });
    const parsed = JSON.parse(result.content[0]!.text);

    expect(parsed.count).toBe(3);
    expect(parsed.sessions).toHaveLength(3);
    expect(parsed.sessions[0]).toHaveProperty('session_id');
    expect(parsed.sessions[0]).toHaveProperty('efficiency_score');
    expect(parsed.sessions[0]).toHaveProperty('estimated_cost_usd');
  });

  it('handleGetSessionHistory caps at 20 sessions when limit is not a finite number', () => {
    for (let i = 0; i < 25; i++) {
      saveAsWriter(
        store,
        makeSummary({ sessionId: `sess-${i}`, startTime: Date.now() - i * 1000 }),
      );
    }

    for (const limit of ['abc', Number.NaN, Number.POSITIVE_INFINITY, null]) {
      const result = handleGetSessionHistory(store, { limit: limit as unknown as number });
      expect(JSON.parse(result.content[0]!.text).count).toBe(20);
    }
  });

  it('handleGetSessionHistory and handleGetTrends still honor a numeric string', () => {
    for (let i = 0; i < 5; i++) {
      saveAsWriter(
        store,
        makeSummary({ sessionId: `sess-${i}`, startTime: Date.now() - i * 1000 }),
      );
    }

    const history = handleGetSessionHistory(store, { limit: '2' as unknown as number });
    expect(JSON.parse(history.content[0]!.text).count).toBe(2);

    const trends = handleGetTrends(new TrendAnalyzer({ sessionStore: store }), {
      weeks: '12' as unknown as number,
    });
    expect(JSON.parse(trends.content[0]!.text).weeks).toBe(12);
  });

  it('handleGetSessionHistory lists a session resumed after `since`, and not one that ended before it', () => {
    const now = Date.now();
    const started = now - 10 * 86_400_000;
    for (const [sessionId, end] of [
      ['resumed', now - 2 * 86_400_000],
      ['ended', started + 60_000],
    ] as const) {
      saveAsWriter(
        store,
        makeSummary({
          sessionId,
          startTime: started,
          endTime: end,
          toolCallCount: 2,
          timeline: [started, end].map((timestamp) => ({
            timestamp,
            toolName: 'Read',
            durationMs: null,
            success: true,
          })),
        }),
      );
    }

    const since = new Date(now - 7 * 86_400_000).toISOString();
    const parsed = JSON.parse(handleGetSessionHistory(store, { since }).content[0]!.text);

    expect(parsed.sessions.map((s: { session_id: string }) => s.session_id)).toEqual(['resumed']);
    const bobs = handleGetSessionHistory(store, { since, developer: 'bob' });
    expect(JSON.parse(bobs.content[0]!.text).count).toBe(0);
  });

  it('handleGetSessionHistory returns error for invalid since date', () => {
    const result = handleGetSessionHistory(store, { since: 'not-a-date' });
    const parsed = JSON.parse(result.content[0]!.text);

    expect(result.isError).toBe(true);
    expect(parsed.error).toBe('Invalid since date');
  });

  it('handleGetSessionHistory exposes skills as the sorted keys of skillBreakdown', () => {
    saveAsWriter(
      store,
      makeSummary({
        sessionId: 'sess-with-skills',
        skillBreakdown: { simplify: 2, 'pstack:how': 1 },
      }),
    );
    saveAsWriter(store, makeSummary({ sessionId: 'sess-no-skills', skillBreakdown: {} }));

    const result = handleGetSessionHistory(store, {});
    const parsed = JSON.parse(result.content[0]!.text);

    const withSkills = parsed.sessions.find(
      (s: { session_id: string }) => s.session_id === 'sess-with-skills',
    );
    const withoutSkills = parsed.sessions.find(
      (s: { session_id: string }) => s.session_id === 'sess-no-skills',
    );
    expect(withSkills.skills).toEqual(['pstack:how', 'simplify']);
    expect(withoutSkills.skills).toEqual([]);
  });

  // -------------------------------------------------------------------------
  // 2. get_weekly_summary with "latest"
  // -------------------------------------------------------------------------

  it('handleGetWeeklySummary with "latest" returns current week data', () => {
    saveAsWriter(
      store,
      makeSummary({
        sessionId: 'this-week',
        startTime: Date.now() - 86_400_000,
        estimatedCostUsd: 2.5,
      }),
    );

    const generator = new WeeklySummaryGenerator({
      storagePath: tmpDir,
      sessionStore: store,
    });

    const result = handleGetWeeklySummary(generator, { week: 'latest' });
    const parsed = JSON.parse(result.content[0]!.text);

    expect(parsed).toHaveProperty('week');
    expect(parsed).toHaveProperty('sessionCount');
    expect(parsed).toHaveProperty('totalCostUsd');
    expect(parsed).toHaveProperty('perDeveloper');
  });

  describe('handleGetWeeklySummary support tiers', () => {
    function seedPlatformSessions(): WeeklySummaryGenerator {
      for (const [sessionId, platform] of [
        ['wk-cc', 'claude-code'],
        ['wk-q', 'amazon-q'],
        ['wk-future', 'some-future-harness'],
      ] as const) {
        saveAsWriter(
          store,
          makeSummary({
            sessionId,
            platform,
            startTime: Date.now() - 60_000,
          } as Partial<FullSessionSummary>),
        );
      }
      return new WeeklySummaryGenerator({ storagePath: tmpDir, sessionStore: store });
    }

    function expectTiers(text: string): void {
      const parsed = JSON.parse(text);
      expect(parsed.perPlatform['claude-code'].supportTier).toBe('supported');
      expect(parsed.perPlatform['amazon-q'].supportTier).toBe('deprecated');
      expect(parsed.perPlatform['some-future-harness'].supportTier).toBe('unknown');
    }

    it('tags a freshly generated latest week', () => {
      const generator = seedPlatformSessions();
      expect(generator.getLatest()).toBeNull();

      expectTiers(handleGetWeeklySummary(generator, { week: 'latest' }).content[0]!.text);
    });

    it('tags the latest saved week', () => {
      const generator = seedPlatformSessions();
      generator.generate(getIsoWeekId(new Date()));
      expect(generator.getLatest()).not.toBeNull();

      expectTiers(handleGetWeeklySummary(generator, { week: 'latest' }).content[0]!.text);
    });

    it('tags a named week', () => {
      const generator = seedPlatformSessions();

      expectTiers(
        handleGetWeeklySummary(generator, { week: getIsoWeekId(new Date()) }).content[0]!.text,
      );
    });

    it('returns a saved week that has no perPlatform as it was', () => {
      const generator = seedPlatformSessions();
      const weekId = getIsoWeekId(new Date());
      const saved = generator.generate(weekId);
      const { perPlatform: _omitted, ...withoutPerPlatform } = saved;
      writeFileSync(
        resolve(tmpDir, 'weekly_summaries', `${weekId}.json`),
        JSON.stringify(withoutPerPlatform),
      );

      const parsed = JSON.parse(
        handleGetWeeklySummary(generator, { week: 'latest' }).content[0]!.text,
      );

      expect(parsed.week).toBe(weekId);
      expect(parsed).not.toHaveProperty('perPlatform');
    });
  });

  // -------------------------------------------------------------------------
  // handleGetWeeklySummary — weekId validation
  // -------------------------------------------------------------------------

  it('handleGetWeeklySummary returns error for path-traversal weekId', () => {
    const generator = new WeeklySummaryGenerator({ storagePath: tmpDir, sessionStore: store });
    const result = handleGetWeeklySummary(generator, { week: '../../../etc/passwd' });
    expect(result.isError).toBe(true);
    const parsed = JSON.parse(result.content[0]!.text);
    expect(parsed.error).toMatch(/Invalid week format/);
  });

  it('handleGetWeeklySummary returns error for arbitrary string weekId', () => {
    const generator = new WeeklySummaryGenerator({ storagePath: tmpDir, sessionStore: store });
    const result = handleGetWeeklySummary(generator, { week: 'not-a-week' });
    expect(result.isError).toBe(true);
    const parsed = JSON.parse(result.content[0]!.text);
    expect(parsed.error).toMatch(/Invalid week format/);
  });

  it('handleGetWeeklySummary accepts valid YYYY-Wnn weekId', () => {
    const generator = new WeeklySummaryGenerator({ storagePath: tmpDir, sessionStore: store });
    const result = handleGetWeeklySummary(generator, { week: '2026-W16' });
    expect(result.isError).toBeUndefined();
    const parsed = JSON.parse(result.content[0]!.text);
    expect(parsed.week).toBe('2026-W16');
  });

  it('get_weekly_summary keeps a saved week by id once retention may have deleted its sessions', () => {
    const week = '2026-W10';
    const generator = new WeeklySummaryGenerator({
      storagePath: tmpDir,
      sessionStore: store,
      retainSessionsDays: 30,
      now: () => Date.UTC(2026, 5, 1),
    });
    const file = resolve(tmpDir, 'weekly_summaries', `${week}.json`);
    mkdirSync(resolve(tmpDir, 'weekly_summaries'));
    // Saved mid-week, so only retention stops it from being rebuilt.
    const saved = JSON.stringify({ week, generatedAt: Date.UTC(2026, 2, 4), totalCostUsd: 7 });
    writeFileSync(file, saved);

    const result = handleGetWeeklySummary(generator, { week });

    expect(JSON.parse(result.content[0]!.text)).toMatchObject({ week, totalCostUsd: 7 });
    expect(readFileSync(file, 'utf-8')).toBe(saved);
  });

  it('handleGetWeeklySummary returns a clean error for a nonexistent ISO week 53', () => {
    const generator = new WeeklySummaryGenerator({ storagePath: tmpDir, sessionStore: store });
    const result = handleGetWeeklySummary(generator, { week: '2025-W53' });
    expect(result.isError).toBe(true);
    const parsed = JSON.parse(result.content[0]!.text);
    expect(parsed.error).toMatch(/no such ISO week/);
  });

  // -------------------------------------------------------------------------
  // 3. get_trends for "efficiency"
  // -------------------------------------------------------------------------

  it('handleGetTrends returns weekly efficiency data points', () => {
    // Create sessions across 2 weeks
    const now = Date.now();
    saveAsWriter(
      store,
      makeSummary({
        sessionId: 'week-1',
        startTime: now - 10 * 86_400_000,
        efficiencyScore: 0.6,
      }),
    );
    saveAsWriter(
      store,
      makeSummary({
        sessionId: 'week-2',
        startTime: now - 3 * 86_400_000,
        efficiencyScore: 0.8,
      }),
    );

    const trendAnalyzer = new TrendAnalyzer({ sessionStore: store });

    const result = handleGetTrends(trendAnalyzer, { metric: 'efficiency', weeks: 4 });
    const parsed = JSON.parse(result.content[0]!.text);

    expect(parsed.metric).toBe('efficiency');
    expect(parsed.data_points).toBeInstanceOf(Array);
    expect(parsed.data_points.length).toBeGreaterThanOrEqual(1);
    expect(parsed.data_points[0]).toHaveProperty('week');
    expect(parsed.data_points[0]).toHaveProperty('value');
  });

  it('handleGetTrends and handleGetPlatformComparison default weeks when it is not a number', () => {
    saveAsWriter(
      store,
      makeSummary({
        sessionId: 'recent',
        startTime: Date.now() - 3 * 86_400_000,
        efficiencyScore: 0.8,
      }),
    );
    const bad = 'abc' as unknown as number;

    const trends = JSON.parse(
      handleGetTrends(new TrendAnalyzer({ sessionStore: store }), { weeks: bad }).content[0]!.text,
    );
    expect(trends.weeks).toBe(8);
    expect(trends.data_points.length).toBeGreaterThanOrEqual(1);

    const comparison = JSON.parse(
      handleGetPlatformComparison(store, { weeks: bad }).content[0]!.text,
    );
    expect(comparison.weeks).toBe(4);
  });

  // -------------------------------------------------------------------------
  // 4. get_collaboration_profile
  // -------------------------------------------------------------------------

  it('handleGetCollaborationProfile falls back to the configured developer, not "unknown"', () => {
    saveAsWriter(store, makeSummary({ sessionId: 's-dev', userMessages: 10, toolCallCount: 20 }));
    const profiler = new CollaborationProfiler({ sessionStore: store });

    const result = handleGetCollaborationProfile(profiler, {}, 'alice');
    const parsed = JSON.parse(result.content[0]!.text);

    expect(parsed.developer).toBe('alice');
    expect(parsed.session_count).toBe(1);
  });

  it('handleGetCollaborationProfile reports insufficient data when the developer has no sessions', () => {
    const profiler = new CollaborationProfiler({ sessionStore: store });

    const result = handleGetCollaborationProfile(profiler, { developer: 'nobody' });
    const parsed = JSON.parse(result.content[0]!.text);

    expect(parsed.session_count).toBe(0);
    expect(parsed.classification).toBe('Insufficient data');
  });

  it('handleGetCollaborationProfile returns dimension scores and classification', () => {
    saveAsWriter(
      store,
      makeSummary({
        sessionId: 's1',
        userMessages: 10,
        userCorrections: 1,
        toolCallCount: 20,
        taskCount: 2,
        agentSpawns: 1,
      }),
    );

    const profiler = new CollaborationProfiler({ sessionStore: store });

    const result = handleGetCollaborationProfile(profiler, { developer: 'alice' });
    const parsed = JSON.parse(result.content[0]!.text);

    expect(parsed.developer).toBe('alice');
    expect(parsed.classification).toBeTruthy();
    expect(parsed.dimensions).toHaveProperty('specificity');
    expect(parsed.dimensions).toHaveProperty('autonomy');
    expect(parsed.dimensions).toHaveProperty('correctionRate');
    expect(parsed.dimensions).toHaveProperty('taskComplexity');
    expect(parsed.team_comparison).toHaveProperty('specificity');
  });

  // -------------------------------------------------------------------------
  // 5. get_claudemd_impact
  // -------------------------------------------------------------------------

  it('handleGetClaudeMdImpact returns before/after deltas', () => {
    const tracker = new ClaudeMdTracker({ sessionStore: store });
    const changeTimestamp = Date.now();

    tracker.detectChange(
      makeToolCall({
        toolName: 'Write',
        filePath: '/project/CLAUDE.md',
        lineCount: 30,
        timestamp: changeTimestamp,
      } as Partial<ToolCallRecord>),
    );

    saveAsWriter(
      store,
      makeSummary({
        sessionId: 'before-1',
        startTime: changeTimestamp - 86_400_000,
        efficiencyScore: 0.6,
        estimatedCostUsd: 4,
      }),
    );
    saveAsWriter(
      store,
      makeSummary({
        sessionId: 'after-1',
        startTime: changeTimestamp + 86_400_000,
        efficiencyScore: 0.8,
        estimatedCostUsd: 3,
      }),
    );

    const result = handleGetClaudeMdImpact(tracker);
    const parsed = JSON.parse(result.content[0]!.text);

    expect(parsed.change).toHaveProperty('file');
    expect(parsed.change).toHaveProperty('type');
    expect(parsed.before).toHaveProperty('avgEfficiencyScore');
    expect(parsed.after).toHaveProperty('avgEfficiencyScore');
    expect(parsed.deltas).toHaveProperty('efficiencyScore');
    expect(parsed).toHaveProperty('verdict');
  });

  // -------------------------------------------------------------------------
  // 6. get_cost_per_outcome
  // -------------------------------------------------------------------------

  it('handleGetCostPerOutcome returns per-category breakdown', () => {
    const analyzer = new CostPerOutcomeAnalyzer();
    const taskDetector = new TaskDetector();

    // Record tool calls to create a completed task
    taskDetector.recordToolCall(
      makeToolCall({
        toolName: 'Write',
        filePath: '/src/new.ts',
        timestamp: Date.now() - 5000,
      } as Partial<ToolCallRecord>),
    );
    // Force task completion with a large gap
    taskDetector.recordToolCall(
      makeToolCall({
        toolName: 'Read',
        timestamp: Date.now() + 60_000,
      }),
    );

    const result = handleGetCostPerOutcome(analyzer, taskDetector, {});
    const parsed = JSON.parse(result.content[0]!.text);

    expect(parsed).toHaveProperty('outcome_distribution');
    expect(parsed).toHaveProperty('waste_ratio');
    expect(parsed).toHaveProperty('total_cost');
    expect(parsed).toHaveProperty('total_tasks');
    expect(parsed).toHaveProperty('roi_estimate');
  });

  it('handleGetCostPerOutcome reads persisted sessions when a session store is given', () => {
    saveAsWriter(
      store,
      makeSummary({
        sessionId: 'cpo-1',
        toolCallCount: 4,
        toolBreakdown: { Write: 1, Edit: 3 },
        filesModified: ['/src/a.ts'],
        testRunCount: 0,
        testPassCount: 0,
        estimatedCostUsd: 2,
      }),
    );
    saveAsWriter(
      store,
      makeSummary({
        sessionId: 'cpo-2',
        toolCallCount: 2,
        toolBreakdown: { Edit: 2 },
        filesModified: ['/state.json'],
        testRunCount: 0,
        testPassCount: 0,
        estimatedCostUsd: 1,
      }),
    );

    const result = handleGetCostPerOutcome(
      new CostPerOutcomeAnalyzer(),
      new TaskDetector(),
      {},
      store,
    );
    const parsed = JSON.parse(result.content[0]!.text);

    expect(parsed.total_tasks).toBe(2);
    expect(parsed.total_cost).toBe(3);
    expect(parsed.outcome_distribution.feature.count).toBe(1);
    expect(parsed.outcome_distribution.configuration.count).toBe(1);
  });

  it('handleGetCostPerOutcome counts a resumed session as the share of its outcome since `since`', () => {
    const now = Date.now();
    const [old, today] = [now - 30 * 86_400_000, now - 3_600_000];
    // A $10 bug fix from 30 days ago resumed for $0.10, and a fresh $8 one.
    for (const [startTime, costByDayUsd, usd] of [
      [old, { [localDateKey(old)]: 10, [localDateKey(today)]: 0.1 }, 10.1],
      [today, { [localDateKey(today)]: 8 }, 8],
    ] as const) {
      const bugFix = { testRunCount: 1, testPassCount: 1, filesModified: ['/src/a.ts'] };
      const times = { startTime, endTime: today + 60_000, estimatedCostUsd: usd, costByDayUsd };
      saveAsWriter(
        store,
        makeSummary({ sessionId: usd === 8 ? 'fresh' : 'old', ...bugFix, ...times }),
      );
    }

    const since = new Date(now - 7 * 86_400_000).toISOString();
    const result = handleGetCostPerOutcome(
      new CostPerOutcomeAnalyzer(),
      new TaskDetector(),
      { since },
      store,
    );

    // $8.10 over 1 + 0.1 / 10.1 bug fixes.
    expect(JSON.parse(result.content[0]!.text).total_tasks).toBe(1.01);
    expect(JSON.parse(result.content[0]!.text).outcome_distribution.bug_fix).toEqual({
      count: 1.01,
      totalCost: 8.1,
      avgCost: 8.0206,
    });
  });

  it('handleGetCostPerOutcome filters tasks by since parameter', () => {
    const analyzer = new CostPerOutcomeAnalyzer();
    const taskDetector = new TaskDetector();

    const now = Date.now();
    // Create an old completed task
    taskDetector.recordToolCall(
      makeToolCall({
        toolName: 'Write',
        filePath: '/src/old.ts',
        timestamp: now - 100_000,
      } as Partial<ToolCallRecord>),
    );
    // Close old task via AskUserQuestion boundary signal
    taskDetector.recordToolCall(
      makeToolCall({
        toolName: 'AskUserQuestion',
        timestamp: now - 50_000,
      }),
    );
    // Create a recent task (active, not completed)
    taskDetector.recordToolCall(
      makeToolCall({
        toolName: 'Edit',
        filePath: '/src/new.ts',
        timestamp: now - 5_000,
      } as Partial<ToolCallRecord>),
    );

    // Filter to only include tasks starting after 60s ago
    const sinceDate = new Date(now - 10_000).toISOString();
    const result = handleGetCostPerOutcome(analyzer, taskDetector, { since: sinceDate });
    const parsed = JSON.parse(result.content[0]!.text);

    expect(parsed.total_tasks).toBe(1);
  });

  it('handleGetCostPerOutcome includes active task', () => {
    const analyzer = new CostPerOutcomeAnalyzer();
    const taskDetector = new TaskDetector();

    // Only an active task (no completed)
    taskDetector.recordToolCall(
      makeToolCall({
        toolName: 'Edit',
        filePath: '/src/active.ts',
        timestamp: Date.now(),
      } as Partial<ToolCallRecord>),
    );

    expect(taskDetector.getCompletedTasks()).toHaveLength(0);
    expect(taskDetector.getCurrentTask()).not.toBeNull();

    const result = handleGetCostPerOutcome(analyzer, taskDetector, {});
    const parsed = JSON.parse(result.content[0]!.text);

    expect(parsed.total_tasks).toBe(1);
  });

  it('handleGetCostPerOutcome handles invalid since date gracefully', () => {
    const analyzer = new CostPerOutcomeAnalyzer();
    const taskDetector = new TaskDetector();

    taskDetector.recordToolCall(
      makeToolCall({
        toolName: 'Write',
        filePath: '/src/file.ts',
        timestamp: Date.now() - 5000,
      } as Partial<ToolCallRecord>),
    );
    taskDetector.recordToolCall(
      makeToolCall({
        toolName: 'Read',
        timestamp: Date.now() + 60_000,
      }),
    );

    // Invalid date string — now returns isError: true (consistent with handleGetSessionHistory)
    const result = handleGetCostPerOutcome(analyzer, taskDetector, { since: 'not-a-date' });
    expect(result.isError).toBe(true);
    const parsed = JSON.parse(result.content[0]!.text);
    expect(parsed).toHaveProperty('error');
  });

  // -------------------------------------------------------------------------
  // 7. get_recommendations
  // -------------------------------------------------------------------------

  it('handleGetRecommendations returns prioritized list with evidence', () => {
    // High correction rate → generates recommendations
    saveAsWriter(
      store,
      makeSummary({
        sessionId: 's1',
        userMessages: 20,
        userCorrections: 8,
      }),
    );

    const trendAnalyzer = new TrendAnalyzer({ sessionStore: store });
    const collaborationProfiler = new CollaborationProfiler({ sessionStore: store });
    const claudeMdTracker = new ClaudeMdTracker({ sessionStore: store });
    const promptFeedbackEngine = new PromptFeedbackEngine({
      sessionStore: store,
      collaborationProfiler,
      claudeMdTracker,
    });
    const costPerOutcomeAnalyzer = new CostPerOutcomeAnalyzer();

    const engine = new RecommendationEngine({
      trendAnalyzer,
      collaborationProfiler,
      claudeMdTracker,
      promptFeedbackEngine,
      costPerOutcomeAnalyzer,
    });

    const result = handleGetRecommendations(engine, { developer: 'alice' });
    const parsed = JSON.parse(result.content[0]!.text);

    expect(parsed).toHaveProperty('recommendations');
    expect(parsed).toHaveProperty('count');
    expect(parsed.count).toBeGreaterThan(0);

    const rec = parsed.recommendations[0];
    expect(rec).toHaveProperty('id');
    expect(rec).toHaveProperty('category');
    expect(rec).toHaveProperty('priority');
    expect(rec).toHaveProperty('detail');
    expect(rec).toHaveProperty('evidence');
  });

  // -------------------------------------------------------------------------
  // 7b. handleGetModelRecommendation
  // -------------------------------------------------------------------------

  it('handleGetModelRecommendation returns model recommendation report', () => {
    const trendAnalyzer = new TrendAnalyzer({ sessionStore: store });

    // Create sessions with strong recommendation
    for (let i = 0; i < 20; i++) {
      saveAsWriter(
        store,
        makeSummary({
          sessionId: `sonnet-${i}`,
          model: 'sonnet',
          efficiencyScore: 0.9,
        }),
      );
      saveAsWriter(
        store,
        makeSummary({
          sessionId: `opus-${i}`,
          model: 'opus',
          efficiencyScore: 0.6,
        }),
      );
    }

    const result = handleGetModelRecommendation(trendAnalyzer, {});
    const parsed = JSON.parse(result.content[0]!.text);

    expect(parsed).toHaveProperty('ranked');
    expect(parsed).toHaveProperty('recommendedModel');
    expect(parsed).toHaveProperty('confidence');
    expect(parsed).toHaveProperty('byOutcome');
    expect(parsed).toHaveProperty('generatedAt');
    expect(parsed.recommendedModel).toBe('sonnet');
    expect(parsed.confidence).toBe('high');
  });

  it('handleGetModelRecommendation returns error for invalid since date', () => {
    const trendAnalyzer = new TrendAnalyzer({ sessionStore: store });

    const result = handleGetModelRecommendation(trendAnalyzer, {
      since: 'invalid-date',
    });

    expect(result.isError).toBe(true);
    const parsed = JSON.parse(result.content[0]!.text);
    expect(parsed.error).toContain('Invalid since date');
  });

  it('handleGetModelRecommendation respects developer filter', () => {
    const trendAnalyzer = new TrendAnalyzer({ sessionStore: store });

    // Alice with sonnet (better) and opus (worse) for comparison
    for (let i = 0; i < 20; i++) {
      saveAsWriter(
        store,
        makeSummary({
          sessionId: `alice-sonnet-${i}`,
          developer: 'alice',
          model: 'sonnet',
          efficiencyScore: 0.9,
        }),
      );
    }
    for (let i = 0; i < 20; i++) {
      saveAsWriter(
        store,
        makeSummary({
          sessionId: `alice-opus-${i}`,
          developer: 'alice',
          model: 'opus',
          efficiencyScore: 0.5,
        }),
      );
    }

    // Bob with only haiku (should not affect Alice's recommendation)
    for (let i = 0; i < 20; i++) {
      saveAsWriter(
        store,
        makeSummary({
          sessionId: `bob-haiku-${i}`,
          developer: 'bob',
          model: 'haiku',
          efficiencyScore: 0.7,
        }),
      );
    }

    const result = handleGetModelRecommendation(trendAnalyzer, {
      developer: 'alice',
    });
    const parsed = JSON.parse(result.content[0]!.text);

    // Alice should get sonnet recommendation (0.9 vs 0.5 = 0.4 gap)
    // with high confidence (20 sessions) due to meaningful gap and comparable runner-up
    expect(parsed.recommendedModel).toBe('sonnet');
    expect(parsed.confidence).toBe('high');
  });

  // -------------------------------------------------------------------------
  // 8. get_platform_comparison — efficiency
  // -------------------------------------------------------------------------

  it('handleGetPlatformComparison returns per-platform efficiency data', () => {
    saveAsWriter(
      store,
      makeSummary({
        sessionId: 'cc-1',
        efficiencyScore: 0.8,
        platform: 'claude-code',
      } as Partial<FullSessionSummary>),
    );
    saveAsWriter(
      store,
      makeSummary({
        sessionId: 'cur-1',
        efficiencyScore: 0.6,
        platform: 'cursor',
      } as Partial<FullSessionSummary>),
    );

    const result = handleGetPlatformComparison(store, { metric: 'efficiency' });
    const parsed = JSON.parse(result.content[0]!.text);

    expect(parsed.metric).toBe('efficiency');
    expect(parsed.platforms).toHaveProperty('claude-code');
    expect(parsed.platforms).toHaveProperty('cursor');
    expect(parsed.platforms['claude-code'].session_count).toBe(1);
    expect(parsed.platforms['claude-code'].average).toBe(0.8);
    expect(parsed.platforms['cursor'].average).toBe(0.6);
  });

  it('handleGetPlatformComparison tags each platform with its support tier', () => {
    saveAsWriter(
      store,
      makeSummary({ sessionId: 'tier-cc', platform: 'claude-code' } as Partial<FullSessionSummary>),
    );
    saveAsWriter(
      store,
      makeSummary({ sessionId: 'tier-q', platform: 'amazon-q' } as Partial<FullSessionSummary>),
    );
    saveAsWriter(
      store,
      makeSummary({ sessionId: 'tier-cur', platform: 'cursor' } as Partial<FullSessionSummary>),
    );

    const parsed = JSON.parse(handleGetPlatformComparison(store, {}).content[0]!.text);

    expect(parsed.platforms['claude-code'].support_tier).toBe('supported');
    expect(parsed.platforms['amazon-q'].support_tier).toBe('deprecated');
    expect(parsed.platforms['cursor'].support_tier).toBe('community');
  });

  it('handleGetPlatformComparison shows an unrecognized platform name as unknown without throwing', () => {
    saveAsWriter(
      store,
      makeSummary({
        sessionId: 'tier-cc2',
        platform: 'claude-code',
      } as Partial<FullSessionSummary>),
    );
    saveAsWriter(
      store,
      makeSummary({
        sessionId: 'tier-future',
        platform: 'some-future-harness',
      } as Partial<FullSessionSummary>),
    );

    const parsed = JSON.parse(handleGetPlatformComparison(store, {}).content[0]!.text);

    expect(parsed.platforms['some-future-harness'].support_tier).toBe('unknown');
    expect(parsed.caveat).toContain('support_tier');
  });

  it('handleGetPlatformComparison adds a support tier caveat only when the tiers differ', () => {
    saveAsWriter(
      store,
      makeSummary({ sessionId: 'same-1', platform: 'claude-code' } as Partial<FullSessionSummary>),
    );
    saveAsWriter(
      store,
      makeSummary({ sessionId: 'same-2', platform: 'kiro' } as Partial<FullSessionSummary>),
    );
    const same = JSON.parse(handleGetPlatformComparison(store, {}).content[0]!.text);
    expect(same.caveat).toBeUndefined();

    saveAsWriter(
      store,
      makeSummary({ sessionId: 'diff-1', platform: 'amazon-q' } as Partial<FullSessionSummary>),
    );
    const mixed = JSON.parse(handleGetPlatformComparison(store, {}).content[0]!.text);
    expect(mixed.caveat).toContain('support tiers');
    expect(mixed.caveat).not.toContain('instrumentation coverage');
  });

  // -------------------------------------------------------------------------
  // 9. get_platform_comparison — cost
  // -------------------------------------------------------------------------

  it('handleGetPlatformComparison returns per-platform cost data', () => {
    saveAsWriter(
      store,
      makeSummary({
        sessionId: 'cc-cost',
        estimatedCostUsd: 1.5,
        platform: 'claude-code',
      } as Partial<FullSessionSummary>),
    );
    saveAsWriter(
      store,
      makeSummary({
        sessionId: 'ws-cost',
        estimatedCostUsd: 0.75,
        platform: 'devin',
      } as Partial<FullSessionSummary>),
    );

    const result = handleGetPlatformComparison(store, { metric: 'cost' });
    const parsed = JSON.parse(result.content[0]!.text);

    expect(parsed.metric).toBe('cost');
    expect(parsed.platforms).toHaveProperty('devin');
    expect(parsed.platforms['devin'].average).toBe(0.75);
  });

  // -------------------------------------------------------------------------
  // 10. get_platform_comparison — defaults
  // -------------------------------------------------------------------------

  it('handleGetPlatformComparison defaults sessions without platform to claude-code', () => {
    saveAsWriter(
      store,
      makeSummary({
        sessionId: 'no-platform',
        efficiencyScore: 0.7,
      }),
    );

    const result = handleGetPlatformComparison(store, {});
    const parsed = JSON.parse(result.content[0]!.text);

    expect(parsed.metric).toBe('efficiency');
    expect(parsed.platforms).toHaveProperty('claude-code');
  });

  // -------------------------------------------------------------------------
  // 11. get_platform_comparison — error_rate weighted formula
  // -------------------------------------------------------------------------

  it('handleGetPlatformComparison error_rate uses weighted formula across sessions', () => {
    // Session A: 1 call, 100% tool failure rate → contributes 1 failed call
    saveAsWriter(
      store,
      makeSummary({
        sessionId: 'er-a',
        toolCallCount: 1,
        toolSuccessRate: 0,
        platform: 'claude-code',
      } as Partial<FullSessionSummary>),
    );
    // Session B: 100 calls, 10% tool failure rate → contributes 10 failed calls
    saveAsWriter(
      store,
      makeSummary({
        sessionId: 'er-b',
        toolCallCount: 100,
        toolSuccessRate: 0.9,
        platform: 'claude-code',
      } as Partial<FullSessionSummary>),
    );

    const result = handleGetPlatformComparison(store, { metric: 'error_rate' });
    const parsed = JSON.parse(result.content[0]!.text);

    // Weighted: (1 + 10) / (1 + 100) = 11/101 ≈ 0.11
    // Unweighted arithmetic mean would be: (1.0 + 0.1) / 2 = 0.55 — very different
    const average = parsed.platforms['claude-code'].average as number;
    expect(average).toBeCloseTo(11 / 101, 2);
    expect(average).not.toBeCloseTo(0.55, 1);
  });

  it('handleGetPlatformComparison error_rate returns 0 when platform has no tool calls', () => {
    saveAsWriter(
      store,
      makeSummary({
        sessionId: 'er-zero',
        toolCallCount: 0,
        toolSuccessRate: 0,
        platform: 'cursor',
      } as Partial<FullSessionSummary>),
    );

    const result = handleGetPlatformComparison(store, { metric: 'error_rate' });
    const parsed = JSON.parse(result.content[0]!.text);

    expect(parsed.platforms['cursor'].average).toBe(0);
  });

  // -------------------------------------------------------------------------
  // 12. get_platform_comparison — error_rate uses tool success, not task success
  // -------------------------------------------------------------------------

  it('handleGetPlatformComparison error_rate reflects tool failures, not test pass rate', () => {
    // Platform with 0 test runs but 50% tool failure — old code showed 0% error rate
    saveAsWriter(
      store,
      makeSummary({
        sessionId: 'no-tests',
        toolCallCount: 10,
        toolSuccessRate: 0.5, // 50% tool success → 50% error rate
        taskSuccessRate: null, // no test runs
        platform: 'devin',
      } as Partial<FullSessionSummary>),
    );

    const result = handleGetPlatformComparison(store, { metric: 'error_rate' });
    const parsed = JSON.parse(result.content[0]!.text);

    // Should report 0.5 (50% tool error rate), not 0 (from null taskSuccessRate ?? 1 → 0%)
    expect(parsed.platforms['devin'].average).toBeCloseTo(0.5, 2);
  });

  // -------------------------------------------------------------------------
  // 12b. get_platform_comparison — visibility level tagging + caveat
  // -------------------------------------------------------------------------

  it('handleGetPlatformComparison tags each platform bucket with its visibility level', () => {
    saveAsWriter(store, makeSummary({ sessionId: 'vis-cc', platform: 'claude-code' }));

    const result = handleGetPlatformComparison(store, {});
    const parsed = JSON.parse(result.content[0]!.text);

    expect(parsed.platforms['claude-code'].visibility_level).toBe('full-hooks');
  });

  it('handleGetPlatformComparison omits the caveat when only one visibility level is present', () => {
    saveAsWriter(
      store,
      makeSummary({ sessionId: 'same-1', platform: 'claude-code' } as Partial<FullSessionSummary>),
    );
    saveAsWriter(
      store,
      makeSummary({ sessionId: 'same-2', platform: 'kiro' } as Partial<FullSessionSummary>),
    );

    const result = handleGetPlatformComparison(store, {});
    const parsed = JSON.parse(result.content[0]!.text);

    expect(parsed.caveat).toBeUndefined();
  });

  it('handleGetPlatformComparison adds a caveat when compared platforms span different visibility levels', () => {
    saveAsWriter(
      store,
      makeSummary({ sessionId: 'mix-1', platform: 'claude-code' } as Partial<FullSessionSummary>),
    );
    saveAsWriter(
      store,
      makeSummary({ sessionId: 'mix-2', platform: 'zed' } as Partial<FullSessionSummary>),
    );

    const result = handleGetPlatformComparison(store, {});
    const parsed = JSON.parse(result.content[0]!.text);

    expect(parsed.caveat).toContain('instrumentation coverage');
  });

  // unbounded developer / notes inputs
  it('handleGetSessionHistory truncates developer over 256 chars', () => {
    const longDev = 'a'.repeat(300);
    saveAsWriter(store, makeSummary({ sessionId: 'dev-long', developer: 'a'.repeat(256) }));
    // Should not throw; developer filter is truncated, returning 0 or 1 sessions
    const result = handleGetSessionHistory(store, { developer: longDev });
    expect(result.content[0]).toBeDefined();
  });

  it('handleGetTrends truncates developer over 256 chars', () => {
    const analyzer = new TrendAnalyzer({ sessionStore: store });
    const longDev = 'b'.repeat(300);
    // Should not throw and returns a result object
    const result = handleGetTrends(analyzer, { developer: longDev, weeks: 4 });
    const parsed = JSON.parse(result.content[0]!.text);
    expect(parsed).toHaveProperty('data_points');
  });

  it('handleGetCollaborationProfile truncates developer over 256 chars', () => {
    const profiler = new CollaborationProfiler({ sessionStore: store });
    const longDev = 'c'.repeat(300);
    const result = handleGetCollaborationProfile(profiler, { developer: longDev });
    const parsed = JSON.parse(result.content[0]!.text);
    // developer in response is the value stored by the profiler (truncated input)
    expect(parsed.developer.length).toBeLessThanOrEqual(256);
  });

  it('handleGetRecommendations truncates developer over 256 chars', () => {
    const trendAnalyzer = new TrendAnalyzer({ sessionStore: store });
    const collaborationProfiler = new CollaborationProfiler({ sessionStore: store });
    const claudeMdTracker = new ClaudeMdTracker({ sessionStore: store });
    const promptFeedbackEngine = new PromptFeedbackEngine({
      sessionStore: store,
      collaborationProfiler,
      claudeMdTracker,
    });
    const costPerOutcomeAnalyzer = new CostPerOutcomeAnalyzer();
    const engine = new RecommendationEngine({
      trendAnalyzer,
      collaborationProfiler,
      claudeMdTracker,
      promptFeedbackEngine,
      costPerOutcomeAnalyzer,
    });
    const longDev = 'd'.repeat(300);
    const result = handleGetRecommendations(engine, { developer: longDev });
    expect(result.content[0]).toBeDefined();
  });

  // -------------------------------------------------------------------------
  // handleGetTeamSummary — teamId validation
  // -------------------------------------------------------------------------

  it('rejects teamId with special characters', async () => {
    const result = await handleGetTeamSummary({
      teamId: "team' OR '1'='1",
      accountId: '12345',
      nrApiKey: 'test-key',
    });
    expect(result.isError).toBe(true);
    expect(result.content[0]).toBeDefined();
    const text = result.content[0].text;
    const parsed = JSON.parse(text);
    expect(parsed.error).toBeDefined();
    expect(parsed.error).toContain('Invalid teamId format');
  });

  it('rejects teamId with spaces', async () => {
    const result = await handleGetTeamSummary({
      teamId: 'team with spaces',
      accountId: '12345',
      nrApiKey: 'test-key',
    });
    expect(result.isError).toBe(true);
    expect(result.content[0]).toBeDefined();
    const text = result.content[0].text;
    const parsed = JSON.parse(text);
    expect(parsed.error).toBeDefined();
  });

  it('accepts teamId with valid characters (does not reject on format)', async () => {
    const result = await handleGetTeamSummary({
      teamId: 'platform-team_123',
      accountId: '12345',
      nrApiKey: 'test-key',
    });
    expect(result.content[0]).toBeDefined();
    const text = result.content[0].text;
    // Valid teamId should not trigger format validation error.
    // May still error from NerdGraph request, but that's OK — we're testing format validation.
    const parsed = JSON.parse(text);
    if (parsed.error) {
      expect(parsed.error).not.toContain('Invalid teamId format');
    }
  });

  it('names the tool when accountId is empty', async () => {
    const result = await handleGetTeamSummary({
      teamId: 'my-team',
      accountId: '',
      nrApiKey: 'test-key',
    });
    expect(result.isError).toBe(true);
    const parsed = JSON.parse(result.content[0].text);
    expect(parsed.error).toBe('nr_observe_get_team_summary needs accountId');
  });

  it('rejects non-numeric accountId', async () => {
    const result = await handleGetTeamSummary({
      teamId: 'my-team',
      accountId: 'not-a-number',
      nrApiKey: 'test-key',
    });
    expect(result.isError).toBe(true);
    const parsed = JSON.parse(result.content[0].text);
    expect(parsed.error).toMatch(/Invalid accountId/);
  });

  it('rejects NaN accountId', async () => {
    const result = await handleGetTeamSummary({
      teamId: 'my-team',
      accountId: 'NaN',
      nrApiKey: 'test-key',
    });
    expect(result.isError).toBe(true);
    const parsed = JSON.parse(result.content[0].text);
    expect(parsed.error).toMatch(/Invalid accountId/);
  });

  it('surfaces NerdGraph errors instead of returning empty results', async () => {
    const fetchSpy = jest.spyOn(global, 'fetch').mockResolvedValueOnce({
      ok: true,
      json: async () => ({ errors: [{ message: 'Access denied' }] }),
    } as Response);

    try {
      const result = await handleGetTeamSummary({
        teamId: 'my-team',
        accountId: '12345',
        nrApiKey: 'test-key',
      });
      const parsed = JSON.parse(result.content[0].text);
      expect(parsed.error).toBeDefined();
      expect(parsed.error).toContain('NerdGraph');
    } finally {
      fetchSpy.mockRestore();
    }
  });

  it('surfaces missing data structure instead of returning empty results', async () => {
    const fetchSpy = jest.spyOn(global, 'fetch').mockResolvedValue({
      ok: true,
      json: async () => ({ data: { actor: { account: { nrql: null } } } }),
    } as Response);

    try {
      const result = await handleGetTeamSummary({
        teamId: 'my-team',
        accountId: '12345',
        nrApiKey: 'test-key',
      });
      const parsed = JSON.parse(result.content[0].text);
      expect(parsed.error).toBeDefined();
    } finally {
      fetchSpy.mockRestore();
    }
  });

  // -------------------------------------------------------------------------
  // negative and out-of-range inputs
  // -------------------------------------------------------------------------

  describe('negative and out-of-range inputs', () => {
    it('handleGetTrends with weeks: -1 does not crash and returns data_points array', () => {
      const analyzer = new TrendAnalyzer({ sessionStore: store });
      const result = handleGetTrends(analyzer, { weeks: -1 });
      const parsed = JSON.parse(result.content[0]!.text);
      expect(parsed.data_points).toBeInstanceOf(Array);
      expect(parsed.metric).toBe('efficiency');
      expect(parsed.weeks).toBe(1); // clamped to minimum 1
    });

    it('handleGetTrends with weeks: 999 does not crash and returns data_points array', () => {
      const analyzer = new TrendAnalyzer({ sessionStore: store });
      const result = handleGetTrends(analyzer, { weeks: 999 });
      const parsed = JSON.parse(result.content[0]!.text);
      expect(parsed.data_points).toBeInstanceOf(Array);
    });

    it('handleGetPlatformComparison with weeks: -1 does not crash', () => {
      const result = handleGetPlatformComparison(store, { weeks: -1 });
      const parsed = JSON.parse(result.content[0]!.text);
      expect(parsed.platforms).toBeDefined();
      expect(parsed.weeks).toBe(-1);
    });

    it('handleGetPlatformComparison with weeks: 999 does not crash', () => {
      const result = handleGetPlatformComparison(store, { weeks: 999 });
      const parsed = JSON.parse(result.content[0]!.text);
      expect(parsed.platforms).toBeDefined();
    });

    it('handleGetTeamSummary rejects since: "yesterday" (plain word, not relative format)', async () => {
      const result = await handleGetTeamSummary({
        teamId: 'my-team',
        accountId: '12345',
        nrApiKey: 'test-key',
        since: 'yesterday',
      });
      expect(result.isError).toBe(true);
      const parsed = JSON.parse(result.content[0].text);
      expect(parsed.error).toMatch(/Invalid since/);
    });

    it('handleGetTeamSummary rejects since: "2026-05-01" (ISO date instead of relative)', async () => {
      const result = await handleGetTeamSummary({
        teamId: 'my-team',
        accountId: '12345',
        nrApiKey: 'test-key',
        since: '2026-05-01',
      });
      expect(result.isError).toBe(true);
      const parsed = JSON.parse(result.content[0].text);
      expect(parsed.error).toMatch(/Invalid since/);
    });

    it('handleGetSessionHistory with limit: 0 does not crash', () => {
      saveAsWriter(store, makeSummary({ sessionId: 'lim-zero' }));
      const result = handleGetSessionHistory(store, { limit: 0 });
      const parsed = JSON.parse(result.content[0]!.text);
      expect(parsed.sessions).toBeInstanceOf(Array);
    });
  });

  // -------------------------------------------------------------------------
  // Findings #1 & #2: team summary NRQL must not use cumulative gauge rollups
  // -------------------------------------------------------------------------

  describe('team summary NRQL uses correct attributes', () => {
    it('cost query uses AiCodingTask not cumulative gauge sum', async () => {
      const bodies: string[] = [];
      const fetchSpy = jest.spyOn(global, 'fetch').mockImplementation(async (_url, init) => {
        if (typeof init?.body === 'string') bodies.push(init.body);
        return {
          ok: true,
          json: async () => ({ data: { actor: { account: { nrql: { results: [] } } } } }),
        } as Response;
      });
      try {
        await handleGetTeamSummary({ teamId: 'my-team', accountId: '12345', nrApiKey: 'test-key' });
        const allBodies = bodies.join('\n');
        expect(allBodies).not.toContain('ai.cost.session_total_usd.sum');
        expect(allBodies).toContain('AiCodingTask');
        expect(allBodies).toContain('ai.estimated_cost_usd');
      } finally {
        fetchSpy.mockRestore();
      }
    });

    it('efficiency query does not reference non-existent .sum rollup attribute', async () => {
      const bodies: string[] = [];
      const fetchSpy = jest.spyOn(global, 'fetch').mockImplementation(async (_url, init) => {
        if (typeof init?.body === 'string') bodies.push(init.body);
        return {
          ok: true,
          json: async () => ({ data: { actor: { account: { nrql: { results: [] } } } } }),
        } as Response;
      });
      try {
        await handleGetTeamSummary({ teamId: 'my-team', accountId: '12345', nrApiKey: 'test-key' });
        const allBodies = bodies.join('\n');
        expect(allBodies).not.toContain('ai.efficiency.score.sum');
        expect(allBodies).toContain('ai.efficiency.score');
      } finally {
        fetchSpy.mockRestore();
      }
    });
  });

  describe('toFiniteNumber', () => {
    it('converts valid numbers', () => {
      expect(toFiniteNumber(123)).toBe(123);
      expect(toFiniteNumber('456')).toBe(456);
      expect(toFiniteNumber(0)).toBe(0);
    });

    it('returns fallback (0) for non-numeric strings', () => {
      expect(toFiniteNumber('abc')).toBe(0);
      expect(toFiniteNumber('')).toBe(0);
    });

    it('returns fallback (0) for undefined and null', () => {
      expect(toFiniteNumber(undefined)).toBe(0);
      expect(toFiniteNumber(null)).toBe(0);
    });

    it('returns fallback (0) for Infinity and NaN', () => {
      expect(toFiniteNumber(Infinity)).toBe(0);
      expect(toFiniteNumber(-Infinity)).toBe(0);
      expect(toFiniteNumber(NaN)).toBe(0);
    });

    it('uses a custom fallback when provided', () => {
      expect(toFiniteNumber('abc', -1)).toBe(-1);
    });
  });

  // -------------------------------------------------------------------------
  // handleGetTeamSummary — success path (byDev construction + result assembly)
  // -------------------------------------------------------------------------

  describe('handleGetTeamSummary success path', () => {
    it('rejects without calling fetch when SSRF validation fails', async () => {
      jest.mocked(validateSsrfUrl).mockImplementation(() => {
        throw new Error('blocked host');
      });
      const fetchSpy = jest.spyOn(global, 'fetch');
      try {
        const result = await handleGetTeamSummary({
          teamId: 'my-team',
          accountId: '12345',
          nrApiKey: 'test-key',
        });
        expect(fetchSpy).not.toHaveBeenCalled();
        expect(result.isError).toBe(true);
        const parsed = JSON.parse(result.content[0]!.text);
        expect(parsed.error).toContain('blocked host');
      } finally {
        fetchSpy.mockRestore();
      }
    });

    it('merges rows from all 3 NRQL queries into developers/totals', async () => {
      const fetchSpy = jest.spyOn(global, 'fetch').mockImplementation(async (_url, init) => {
        const body = typeof init?.body === 'string' ? init.body : '';
        let results: Array<Record<string, unknown>> = [];
        if (body.includes('totalCost')) {
          results = [
            { developer: 'alice', totalCost: 12.5 },
            { developer: 'bob', totalCost: 7.25 },
          ];
        } else if (body.includes('avgScore')) {
          results = [
            { developer: 'alice', avgScore: 0.8 },
            { developer: 'bob', avgScore: 0.6 },
          ];
        } else if (body.includes('antiPatterns')) {
          results = [
            { developer: 'alice', antiPatterns: 3 },
            { developer: 'bob', antiPatterns: 1 },
          ];
        }
        return {
          ok: true,
          json: async () => ({ data: { actor: { account: { nrql: { results } } } } }),
        } as Response;
      });

      try {
        const result = await handleGetTeamSummary({
          teamId: 'my-team',
          accountId: '12345',
          nrApiKey: 'test-key',
        });
        expect(result.isError).toBeUndefined();
        const body = JSON.parse(result.content[0]!.text);

        expect(body.developers).toEqual(
          expect.arrayContaining([
            { developer: 'alice', costUsd: 12.5, efficiencyScore: 0.8, antiPatterns: 3 },
            { developer: 'bob', costUsd: 7.25, efficiencyScore: 0.6, antiPatterns: 1 },
          ]),
        );
        expect(body.totals).toEqual({ costUsd: 19.75, developerCount: 2 });
      } finally {
        fetchSpy.mockRestore();
      }
    });
  });

  // -------------------------------------------------------------------------
  // Digest subscribe / unsubscribe / send + personal insights
  // -------------------------------------------------------------------------

  describe('handleSubscribeDigest()', () => {
    it('rejects a webhook URL that is not a Slack incoming webhook', () => {
      const configFilePath = resolve(tmpDir, 'config.json');
      const result = handleSubscribeDigest('https://evil.example.com/webhook', configFilePath);
      expect(result.isError).toBe(true);
      const body = JSON.parse(result.content[0]!.text);
      expect(body.error).toMatch(/Slack incoming webhook/);
      expect(existsSync(configFilePath)).toBe(false);
    });

    it('writes a valid Slack webhook URL to the config file, preserving existing keys', () => {
      const configFilePath = resolve(tmpDir, 'config.json');
      writeFileSync(configFilePath, JSON.stringify({ developer: 'alice' }), 'utf-8');

      const webhookUrl = 'https://hooks.slack.com/services/T000/B000/XXXX';
      const result = handleSubscribeDigest(webhookUrl, configFilePath);

      expect(result.isError).toBeUndefined();
      const written = JSON.parse(readFileSync(configFilePath, 'utf-8'));
      expect(written.digestWebhookUrl).toBe(webhookUrl);
      expect(written.developer).toBe('alice');
    });
  });

  describe('handleSubscribeDigest() with digestWebhookUrlCommand', () => {
    it('refuses to save a URL the command would outrank, leaving the file unchanged', () => {
      const configFilePath = resolve(tmpDir, 'config.json');
      const original = JSON.stringify({ digestWebhookUrlCommand: ['vault', 'read', 'slack'] });
      writeFileSync(configFilePath, original, 'utf-8');

      const result = handleSubscribeDigest(
        'https://hooks.slack.com/services/T000/B000/XXXX',
        configFilePath,
      );

      expect(result.isError).toBe(true);
      expect(JSON.parse(result.content[0]!.text).error).toMatch(/digestWebhookUrlCommand/);
      expect(readFileSync(configFilePath, 'utf-8')).toBe(original);
    });

    it('refuses to save a URL NEW_RELIC_AI_DIGEST_WEBHOOK_URL would outrank', () => {
      const configFilePath = resolve(tmpDir, 'config.json');
      const saved = process.env.NEW_RELIC_AI_DIGEST_WEBHOOK_URL;
      process.env.NEW_RELIC_AI_DIGEST_WEBHOOK_URL = 'https://hooks.slack.com/services/T/B/ENV';

      try {
        const result = handleSubscribeDigest(
          'https://hooks.slack.com/services/T000/B000/XXXX',
          configFilePath,
        );
        expect(result.isError).toBe(true);
        expect(JSON.parse(result.content[0]!.text).error).toMatch(
          /^NEW_RELIC_AI_DIGEST_WEBHOOK_URL is set/,
        );
      } finally {
        if (saved === undefined) delete process.env.NEW_RELIC_AI_DIGEST_WEBHOOK_URL;
        else process.env.NEW_RELIC_AI_DIGEST_WEBHOOK_URL = saved;
      }
    });
  });

  describe('handleUnsubscribeDigest()', () => {
    it('removes digestWebhookUrl from an existing config file', () => {
      const configFilePath = resolve(tmpDir, 'config.json');
      writeFileSync(
        configFilePath,
        JSON.stringify({ developer: 'alice', digestWebhookUrl: 'https://hooks.slack.com/x' }),
        'utf-8',
      );

      const result = handleUnsubscribeDigest(configFilePath);

      expect(result.isError).toBeUndefined();
      const written = JSON.parse(readFileSync(configFilePath, 'utf-8'));
      expect(written.digestWebhookUrl).toBeUndefined();
      expect(written.developer).toBe('alice');
    });
  });

  describe('handleSendDigest()', () => {
    it('returns the "call subscribe first" message when no webhook is configured', async () => {
      const configFilePath = resolve(tmpDir, 'config.json');
      const generator = new WeeklySummaryGenerator({ storagePath: tmpDir, sessionStore: store });

      const result = await handleSendDigest(generator, configFilePath);

      const body = JSON.parse(result.content[0]!.text);
      expect(body.error).toMatch(/Call nr_observe_subscribe_digest first/);
    });

    it('posts the formatted weekly digest via sendSlackDigest when a webhook is configured', async () => {
      const configFilePath = resolve(tmpDir, 'config.json');
      const webhookUrl = 'https://hooks.slack.com/services/T000/B000/XXXX';
      writeFileSync(configFilePath, JSON.stringify({ digestWebhookUrl: webhookUrl }), 'utf-8');
      saveAsWriter(store, makeSummary({ sessionId: 'digest-week', estimatedCostUsd: 1.5 }));
      const generator = new WeeklySummaryGenerator({ storagePath: tmpDir, sessionStore: store });

      const fetchSpy = jest
        .spyOn(global, 'fetch')
        .mockImplementation(async () => ({ ok: true }) as Response);

      try {
        const result = await handleSendDigest(generator, configFilePath);
        const body = JSON.parse(result.content[0]!.text);

        expect(body.ok).toBe(true);
        expect(body.message).toBe('Digest sent successfully.');
        expect(fetchSpy).toHaveBeenCalledWith(
          webhookUrl,
          expect.objectContaining({ method: 'POST' }),
        );
      } finally {
        fetchSpy.mockRestore();
      }
    });

    it('posts to the startup-resolved override instead of the file URL', async () => {
      const configFilePath = resolve(tmpDir, 'config.json');
      const fileUrl = 'https://hooks.slack.com/services/T000/B000/FILE';
      const overrideUrl = 'https://hooks.slack.com/services/T000/B000/OVERRIDE';
      writeFileSync(configFilePath, JSON.stringify({ digestWebhookUrl: fileUrl }), 'utf-8');
      const generator = new WeeklySummaryGenerator({ storagePath: tmpDir, sessionStore: store });

      const fetchSpy = jest
        .spyOn(global, 'fetch')
        .mockImplementation(async () => ({ ok: true }) as Response);

      try {
        await handleSendDigest(generator, configFilePath, overrideUrl);
        expect(fetchSpy.mock.calls.map((call) => call[0])).toEqual([overrideUrl]);
      } finally {
        fetchSpy.mockRestore();
      }
    });

    it('does not fall back to the file URL when digestWebhookUrlCommand is configured', async () => {
      const configFilePath = resolve(tmpDir, 'config.json');
      writeFileSync(
        configFilePath,
        JSON.stringify({
          digestWebhookUrl: 'https://hooks.slack.com/services/T000/B000/RETIRED',
          digestWebhookUrlCommand: ['vault', 'read', 'slack'],
        }),
        'utf-8',
      );
      const generator = new WeeklySummaryGenerator({ storagePath: tmpDir, sessionStore: store });
      const fetchSpy = jest.spyOn(global, 'fetch');

      try {
        const result = await handleSendDigest(generator, configFilePath);
        const body = JSON.parse(result.content[0]!.text);
        expect(body.error).toMatch(
          /digestWebhookUrlCommand is configured, so the file.s digestWebhookUrl is not used/,
        );
        expect(fetchSpy).not.toHaveBeenCalled();
      } finally {
        fetchSpy.mockRestore();
      }
    });
  });

  describe('handleGetPersonalInsights()', () => {
    it('delegates to PersonalCoach.generate() and returns its result verbatim', () => {
      saveAsWriter(store, makeSummary({ sessionId: 'insights-1', developer: 'alice' }));
      const generator = new WeeklySummaryGenerator({ storagePath: tmpDir, sessionStore: store });

      const result = handleGetPersonalInsights(generator, 'alice');
      const body = JSON.parse(result.content[0]!.text);

      const expected = new PersonalCoach(generator, 'alice').generate();
      expect({ ...body, generatedAt: 0 }).toEqual({ ...expected, generatedAt: 0 });
    });
  });
});

describe('registerCrossSessionTools()', () => {
  it('lists no tools and returns explanatory errors when no deps are provided', async () => {
    const { tools, handlers } = registerCrossSessionTools({});
    expect(tools).toEqual([]);
    expect(Object.keys(handlers).sort()).toEqual([
      'nr_observe_get_agent_team_cost',
      'nr_observe_get_claudemd_impact',
      'nr_observe_get_collaboration_profile',
      'nr_observe_get_cost_per_outcome',
      'nr_observe_get_digest_preview',
      'nr_observe_get_model_recommendation',
      'nr_observe_get_personal_insights',
      'nr_observe_get_platform_comparison',
      'nr_observe_get_recommendations',
      'nr_observe_get_session_history',
      'nr_observe_get_team_summary',
      'nr_observe_get_trends',
      'nr_observe_get_weekly_summary',
      'nr_observe_send_digest',
      'nr_observe_subscribe_digest',
      'nr_observe_unsubscribe_digest',
    ]);
    const result = await handlers.nr_observe_get_session_history!(undefined);
    expect(result.isError).toBe(true);
    expect(JSON.parse(result.content[0]!.text)).toEqual({ error: 'SessionStore not available' });
  });

  it('gates nr_observe_get_team_summary on both teamId and nrApiKey with the "not configured" wording', async () => {
    const { tools, handlers } = registerCrossSessionTools({ teamId: 'team-1' });
    expect(tools.map((t: { name: string }) => t.name)).not.toContain('nr_observe_get_team_summary');
    const result = await handlers.nr_observe_get_team_summary!(undefined);
    expect(result.isError).toBe(true);
    expect(JSON.parse(result.content[0]!.text)).toEqual({
      error: 'teamId or nrApiKey not configured',
    });
  });

  it('gates nr_observe_send_digest on both configFilePath and weeklySummaryGenerator', async () => {
    const { tools, handlers } = registerCrossSessionTools({ configFilePath: '/tmp/x.json' });
    expect(tools.map((t: { name: string }) => t.name)).not.toContain('nr_observe_send_digest');
    const result = await handlers.nr_observe_send_digest!(undefined);
    expect(result.isError).toBe(true);
    expect(JSON.parse(result.content[0]!.text)).toEqual({
      error: 'configFilePath or WeeklySummaryGenerator not available',
    });
  });

  it('gates nr_observe_get_personal_insights on both weeklySummaryGenerator and developer', async () => {
    const generator = new WeeklySummaryGenerator({ storagePath: tmpDir, sessionStore: store });
    const { tools, handlers } = registerCrossSessionTools({ weeklySummaryGenerator: generator });
    expect(tools.map((t: { name: string }) => t.name)).not.toContain(
      'nr_observe_get_personal_insights',
    );
    const result = await handlers.nr_observe_get_personal_insights!(undefined);
    expect(result.isError).toBe(true);
    expect(JSON.parse(result.content[0]!.text)).toEqual({
      error: 'WeeklySummaryGenerator or developer not available',
    });
  });

  it('lists every tool once its backing deps are all present', () => {
    const generator = new WeeklySummaryGenerator({ storagePath: tmpDir, sessionStore: store });
    const trendAnalyzer = new TrendAnalyzer({ sessionStore: store });
    const collaborationProfiler = new CollaborationProfiler({ sessionStore: store });
    const claudeMdTracker = new ClaudeMdTracker({ sessionStore: store });
    const promptFeedbackEngine = new PromptFeedbackEngine({
      sessionStore: store,
      collaborationProfiler,
      claudeMdTracker,
    });
    const costPerOutcomeAnalyzer = new CostPerOutcomeAnalyzer();
    const { tools } = registerCrossSessionTools({
      sessionStore: store,
      weeklySummaryGenerator: generator,
      trendAnalyzer,
      collaborationProfiler,
      claudeMdTracker,
      costPerOutcomeAnalyzer,
      taskDetector: new TaskDetector(),
      recommendationEngine: new RecommendationEngine({
        trendAnalyzer,
        collaborationProfiler,
        claudeMdTracker,
        promptFeedbackEngine,
        costPerOutcomeAnalyzer,
      }),
      teamId: 'team-1',
      nrApiKey: 'NRAK-test',
      accountId: '12345',
      configFilePath: resolve(tmpDir, 'config.json'),
      developer: 'alice',
    });
    expect(tools.map((t: { name: string }) => t.name).sort()).toEqual([
      'nr_observe_get_agent_team_cost',
      'nr_observe_get_claudemd_impact',
      'nr_observe_get_collaboration_profile',
      'nr_observe_get_cost_per_outcome',
      'nr_observe_get_digest_preview',
      'nr_observe_get_model_recommendation',
      'nr_observe_get_personal_insights',
      'nr_observe_get_platform_comparison',
      'nr_observe_get_recommendations',
      'nr_observe_get_session_history',
      'nr_observe_get_team_summary',
      'nr_observe_get_trends',
      'nr_observe_get_weekly_summary',
      'nr_observe_send_digest',
      'nr_observe_subscribe_digest',
      'nr_observe_unsubscribe_digest',
    ]);
  });
});

describe('GET_DIGEST_PREVIEW_TOOL', () => {
  it('is annotated read-only, so MCP clients do not treat the preview as a write', () => {
    expect(GET_DIGEST_PREVIEW_TOOL.annotations.readOnlyHint).toBe(true);
  });
});

describe('windowed tools count a session resumed inside the window', () => {
  const DAY = 86_400_000;
  const now = Date.now();
  const [old, recent] = [now - 10 * DAY, now - 3_600_000];
  const since = new Date(now - 7 * DAY).toISOString();
  const calls = (...times: number[]) =>
    times.map((timestamp) => ({ timestamp, toolName: 'Read', durationMs: null, success: true }));
  const parse = (r: { content: Array<{ text: string }> }) => JSON.parse(r.content[0]!.text);

  // `resumed` started before the window and has $1 and 2 calls inside it,
  // `ended` never came back, and the lead started inside the window.
  beforeEach(() => {
    const team = { teamName: 'session-1a2b3c4d', teammateName: 'coder' };
    saveAsWriter(
      store,
      makeSummary({
        ...team,
        sessionId: 'resumed',
        model: 'opus',
        startTime: old,
        endTime: recent,
        estimatedCostUsd: 5,
        costByDayUsd: { [localDateKey(old)]: 4, [localDateKey(recent)]: 1 },
        toolCallCount: 5,
        timeline: calls(old, old + 1, old + 2, recent - 1, recent),
        efficiencyScore: 0.5,
        toolSuccessRate: 0.6,
      }),
    );
    saveAsWriter(
      store,
      makeSummary({
        ...team,
        sessionId: 'ended',
        model: 'haiku',
        startTime: old,
        endTime: old + 60_000,
        estimatedCostUsd: 3,
        costByDayUsd: { [localDateKey(old)]: 3 },
        toolCallCount: 2,
        timeline: calls(old, old + 60_000),
      }),
    );
    saveAsWriter(
      store,
      makeSummary({
        sessionId: '1a2b3c4d-lead',
        model: 'sonnet',
        startTime: recent,
        endTime: recent + 60_000,
        estimatedCostUsd: 2,
        costByDayUsd: { [localDateKey(recent)]: 2 },
        toolCallCount: 4,
        timeline: calls(recent, recent, recent + 1, recent + 2),
        efficiencyScore: 0.9,
      }),
    );
  });

  it('handleGetAgentTeamCost sums only the in-window cost and calls of a resumed teammate', () => {
    const [team] = parse(handleGetAgentTeamCost(store, { since })).teams;
    expect(team).toMatchObject({ teammate_count: 1, total_cost_usd: 3, total_tool_calls: 6 });
    expect(team.members.map((m: { session_id: string }) => m.session_id)).toEqual([
      '1a2b3c4d-lead',
      'resumed',
    ]);
    expect(team.members[1]).toMatchObject({ estimated_cost_usd: 1, tool_calls: 2 });

    const [whole] = parse(handleGetAgentTeamCost(store, {})).teams;
    expect(whole).toMatchObject({ teammate_count: 2, total_cost_usd: 10, total_tool_calls: 11 });
  });

  it('handleGetAgentTeamCost reports whole calls for a session whose timeline misses some', () => {
    saveAsWriter(
      store,
      makeSummary({
        sessionId: 'long',
        teamName: 'session-9f8e7d6c',
        teammateName: 'coder',
        startTime: old,
        endTime: recent,
        estimatedCostUsd: 3,
        costByDayUsd: { [localDateKey(old)]: 2, [localDateKey(recent)]: 1 },
        toolCallCount: 10,
        timeline: calls(old, recent),
      }),
    );
    const { teams } = parse(handleGetAgentTeamCost(store, { since }));
    const team = teams.find((t: { team_name: string }) => t.team_name === 'session-9f8e7d6c');
    expect(team).toMatchObject({ total_tool_calls: 3, members: [{ tool_calls: 3 }] });
  });

  it('handleGetPlatformComparison averages in-window cost and calls, and whole scores', () => {
    const metric = (m: string) =>
      parse(handleGetPlatformComparison(store, { metric: m, weeks: 1 })).platforms['claude-code'];
    expect(metric('cost')).toMatchObject({ session_count: 2, average: 1.5 });
    expect(metric('tool_calls').average).toBe(3);
    expect(metric('error_rate').average).toBe(0.13);
    expect(metric('efficiency').average).toBe(0.7);
  });

  it('handleGetModelRecommendation ranks a resumed session whole, after the developer filter', () => {
    const analyzer = new TrendAnalyzer({ sessionStore: store });
    const ranked = (args: { since?: string; developer?: string }) =>
      parse(handleGetModelRecommendation(analyzer, args)).ranked.map(
        (r: { model: string; avgCostUsd: number }) => [r.model, r.avgCostUsd],
      );
    expect(ranked({ since })).toEqual([
      ['sonnet', 2],
      ['opus', 5],
    ]);
    expect(ranked({ since, developer: 'bob' })).toEqual([]);
    expect(ranked({})).toEqual([
      ['sonnet', 2],
      ['haiku', 3],
      ['opus', 5],
    ]);
  });
});
