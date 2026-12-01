import { jest, describe, it, expect, beforeEach, afterEach } from '@jest/globals';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  rmSync,
  readFileSync,
  readdirSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { basename, resolve, join } from 'node:path';
import { tmpdir } from 'node:os';
import {
  SessionStore,
  buildSessionSummary,
  combineSessionFiles,
  deserializeFullSessionSummary,
  hasAttributableActivity,
  mergeSummaries,
  sessionSummaryToDriftRecord,
} from './session-store.js';
import type { BuildSessionSummarySources, FullSessionSummary } from './session-store.js';
import type { ReplayTimelineEntry } from './types.js';
import type { SessionTracker } from '../metrics/session-tracker.js';
import { CostTracker } from '../metrics/cost-tracker.js';
import { buildCostTrackerSeed } from '../metrics/cost-tracker-seed.js';
import { makeUsage } from '../__test-utils__/token-usage.js';
import { FirstSaveBaselines } from '../metrics/first-save-baselines.js';
import { localDateKey } from '../lib/date.js';
import { computeHistoricalCosts } from './historical-costs.js';
import type { CostMetrics } from '../metrics/cost-tracker.js';
import type { TaskDetector } from '../metrics/task-detector.js';
import type { AntiPatternDetector } from '../metrics/anti-patterns.js';
import type { EfficiencyScorer } from '../metrics/efficiency-score.js';
import type { TranscriptMessageTracker } from '../metrics/transcript-message-tracker.js';
import type { SessionOutcomeRecord } from '../metrics/instruction-drift-tracker.js';
import { ToolSelectionScorer, toToolSelectionSummary } from '../metrics/tool-selection-scorer.js';
import type { ModelUsageTracker } from '../metrics/model-usage-tracker.js';
import type { QualityProxyTracker } from '../metrics/quality-proxy-tracker.js';
import { ZERO_QUALITY_PROXY_COUNTS } from '../metrics/quality-proxy-tracker.js';
import type { TurnCostAttributor } from '../metrics/turn-cost-attributor.js';

let stderrSpy: ReturnType<typeof jest.spyOn>;
let tmpDir: string;

beforeEach(() => {
  stderrSpy = jest.spyOn(console, 'error').mockImplementation(() => undefined);
  tmpDir = resolve(
    tmpdir(),
    `nr-session-store-test-${Date.now()}-${Math.random().toString(36).slice(2)}`,
  );
  mkdirSync(resolve(tmpDir, 'sessions'), { recursive: true });
});

afterEach(() => {
  stderrSpy.mockRestore();
  if (existsSync(tmpDir)) {
    rmSync(tmpDir, { recursive: true, force: true });
  }
});

function makeSummary(overrides?: Partial<FullSessionSummary>): FullSessionSummary {
  const now = Date.now();
  return {
    sessionId: `sess-${now}`,
    sessionName: 'my-project',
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
    testRunCount: 1,
    testPassCount: 1,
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

describe('hasAttributableActivity', () => {
  it('is false for a genuinely empty summary (no tool calls, no subagent cost, no timeline)', () => {
    expect(hasAttributableActivity({ toolCallCount: 0, subagentCostUsd: 0, timeline: [] })).toBe(
      false,
    );
  });

  it('is true when toolCallCount is positive', () => {
    expect(hasAttributableActivity({ toolCallCount: 1 })).toBe(true);
  });

  it('is true when subagentCostUsd is positive even with zero tool calls', () => {
    expect(hasAttributableActivity({ toolCallCount: 0, subagentCostUsd: 0.01 })).toBe(true);
  });

  it('is true when the timeline has entries even with zero tool calls and zero subagent cost', () => {
    expect(hasAttributableActivity({ toolCallCount: 0, subagentCostUsd: 0, timeline: [{}] })).toBe(
      true,
    );
  });

  it('treats every field as optional, defaulting each to its empty value', () => {
    expect(hasAttributableActivity({})).toBe(false);
  });
});

describe('agent-team fields', () => {
  const sessionTracker = {
    getMetrics: () => ({
      sessionId: 'sess-team',
      sessionName: null,
      sessionStartTime: Date.now(),
      toolCallCount: 0,
      toolCallCountByTool: {},
      bashCommandsRun: 0,
      toolSuccessRate: null,
    }),
  } as unknown as SessionTracker;

  it('buildSessionSummary carries the team and teammate name from sources', () => {
    const summary = buildSessionSummary({
      sessionTracker,
      developer: 'dev1',
      teamName: 'session-1a2b3c4d',
      teammateName: 'reviewer',
    });
    expect(summary).toMatchObject({ teamName: 'session-1a2b3c4d', teammateName: 'reviewer' });
  });

  it('buildSessionSummary leaves both unset outside an agent team', () => {
    const summary = buildSessionSummary({ sessionTracker, developer: 'dev1' });
    expect(summary).not.toHaveProperty('teamName');
    expect(summary).not.toHaveProperty('teammateName');
  });

  it('deserializeFullSessionSummary round-trips both fields', () => {
    const summary = makeSummary({ teamName: 'session-1a2b3c4d', teammateName: 'reviewer' });
    const roundTripped = deserializeFullSessionSummary(
      JSON.parse(JSON.stringify(summary)) as Record<string, unknown>,
    );
    expect(roundTripped).toMatchObject({ teamName: 'session-1a2b3c4d', teammateName: 'reviewer' });
  });

  it('mergeSummaries keeps the team when a later checkpoint has not read it yet', () => {
    const existing = makeSummary({ teamName: 'session-1a2b3c4d', teammateName: 'reviewer' });
    const merged = mergeSummaries(existing, makeSummary());
    expect(merged).toMatchObject({ teamName: 'session-1a2b3c4d', teammateName: 'reviewer' });
  });
});

describe('instructionPromptHash field', () => {
  it('buildSessionSummary sets instructionPromptHash from sources', () => {
    const sessionTracker = {
      getMetrics: () => ({
        sessionId: 'sess-1',
        sessionName: null,
        sessionStartTime: Date.now(),
        toolCallCount: 0,
        toolCallCountByTool: {},
        bashCommandsRun: 0,
        toolSuccessRate: null,
      }),
    } as unknown as SessionTracker;

    const summary = buildSessionSummary({
      sessionTracker,
      developer: 'dev1',
      instructionPromptHash: 'hash-abc',
    });

    expect(summary.instructionPromptHash).toBe('hash-abc');
  });

  it('buildSessionSummary defaults instructionPromptHash to null when not provided', () => {
    const sessionTracker = {
      getMetrics: () => ({
        sessionId: 'sess-2',
        sessionName: null,
        sessionStartTime: Date.now(),
        toolCallCount: 0,
        toolCallCountByTool: {},
        bashCommandsRun: 0,
        toolSuccessRate: null,
      }),
    } as unknown as SessionTracker;

    const summary = buildSessionSummary({ sessionTracker, developer: 'dev1' });

    expect(summary.instructionPromptHash).toBeNull();
  });

  it('deserializeFullSessionSummary round-trips instructionPromptHash', () => {
    const summary = makeSummary({ instructionPromptHash: 'hash-xyz' });
    const roundTripped = deserializeFullSessionSummary(
      JSON.parse(JSON.stringify(summary)) as Record<string, unknown>,
    );
    expect(roundTripped.instructionPromptHash).toBe('hash-xyz');
  });

  it('deserializeFullSessionSummary defaults instructionPromptHash to null when the field is missing', () => {
    const summary = makeSummary();
    const raw = JSON.parse(JSON.stringify(summary)) as Record<string, unknown>;
    delete raw.instructionPromptHash;
    const roundTripped = deserializeFullSessionSummary(raw);
    expect(roundTripped.instructionPromptHash).toBeNull();
  });

  it('deserializeFullSessionSummary round-trips timeline[].cwd', () => {
    // Without this field surviving a disk round-trip, a session read back via
    // loadAllSessions()/loadSession() (any window wider than what a process
    // already holds live) can never attribute its git activity to a
    // worktree — replaySessionToActivityRecords resolves identity from this
    // field, and it silently fell back to 'unattributed' for every historical
    // session before this test existed.
    const summary = makeSummary({
      timeline: [
        {
          timestamp: Date.now(),
          toolName: 'Bash',
          durationMs: 50,
          success: true,
          command: 'git commit -m "x"',
          cwd: '/Users/alice/repo/.claude/worktrees/feature-a',
        },
      ],
    });
    const roundTripped = deserializeFullSessionSummary(
      JSON.parse(JSON.stringify(summary)) as Record<string, unknown>,
    );
    expect(roundTripped.timeline?.[0]?.cwd).toBe('/Users/alice/repo/.claude/worktrees/feature-a');
  });
});

describe('skillBreakdown field', () => {
  it('buildSessionSummary reads skillBreakdown from turnCostAttributor.getMetrics().costBySkill', () => {
    const sessionTracker = {
      getMetrics: () => ({
        sessionId: 'sess-skill',
        sessionName: null,
        sessionStartTime: Date.now(),
        toolCallCount: 0,
        toolCallCountByTool: {},
        bashCommandsRun: 0,
        toolSuccessRate: null,
      }),
    } as unknown as SessionTracker;
    const turnCostAttributor = {
      getMetrics: () => ({
        turns: [],
        costByToolType: {},
        costBySkill: {
          'pstack:poteto-mode': { callCount: 3 },
          simplify: { callCount: 1 },
        },
        totalAttributedCost: 0,
        attributionRate: 0,
      }),
    } as unknown as TurnCostAttributor;

    const summary = buildSessionSummary({ sessionTracker, turnCostAttributor, developer: 'dev1' });

    expect(summary.skillBreakdown).toEqual({ 'pstack:poteto-mode': 3, simplify: 1 });
  });

  it('buildSessionSummary defaults skillBreakdown to {} when no turnCostAttributor is passed', () => {
    const sessionTracker = {
      getMetrics: () => ({
        sessionId: 'sess-skill-none',
        sessionName: null,
        sessionStartTime: Date.now(),
        toolCallCount: 0,
        toolCallCountByTool: {},
        bashCommandsRun: 0,
        toolSuccessRate: null,
      }),
    } as unknown as SessionTracker;

    const summary = buildSessionSummary({ sessionTracker, developer: 'dev1' });

    expect(summary.skillBreakdown).toEqual({});
  });

  it('mergeSummaries merges skillBreakdown with the same max-per-key, union-of-keys semantics mergeCounts gives toolBreakdown', () => {
    const existing = makeSummary({ skillBreakdown: { simplify: 5, 'code-review': 2 } });
    const incoming = makeSummary({ skillBreakdown: { simplify: 3, 'pstack:how': 4 } });

    const merged = mergeSummaries(existing, incoming);

    expect(merged.skillBreakdown).toEqual({ simplify: 5, 'code-review': 2, 'pstack:how': 4 });
  });

  it('deserializeFullSessionSummary defaults skillBreakdown to {} when the field is missing', () => {
    const raw = JSON.parse(JSON.stringify(makeSummary())) as Record<string, unknown>;
    delete raw.skillBreakdown;

    expect(deserializeFullSessionSummary(raw).skillBreakdown).toEqual({});
  });

  it('deserializeFullSessionSummary drops non-number values from skillBreakdown', () => {
    const raw = JSON.parse(JSON.stringify(makeSummary())) as Record<string, unknown>;
    raw.skillBreakdown = { simplify: 3, 'code-review': 'not-a-number' };

    expect(deserializeFullSessionSummary(raw).skillBreakdown).toEqual({ simplify: 3 });
  });
});

describe('sessionSummaryToDriftRecord', () => {
  it('returns null when instructionPromptHash is null', () => {
    const summary = makeSummary({ instructionPromptHash: null });
    expect(sessionSummaryToDriftRecord(summary)).toBeNull();
  });

  it('maps a summary with a prompt hash into a SessionOutcomeRecord', () => {
    const summary = makeSummary({
      sessionId: 'sess-3',
      instructionPromptHash: 'hash-123',
      endTime: 1_700_000_000_000,
      taskSuccessRate: 0.8,
      tokensInput: 1000,
      tokensOutput: 500,
      taskCount: 4,
      efficiencyScore: 0.9,
      antiPatterns: [
        { type: 'thrashing', file: 'a.ts' },
        { type: 'thrashing', file: 'b.ts' },
        { type: 'thrashing', file: 'c.ts' },
      ],
    });

    const record = sessionSummaryToDriftRecord(summary) as SessionOutcomeRecord;

    expect(record).not.toBeNull();
    expect(record.sessionId).toBe('sess-3');
    expect(record.promptHash).toBe('hash-123');
    expect(record.timestamp).toBe(1_700_000_000_000);
    expect(record.successRate).toBe(0.8);
    expect(record.totalTokens).toBe(1500);
    expect(record.thrashingIncidents).toBe(3);
    expect(record.taskCount).toBe(4);
    expect(record.avgEfficiency).toBe(0.9);
  });

  it('defaults thrashingIncidents to 0 when no thrashing anti-pattern is present', () => {
    const summary = makeSummary({
      instructionPromptHash: 'hash-456',
      antiPatterns: [{ type: 're_reading', file: 'x.ts' }],
    });

    const record = sessionSummaryToDriftRecord(summary) as SessionOutcomeRecord;
    expect(record.thrashingIncidents).toBe(0);
  });
});

describe('buildSessionSummary anti-patterns', () => {
  const mockSessionTracker = {
    getMetrics: () => ({
      sessionId: 'ap-session',
      sessionStartTime: 1_700_000_000_000,
      sessionDurationMs: 10_000,
      toolCallCount: 1,
      toolCallCountByTool: { Edit: 1 },
      toolDurationMsByTool: {},
      toolSuccessRate: 1,
      toolSuccessRateByTool: {},
      toolErrorCount: 0,
      toolErrorsByType: {},
      uniqueFilesRead: 0,
      uniqueFilesWritten: 1,
      bashCommandsRun: 0,
      bashExitCodes: {},
      searchQueries: 0,
      toolCallTimeline: [],
    }),
  };

  const mockTaskDetector = {
    getCurrentTask: () => null,
    getMetrics: () => ({
      totalTasksCompleted: 1,
      currentTaskActive: false,
      currentTaskToolCalls: 0,
      averageTaskDurationMs: 10_000,
      averageToolCallsPerTask: 1,
      completedTasks: [
        {
          taskId: 't1',
          startTime: 1_700_000_000_000,
          endTime: 1_700_000_010_000,
          durationMs: 10_000,
          toolCallCount: 1,
          toolCallsByType: { Edit: 1 },
          filesRead: [],
          filesModified: ['/src/auth.ts'],
          linesChanged: 2,
          linesAdded: 2,
          linesRemoved: 0,
          bashCommandsRun: 0,
          testsRun: 0,
          testsPassed: 0,
          buildRun: 0,
          buildPassed: 0,
          estimatedCostUsd: 0.01,
          tokensUsed: 100,
          askedUserQuestions: 0,
          subAgentsSpawned: 0,
          toolCalls: [
            {
              id: 'tc1',
              sessionId: 'ap-session',
              toolName: 'Edit',
              toolUseId: 'tu1',
              timestamp: 1_700_000_001_000,
              durationMs: 20,
              success: true,
              filePath: '/src/auth.ts',
            },
          ],
        },
      ],
    }),
  };

  it('persists file and the real per-incident occurrence count', () => {
    const mockAntiPatternDetector = {
      analyze: () => ({
        readEfficiency: null,
        verifyRate: null,
        patterns: [
          {
            type: 'thrashing',
            file: '/src/auth.ts',
            iterations: 4,
            tokensWasted: 200,
            suggestion: 'Read the test failure output before editing again.',
          },
        ],
      }),
    };

    const summary = buildSessionSummary({
      sessionTracker: mockSessionTracker as unknown as SessionTracker,
      taskDetector: mockTaskDetector as unknown as TaskDetector,
      antiPatternDetector: mockAntiPatternDetector as unknown as AntiPatternDetector,
      developer: 'alice',
    });

    expect(summary.antiPatterns).toEqual([
      { type: 'thrashing', file: '/src/auth.ts', iterations: 4 },
    ]);
  });

  it('scores tool selection with each call attributed by backfillRecord', () => {
    const [task] = mockTaskDetector.getMetrics().completedTasks;
    const readTaskDetector = {
      getCurrentTask: () => null,
      getMetrics: () => ({
        ...mockTaskDetector.getMetrics(),
        completedTasks: [
          {
            ...task,
            toolCalls: ['toolu_a', 'toolu_b', 'toolu_c'].map((toolUseId, i) => ({
              id: `r${i}`,
              sessionId: 'ap-session',
              toolName: 'Read',
              toolUseId,
              timestamp: 1_700_000_001_000 + i * 1000,
              durationMs: 20,
              success: true,
              filePath: '/src/shared.ts',
            })),
          },
        ],
      }),
    };
    const agentByToolUse = new Map([
      ['toolu_a', 'agent-1'],
      ['toolu_b', 'agent-2'],
      ['toolu_c', 'agent-3'],
    ]);
    const build = (backfillRecord?: BuildSessionSummarySources['backfillRecord']) =>
      buildSessionSummary({
        sessionTracker: mockSessionTracker as unknown as SessionTracker,
        taskDetector: readTaskDetector as unknown as TaskDetector,
        toolSelectionScorer: new ToolSelectionScorer(),
        developer: 'alice',
        ...(backfillRecord && { backfillRecord }),
      }).toolSelectionMetrics;

    expect(build()).toMatchObject({ totalCalls: 3, redundantReadCount: 1 });
    expect(build((r) => ({ ...r, agentId: agentByToolUse.get(r.toolUseId ?? '') }))).toMatchObject({
      totalCalls: 3,
      redundantReadCount: 0,
    });
  });

  it('keeps one row per incident when multiple incidents share a type', () => {
    const mockAntiPatternDetector = {
      analyze: () => ({
        readEfficiency: null,
        verifyRate: null,
        patterns: [
          {
            type: 'thrashing',
            file: '/src/auth.ts',
            iterations: 4,
            tokensWasted: 200,
            suggestion: 's1',
          },
          {
            type: 'thrashing',
            file: '/src/session.ts',
            iterations: 2,
            tokensWasted: 80,
            suggestion: 's2',
          },
        ],
      }),
    };

    const summary = buildSessionSummary({
      sessionTracker: mockSessionTracker as unknown as SessionTracker,
      taskDetector: mockTaskDetector as unknown as TaskDetector,
      antiPatternDetector: mockAntiPatternDetector as unknown as AntiPatternDetector,
      developer: 'alice',
    });

    expect(summary.antiPatterns).toHaveLength(2);
    expect(summary.antiPatterns.map((p) => p.file)).toEqual(['/src/auth.ts', '/src/session.ts']);
  });

  it('round-trips file/iterations through JSON serialization', () => {
    const original = makeSummary({
      antiPatterns: [{ type: 're_reading', file: '/src/config.ts', readCount: 6 }],
    });
    const raw = JSON.parse(JSON.stringify(original)) as Record<string, unknown>;
    const roundTripped = deserializeFullSessionSummary(raw);

    expect(roundTripped.antiPatterns).toEqual([
      { type: 're_reading', file: '/src/config.ts', readCount: 6 },
    ]);
  });

  it('deserializes legacy {type, count} session files into `count` separate incidents of that type', () => {
    const raw = { sessionId: 'legacy-1', antiPatterns: [{ type: 'thrashing', count: 3 }] };
    const roundTripped = deserializeFullSessionSummary(raw);

    expect(roundTripped.antiPatterns).toEqual([
      { type: 'thrashing' },
      { type: 'thrashing' },
      { type: 'thrashing' },
    ]);
  });

  it('expands a legacy {type, count: 5} entry into 5 rows of that type, matching the historical aggregate', () => {
    const raw = { sessionId: 'legacy-2', antiPatterns: [{ type: 'thrashing', count: 5 }] };
    const roundTripped = deserializeFullSessionSummary(raw);

    expect(roundTripped.antiPatterns).toHaveLength(5);
    expect(roundTripped.antiPatterns.every((p) => p.type === 'thrashing')).toBe(true);
  });

  it('reads a modelBreakdown entry written before cache token fields existed with both cache counts at 0', () => {
    const raw = {
      sessionId: 'legacy-3',
      modelBreakdown: {
        'claude-sonnet-4-6': {
          requestCount: 4,
          totalInputTokens: 120,
          totalOutputTokens: 60,
          totalCostUsd: 0.3,
        },
      },
    };
    const roundTripped = deserializeFullSessionSummary(raw);

    expect(roundTripped.modelBreakdown).toEqual({
      'claude-sonnet-4-6': {
        requestCount: 4,
        totalInputTokens: 120,
        totalOutputTokens: 60,
        totalCostUsd: 0.3,
        totalCacheReadTokens: 0,
        totalCacheCreationTokens: 0,
        totalThinkingTokens: 0,
      },
    });
  });
});

function makeSessionTracker(): SessionTracker {
  return {
    getMetrics: () => ({
      sessionId: 'test-session',
      sessionName: null,
      sessionStartTime: 1_700_000_000_000,
      sessionDurationMs: 0,
      toolCallCount: 0,
      toolCallCountByTool: {},
      toolDurationMsByTool: {},
      toolSuccessRate: 1,
      toolSuccessRateByTool: {},
      toolErrorCount: 0,
      toolErrorsByType: {},
      uniqueFilesRead: 0,
      uniqueFilesWritten: 0,
      bashCommandsRun: 0,
      bashExitCodes: {},
      searchQueries: 0,
      toolCallTimeline: [],
    }),
  } as unknown as SessionTracker;
}

// ---------------------------------------------------------------------------
// SessionStore
// ---------------------------------------------------------------------------

describe('SessionStore', () => {
  it('saveSession writes JSON file with YYYY-MM-DD_sessionId.json naming', () => {
    const store = new SessionStore({ storagePath: tmpDir });
    const summary = makeSummary({
      sessionId: 'abc-123',
      startTime: new Date('2026-04-15T10:00:00Z').getTime(),
    });

    store.saveSession(summary);

    const files = readdirSync(resolve(tmpDir, 'sessions'));
    expect(files).toHaveLength(1);
    expect(files[0]).toBe('2026-04-15_abc-123.json');
  });

  it('saveSession returns the file it merged against, or null when it writes nothing', () => {
    const store = new SessionStore({ storagePath: tmpDir });
    const startTime = new Date('2026-04-15T10:00:00Z').getTime();
    const empty = makeSummary({ sessionId: 'reports-write', startTime, toolCallCount: 0 });
    const noUsage = {
      ...empty,
      toolBreakdown: {},
      tokensInput: 0,
      tokensOutput: 0,
      tokensThinking: 0,
      estimatedCostUsd: 0,
      subagentCostUsd: 0,
      timeline: [],
    };

    expect(store.saveSession(noUsage)).toBeNull();
    expect(store.saveSession(makeSummary({ sessionId: 'reports-write', startTime }))).toEqual({
      previous: null,
    });
    const firstFile = store.loadSession('reports-write');
    expect(
      store.saveSession(makeSummary({ sessionId: 'reports-write', startTime, toolCallCount: 12 })),
    ).toEqual({ previous: firstFile });
    expect(store.saveSession(noUsage)).toBeNull();
  });

  it('does not let an empty summary clobber a recorded session', () => {
    const store = new SessionStore({ storagePath: tmpDir });
    const startTime = new Date('2026-04-15T10:00:00Z').getTime();
    store.saveSession(makeSummary({ sessionId: 'clobber-me', startTime, toolCallCount: 12 }));

    // A short-lived process that adopted the same session id via the
    // session-by-cwd breadcrumb but saw no hook activity.
    store.saveSession(
      makeSummary({ sessionId: 'clobber-me', startTime, toolCallCount: 0, toolBreakdown: {} }),
    );

    expect(store.loadSession('clobber-me')!.toolCallCount).toBe(12);
  });

  it('does not let an empty summary clobber a chat-only session', () => {
    const store = new SessionStore({ storagePath: tmpDir });
    const startTime = new Date('2026-04-15T10:00:00Z').getTime();
    const noActivity = {
      sessionId: 'chat-only',
      startTime,
      toolCallCount: 0,
      toolBreakdown: {},
      subagentCostUsd: 0,
      tokensThinking: 0,
    };
    store.saveSession(
      makeSummary({
        ...noActivity,
        estimatedCostUsd: 0.5,
        tokensInput: 4000,
        tokensOutput: 800,
        modelBreakdown: {
          'claude-sonnet-4-20250514': {
            requestCount: 1,
            totalInputTokens: 4000,
            totalOutputTokens: 800,
            totalCostUsd: 0.5,
            totalCacheReadTokens: 0,
            totalCacheCreationTokens: 0,
            totalThinkingTokens: 0,
          },
        },
      }),
    );

    store.saveSession(
      makeSummary({
        ...noActivity,
        estimatedCostUsd: 0,
        tokensInput: 0,
        tokensOutput: 0,
        modelBreakdown: {},
      }),
    );

    const saved = store.loadSession('chat-only')!;
    expect(saved.estimatedCostUsd).toBeCloseTo(0.5, 4);
    expect(saved.tokensInput).toBe(4000);
    expect(saved.modelBreakdown).not.toEqual({});
  });

  it('merges a summary with cost but no tool calls into a recorded session', () => {
    const store = new SessionStore({ storagePath: tmpDir });
    const startTime = new Date('2026-04-15T10:00:00Z').getTime();
    store.saveSession(
      makeSummary({
        sessionId: 'chat-after',
        startTime,
        toolCallCount: 12,
        estimatedCostUsd: 0.0192,
      }),
    );

    store.saveSession(
      makeSummary({
        sessionId: 'chat-after',
        startTime,
        toolCallCount: 0,
        toolBreakdown: {},
        estimatedCostUsd: 0.0288,
      }),
    );

    const saved = store.loadSession('chat-after')!;
    expect(saved.estimatedCostUsd).toBeCloseTo(0.0288, 4);
    expect(saved.toolCallCount).toBe(12);
  });

  it('merges a self-reported summary with no tool calls into a recorded session', () => {
    const store = new SessionStore({ storagePath: tmpDir });
    const startTime = new Date('2026-04-15T10:00:00Z').getTime();
    store.saveSession(makeSummary({ sessionId: 'reported', startTime, toolCallCount: 12 }));

    store.saveSession(
      makeSummary({
        sessionId: 'reported',
        startTime,
        toolCallCount: 0,
        toolBreakdown: {},
        tokensInput: 99_000,
        selfReportCount: 1,
      }),
    );

    expect(store.loadSession('reported')).toMatchObject({ toolCallCount: 12, tokensInput: 99_000 });
  });

  it('writes the first file of a session that holds only a self-report', () => {
    const store = new SessionStore({ storagePath: tmpDir });
    const idle = {
      toolCallCount: 0,
      toolBreakdown: {},
      estimatedCostUsd: 0,
      tokensInput: 0,
      tokensOutput: 0,
      tokensThinking: 0,
    };

    const saved = store.saveSession(
      makeSummary({ ...idle, sessionId: 'reported-only', selfReportCount: 1 }),
    );

    expect(saved).not.toBeNull();
  });

  it('keeps the larger selfReportCount', () => {
    const store = new SessionStore({ storagePath: tmpDir });
    const startTime = new Date('2026-04-15T10:00:00Z').getTime();
    store.saveSession(makeSummary({ sessionId: 'counted', startTime, selfReportCount: 2 }));

    store.saveSession(makeSummary({ sessionId: 'counted', startTime, selfReportCount: 1 }));

    expect(store.loadSession('counted')?.selfReportCount).toBe(2);
  });

  it('does not create a file for a session that recorded no usage', () => {
    const store = new SessionStore({ storagePath: tmpDir });
    store.saveSession(
      makeSummary({
        sessionId: 'idle-window',
        toolCallCount: 0,
        toolBreakdown: {},
        model: null,
        estimatedCostUsd: 0,
        tokensInput: 0,
        tokensOutput: 0,
        tokensThinking: 0,
      }),
    );

    expect(store.loadSession('idle-window')).toBeNull();
  });

  it('still creates a file for a chat-only session with cost but no tool calls', () => {
    const store = new SessionStore({ storagePath: tmpDir });
    store.saveSession(
      makeSummary({
        sessionId: 'chat-only',
        toolCallCount: 0,
        toolBreakdown: {},
        estimatedCostUsd: 0.4,
      }),
    );

    expect(store.loadSession('chat-only')).not.toBeNull();
  });

  it('still overwrites when the new summary has activity', () => {
    const store = new SessionStore({ storagePath: tmpDir });
    const startTime = new Date('2026-04-15T10:00:00Z').getTime();
    store.saveSession(makeSummary({ sessionId: 'grow', startTime, toolCallCount: 3 }));
    store.saveSession(makeSummary({ sessionId: 'grow', startTime, toolCallCount: 9 }));

    expect(store.loadSession('grow')!.toolCallCount).toBe(9);
  });

  it('accepts a subagent-only incoming summary (zero tool calls, real subagent cost) over a recorded existing session', () => {
    const store = new SessionStore({ storagePath: tmpDir });
    const startTime = new Date('2026-04-15T10:00:00Z').getTime();
    store.saveSession(makeSummary({ sessionId: 'orphan', startTime, toolCallCount: 12 }));

    // A dead-parent session whose only new activity is its subagent tail —
    // zero tool calls, but real dollars — is exactly the write hasAttributableActivity
    // is meant to admit.
    store.saveSession(
      makeSummary({
        sessionId: 'orphan',
        startTime,
        toolCallCount: 0,
        toolBreakdown: {},
        subagentCostUsd: 3.5,
      }),
    );

    const loaded = store.loadSession('orphan');
    expect(loaded?.toolCallCount).toBe(12);
    expect(loaded?.subagentCostUsd).toBe(3.5);
  });

  it('still refuses a genuinely empty incoming summary against a subagent-only existing session', () => {
    const store = new SessionStore({ storagePath: tmpDir });
    const startTime = new Date('2026-04-15T10:00:00Z').getTime();
    store.saveSession(
      makeSummary({
        sessionId: 'subagent-only',
        startTime,
        toolCallCount: 0,
        toolBreakdown: {},
        subagentCostUsd: 3.5,
      }),
    );
    store.saveSession(
      makeSummary({
        sessionId: 'subagent-only',
        startTime,
        toolCallCount: 0,
        toolBreakdown: {},
        subagentCostUsd: 0,
      }),
    );

    expect(store.loadSession('subagent-only')?.subagentCostUsd).toBe(3.5);
  });

  it('loadSession reads and parses a saved session', () => {
    const store = new SessionStore({ storagePath: tmpDir });
    const summary = makeSummary({ sessionId: 'load-test' });

    store.saveSession(summary);
    const loaded = store.loadSession('load-test');

    expect(loaded).not.toBeNull();
    expect(loaded!.sessionId).toBe('load-test');
    expect(loaded!.developer).toBe('alice');
    expect(loaded!.model).toBe('claude-sonnet-4-20250514');
  });

  it('loadSession returns null for non-existent session', () => {
    const store = new SessionStore({ storagePath: tmpDir });

    const loaded = store.loadSession('does-not-exist');
    expect(loaded).toBeNull();
  });

  it('loadSession does not return a session whose ID is a prefix of the requested ID', () => {
    const store = new SessionStore({ storagePath: tmpDir });
    store.saveSession(makeSummary({ sessionId: 'abc' }));

    // 'abcdef' shares 'abc' as a prefix — substring match would incorrectly return the 'abc' session
    const loaded = store.loadSession('abcdef');
    expect(loaded).toBeNull();
  });

  it('loadSession does not return a session whose ID contains the requested ID as a substring', () => {
    const store = new SessionStore({ storagePath: tmpDir });
    store.saveSession(makeSummary({ sessionId: 'xabcx' }));

    const loaded = store.loadSession('abc');
    expect(loaded).toBeNull();
  });

  it('listSessions filters by date range', () => {
    const store = new SessionStore({ storagePath: tmpDir });

    store.saveSession(
      makeSummary({
        sessionId: 'old',
        startTime: new Date('2026-04-01T10:00:00Z').getTime(),
      }),
    );
    store.saveSession(
      makeSummary({
        sessionId: 'recent',
        startTime: new Date('2026-04-15T10:00:00Z').getTime(),
      }),
    );

    const results = store.listSessions({ since: new Date('2026-04-10') });
    expect(results).toHaveLength(1);
    expect(results[0]!.sessionId).toBe('recent');
  });

  it('listSessions filters by developer name', () => {
    const store = new SessionStore({ storagePath: tmpDir });

    store.saveSession(makeSummary({ sessionId: 'alice-sess', developer: 'alice' }));
    store.saveSession(makeSummary({ sessionId: 'bob-sess', developer: 'bob' }));

    const results = store.listSessions({ developer: 'alice' });
    expect(results).toHaveLength(1);
    expect(results[0]!.sessionId).toBe('alice-sess');
  });

  it('listSessions sorts same-day sessions deterministically by sessionId', () => {
    const store = new SessionStore({ storagePath: tmpDir });

    // All three sessions share the same calendar date
    const sameDay = new Date('2026-04-15T10:00:00Z').getTime();
    store.saveSession(makeSummary({ sessionId: 'zzz-last', startTime: sameDay + 2000 }));
    store.saveSession(makeSummary({ sessionId: 'aaa-first', startTime: sameDay + 1000 }));
    store.saveSession(makeSummary({ sessionId: 'mmm-mid', startTime: sameDay }));

    const results = store.listSessions();
    const ids = results.map((r) => r.sessionId);
    expect(ids).toEqual(['aaa-first', 'mmm-mid', 'zzz-last']);

    // Second call must return the same order regardless of readdir ordering
    const results2 = store.listSessions();
    expect(results2.map((r) => r.sessionId)).toEqual(ids);
  });

  it('loadAllSessions returns all matching sessions', () => {
    const store = new SessionStore({ storagePath: tmpDir });

    store.saveSession(makeSummary({ sessionId: 's1', startTime: Date.now() - 3000 }));
    store.saveSession(makeSummary({ sessionId: 's2', startTime: Date.now() - 1000 }));
    store.saveSession(makeSummary({ sessionId: 's3', startTime: Date.now() - 2000 }));

    const all = store.loadAllSessions();
    expect(all).toHaveLength(3);
    expect(all.map((s) => s.sessionId)).toEqual(['s1', 's3', 's2']);
  });

  it('loadAllSessions excludes synthetic session IDs (local-/proxy-/pending- prefixes)', () => {
    const store = new SessionStore({ storagePath: tmpDir });

    store.saveSession(makeSummary({ sessionId: 'real-session-1', startTime: Date.now() - 3000 }));
    store.saveSession(makeSummary({ sessionId: 'local-1234567890', startTime: Date.now() - 2000 }));
    store.saveSession(makeSummary({ sessionId: 'proxy-9876543210', startTime: Date.now() - 1500 }));
    store.saveSession(
      makeSummary({ sessionId: 'pending-1111111111', startTime: Date.now() - 1000 }),
    );
    store.saveSession(makeSummary({ sessionId: 'real-session-2', startTime: Date.now() - 500 }));

    const all = store.loadAllSessions();
    expect(all.map((s) => s.sessionId).sort()).toEqual(['real-session-1', 'real-session-2']);
  });

  it('loadTodaySessions excludes synthetic session IDs', () => {
    const store = new SessionStore({ storagePath: tmpDir });
    const now = Date.now();

    store.saveSession(makeSummary({ sessionId: 'real-today', startTime: now - 1000 }));
    store.saveSession(makeSummary({ sessionId: 'local-today', startTime: now - 500 }));

    const sessions = store.loadTodaySessions();
    expect(sessions.map((s) => s.sessionId)).toEqual(['real-today']);
  });

  it('loadSessionsOverlappingToday excludes synthetic session IDs', () => {
    const store = new SessionStore({ storagePath: tmpDir });
    const today = new Date();
    today.setHours(0, 0, 0, 0);
    const startOfToday = today.getTime();

    // Started yesterday, ends after today's midnight — real overlapping session.
    store.saveSession(
      makeSummary({
        sessionId: 'real-overlap',
        startTime: startOfToday - 3_600_000,
        endTime: startOfToday + 3_600_000,
      }),
    );
    // Same overlap window, but a synthetic ID — must still be excluded.
    store.saveSession(
      makeSummary({
        sessionId: 'proxy-overlap',
        startTime: startOfToday - 3_600_000,
        endTime: startOfToday + 3_600_000,
      }),
    );

    const sessions = store.loadSessionsOverlappingToday();
    expect(sessions.map((s) => s.sessionId)).toEqual(['real-overlap']);
  });

  it('saveSession rejects sessionId containing path traversal and writes no file', () => {
    const store = new SessionStore({ storagePath: tmpDir });

    store.saveSession(makeSummary({ sessionId: '../../etc/passwd' }));

    expect(readdirSync(resolve(tmpDir, 'sessions'))).toHaveLength(0);
  });

  it('saveSession rejects sessionId containing a forward slash', () => {
    const store = new SessionStore({ storagePath: tmpDir });

    store.saveSession(makeSummary({ sessionId: 'a/b' }));

    expect(readdirSync(resolve(tmpDir, 'sessions'))).toHaveLength(0);
  });

  it('saveSession accepts a valid UUID-style sessionId', () => {
    const store = new SessionStore({ storagePath: tmpDir });

    store.saveSession(makeSummary({ sessionId: 'a1b2c3d4-e5f6-7890-abcd-ef1234567890' }));

    const files = readdirSync(resolve(tmpDir, 'sessions'));
    expect(files).toHaveLength(1);
  });

  it('session file naming follows YYYY-MM-DD_sessionId.json pattern', () => {
    const store = new SessionStore({ storagePath: tmpDir });

    store.saveSession(
      makeSummary({
        sessionId: 'pattern-test',
        startTime: new Date('2026-01-15T12:00:00Z').getTime(),
      }),
    );

    const files = readdirSync(resolve(tmpDir, 'sessions'));
    expect(files[0]).toMatch(/^\d{4}-\d{2}-\d{2}_pattern-test\.json$/);
  });

  it('loadTodaySessions returns only sessions from today (local midnight)', () => {
    const store = new SessionStore({ storagePath: tmpDir });

    // Use local midnight so the boundary is correct for any timezone
    const today = new Date();
    today.setHours(0, 0, 0, 0);
    const todayMs = today.getTime();

    store.saveSession(
      makeSummary({
        sessionId: 'today-1',
        startTime: todayMs + 1000,
      }),
    );
    store.saveSession(
      makeSummary({
        sessionId: 'today-2',
        startTime: todayMs + 5000,
      }),
    );
    store.saveSession(
      makeSummary({
        sessionId: 'yesterday',
        startTime: todayMs - 86_400_000,
      }),
    );

    const sessions = store.loadTodaySessions();
    expect(sessions).toHaveLength(2);
    expect(sessions.map((s) => s.sessionId)).toEqual(['today-1', 'today-2']);
  });

  it('loadTodaySessions drops a session that started just before local midnight in any timezone', () => {
    const store = new SessionStore({ storagePath: tmpDir });
    const today = new Date();
    today.setHours(0, 0, 0, 0);
    const todayMs = today.getTime();

    store.saveSession(makeSummary({ sessionId: 'before', startTime: todayMs - 30 * 60_000 }));
    store.saveSession(makeSummary({ sessionId: 'after', startTime: todayMs + 30 * 60_000 }));

    expect(store.loadTodaySessions().map((s) => s.sessionId)).toEqual(['after']);
  });

  it('loadSessionsOverlappingToday includes cross-midnight and endTime=0 sessions, excludes yesterday-only sessions', () => {
    const store = new SessionStore({ storagePath: tmpDir });

    // Use local midnight so the boundary is correct for any timezone
    const today = new Date();
    today.setHours(0, 0, 0, 0);
    const startOfToday = today.getTime();
    const startOfYesterday = startOfToday - 86_400_000;

    // Started and ended entirely yesterday — should be excluded.
    store.saveSession(
      makeSummary({
        sessionId: 'yesterday-only',
        startTime: startOfYesterday + 1000,
        endTime: startOfYesterday + 5000,
      }),
    );

    // Started yesterday evening, ended after today's local midnight — should
    // be included via the endTime-overlap filter.
    store.saveSession(
      makeSummary({
        sessionId: 'cross-midnight',
        startTime: startOfYesterday + 80_000_000,
        endTime: startOfToday + 1000,
      }),
    );

    // Legacy/crashed session written without an endTime field at all —
    // deserializes to endTime: 0 and should be included via the explicit
    // endTime === 0 carve-out. Written directly to disk to simulate a file
    // an older build produced (FullSessionSummary.endTime is required, so
    // saveSession() itself cannot omit it).
    const noEndTimeDate = today.toISOString().slice(0, 10);
    const { endTime: _unused, ...withoutEndTime } = makeSummary({
      sessionId: 'no-end-time',
      startTime: startOfToday + 2000,
    });
    writeFileSync(
      resolve(tmpDir, 'sessions', `${noEndTimeDate}_no-end-time.json`),
      JSON.stringify(withoutEndTime),
    );

    const sessions = store.loadSessionsOverlappingToday();
    expect(sessions.map((s) => s.sessionId).sort()).toEqual(['cross-midnight', 'no-end-time']);
  });

  it('loadSessionsWithActivityToday includes a resumed session saved under an older filename date', () => {
    const store = new SessionStore({ storagePath: tmpDir });
    const today = new Date();
    today.setHours(0, 0, 0, 0);
    const startOfToday = today.getTime();
    const oldStart = startOfToday - 10 * 86_400_000;

    // Original start-date filename, but the timeline has activity today and
    // the file was just rewritten (mtime = now).
    store.saveSession(
      makeSummary({
        sessionId: 'resumed',
        startTime: oldStart,
        endTime: oldStart + 5000,
        timeline: [
          { timestamp: oldStart + 1000, toolName: 'Read' },
          { timestamp: startOfToday + 60_000, toolName: 'Read' },
        ] as unknown as FullSessionSummary['timeline'],
      }),
    );
    // Old session also rewritten today but with no activity today.
    store.saveSession(
      makeSummary({
        sessionId: 'old-no-activity',
        startTime: oldStart,
        endTime: oldStart + 5000,
        timeline: [
          { timestamp: oldStart + 1000, toolName: 'Read' },
        ] as unknown as FullSessionSummary['timeline'],
      }),
    );

    expect(store.loadSessionsOverlappingToday()).toEqual([]);
    expect(store.loadSessionsWithActivityToday().map((s) => s.sessionId)).toEqual(['resumed']);
  });

  it('loadSessionsWithActivityToday skips an old file whose mtime predates today even if its timeline reaches today', () => {
    const store = new SessionStore({ storagePath: tmpDir });
    const today = new Date();
    today.setHours(0, 0, 0, 0);
    const startOfToday = today.getTime();
    const oldStart = startOfToday - 10 * 86_400_000;

    store.saveSession(
      makeSummary({
        sessionId: 'stale-file',
        startTime: oldStart,
        endTime: oldStart + 5000,
        timeline: [
          { timestamp: startOfToday + 60_000, toolName: 'Read' },
        ] as unknown as FullSessionSummary['timeline'],
      }),
    );
    const file = store.listSessions().find((f) => f.sessionId === 'stale-file')!;
    const yesterday = new Date(startOfToday - 3_600_000);
    utimesSync(resolve(tmpDir, 'sessions', file.filename), yesterday, yesterday);

    expect(store.loadSessionsWithActivityToday()).toEqual([]);
  });
});

// ---------------------------------------------------------------------------
// buildSessionSummary
// ---------------------------------------------------------------------------

describe('buildSessionSummary', () => {
  it('pulls metrics from all trackers correctly', () => {
    const mockSessionTracker = {
      getMetrics: () => ({
        sessionId: 'test-session',
        sessionStartTime: 1700000000000,
        sessionDurationMs: 120_000,
        toolCallCount: 15,
        toolCallCountByTool: { Read: 5, Edit: 7, Bash: 3 },
        toolDurationMsByTool: {},
        toolSuccessRate: 0.9,
        toolSuccessRateByTool: {},
        toolErrorCount: 1,
        toolErrorsByType: {},
        uniqueFilesRead: 3,
        uniqueFilesWritten: 2,
        bashCommandsRun: 3,
        bashExitCodes: {},
        searchQueries: 0,
        toolCallTimeline: [],
      }),
    };

    const mockCostTracker = {
      getUsageLedger: () => undefined,
      getMetrics: () => ({
        sessionTotalCostUsd: 0.12,
        costPerLineOfCode: null,
        costPerFileModified: null,
        model: 'claude-opus-4-20250514',
        totalInputTokens: 10_000,
        totalOutputTokens: 5_000,
        totalThinkingTokens: 2_000,
        totalCacheReadTokens: 0,
        totalCacheCreationTokens: 0,
        reportCount: 3,
        estimationCount: 0,
        latestCostBreakdown: null,
        firstActivityByDayMs: {},
        unpricedByModel: { 'claude-foo-9-9': { calls: 2, tokens: 30 } },
        estimatedByModel: {
          'claude-opus-5-9': { calls: 1, tokens: 5, estimatedFrom: 'claude-opus-5' },
        },
        unpricedByDay: { '2026-11-06': { 'claude-foo-9-9': { calls: 2, tokens: 30 } } },
        estimatedByDay: {
          '2026-11-06': {
            'claude-opus-5-9': { calls: 1, tokens: 5, estimatedFrom: 'claude-opus-5' },
          },
        },
      }),
    };

    const mockTaskDetector = {
      getCurrentTask: () => null,
      getMetrics: () => ({
        totalTasksCompleted: 2,
        currentTaskActive: false,
        currentTaskToolCalls: 0,
        averageTaskDurationMs: 60_000,
        averageToolCallsPerTask: 7.5,
        completedTasks: [
          {
            taskId: 't1',
            startTime: 1700000000000,
            endTime: 1700000060000,
            durationMs: 60_000,
            toolCallCount: 8,
            toolCallsByType: { Read: 3, Edit: 4, Bash: 1 },
            filesRead: ['/src/a.ts', '/src/b.ts'],
            filesModified: ['/src/a.ts'],
            linesChanged: 25,
            linesAdded: 20,
            linesRemoved: 5,
            bashCommandsRun: 1,
            testsRun: 1,
            testsPassed: 1,
            buildRun: 1,
            buildPassed: 1,
            estimatedCostUsd: 0.06,
            tokensUsed: 8_000,
            askedUserQuestions: 0,
            subAgentsSpawned: 1,
            toolCalls: [],
          },
          {
            taskId: 't2',
            startTime: 1700000060000,
            endTime: 1700000120000,
            durationMs: 60_000,
            toolCallCount: 7,
            toolCallsByType: { Read: 2, Edit: 3, Bash: 2 },
            filesRead: ['/src/b.ts', '/src/c.ts'],
            filesModified: ['/src/b.ts'],
            linesChanged: 15,
            linesAdded: 12,
            linesRemoved: 3,
            bashCommandsRun: 2,
            testsRun: 2,
            testsPassed: 1,
            buildRun: 0,
            buildPassed: 0,
            estimatedCostUsd: 0.06,
            tokensUsed: 9_000,
            askedUserQuestions: 0,
            subAgentsSpawned: 0,
            toolCalls: [],
          },
        ],
      }),
    };

    const mockEfficiencyScorer = {
      getSessionAverage: () => ({
        score: 0.82,
        components: { speed: 0.7, correctness: 0.9, autonomy: 1, firstAttemptQuality: 0.7 },
        taskId: 'session-average',
        timestamp: Date.now(),
      }),
      getScores: () => [{}, {}],
      getSessionSampleCount: () => 2,
    };

    const summary = buildSessionSummary({
      sessionTracker: mockSessionTracker as unknown as SessionTracker,
      costTracker: mockCostTracker as unknown as CostTracker,
      taskDetector: mockTaskDetector as unknown as TaskDetector,
      efficiencyScorer: mockEfficiencyScorer as unknown as EfficiencyScorer,
      developer: 'alice',
    });

    expect(summary.sessionId).toBe('test-session');
    expect(summary.developer).toBe('alice');
    expect(summary.model).toBe('claude-opus-4-20250514');
    expect(summary.unpricedByModel).toEqual({ 'claude-foo-9-9': { calls: 2, tokens: 30 } });
    expect(summary.estimatedByModel).toEqual({
      'claude-opus-5-9': { calls: 1, tokens: 5, estimatedFrom: 'claude-opus-5' },
    });
    expect(summary.unpricedByDay).toEqual({
      '2026-11-06': { 'claude-foo-9-9': { calls: 2, tokens: 30 } },
    });
    expect(summary.toolCallCount).toBe(15);
    expect(summary.toolBreakdown).toEqual({ Read: 5, Edit: 7, Bash: 3 });
    expect(summary.filesRead).toEqual(['/src/a.ts', '/src/b.ts', '/src/c.ts']);
    expect(summary.filesModified).toEqual(['/src/a.ts', '/src/b.ts']);
    expect(summary.linesAdded).toBe(32); // 20 + 12
    expect(summary.linesRemoved).toBe(8); // 5 + 3
    expect(summary.bashCommandCount).toBe(3);
    expect(summary.testRunCount).toBe(3); // 1 + 2
    expect(summary.testPassCount).toBe(2); // 1 + 1
    expect(summary.buildRunCount).toBe(1); // 1 + 0
    expect(summary.buildPassCount).toBe(1); // 1 + 0
    expect(summary.estimatedCostUsd).toBe(0.12);
    expect(summary.tokensInput).toBe(10_000);
    expect(summary.tokensOutput).toBe(5_000);
    expect(summary.tokensThinking).toBe(2_000);
    expect(summary.efficiencyScore).toBe(0.82);
    expect(summary.efficiencyScoreSampleCount).toBe(2);
    expect(summary.efficiencyScoreComponents).toEqual({
      speed: 0.7,
      correctness: 0.9,
      autonomy: 1,
      firstAttemptQuality: 0.7,
    });
    expect(summary.taskCount).toBe(2);
    expect(summary.agentSpawns).toBe(1);
    expect(summary.toolSuccessRate).toBe(0.9);
    expect(summary.outcome).toBe('completed');
  });

  it('folds TaskMetrics.seededAggregate into filesRead/linesAdded/testRunCount/etc alongside completedTasks', () => {
    const mockSessionTracker = {
      getMetrics: () => ({
        sessionId: 'test-session',
        sessionStartTime: 1700000000000,
        sessionDurationMs: 0,
        toolCallCount: 0,
        toolCallCountByTool: {},
        toolDurationMsByTool: {},
        toolSuccessRate: 1,
        toolSuccessRateByTool: {},
        toolErrorCount: 0,
        toolErrorsByType: {},
        uniqueFilesRead: 0,
        uniqueFilesWritten: 0,
        bashCommandsRun: 0,
        bashExitCodes: {},
        searchQueries: 0,
        toolCallTimeline: [],
      }),
    };

    const mockTaskDetector = {
      getCurrentTask: () => null,
      getMetrics: () => ({
        totalTasksCompleted: 3,
        currentTaskActive: false,
        currentTaskToolCalls: 0,
        averageTaskDurationMs: null,
        averageToolCallsPerTask: null,
        completedTasks: [
          {
            taskId: 't1',
            startTime: 1700000000000,
            endTime: 1700000060000,
            durationMs: 60_000,
            toolCallCount: 2,
            toolCallsByType: {},
            filesRead: ['/live.ts'],
            filesModified: [],
            linesChanged: 4,
            linesAdded: 4,
            linesRemoved: 0,
            bashCommandsRun: 0,
            testsRun: 1,
            testsPassed: 1,
            buildRun: 0,
            buildPassed: 0,
            estimatedCostUsd: null,
            tokensUsed: 0,
            askedUserQuestions: 0,
            subAgentsSpawned: 0,
            toolCalls: [],
          },
        ],
        seededAggregate: {
          filesRead: ['/seeded-a.ts', '/live.ts'],
          filesModified: ['/seeded-a.ts'],
          linesAdded: 20,
          linesRemoved: 5,
          testsRun: 3,
          testsPassed: 2,
          buildRun: 1,
          buildPassed: 1,
          agentSpawns: 2,
        },
      }),
    };

    const summary = buildSessionSummary({
      sessionTracker: mockSessionTracker as unknown as Parameters<
        typeof buildSessionSummary
      >[0]['sessionTracker'],
      taskDetector: mockTaskDetector as unknown as Parameters<
        typeof buildSessionSummary
      >[0]['taskDetector'],
      developer: 'alice',
    });

    expect(summary.filesRead.sort()).toEqual(['/live.ts', '/seeded-a.ts'].sort()); // deduped union
    expect(summary.filesModified).toEqual(['/seeded-a.ts']);
    expect(summary.linesAdded).toBe(24); // 4 live + 20 seeded
    expect(summary.linesRemoved).toBe(5);
    expect(summary.testRunCount).toBe(4); // 1 live + 3 seeded
    expect(summary.testPassCount).toBe(3);
    expect(summary.buildRunCount).toBe(1);
    expect(summary.buildPassCount).toBe(1);
    expect(summary.agentSpawns).toBe(2);
    expect(summary.taskCount).toBe(3); // from totalTasksCompleted, unaffected by this fold
  });

  it('reads userMessages/assistantMessages/userCorrections from transcriptMessageTracker', () => {
    const mockSessionTracker = {
      getMetrics: () => ({
        sessionId: 'test-session',
        sessionStartTime: 1700000000000,
        sessionDurationMs: 0,
        toolCallCount: 0,
        toolCallCountByTool: {},
        toolDurationMsByTool: {},
        toolSuccessRate: null,
        toolSuccessRateByTool: {},
        toolErrorCount: 0,
        toolErrorsByType: {},
        uniqueFilesRead: 0,
        uniqueFilesWritten: 0,
        bashCommandsRun: 0,
        bashExitCodes: {},
        searchQueries: 0,
        toolCallTimeline: [],
      }),
    };

    const mockTranscriptMessageTracker = {
      getMetrics: () => ({
        userMessages: 4,
        assistantMessages: 6,
        userCorrections: 1,
      }),
    };

    const summary = buildSessionSummary({
      sessionTracker: mockSessionTracker as unknown as SessionTracker,
      transcriptMessageTracker: mockTranscriptMessageTracker as unknown as TranscriptMessageTracker,
      developer: 'alice',
    });

    expect(summary.userMessages).toBe(4);
    expect(summary.assistantMessages).toBe(6);
    expect(summary.userCorrections).toBe(1);
  });

  it('defaults userMessages/assistantMessages/userCorrections to 0 when transcriptMessageTracker is absent', () => {
    const mockSessionTracker = {
      getMetrics: () => ({
        sessionId: 'test-session',
        sessionStartTime: 1700000000000,
        sessionDurationMs: 0,
        toolCallCount: 0,
        toolCallCountByTool: {},
        toolDurationMsByTool: {},
        toolSuccessRate: null,
        toolSuccessRateByTool: {},
        toolErrorCount: 0,
        toolErrorsByType: {},
        uniqueFilesRead: 0,
        uniqueFilesWritten: 0,
        bashCommandsRun: 0,
        bashExitCodes: {},
        searchQueries: 0,
        toolCallTimeline: [],
      }),
    };

    const summary = buildSessionSummary({
      sessionTracker: mockSessionTracker as unknown as SessionTracker,
      developer: 'alice',
    });

    expect(summary.userMessages).toBe(0);
    expect(summary.assistantMessages).toBe(0);
    expect(summary.userCorrections).toBe(0);
  });

  it("persists the provided outcome (periodic checkpoints write 'in progress')", () => {
    const mockSessionTracker = {
      getMetrics: () => ({
        sessionId: 'live-session',
        sessionName: null,
        sessionStartTime: 1000,
        sessionDurationMs: 5000,
        sessionEndTime: 6000,
        toolCallCount: 3,
        toolCallCountByTool: { Read: 3 },
        uniqueFilesRead: 1,
        uniqueFilesWritten: 0,
        toolSuccessRate: 1,
        toolCallTimeline: [],
      }),
    };
    const summary = buildSessionSummary({
      sessionTracker: mockSessionTracker as unknown as SessionTracker,
      developer: 'alice',
      outcome: 'in progress',
    });
    expect(summary.outcome).toBe('in progress');
  });

  it('redacts secret-shaped substrings in filesRead and filesModified', () => {
    const mockSessionTracker = {
      getMetrics: () => ({
        sessionId: 'redact-test',
        sessionStartTime: 1700000000000,
        sessionDurationMs: 1000,
        toolCallCount: 1,
        toolCallCountByTool: {},
        toolDurationMsByTool: {},
        toolSuccessRate: 1,
        toolSuccessRateByTool: {},
        toolErrorCount: 0,
        toolErrorsByType: {},
        uniqueFilesRead: 0,
        uniqueFilesWritten: 0,
        bashCommandsRun: 0,
        bashExitCodes: {},
        searchQueries: 0,
        toolCallTimeline: [],
      }),
    };

    const mockTaskDetector = {
      getCurrentTask: () => null,
      getMetrics: () => ({
        totalTasksCompleted: 1,
        currentTaskActive: false,
        currentTaskToolCalls: 0,
        averageTaskDurationMs: 0,
        averageToolCallsPerTask: 0,
        completedTasks: [
          {
            taskId: 't1',
            startTime: 1700000000000,
            endTime: 1700000060000,
            durationMs: 60_000,
            toolCallCount: 1,
            toolCallsByType: {},
            filesRead: ['/repo/config-API_KEY=abc123def456secretvalue.ts'],
            filesModified: ['/repo/README.md'],
            linesChanged: 0,
            linesAdded: 0,
            linesRemoved: 0,
            bashCommandsRun: 0,
            testsRun: 0,
            testsPassed: 0,
            buildRun: 0,
            buildPassed: 0,
            estimatedCostUsd: 0,
            tokensUsed: 0,
            askedUserQuestions: 0,
            subAgentsSpawned: 0,
            toolCalls: [],
          },
        ],
      }),
    };

    const summary = buildSessionSummary({
      sessionTracker: mockSessionTracker as unknown as SessionTracker,
      taskDetector: mockTaskDetector as unknown as TaskDetector,
      developer: 'alice',
    });

    expect(summary.filesRead).toEqual(['/repo/config-[REDACTED]']);
    expect(summary.filesRead[0]).not.toContain('abc123def456secretvalue');
    expect(summary.filesModified).toEqual(['/repo/README.md']);
  });

  it('redacts secret-shaped substrings in sessionName and repoName', () => {
    const mockSessionTracker = {
      getMetrics: () => ({
        sessionId: 'redact-test-2',
        sessionName: 'API_KEY=abc123def456secretvalue',
        sessionStartTime: 1700000000000,
        sessionDurationMs: 1000,
        toolCallCount: 0,
        toolCallCountByTool: {},
        toolDurationMsByTool: {},
        toolSuccessRate: 1,
        toolSuccessRateByTool: {},
        toolErrorCount: 0,
        toolErrorsByType: {},
        uniqueFilesRead: 0,
        uniqueFilesWritten: 0,
        bashCommandsRun: 0,
        bashExitCodes: {},
        searchQueries: 0,
        toolCallTimeline: [],
      }),
    };

    const summary = buildSessionSummary({
      sessionTracker: mockSessionTracker as unknown as SessionTracker,
      developer: 'alice',
      repoName: 'API_KEY=abc123def456secretvalue',
    });

    expect(summary.sessionName).toBe('[REDACTED]');
    expect(summary.repoName).toBe('[REDACTED]');
  });

  it('leaves sessionName and repoName as null when not provided', () => {
    const mockSessionTracker = {
      getMetrics: () => ({
        sessionId: 'redact-test-3',
        sessionName: null,
        sessionStartTime: 1700000000000,
        sessionDurationMs: 1000,
        toolCallCount: 0,
        toolCallCountByTool: {},
        toolDurationMsByTool: {},
        toolSuccessRate: 1,
        toolSuccessRateByTool: {},
        toolErrorCount: 0,
        toolErrorsByType: {},
        uniqueFilesRead: 0,
        uniqueFilesWritten: 0,
        bashCommandsRun: 0,
        bashExitCodes: {},
        searchQueries: 0,
        toolCallTimeline: [],
      }),
    };

    const summary = buildSessionSummary({
      sessionTracker: mockSessionTracker as unknown as SessionTracker,
      developer: 'alice',
    });

    expect(summary.sessionName).toBeNull();
    expect(summary.repoName).toBeNull();
  });

  it('redacts secret-shaped substrings in sessionIntent (Phase 3)', () => {
    const mockSessionTracker = {
      getMetrics: () => ({
        sessionId: 'redact-test-intent',
        sessionName: null,
        sessionNameSource: null,
        // Sensitive first-prompt content; only ever non-null when recordContent
        // was on. Persist must redact it (idempotently) before it hits disk.
        sessionIntent: 'deploy with API_KEY=abc123def456secretvalue please',
        sessionStartTime: 1700000000000,
        sessionDurationMs: 1000,
        toolCallCount: 0,
        toolCallCountByTool: {},
        toolDurationMsByTool: {},
        toolSuccessRate: 1,
        toolSuccessRateByTool: {},
        toolErrorCount: 0,
        toolErrorsByType: {},
        uniqueFilesRead: 0,
        uniqueFilesWritten: 0,
        bashCommandsRun: 0,
        bashExitCodes: {},
        searchQueries: 0,
        toolCallTimeline: [],
      }),
    };

    const summary = buildSessionSummary({
      sessionTracker: mockSessionTracker as unknown as SessionTracker,
      developer: 'alice',
    });

    expect(summary.sessionIntent).toBe('deploy with [REDACTED] please');
  });

  it('leaves sessionIntent null when not provided (recordContent off)', () => {
    const mockSessionTracker = {
      getMetrics: () => ({
        sessionId: 'redact-test-intent-null',
        sessionName: null,
        sessionNameSource: null,
        sessionIntent: null,
        sessionStartTime: 1700000000000,
        sessionDurationMs: 1000,
        toolCallCount: 0,
        toolCallCountByTool: {},
        toolDurationMsByTool: {},
        toolSuccessRate: 1,
        toolSuccessRateByTool: {},
        toolErrorCount: 0,
        toolErrorsByType: {},
        uniqueFilesRead: 0,
        uniqueFilesWritten: 0,
        bashCommandsRun: 0,
        bashExitCodes: {},
        searchQueries: 0,
        toolCallTimeline: [],
      }),
    };

    const summary = buildSessionSummary({
      sessionTracker: mockSessionTracker as unknown as SessionTracker,
      developer: 'alice',
    });

    expect(summary.sessionIntent).toBeNull();
  });

  it('deserializeFullSessionSummary round-trips sessionIntent and defaults it to null when missing', () => {
    const original = makeSummary({ sessionIntent: 'refactor the auth flow' });
    const roundTripped = deserializeFullSessionSummary(
      JSON.parse(JSON.stringify(original)) as Parameters<typeof deserializeFullSessionSummary>[0],
    );
    expect(roundTripped.sessionIntent).toBe('refactor the auth flow');

    // Pre-Phase-3 session files have no sessionIntent field → null, not undefined.
    const raw = JSON.parse(JSON.stringify(original)) as Record<string, unknown>;
    delete raw.sessionIntent;
    expect(deserializeFullSessionSummary(raw).sessionIntent).toBeNull();
  });

  it('deserializeFullSessionSummary round-trips a valid sessionNameSource and rejects bogus/missing to null', () => {
    const original = makeSummary({ sessionName: 'my session', sessionNameSource: 'ai-title' });
    const roundTripped = deserializeFullSessionSummary(
      JSON.parse(JSON.stringify(original)) as Parameters<typeof deserializeFullSessionSummary>[0],
    );
    expect(roundTripped.sessionNameSource).toBe('ai-title');

    // A value outside the 4-way enum → null (defends against a corrupt/edited file).
    const bogus = JSON.parse(JSON.stringify(original)) as Record<string, unknown>;
    bogus.sessionNameSource = 'nonsense';
    expect(deserializeFullSessionSummary(bogus).sessionNameSource).toBeNull();

    // Pre-feature session files have no field → null.
    const missing = JSON.parse(JSON.stringify(original)) as Record<string, unknown>;
    delete missing.sessionNameSource;
    expect(deserializeFullSessionSummary(missing).sessionNameSource).toBeNull();
  });

  it('mergeSummaries keeps name and source together and never clobbers a captured intent', () => {
    const existing = makeSummary({
      sessionName: 'human named it',
      sessionNameSource: 'user',
      sessionIntent: 'the original prompt',
    });
    // A later (checkpoint) write that never resolved a name/intent this run:
    // both are null on `incoming`.
    const incoming = makeSummary({
      sessionName: null,
      sessionNameSource: null,
      sessionIntent: null,
    });
    const merged = mergeSummaries(existing, incoming);
    // Name kept — and its source must stay tied to it (no user→null desync).
    expect(merged.sessionName).toBe('human named it');
    expect(merged.sessionNameSource).toBe('user');
    // A previously-captured intent is preserved, not overwritten to null.
    expect(merged.sessionIntent).toBe('the original prompt');
  });

  it("mergeSummaries keeps an owner's completed against later saves", () => {
    const endTime = 2_000;
    const owner = makeSummary({ outcome: 'completed', endTime });
    for (const later of [
      makeSummary({ outcome: 'in progress', endTime }),
      makeSummary({ outcome: 'completed', observerCompletedAt: 1_000, endTime }),
    ]) {
      expect(mergeSummaries(owner, later)).toMatchObject({
        outcome: 'completed',
        observerCompletedAt: undefined,
      });
    }
  });

  it("mergeSummaries keeps an observer's completed over an earlier in-progress save", () => {
    const merged = mergeSummaries(
      makeSummary({ outcome: 'in progress' }),
      makeSummary({ outcome: 'completed', observerCompletedAt: 1_000 }),
    );
    expect(merged).toMatchObject({ outcome: 'completed', observerCompletedAt: 1_000 });
  });

  it("mergeSummaries lets a later in-progress save replace an observer's completed", () => {
    const merged = mergeSummaries(
      makeSummary({ outcome: 'completed', observerCompletedAt: 1_000 }),
      makeSummary({ outcome: 'in progress' }),
    );
    expect(merged).toMatchObject({ outcome: 'in progress', observerCompletedAt: undefined });
  });

  it('mergeSummaries keeps a real platform label against an incoming generic-mcp checkpoint', () => {
    const existing = makeSummary({ platform: 'claude-code' });
    const incoming = makeSummary({ platform: 'generic-mcp' });
    const merged = mergeSummaries(existing, incoming);
    expect(merged.platform).toBe('claude-code');
  });

  it('mergeSummaries lets an incoming real platform upgrade an existing generic-mcp label', () => {
    const existing = makeSummary({ platform: 'generic-mcp' });
    const incoming = makeSummary({ platform: 'claude-code' });
    const merged = mergeSummaries(existing, incoming);
    expect(merged.platform).toBe('claude-code');
  });

  it('mergeSummaries merges costByDayUsd / subagentCostByDayUsd per day key, taking the max on overlap', () => {
    const existing = makeSummary({
      costByDayUsd: { '2026-09-10': 3.1, '2026-09-11': 1.5 },
      subagentCostByDayUsd: { '2026-09-10': 0.2 },
    });
    const incoming = makeSummary({
      costByDayUsd: { '2026-09-11': 0.2 },
      subagentCostByDayUsd: { '2026-09-11': 0.9 },
    });
    const merged = mergeSummaries(existing, incoming);
    // The existing day (2026-09-10) survives an incoming write that only
    // carries 2026-09-11 — a whole-object spread would have erased it.
    expect(merged.costByDayUsd).toEqual({ '2026-09-10': 3.1, '2026-09-11': 1.5 });
    expect(merged.subagentCostByDayUsd).toEqual({ '2026-09-10': 0.2, '2026-09-11': 0.9 });
  });

  it('mergeSummaries leaves costByDayUsd / subagentCostByDayUsd undefined when neither side has buckets', () => {
    const existing = makeSummary({ costByDayUsd: undefined, subagentCostByDayUsd: undefined });
    const incoming = makeSummary({ costByDayUsd: undefined, subagentCostByDayUsd: undefined });
    const merged = mergeSummaries(existing, incoming);
    // Present-but-empty ({}) would read as "authoritatively $0 today" to the
    // aggregate route instead of falling back to the timeline pro-rate.
    expect(merged.costByDayUsd).toBeUndefined();
    expect(merged.subagentCostByDayUsd).toBeUndefined();
  });

  it('mergeSummaries keeps the earliest firstActivityByDayMs per day key', () => {
    const existing = makeSummary({
      firstActivityByDayMs: { '2026-09-10': 1_000, '2026-09-11': 5_000 },
    });
    const incoming = makeSummary({
      firstActivityByDayMs: { '2026-09-11': 9_000, '2026-09-12': 7_000 },
    });
    expect(mergeSummaries(existing, incoming).firstActivityByDayMs).toEqual({
      '2026-09-10': 1_000,
      '2026-09-11': 5_000,
      '2026-09-12': 7_000,
    });
    expect(mergeSummaries(incoming, existing).firstActivityByDayMs).toEqual({
      '2026-09-10': 1_000,
      '2026-09-11': 5_000,
      '2026-09-12': 7_000,
    });
  });

  it('mergeSummaries drops a first spend when the other side spent that day without saving one', () => {
    const legacy = makeSummary({ costByDayUsd: { '2026-09-10': 2, '2026-09-11': 1 } });
    const anchored = makeSummary({
      costByDayUsd: { '2026-09-10': 3 },
      firstActivityByDayMs: { '2026-09-10': 9_000 },
    });
    for (const merged of [mergeSummaries(legacy, anchored), mergeSummaries(anchored, legacy)]) {
      expect(merged.firstActivityByDayMs).toEqual({});
    }
  });

  it('mergeSummaries keeps a first spend when the other side spent nothing that day', () => {
    const quiet = makeSummary({ costByDayUsd: { '2026-09-10': 0 } });
    const anchored = makeSummary({
      costByDayUsd: { '2026-09-10': 3 },
      firstActivityByDayMs: { '2026-09-10': 9_000 },
    });
    expect(mergeSummaries(quiet, anchored).firstActivityByDayMs).toEqual({ '2026-09-10': 9_000 });
  });

  it('mergeSummaries takes the per-model max of unpriced calls and tokens', () => {
    const existing = makeSummary({
      unpricedByModel: { a: { calls: 3, tokens: 100 }, b: { calls: 1, tokens: 10 } },
    });
    const incoming = makeSummary({
      unpricedByModel: { a: { calls: 2, tokens: 400 }, c: { calls: 7, tokens: 70 } },
    });
    expect(mergeSummaries(existing, incoming).unpricedByModel).toEqual({
      a: { calls: 3, tokens: 400 },
      b: { calls: 1, tokens: 10 },
      c: { calls: 7, tokens: 70 },
    });
  });

  it('mergeSummaries leaves unpricedByModel undefined when neither side has it', () => {
    const merged = mergeSummaries(makeSummary(), makeSummary());
    expect(merged.unpricedByModel).toBeUndefined();
  });

  it('mergeSummaries keeps unpricedByModel when only one side has it', () => {
    const only = { a: { calls: 1, tokens: 2 } };
    expect(
      mergeSummaries(makeSummary({ unpricedByModel: only }), makeSummary()).unpricedByModel,
    ).toEqual(only);
    expect(
      mergeSummaries(makeSummary(), makeSummary({ unpricedByModel: only })).unpricedByModel,
    ).toEqual(only);
  });

  describe('call counts and the byte-estimate ledger', () => {
    const ledger = (calls: number, tokens: number, day = '2026-11-06') => ({
      costUsd: 0.01,
      inputTokens: 10,
      outputTokens: 5,
      costByModel: {},
      costByDayUsd: {},
      unpricedByModel: { a: { calls, tokens } },
      unpricedByDay: { [day]: { a: { calls, tokens } } },
    });

    it('mergeSummaries drops the calls of byte estimates a later write replaced', () => {
      const existing = makeSummary({
        unpricedByModel: { a: { calls: 3, tokens: 30 } },
        unpricedByDay: { '2026-11-06': { a: { calls: 3, tokens: 30 } } },
        byteEstimates: ledger(2, 20),
      });
      const incoming = makeSummary({
        unpricedByModel: { a: { calls: 1, tokens: 10 } },
        unpricedByDay: { '2026-11-06': { a: { calls: 1, tokens: 10 } } },
        byteEstimates: {
          costUsd: 0,
          inputTokens: 0,
          outputTokens: 0,
          costByModel: {},
          costByDayUsd: {},
        },
      });

      const merged = mergeSummaries(existing, incoming);

      expect(merged.unpricedByModel).toEqual({ a: { calls: 1, tokens: 10 } });
      expect(merged.unpricedByDay).toEqual({ '2026-11-06': { a: { calls: 1, tokens: 10 } } });
    });

    it('mergeSummaries drops every call when the later write replaced them all', () => {
      const existing = makeSummary({
        unpricedByModel: { a: { calls: 2, tokens: 200 } },
        unpricedByDay: { '2026-11-06': { a: { calls: 2, tokens: 200 } } },
        byteEstimates: ledger(2, 200),
      });
      const incoming = makeSummary({
        byteEstimates: {
          costUsd: 0,
          inputTokens: 0,
          outputTokens: 0,
          costByModel: {},
          costByDayUsd: {},
        },
      });

      const merged = mergeSummaries(existing, incoming);

      expect(merged.unpricedByModel).toBeUndefined();
      expect(merged.unpricedByDay).toEqual({});
    });

    it('saves, reloads, restarts and merges the calls of a replaced byte estimate once', () => {
      const store = new SessionStore({ storagePath: tmpDir });
      const startTime = new Date('2026-11-06T10:00:00Z').getTime();
      const unpriced = 'claude-foo-9-9';
      const summarize = (tracker: CostTracker): FullSessionSummary => ({
        ...buildSessionSummary({
          sessionTracker: makeSessionTracker(),
          costTracker: tracker,
          developer: 'alice',
        }),
        sessionId: 'sess-e2e',
        startTime,
      });

      const first = new CostTracker();
      first.recordEstimatedTokens(4_000, 2_000, unpriced);
      first.recordEstimatedTokens(4_000, 2_000, unpriced);
      store.saveSession(summarize(first));
      const saved = store.loadSession('sess-e2e')!;
      expect(saved.unpricedByModel?.[unpriced]?.calls).toBe(2);

      const restarted = new CostTracker();
      restarted.seedFromPersisted(buildCostTrackerSeed(saved));
      expect(restarted.getMetrics().unpricedByModel[unpriced]?.calls).toBe(2);
      restarted.recordTokenUsage(
        makeUsage({ inputTokens: 1_000, outputTokens: 500, totalTokens: 1_500 }),
        'claude-sonnet-4',
        { replacesEstimates: true },
      );
      expect(restarted.getMetrics().unpricedByModel).toEqual({});
      store.saveSession(summarize(restarted));

      const reloaded = store.loadSession('sess-e2e')!;
      expect(reloaded.unpricedByModel).toBeUndefined();
      // With no counts left, an absent day map and an empty one read the same.
      expect(reloaded.unpricedByDay ?? {}).toEqual({});
      const afterSecondRestart = new CostTracker();
      afterSecondRestart.seedFromPersisted(buildCostTrackerSeed(reloaded));
      expect(afterSecondRestart.getMetrics().unpricedByModel).toEqual({});
    });

    it('mergeSummaries keeps the calls of byte estimates the latest write still holds', () => {
      const existing = makeSummary({
        unpricedByModel: { a: { calls: 1, tokens: 10 } },
        unpricedByDay: { '2026-11-06': { a: { calls: 1, tokens: 10 } } },
      });
      const incoming = makeSummary({
        unpricedByModel: { a: { calls: 3, tokens: 30 } },
        unpricedByDay: { '2026-11-06': { a: { calls: 3, tokens: 30 } } },
        byteEstimates: ledger(2, 20),
      });

      const merged = mergeSummaries(existing, incoming);

      expect(merged.unpricedByModel).toEqual({ a: { calls: 3, tokens: 30 } });
      expect(merged.unpricedByDay).toEqual({ '2026-11-06': { a: { calls: 3, tokens: 30 } } });
    });

    it('mergeSummaries drops the estimated-price calls of byte estimates a later write replaced', () => {
      const e = (calls: number, tokens: number) => ({
        b: { calls, tokens, estimatedFrom: 'claude-opus-5' },
      });
      const existing = makeSummary({
        estimatedByModel: e(3, 30),
        estimatedByDay: { '2026-11-06': e(3, 30) },
        byteEstimates: {
          ...ledger(0, 0),
          unpricedByModel: {},
          unpricedByDay: {},
          estimatedByModel: e(2, 20),
          estimatedByDay: { '2026-11-06': e(2, 20) },
        },
      });
      const incoming = makeSummary({
        estimatedByModel: e(1, 10),
        estimatedByDay: { '2026-11-06': e(1, 10) },
        byteEstimates: {
          costUsd: 0,
          inputTokens: 0,
          outputTokens: 0,
          costByModel: {},
          costByDayUsd: {},
        },
      });

      const merged = mergeSummaries(existing, incoming);

      expect(merged.estimatedByModel).toEqual(e(1, 10));
      expect(merged.estimatedByDay).toEqual({ '2026-11-06': e(1, 10) });
    });

    it('mergeSummaries keeps an empty day map beside counts that have no day', () => {
      const lateOnly = {
        unpricedByModel: { a: { calls: 1, tokens: 10 } },
        unpricedByDay: {},
      };
      const merged = mergeSummaries(makeSummary(lateOnly), makeSummary(lateOnly));
      expect(merged.unpricedByModel).toEqual({ a: { calls: 1, tokens: 10 } });
      expect(merged.unpricedByDay).toEqual({});
    });

    it('mergeSummaries drops the day split when a legacy side holds calls the other side lacks', () => {
      const legacy = makeSummary({
        unpricedByModel: { a: { calls: 5, tokens: 50 } },
        estimatedByModel: { b: { calls: 1, tokens: 1, estimatedFrom: 'c' } },
        estimatedByDay: { '2026-11-06': { b: { calls: 1, tokens: 1, estimatedFrom: 'c' } } },
      });
      const current = makeSummary({
        unpricedByModel: { a: { calls: 1, tokens: 10 } },
        unpricedByDay: { '2026-11-06': { a: { calls: 1, tokens: 10 } } },
        estimatedByModel: { b: { calls: 1, tokens: 1, estimatedFrom: 'c' } },
        estimatedByDay: { '2026-11-06': { b: { calls: 1, tokens: 1, estimatedFrom: 'c' } } },
      });

      for (const merged of [mergeSummaries(legacy, current), mergeSummaries(current, legacy)]) {
        expect(merged.unpricedByModel).toEqual({ a: { calls: 5, tokens: 50 } });
        expect(merged.unpricedByDay).toBeUndefined();
        expect(merged.estimatedByDay).toEqual({
          '2026-11-06': { b: { calls: 1, tokens: 1, estimatedFrom: 'c' } },
        });
      }
    });

    it('mergeSummaries keeps the day split of a resumed session over its legacy file', () => {
      const legacy = makeSummary({ unpricedByModel: { a: { calls: 5, tokens: 50 } } });
      const resumed = makeSummary({
        unpricedByModel: { a: { calls: 6, tokens: 60 } },
        unpricedByDay: {
          '2026-11-05': { a: { calls: 5, tokens: 50 } },
          '2026-11-06': { a: { calls: 1, tokens: 10 } },
        },
      });

      const merged = mergeSummaries(legacy, resumed);

      expect(merged.unpricedByModel).toEqual({ a: { calls: 6, tokens: 60 } });
      expect(merged.unpricedByDay).toEqual({
        '2026-11-05': { a: { calls: 5, tokens: 50 } },
        '2026-11-06': { a: { calls: 1, tokens: 10 } },
      });
    });

    it('buildSessionSummary writes an empty day map when every counted call is a late arrival', () => {
      const tracker = new CostTracker();
      tracker.recordTokenUsage(makeUsage({ inputTokens: 10, totalTokens: 10 }), 'claude-foo-9-9', {
        timestampMs: Date.now() - 72 * 60 * 60 * 1000,
      });
      const sessionTracker = {
        getMetrics: () => ({
          sessionId: 'sess-late',
          sessionName: null,
          sessionStartTime: Date.now(),
          toolCallCount: 0,
          toolCallCountByTool: {},
          bashCommandsRun: 0,
          toolSuccessRate: null,
        }),
      } as unknown as SessionTracker;

      const summary = buildSessionSummary({ sessionTracker, costTracker: tracker, developer: 'd' });
      const roundTripped = deserializeFullSessionSummary(
        JSON.parse(JSON.stringify(summary)) as Parameters<typeof deserializeFullSessionSummary>[0],
      );

      expect(roundTripped.unpricedByModel).toEqual({ 'claude-foo-9-9': { calls: 1, tokens: 10 } });
      expect(roundTripped.unpricedByDay).toEqual({});
      expect(roundTripped.estimatedByModel).toBeUndefined();
      expect(roundTripped.estimatedByDay).toBeUndefined();
    });

    it('deserializeFullSessionSummary leaves the day counts undefined for a file written before them', () => {
      const result = deserializeFullSessionSummary({
        ...makeSummary(),
        unpricedByModel: { a: { calls: 2, tokens: 4 } },
      } as unknown as Parameters<typeof deserializeFullSessionSummary>[0]);
      expect(result.unpricedByModel).toEqual({ a: { calls: 2, tokens: 4 } });
      expect(result.unpricedByDay).toBeUndefined();
    });

    it('mergeSummaries leaves the day counts undefined when neither side has them', () => {
      const merged = mergeSummaries(
        makeSummary({ unpricedByModel: { a: { calls: 1, tokens: 1 } } }),
        makeSummary(),
      );
      expect(merged.unpricedByDay).toBeUndefined();
      expect(merged.estimatedByDay).toBeUndefined();
    });

    it('mergeSummaries takes the per-day max of calls', () => {
      const merged = mergeSummaries(
        makeSummary({
          unpricedByDay: {
            d1: { a: { calls: 2, tokens: 20 } },
            d2: { a: { calls: 1, tokens: 5 } },
          },
        }),
        makeSummary({ unpricedByDay: { d1: { a: { calls: 3, tokens: 10 } } } }),
      );
      expect(merged.unpricedByDay).toEqual({
        d1: { a: { calls: 3, tokens: 20 } },
        d2: { a: { calls: 1, tokens: 5 } },
      });
    });

    it('deserializeFullSessionSummary round-trips the day counts and the ledger counts', () => {
      const result = deserializeFullSessionSummary({
        ...makeSummary(),
        unpricedByDay: { d1: { a: { calls: 1, tokens: 2 }, bad: { calls: -1, tokens: 2 } } },
        estimatedByDay: { d1: { b: { calls: 1, tokens: 2, estimatedFrom: 'c' } }, d2: 5 },
        byteEstimates: ledger(2, 20, 'd1'),
      } as unknown as Parameters<typeof deserializeFullSessionSummary>[0]);

      expect(result.unpricedByDay).toEqual({ d1: { a: { calls: 1, tokens: 2 } } });
      expect(result.estimatedByDay).toEqual({
        d1: { b: { calls: 1, tokens: 2, estimatedFrom: 'c' } },
      });
      expect(result.byteEstimates?.unpricedByModel).toEqual({ a: { calls: 2, tokens: 20 } });
      expect(result.byteEstimates?.unpricedByDay).toEqual({ d1: { a: { calls: 2, tokens: 20 } } });
    });
  });

  it('mergeSummaries takes the per-model max of estimated calls and keeps the incoming estimatedFrom', () => {
    const existing = makeSummary({
      estimatedByModel: { a: { calls: 3, tokens: 100, estimatedFrom: 'old' } },
    });
    const incoming = makeSummary({
      estimatedByModel: {
        a: { calls: 2, tokens: 400, estimatedFrom: 'new' },
        c: { calls: 7, tokens: 70, estimatedFrom: 'x' },
      },
    });
    expect(mergeSummaries(existing, incoming).estimatedByModel).toEqual({
      a: { calls: 3, tokens: 400, estimatedFrom: 'new' },
      c: { calls: 7, tokens: 70, estimatedFrom: 'x' },
    });
    expect(mergeSummaries(makeSummary(), makeSummary()).estimatedByModel).toBeUndefined();
  });

  it('deserializeFullSessionSummary validates estimatedByModel entries', () => {
    const raw = {
      sessionId: 'sess-estimated',
      startTime: 1_700_000_000_000,
      endTime: 1_700_003_600_000,
      durationMs: 3_600_000,
      toolCallCount: 5,
      developer: 'dev',
      estimatedByModel: {
        good: { calls: 2, tokens: 300, estimatedFrom: 'claude-opus-5' },
        missingFrom: { calls: 1, tokens: 1 },
        emptyFrom: { calls: 1, tokens: 1, estimatedFrom: '' },
        longFrom: { calls: 1, tokens: 1, estimatedFrom: 'x'.repeat(257) },
        numericFrom: { calls: 1, tokens: 1, estimatedFrom: 5 },
        negative: { calls: -1, tokens: 1, estimatedFrom: 'a' },
        notAnObject: 'nope',
      },
    };
    const result = deserializeFullSessionSummary(raw as unknown as Record<string, unknown>);
    expect(result.estimatedByModel).toEqual({
      good: { calls: 2, tokens: 300, estimatedFrom: 'claude-opus-5' },
    });
    const none = deserializeFullSessionSummary({
      ...raw,
      estimatedByModel: [1],
    } as unknown as Record<string, unknown>);
    expect(none.estimatedByModel).toBeUndefined();
  });

  it('mergeSummaries lets the incoming byteEstimates replace the existing ledger instead of taking the max', () => {
    const ledger = (costUsd: number) => ({
      costUsd,
      inputTokens: 0,
      outputTokens: 0,
      costByModel: {},
      costByDayUsd: {},
    });
    const existing = makeSummary({ byteEstimates: ledger(0.5) });

    expect(
      mergeSummaries(existing, makeSummary({ byteEstimates: ledger(0) })).byteEstimates,
    ).toEqual(ledger(0));
    expect(mergeSummaries(existing, makeSummary()).byteEstimates).toEqual(ledger(0.5));
    expect(mergeSummaries(makeSummary(), makeSummary()).byteEstimates).toBeUndefined();
  });

  describe('a checkpoint written before the first real report', () => {
    const MODEL = 'claude-sonnet-4';
    const usage = {
      inputTokens: 1_000,
      outputTokens: 500,
      thinkingTokens: 0,
      cacheReadTokens: 0,
      cacheCreationTokens: 0,
      totalTokens: 1_500,
    };

    function checkpoint(store: SessionStore, tracker: CostTracker, sessionId: string): void {
      const m = tracker.getMetrics();
      store.saveSession(
        makeSummary({
          sessionId,
          startTime: 1_700_000_000_000,
          estimatedCostUsd: m.sessionTotalCostUsd,
          costByDayUsd: m.costByDayUsd,
          tokensInput: m.totalInputTokens,
          tokensOutput: m.totalOutputTokens,
          ...(m.byteEstimates && { byteEstimates: m.byteEstimates }),
        }),
      );
    }

    it('does not keep the estimate on disk once the real report shrinks the total', () => {
      const store = new SessionStore({ storagePath: tmpDir });
      const tracker = new CostTracker();
      for (let i = 0; i < 5; i++) tracker.recordEstimatedTokens(40_000, 20_000, MODEL);
      checkpoint(store, tracker, 'sess-shrink');

      const exact = tracker.recordTokenUsage(usage, MODEL, { replacesEstimates: true });
      checkpoint(store, tracker, 'sess-shrink');

      const onDisk = store.loadSession('sess-shrink');
      expect(onDisk?.estimatedCostUsd).toBeCloseTo(exact.totalUsd, 9);
      expect(onDisk?.tokensInput).toBe(1_000);
      expect(onDisk?.tokensOutput).toBe(500);
      expect(Object.values(onDisk?.costByDayUsd ?? {}).reduce((a, b) => a + b, 0)).toBeCloseTo(
        exact.totalUsd,
        9,
      );

      const restarted = new CostTracker();
      restarted.seedFromPersisted(buildCostTrackerSeed(onDisk as FullSessionSummary));
      expect(restarted.getMetrics().sessionTotalCostUsd).toBeCloseTo(exact.totalUsd, 9);
    });

    it("keeps another writer's larger exact total when the ledger shrinks", () => {
      const store = new SessionStore({ storagePath: tmpDir });
      const tracker = new CostTracker();
      for (let i = 0; i < 5; i++) tracker.recordEstimatedTokens(40_000, 20_000, MODEL);
      checkpoint(store, tracker, 'sess-other');
      store.saveSession(
        makeSummary({
          sessionId: 'sess-other',
          startTime: 1_700_000_000_000,
          estimatedCostUsd: 0.2,
          tokensInput: 9_000,
          tokensOutput: 4_000,
        }),
      );

      tracker.recordTokenUsage(usage, MODEL, { replacesEstimates: true });
      checkpoint(store, tracker, 'sess-other');

      const onDisk = store.loadSession('sess-other');
      expect(onDisk?.estimatedCostUsd).toBeCloseTo(0.2, 9);
      expect(onDisk?.tokensInput).toBe(9_000);
      expect(onDisk?.tokensOutput).toBe(4_000);
    });

    it('keeps growing past the shrunk total as later exact reports arrive', () => {
      const store = new SessionStore({ storagePath: tmpDir });
      const tracker = new CostTracker();
      tracker.recordEstimatedTokens(40_000, 20_000, MODEL);
      checkpoint(store, tracker, 'sess-grow');
      tracker.recordTokenUsage(usage, MODEL, { replacesEstimates: true });
      checkpoint(store, tracker, 'sess-grow');
      const second = tracker.recordTokenUsage(usage, MODEL, { replacesEstimates: true });
      checkpoint(store, tracker, 'sess-grow');

      expect(store.loadSession('sess-grow')?.estimatedCostUsd).toBeCloseTo(
        tracker.getMetrics().sessionTotalCostUsd ?? 0,
        9,
      );
      expect(second.totalUsd).toBeGreaterThan(0);
    });
  });

  it('deserializeFullSessionSummary keeps only well-formed byteEstimates fields', () => {
    const raw = {
      sessionId: 'sess-byte-estimates',
      startTime: 1_700_000_000_000,
      endTime: 1_700_003_600_000,
      durationMs: 3_600_000,
      toolCallCount: 5,
      developer: 'dev',
      byteEstimates: {
        costUsd: 0.25,
        inputTokens: 'bad',
        outputTokens: 40,
        costByModel: { a: 0.25, b: 'nope' },
        costByDayUsd: [1],
      },
    };
    const result = deserializeFullSessionSummary(raw as unknown as Record<string, unknown>);
    expect(result.byteEstimates).toEqual({
      costUsd: 0.25,
      inputTokens: 0,
      outputTokens: 40,
      costByModel: { a: 0.25 },
      costByDayUsd: {},
    });
    const none = deserializeFullSessionSummary({
      ...raw,
      byteEstimates: 'x',
    } as unknown as Record<string, unknown>);
    expect(none.byteEstimates).toBeUndefined();
  });

  it('mergeSummaries unions timeline entries from both sides instead of keeping only the longer array', () => {
    // Simulates a Claude Code --stdio resume: the old process's on-disk
    // timeline is longer than what the new process has accumulated so far,
    // so a pure longest-wins merge would drop every entry the new process
    // wrote after the resume.
    const existing = makeSummary({
      timeline: [
        { timestamp: 100, toolName: 'Read', durationMs: 5, success: true },
        { timestamp: 200, toolName: 'Edit', durationMs: 10, success: true },
        { timestamp: 300, toolName: 'Bash', durationMs: 20, success: true },
      ],
    });
    const incoming = makeSummary({
      timeline: [{ timestamp: 400, toolName: 'Write', durationMs: 8, success: true }],
    });
    const merged = mergeSummaries(existing, incoming);
    expect(merged.timeline?.map((e) => e.timestamp)).toEqual([100, 200, 300, 400]);
  });

  it('mergeSummaries de-duplicates a timeline entry present on both sides instead of doubling it', () => {
    const shared = { timestamp: 100, toolName: 'Read', durationMs: 5, success: true };
    const existing = makeSummary({
      timeline: [shared, { timestamp: 200, toolName: 'Edit', durationMs: 10, success: true }],
    });
    const incoming = makeSummary({
      timeline: [shared, { timestamp: 300, toolName: 'Bash', durationMs: 20, success: true }],
    });
    const merged = mergeSummaries(existing, incoming);
    expect(merged.timeline?.map((e) => e.timestamp)).toEqual([100, 200, 300]);
  });

  it('mergeSummaries keeps distinct calls sharing a millisecond and tool when they carry a toolUseId', () => {
    const call = (toolUseId: string) => ({
      timestamp: 100,
      toolName: 'Read',
      toolUseId,
      durationMs: 5,
      success: true,
    });
    const existing = makeSummary({ timeline: [call('a'), call('b')] });
    const incoming = makeSummary({ timeline: [call('b'), call('c')] });
    const merged = mergeSummaries(existing, incoming);
    expect(merged.timeline?.map((e) => e.toolUseId)).toEqual(['a', 'b', 'c']);
  });

  it('keeps same-millisecond calls with distinct ids across a reload through a new SessionStore', () => {
    const startTime = new Date('2026-04-15T10:00:00Z').getTime();
    const call = (toolUseId: string) => ({
      timestamp: startTime + 100,
      toolName: 'Read',
      toolUseId,
      durationMs: 5,
      success: true,
    });
    new SessionStore({ storagePath: tmpDir }).saveSession(
      makeSummary({ sessionId: 'reload-ids', startTime, timeline: [call('a'), call('b')] }),
    );

    const resumed = new SessionStore({ storagePath: tmpDir });
    resumed.saveSession(makeSummary({ sessionId: 'reload-ids', startTime, timeline: [] }));

    expect(resumed.loadSession('reload-ids')!.timeline?.map((e) => e.toolUseId)).toEqual([
      'a',
      'b',
    ]);
  });

  it('mergeSummaries still collapses id-less entries by timestamp and tool', () => {
    const legacy = { timestamp: 100, toolName: 'Read', durationMs: 5, success: true };
    const merged = mergeSummaries(
      makeSummary({ timeline: [legacy] }),
      makeSummary({ timeline: [{ ...legacy, durationMs: 9 }] }),
    );
    expect(merged.timeline).toHaveLength(1);
  });

  it('mergeSummaries treats an empty toolUseId as no id, so entries at different times both survive', () => {
    const entry = { toolName: 'Read', toolUseId: '', durationMs: 5, success: true };
    const merged = mergeSummaries(
      makeSummary({ timeline: [{ ...entry, timestamp: 100 }] }),
      makeSummary({ timeline: [{ ...entry, timestamp: 200 }] }),
    );
    expect(merged.timeline?.map((e) => e.timestamp)).toEqual([100, 200]);
  });

  it('mergeSummaries replaces a legacy entry with the id-bearing entry for the same call', () => {
    const legacy = { timestamp: 100, toolName: 'Read', durationMs: 5, success: true };
    const merged = mergeSummaries(
      makeSummary({ timeline: [legacy] }),
      makeSummary({ timeline: [{ ...legacy, toolUseId: 'a' }] }),
    );
    expect(merged.timeline?.map((e) => e.toolUseId)).toEqual(['a']);
  });

  it('mergeSummaries caps a unioned timeline at MAX_TIMELINE_ENTRIES, keeping the newest entries', () => {
    const existingEntries = Array.from({ length: 6000 }, (_, i) => ({
      timestamp: i,
      toolName: 'Read',
      durationMs: 1,
      success: true,
    }));
    const incomingEntries = Array.from({ length: 6000 }, (_, i) => ({
      timestamp: 6000 + i,
      toolName: 'Read',
      durationMs: 1,
      success: true,
    }));
    const existing = makeSummary({ timeline: existingEntries });
    const incoming = makeSummary({ timeline: incomingEntries });
    const merged = mergeSummaries(existing, incoming);
    expect(merged.timeline).toHaveLength(10_000);
    expect(merged.timeline?.[0]?.timestamp).toBe(2000);
    expect(merged.timeline?.[merged.timeline!.length - 1]?.timestamp).toBe(11999);
  });

  it('includes active task data in the summary', () => {
    const mockSessionTracker = {
      getMetrics: () => ({
        sessionId: 'active-task-session',
        sessionStartTime: 1700000000000,
        sessionDurationMs: 60_000,
        toolCallCount: 5,
        toolCallCountByTool: { Read: 3, Edit: 2 },
        toolDurationMsByTool: {},
        toolSuccessRate: 1,
        toolSuccessRateByTool: {},
        toolErrorCount: 0,
        toolErrorsByType: {},
        uniqueFilesRead: 1,
        uniqueFilesWritten: 1,
        bashCommandsRun: 0,
        bashExitCodes: {},
        searchQueries: 0,
        toolCallTimeline: [],
      }),
    };

    const activeTask = {
      taskId: 'active-1',
      startTime: 1700000000000,
      endTime: 1700000060000,
      durationMs: 60_000,
      toolCallCount: 5,
      toolCallsByType: { Read: 3, Edit: 2 },
      filesRead: ['/src/active.ts'],
      filesModified: ['/src/active.ts'],
      linesChanged: 30,
      linesAdded: 25,
      linesRemoved: 5,
      bashCommandsRun: 0,
      testsRun: 2,
      testsPassed: 2,
      buildRun: 1,
      buildPassed: 1,
      estimatedCostUsd: 0.04,
      tokensUsed: 3000,
      askedUserQuestions: 0,
      subAgentsSpawned: 1,
      toolCalls: [],
    };

    const mockTaskDetector = {
      getMetrics: () => ({
        totalTasksCompleted: 0,
        currentTaskActive: true,
        currentTaskToolCalls: 5,
        averageTaskDurationMs: null,
        averageToolCallsPerTask: null,
        completedTasks: [],
      }),
      getCurrentTask: () => activeTask,
    };

    const summary = buildSessionSummary({
      sessionTracker: mockSessionTracker as unknown as SessionTracker,
      taskDetector: mockTaskDetector as unknown as TaskDetector,
      developer: 'alice',
    });

    expect(summary.filesRead).toEqual(['/src/active.ts']);
    expect(summary.filesModified).toEqual(['/src/active.ts']);
    expect(summary.linesAdded).toBe(25);
    expect(summary.linesRemoved).toBe(5);
    expect(summary.testRunCount).toBe(2);
    expect(summary.testPassCount).toBe(2);
    expect(summary.buildRunCount).toBe(1);
    expect(summary.buildPassCount).toBe(1);
    expect(summary.agentSpawns).toBe(1);
    expect(summary.taskCount).toBe(1);
  });

  it('omits firstActivityByDayMs when CostTracker has no spend, so a legacy file keeps its fallback', () => {
    const summary = buildSessionSummary({
      sessionTracker: makeSessionTracker(),
      costTracker: new CostTracker(),
      developer: 'dev',
    });
    expect(summary.firstActivityByDayMs).toBeUndefined();
    expect(mergeSummaries(makeSummary(), summary).firstActivityByDayMs).toBeUndefined();
  });

  it('persists the earliest token event per local day from CostTracker', () => {
    const nowSpy = jest
      .spyOn(Date, 'now')
      .mockReturnValue(new Date(2026, 8, 10, 12, 0, 0).getTime());
    try {
      const costTracker = new CostTracker();
      const first = new Date(2026, 8, 10, 9, 0, 0).getTime();
      for (const timestampMs of [first + 30 * 60_000, first]) {
        costTracker.recordTokenUsage(
          makeUsage({ inputTokens: 1_000, outputTokens: 100, totalTokens: 1_100 }),
          'claude-sonnet-4',
          { timestampMs },
        );
      }
      const summary = buildSessionSummary({
        sessionTracker: makeSessionTracker(),
        costTracker,
        developer: 'dev',
      });
      expect(summary.firstActivityByDayMs).toEqual({ '2026-09-10': first });
    } finally {
      nowSpy.mockRestore();
    }
  });

  it('includes cache token fields from CostTracker', () => {
    const sessionTracker = makeSessionTracker();
    const costTracker = new CostTracker();
    // recordTokenUsage with real cache tokens so fields are non-zero
    jest.spyOn(costTracker, 'getMetrics').mockReturnValue({
      sessionTotalCostUsd: 0.05,
      costByModel: {},
      costPerLineOfCode: null,
      costPerFileModified: null,
      costPerMillionTokens: null,
      model: 'claude-sonnet-4-6',
      totalInputTokens: 3_000,
      totalOutputTokens: 1_000,
      totalThinkingTokens: 0,
      totalCacheReadTokens: 5_000,
      totalCacheCreationTokens: 1_500,
      cacheHitRate: 0.526,
      totalCacheSavingsUsd: 0.018,
      reportCount: 2,
      estimationCount: 0,
      latestCostBreakdown: null,
      subagentCostUsd: 0.021,
      parentCostUsd: 0.029,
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
    } satisfies CostMetrics);
    const summary = buildSessionSummary({
      sessionTracker,
      costTracker,
      developer: 'dev',
    });
    expect(summary.tokensCacheRead).toBe(5_000);
    expect(summary.tokensCacheCreation).toBe(1_500);
    expect(summary.cacheSavingsUsd).toBe(0.018);
    expect(summary.subagentCostUsd).toBe(0.021);
  });

  it('includes costByWorkflowRunId from CostTracker', () => {
    const sessionTracker = makeSessionTracker();
    const costTracker = new CostTracker();
    jest.spyOn(costTracker, 'getMetrics').mockReturnValue({
      sessionTotalCostUsd: 0.05,
      costByModel: {},
      costPerLineOfCode: null,
      costPerFileModified: null,
      costPerMillionTokens: null,
      model: 'claude-sonnet-4-6',
      totalInputTokens: 3_000,
      totalOutputTokens: 1_000,
      totalThinkingTokens: 0,
      totalCacheReadTokens: 5_000,
      totalCacheCreationTokens: 1_500,
      cacheHitRate: 0.526,
      totalCacheSavingsUsd: 0.018,
      reportCount: 2,
      estimationCount: 0,
      latestCostBreakdown: null,
      subagentCostUsd: 0.021,
      parentCostUsd: 0.029,
      costByWorkflowRunId: { wf_test_run: { '2026-08-14': 0.05 } },
      costByDayUsd: { '2026-08-14': 0.05 },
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
    } satisfies CostMetrics);
    const summary = buildSessionSummary({
      sessionTracker,
      costTracker,
      developer: 'dev',
    });
    expect(summary.costByWorkflowRunId).toEqual({ wf_test_run: { '2026-08-14': 0.05 } });
  });

  it('defaults costByWorkflowRunId to {} when no CostTracker is provided', () => {
    const summary = buildSessionSummary({
      sessionTracker: makeSessionTracker(),
      developer: 'dev',
    });
    expect(summary.costByWorkflowRunId).toEqual({});
  });

  it('defaults subagentCostUsd to 0 when no CostTracker is provided', () => {
    const summary = buildSessionSummary({
      sessionTracker: makeSessionTracker(),
      developer: 'dev',
    });
    expect(summary.subagentCostUsd).toBe(0);
  });

  it('threads the platform field through when provided', () => {
    const summary = buildSessionSummary({
      sessionTracker: makeSessionTracker(),
      developer: 'dev',
      platform: 'cursor',
    });
    expect(summary.platform).toBe('cursor');
  });

  it('leaves platform undefined when not provided', () => {
    const summary = buildSessionSummary({
      sessionTracker: makeSessionTracker(),
      developer: 'dev',
    });
    expect(summary.platform).toBeUndefined();
  });

  it('deserializeFullSessionSummary round-trips cache fields', () => {
    const raw = {
      sessionId: 'sess-abc',
      sessionName: null,
      repoName: null,
      startTime: 1_700_000_000_000,
      endTime: 1_700_003_600_000,
      durationMs: 3_600_000,
      toolCallCount: 10,
      developer: 'dev',
      model: null,
      toolBreakdown: {},
      filesRead: [],
      filesModified: [],
      linesAdded: 0,
      linesRemoved: 0,
      bashCommandCount: 0,
      testRunCount: 0,
      testPassCount: 0,
      buildRunCount: 0,
      buildPassCount: 0,
      estimatedCostUsd: null,
      tokensInput: 0,
      tokensOutput: 0,
      tokensThinking: 0,
      tokensCacheRead: 4_000,
      tokensCacheCreation: 800,
      cacheSavingsUsd: 0.009,
      efficiencyScore: null,
      antiPatterns: [],
      taskCount: 0,
      taskSuccessRate: null,
      toolSuccessRate: null,
      contextCompressions: 0,
      agentSpawns: 0,
      userMessages: 0,
      assistantMessages: 0,
      userCorrections: 0,
      outcome: 'unknown',
    };
    const result = deserializeFullSessionSummary(raw);
    expect(result.tokensCacheRead).toBe(4_000);
    expect(result.tokensCacheCreation).toBe(800);
    expect(result.cacheSavingsUsd).toBe(0.009);
  });

  it('deserializeFullSessionSummary defaults cache fields to 0 when missing', () => {
    const raw = {
      sessionId: 'sess-old',
      startTime: 1_700_000_000_000,
      endTime: 1_700_003_600_000,
      durationMs: 3_600_000,
      toolCallCount: 5,
      developer: 'dev',
    };
    const result = deserializeFullSessionSummary(raw as unknown as Record<string, unknown>);
    expect(result.tokensCacheRead).toBe(0);
    expect(result.tokensCacheCreation).toBe(0);
    expect(result.cacheSavingsUsd).toBe(0);
  });

  it('deserializeFullSessionSummary round-trips subagentCostUsd', () => {
    const raw = {
      sessionId: 'sess-subagent',
      startTime: 1_700_000_000_000,
      endTime: 1_700_003_600_000,
      durationMs: 3_600_000,
      toolCallCount: 5,
      developer: 'dev',
      subagentCostUsd: 0.0345,
    };
    const result = deserializeFullSessionSummary(raw as unknown as Record<string, unknown>);
    expect(result.subagentCostUsd).toBe(0.0345);
  });

  it('deserializeFullSessionSummary defaults subagentCostUsd to 0 when the field is missing', () => {
    const raw = {
      sessionId: 'sess-old',
      startTime: 1_700_000_000_000,
      endTime: 1_700_003_600_000,
      durationMs: 3_600_000,
      toolCallCount: 5,
      developer: 'dev',
    };
    const result = deserializeFullSessionSummary(raw as unknown as Record<string, unknown>);
    expect(result.subagentCostUsd).toBe(0);
  });

  it('deserializeFullSessionSummary round-trips costByWorkflowRunId', () => {
    const raw = {
      sessionId: 'sess-wf',
      startTime: 1_700_000_000_000,
      endTime: 1_700_003_600_000,
      durationMs: 3_600_000,
      toolCallCount: 5,
      developer: 'dev',
      costByWorkflowRunId: { wf_abc: { '2026-08-14': 0.5, '2026-08-15': 1.25 } },
    };
    const result = deserializeFullSessionSummary(raw as unknown as Record<string, unknown>);
    expect(result.costByWorkflowRunId).toEqual({
      wf_abc: { '2026-08-14': 0.5, '2026-08-15': 1.25 },
    });
  });

  it('deserializeFullSessionSummary defaults costByWorkflowRunId to {} when the field is missing', () => {
    const raw = {
      sessionId: 'sess-old',
      startTime: 1_700_000_000_000,
      endTime: 1_700_003_600_000,
      durationMs: 3_600_000,
      toolCallCount: 5,
      developer: 'dev',
    };
    const result = deserializeFullSessionSummary(raw as unknown as Record<string, unknown>);
    expect(result.costByWorkflowRunId).toEqual({});
  });

  it('deserializeFullSessionSummary round-trips costByDayUsd / subagentCostByDayUsd', () => {
    const raw = {
      sessionId: 'sess-day-buckets',
      startTime: 1_700_000_000_000,
      endTime: 1_700_003_600_000,
      durationMs: 3_600_000,
      toolCallCount: 5,
      developer: 'dev',
      costByDayUsd: { '2026-08-17': 245.0, '2026-08-18': 5.0 },
      subagentCostByDayUsd: { '2026-08-18': 1.5 },
    };
    const result = deserializeFullSessionSummary(raw as unknown as Record<string, unknown>);
    expect(result.costByDayUsd).toEqual({ '2026-08-17': 245.0, '2026-08-18': 5.0 });
    expect(result.subagentCostByDayUsd).toEqual({ '2026-08-18': 1.5 });
  });

  it('deserializeFullSessionSummary leaves day-bucket maps undefined when the fields are missing', () => {
    // Undefined (not {}) so the aggregate route can distinguish "old file, fall
    // back to timeline pro-rate" from "new file that genuinely spent $0 today".
    const raw = {
      sessionId: 'sess-old',
      startTime: 1_700_000_000_000,
      endTime: 1_700_003_600_000,
      durationMs: 3_600_000,
      toolCallCount: 5,
      developer: 'dev',
    };
    const result = deserializeFullSessionSummary(raw as unknown as Record<string, unknown>);
    expect(result.costByDayUsd).toBeUndefined();
    expect(result.subagentCostByDayUsd).toBeUndefined();
  });

  it('deserializeFullSessionSummary drops non-numeric values inside the day-bucket maps', () => {
    const raw = {
      sessionId: 'sess-malformed-day',
      startTime: 1_700_000_000_000,
      endTime: 1_700_003_600_000,
      durationMs: 3_600_000,
      toolCallCount: 5,
      developer: 'dev',
      costByDayUsd: { '2026-08-18': 5.0, '2026-08-17': 'nope', bad: null },
    };
    const result = deserializeFullSessionSummary(raw as unknown as Record<string, unknown>);
    expect(result.costByDayUsd).toEqual({ '2026-08-18': 5.0 });
  });

  it('deserializeFullSessionSummary treats an array costByDayUsd as absent (undefined), not a {0:..} map', () => {
    // typeof [] === 'object'; without an Array guard a corrupt array would
    // become { '0': 5 } (defined) and wrongly take the day-bucket branch in the
    // aggregate route (reading $0 today) instead of falling back to pro-rating.
    const raw = {
      sessionId: 'sess-array-day',
      startTime: 1_700_000_000_000,
      endTime: 1_700_003_600_000,
      durationMs: 3_600_000,
      toolCallCount: 5,
      developer: 'dev',
      costByDayUsd: [5.0, 6.0],
    };
    const result = deserializeFullSessionSummary(raw as unknown as Record<string, unknown>);
    expect(result.costByDayUsd).toBeUndefined();
  });

  it('deserializeFullSessionSummary round-trips firstActivityByDayMs and drops non-finite entries', () => {
    const raw = {
      sessionId: 'sess-first-activity',
      startTime: 1_700_000_000_000,
      endTime: 1_700_003_600_000,
      durationMs: 3_600_000,
      toolCallCount: 5,
      developer: 'dev',
      firstActivityByDayMs: { '2026-08-18': 1_700_000_500_000, bad: 'nope', worse: null },
    };
    const result = deserializeFullSessionSummary(raw as unknown as Record<string, unknown>);
    expect(result.firstActivityByDayMs).toEqual({ '2026-08-18': 1_700_000_500_000 });

    const legacy = deserializeFullSessionSummary({
      ...raw,
      firstActivityByDayMs: undefined,
    } as unknown as Record<string, unknown>);
    expect(legacy.firstActivityByDayMs).toBeUndefined();
  });

  it('deserializeFullSessionSummary keeps valid unpricedByModel entries and drops malformed ones', () => {
    const raw = {
      sessionId: 'sess-unpriced',
      startTime: 1_700_000_000_000,
      endTime: 1_700_003_600_000,
      durationMs: 3_600_000,
      toolCallCount: 5,
      developer: 'dev',
      unpricedByModel: {
        good: { calls: 2, tokens: 300 },
        negative: { calls: -1, tokens: 5 },
        negativeTokens: { calls: 1, tokens: -5 },
        notFinite: { calls: null, tokens: 5 },
        missingTokens: { calls: 1 },
        notAnObject: 'nope',
        arrayEntry: [1, 2],
      },
    };
    const result = deserializeFullSessionSummary(raw as unknown as Record<string, unknown>);
    expect(result.unpricedByModel).toEqual({ good: { calls: 2, tokens: 300 } });
  });

  it('deserializeFullSessionSummary yields undefined unpricedByModel when absent, an array, or nothing valid', () => {
    const base = {
      sessionId: 'sess-unpriced-2',
      startTime: 1_700_000_000_000,
      endTime: 1_700_003_600_000,
      durationMs: 3_600_000,
      toolCallCount: 5,
      developer: 'dev',
    };
    for (const unpricedByModel of [undefined, [1], 'x', { bad: { calls: -1, tokens: 1 } }]) {
      const result = deserializeFullSessionSummary({
        ...base,
        unpricedByModel,
      } as unknown as Record<string, unknown>);
      expect(result.unpricedByModel).toBeUndefined();
    }
  });

  it('deserializeFullSessionSummary drops non-numeric values inside costByWorkflowRunId rather than throwing', () => {
    const raw = {
      sessionId: 'sess-malformed',
      startTime: 1_700_000_000_000,
      endTime: 1_700_003_600_000,
      durationMs: 3_600_000,
      toolCallCount: 5,
      developer: 'dev',
      costByWorkflowRunId: {
        wf_ok: { '2026-08-14': 0.5 },
        wf_bad_day: { '2026-08-14': 'not-a-number' },
        wf_not_an_object: 'not-an-object',
      },
    };
    const result = deserializeFullSessionSummary(raw as unknown as Record<string, unknown>);
    expect(result.costByWorkflowRunId).toEqual({ wf_ok: { '2026-08-14': 0.5 }, wf_bad_day: {} });
  });

  it('handles missing optional trackers gracefully', () => {
    const mockSessionTracker = {
      getMetrics: () => ({
        sessionId: 'minimal-session',
        sessionStartTime: Date.now() - 30_000,
        sessionDurationMs: 30_000,
        toolCallCount: 3,
        toolCallCountByTool: { Read: 2, Bash: 1 },
        toolDurationMsByTool: {},
        toolSuccessRate: 1,
        toolSuccessRateByTool: {},
        toolErrorCount: 0,
        toolErrorsByType: {},
        uniqueFilesRead: 2,
        uniqueFilesWritten: 0,
        bashCommandsRun: 1,
        bashExitCodes: {},
        searchQueries: 0,
        toolCallTimeline: [],
      }),
    };

    const summary = buildSessionSummary({
      sessionTracker: mockSessionTracker as unknown as SessionTracker,
      developer: 'bob',
    });

    expect(summary.sessionId).toBe('minimal-session');
    expect(summary.developer).toBe('bob');
    expect(summary.model).toBeNull();
    expect(summary.estimatedCostUsd).toBeNull();
    expect(summary.tokensInput).toBe(0);
    expect(summary.tokensOutput).toBe(0);
    expect(summary.tokensThinking).toBe(0);
    expect(summary.efficiencyScore).toBeNull();
    expect(summary.taskCount).toBe(0);
    expect(summary.taskSuccessRate).toBeNull();
    expect(summary.antiPatterns).toEqual([]);
    expect(summary.filesRead).toEqual([]);
    expect(summary.filesModified).toEqual([]);
  });

  it('computes toolSelectionMetrics from the full in-memory tool calls when a scorer is provided', () => {
    const toolCalls = [
      {
        id: 'c1',
        sessionId: 'test-session',
        toolName: 'Read',
        toolUseId: 'c1',
        timestamp: 1,
        durationMs: 5,
        success: true,
        filePath: '/f.ts',
      },
      {
        id: 'c2',
        sessionId: 'test-session',
        toolName: 'Read',
        toolUseId: 'c2',
        timestamp: 2,
        durationMs: 5,
        success: true,
        filePath: '/f.ts',
      },
      {
        id: 'c3',
        sessionId: 'test-session',
        toolName: 'Read',
        toolUseId: 'c3',
        timestamp: 3,
        durationMs: 5,
        success: true,
        filePath: '/f.ts',
      },
    ];
    const mockSessionTracker = {
      getMetrics: () => ({
        sessionId: 'test-session',
        sessionStartTime: 1700000000000,
        sessionDurationMs: 1000,
        toolCallCount: 3,
        toolCallCountByTool: { Read: 3 },
        toolDurationMsByTool: {},
        toolSuccessRate: 1,
        toolSuccessRateByTool: {},
        toolErrorCount: 0,
        toolErrorsByType: {},
        uniqueFilesRead: 1,
        uniqueFilesWritten: 0,
        bashCommandsRun: 0,
        bashExitCodes: {},
        searchQueries: 0,
        toolCallTimeline: [],
      }),
    };
    const mockTaskDetector = {
      getCurrentTask: () => null,
      getMetrics: () => ({
        totalTasksCompleted: 1,
        currentTaskActive: false,
        currentTaskToolCalls: 0,
        averageTaskDurationMs: 1000,
        averageToolCallsPerTask: 3,
        completedTasks: [
          {
            taskId: 't1',
            startTime: 1,
            endTime: 3,
            durationMs: 2,
            toolCallCount: 3,
            toolCallsByType: { Read: 3 },
            filesRead: ['/f.ts'],
            filesModified: [],
            linesChanged: 0,
            linesAdded: 0,
            linesRemoved: 0,
            bashCommandsRun: 0,
            testsRun: 0,
            testsPassed: 0,
            buildRun: 0,
            buildPassed: 0,
            estimatedCostUsd: 0,
            tokensUsed: 0,
            askedUserQuestions: 0,
            subAgentsSpawned: 0,
            toolCalls,
          },
        ],
      }),
    };
    const scorer = new ToolSelectionScorer();

    const summary = buildSessionSummary({
      sessionTracker: mockSessionTracker as unknown as SessionTracker,
      taskDetector: mockTaskDetector as unknown as TaskDetector,
      toolSelectionScorer: scorer,
      developer: 'alice',
    });

    expect(summary.toolSelectionMetrics).toEqual(
      toToolSelectionSummary(scorer.scoreSession(toolCalls)),
    );
    expect(summary.toolSelectionMetrics?.redundantReadCount).toBe(1);
  });

  it('leaves toolSelectionMetrics null when no scorer is provided', () => {
    const mockSessionTracker = {
      getMetrics: () => ({
        sessionId: 'test-session',
        sessionStartTime: 1700000000000,
        sessionDurationMs: 1000,
        toolCallCount: 0,
        toolCallCountByTool: {},
        toolDurationMsByTool: {},
        toolSuccessRate: null,
        toolSuccessRateByTool: {},
        toolErrorCount: 0,
        toolErrorsByType: {},
        uniqueFilesRead: 0,
        uniqueFilesWritten: 0,
        bashCommandsRun: 0,
        bashExitCodes: {},
        searchQueries: 0,
        toolCallTimeline: [],
      }),
    };
    const summary = buildSessionSummary({
      sessionTracker: mockSessionTracker as unknown as SessionTracker,
      developer: 'alice',
    });
    expect(summary.toolSelectionMetrics).toBeNull();
  });

  it('round-trips toolSelectionMetrics through JSON serialization', () => {
    const original = makeSummary({
      toolSelectionMetrics: {
        score: 0.91,
        totalCalls: 20,
        penalizedCalls: 2,
        redundantReadCount: 1,
        repeatedFailureCount: 0,
        unusedOutputCount: 1,
      },
    });
    const roundTripped = deserializeFullSessionSummary(
      JSON.parse(JSON.stringify(original)) as Parameters<typeof deserializeFullSessionSummary>[0],
    );
    expect(roundTripped.toolSelectionMetrics).toEqual(original.toolSelectionMetrics);
  });

  it('defaults toolSelectionMetrics to null for legacy session files missing the field', () => {
    const legacy = makeSummary();
    const { toolSelectionMetrics: _toolSelectionMetrics, ...withoutField } = legacy;
    const roundTripped = deserializeFullSessionSummary(
      JSON.parse(JSON.stringify(withoutField)) as Parameters<
        typeof deserializeFullSessionSummary
      >[0],
    );
    expect(roundTripped.toolSelectionMetrics).toBeNull();
  });

  it('captures efficiencyScoreSampleCount and efficiencyScoreComponents from EfficiencyScorer', () => {
    const mockSessionTracker = {
      getMetrics: () => ({
        sessionId: 'test-session',
        sessionStartTime: 1700000000000,
        sessionDurationMs: 0,
        toolCallCount: 0,
        toolCallCountByTool: {},
        toolDurationMsByTool: {},
        toolSuccessRate: 1,
        toolSuccessRateByTool: {},
        toolErrorCount: 0,
        toolErrorsByType: {},
        uniqueFilesRead: 0,
        uniqueFilesWritten: 0,
        bashCommandsRun: 0,
        bashExitCodes: {},
        searchQueries: 0,
        toolCallTimeline: [],
      }),
    };
    const mockEfficiencyScorer = {
      getSessionAverage: () => ({
        score: 0.77,
        components: { speed: 0.8, correctness: 0.7, autonomy: 0.9, firstAttemptQuality: 0.6 },
        taskId: 'session-average',
        timestamp: Date.now(),
      }),
      getScores: () => [{}, {}, {}],
      getSessionSampleCount: () => 3, // what buildSessionSummary actually reads
    };

    const summary = buildSessionSummary({
      sessionTracker: mockSessionTracker as unknown as Parameters<
        typeof buildSessionSummary
      >[0]['sessionTracker'],
      efficiencyScorer: mockEfficiencyScorer as unknown as Parameters<
        typeof buildSessionSummary
      >[0]['efficiencyScorer'],
      developer: 'alice',
    });

    expect(summary.efficiencyScore).toBe(0.77);
    expect(summary.efficiencyScoreSampleCount).toBe(3);
    expect(summary.efficiencyScoreComponents).toEqual({
      speed: 0.8,
      correctness: 0.7,
      autonomy: 0.9,
      firstAttemptQuality: 0.6,
    });
  });

  it('defaults efficiencyScoreSampleCount to 0 and efficiencyScoreComponents to null with no efficiencyScorer', () => {
    const mockSessionTracker = {
      getMetrics: () => ({
        sessionId: 'test-session',
        sessionStartTime: 1700000000000,
        sessionDurationMs: 0,
        toolCallCount: 0,
        toolCallCountByTool: {},
        toolDurationMsByTool: {},
        toolSuccessRate: 1,
        toolSuccessRateByTool: {},
        toolErrorCount: 0,
        toolErrorsByType: {},
        uniqueFilesRead: 0,
        uniqueFilesWritten: 0,
        bashCommandsRun: 0,
        bashExitCodes: {},
        searchQueries: 0,
        toolCallTimeline: [],
      }),
    };
    const summary = buildSessionSummary({
      sessionTracker: mockSessionTracker as unknown as Parameters<
        typeof buildSessionSummary
      >[0]['sessionTracker'],
      developer: 'alice',
    });
    expect(summary.efficiencyScoreSampleCount).toBe(0);
    expect(summary.efficiencyScoreComponents).toBeNull();
  });

  it('persists efficiencyScoreSampleCount from getSessionSampleCount(), not the fresh-only getScores().length, so seeded weight from an earlier restart survives a second checkpoint', () => {
    const mockSessionTracker = {
      getMetrics: () => ({
        sessionId: 'test-session',
        sessionStartTime: 1700000000000,
        sessionDurationMs: 0,
        toolCallCount: 0,
        toolCallCountByTool: {},
        toolDurationMsByTool: {},
        toolSuccessRate: 1,
        toolSuccessRateByTool: {},
        toolErrorCount: 0,
        toolErrorsByType: {},
        uniqueFilesRead: 0,
        uniqueFilesWritten: 0,
        bashCommandsRun: 0,
        bashExitCodes: {},
        searchQueries: 0,
        toolCallTimeline: [],
      }),
    };
    // Simulates a session on its second restart: only 1 fresh task has been
    // scored since the last restart, but getSessionAverage() (and therefore
    // this checkpoint's efficiencyScore) is already weighted by 4 seeded
    // samples carried over from the prior process's own checkpoint. If
    // buildSessionSummary persisted getScores().length here instead of
    // getSessionSampleCount(), it would record sampleCount=1 alongside a
    // score that actually reflects 5 samples' worth of history.
    const mockEfficiencyScorer = {
      getSessionAverage: () => ({
        score: 0.81,
        components: { speed: 0.75, correctness: 0.85, autonomy: 0.9, firstAttemptQuality: 0.75 },
        taskId: 'session-average',
        timestamp: Date.now(),
      }),
      getScores: () => [{}], // 1 fresh score this process
      getSessionSampleCount: () => 5, // 1 fresh + 4 seeded from a prior restart
    };

    const summary = buildSessionSummary({
      sessionTracker: mockSessionTracker as unknown as Parameters<
        typeof buildSessionSummary
      >[0]['sessionTracker'],
      efficiencyScorer: mockEfficiencyScorer as unknown as Parameters<
        typeof buildSessionSummary
      >[0]['efficiencyScorer'],
      developer: 'alice',
    });

    expect(summary.efficiencyScoreSampleCount).toBe(5);
    expect(summary.efficiencyScoreSampleCount).not.toBe(mockEfficiencyScorer.getScores().length);
  });
});

// ---------------------------------------------------------------------------
// Corruption-recovery
// ---------------------------------------------------------------------------

describe('SessionStore corruption-recovery', () => {
  it('loadSession returns null and logs warning for malformed JSON', () => {
    const store = new SessionStore({ storagePath: tmpDir });
    const sessionsDir = join(tmpDir, 'sessions');

    writeFileSync(join(sessionsDir, '2026-01-01_bad-json.json'), '{ invalid: json !!! }');

    const result = store.loadSession('bad-json');
    expect(result).toBeNull();

    const logged = stderrSpy.mock.calls.map((call: unknown[]) => String(call[0]));
    expect(logged.some((l: string) => l.includes('"warn"') && l.includes('deserialize'))).toBe(
      true,
    );
  });

  it('loadSession returns null for an empty file', () => {
    const store = new SessionStore({ storagePath: tmpDir });
    const sessionsDir = join(tmpDir, 'sessions');

    writeFileSync(join(sessionsDir, '2026-01-01_empty.json'), '');

    const result = store.loadSession('empty');
    expect(result).toBeNull();
  });

  it('loadSession returns null for a whitespace-only file', () => {
    const store = new SessionStore({ storagePath: tmpDir });
    const sessionsDir = join(tmpDir, 'sessions');

    writeFileSync(join(sessionsDir, '2026-01-01_whitespace.json'), '   \n\t  ');

    const result = store.loadSession('whitespace');
    expect(result).toBeNull();
  });

  it('saveSession logs warning and does not throw on write permission error', () => {
    if (process.getuid?.() === 0) return; // root bypasses permission checks

    const store = new SessionStore({ storagePath: tmpDir });
    const sessionsDir = join(tmpDir, 'sessions');

    // Revoke write permission on the sessions directory
    chmodSync(sessionsDir, 0o555);

    try {
      expect(() => store.saveSession(makeSummary({ sessionId: 'perm-fail' }))).not.toThrow();

      const logged = stderrSpy.mock.calls.map((call: unknown[]) => String(call[0]));
      expect(logged.some((l: string) => l.includes('"warn"') && l.includes('Failed to save'))).toBe(
        true,
      );
    } finally {
      // Restore permissions so afterEach cleanup can delete the directory
      chmodSync(sessionsDir, 0o700);
    }
  });

  it('merges two saveSession calls with the same sessionId into one file, keeping the latest scalar fields', () => {
    const store = new SessionStore({ storagePath: tmpDir });
    const startTime = new Date('2026-03-01T00:00:00Z').getTime();

    store.saveSession(makeSummary({ sessionId: 'dup-id', developer: 'alice', startTime }));
    store.saveSession(makeSummary({ sessionId: 'dup-id', developer: 'bob', startTime }));

    const files = readdirSync(join(tmpDir, 'sessions'));
    expect(files).toHaveLength(1);

    const loaded = store.loadSession('dup-id');
    expect(loaded).not.toBeNull();
    // Scalar identity fields still follow the later write; only recorded
    // activity is protected from regression (see the cross-process merge
    // tests below).
    expect(loaded!.developer).toBe('bob');
  });
});

// ---------------------------------------------------------------------------
// buildSessionSummary — timeline persistence
// ---------------------------------------------------------------------------

describe('buildSessionSummary timeline', () => {
  it('includes timeline from task tool calls', () => {
    const mockSessionTracker = {
      getMetrics: () => ({
        sessionId: 'timeline-session',
        sessionStartTime: 1700000000000,
        sessionDurationMs: 30_000,
        toolCallCount: 3,
        toolCallCountByTool: { Read: 1, Edit: 1, Bash: 1 },
        toolDurationMsByTool: {},
        toolSuccessRate: 1,
        toolSuccessRateByTool: {},
        toolErrorCount: 0,
        toolErrorsByType: {},
        uniqueFilesRead: 1,
        uniqueFilesWritten: 1,
        bashCommandsRun: 1,
        bashExitCodes: {},
        searchQueries: 0,
        toolCallTimeline: [],
      }),
    };

    const mockTaskDetector = {
      getCurrentTask: () => null,
      getMetrics: () => ({
        totalTasksCompleted: 1,
        currentTaskActive: false,
        currentTaskToolCalls: 0,
        averageTaskDurationMs: 30_000,
        averageToolCallsPerTask: 3,
        completedTasks: [
          {
            taskId: 't1',
            startTime: 1700000000000,
            endTime: 1700000030000,
            durationMs: 30_000,
            toolCallCount: 3,
            toolCallsByType: { Read: 1, Edit: 1, Bash: 1 },
            filesRead: ['/src/index.ts'],
            filesModified: ['/src/index.ts'],
            linesChanged: 5,
            linesAdded: 5,
            linesRemoved: 0,
            bashCommandsRun: 1,
            testsRun: 1,
            testsPassed: 1,
            buildRun: 0,
            buildPassed: 0,
            estimatedCostUsd: 0.02,
            tokensUsed: 1000,
            askedUserQuestions: 0,
            subAgentsSpawned: 0,
            toolCalls: [
              {
                id: 'tc1',
                sessionId: 'timeline-session',
                toolName: 'Read',
                toolUseId: 'tu1',
                timestamp: 1700000001000,
                durationMs: 30,
                success: true,
                filePath: '/src/index.ts',
              },
              {
                id: 'tc2',
                sessionId: 'timeline-session',
                toolName: 'Edit',
                toolUseId: 'tu2',
                timestamp: 1700000010000,
                durationMs: 50,
                success: true,
                filePath: '/src/index.ts',
              },
              {
                id: 'tc3',
                sessionId: 'timeline-session',
                toolName: 'Bash',
                toolUseId: 'tu3',
                timestamp: 1700000020000,
                durationMs: 2000,
                success: true,
                command: 'npm test',
                isTestCommand: true,
              },
            ],
          },
        ],
      }),
    };

    const summary = buildSessionSummary({
      sessionTracker: mockSessionTracker as unknown as SessionTracker,
      taskDetector: mockTaskDetector as unknown as TaskDetector,
      developer: 'alice',
    });

    expect(summary.timeline).toBeDefined();
    expect(summary.timeline).toHaveLength(3);
    expect(summary.timeline![0]!.toolName).toBe('Read');
    expect(summary.timeline![0]!.filePath).toBe('/src/index.ts');
    expect(summary.timeline![1]!.toolName).toBe('Edit');
    expect(summary.timeline![2]!.toolName).toBe('Bash');
    expect(summary.timeline![2]!.command).toBe('npm test');
    expect(summary.timeline![2]!.isTestCommand).toBe(true);
    expect(summary.timeline!.map((e) => e.toolUseId)).toEqual(['tu1', 'tu2', 'tu3']);
  });

  it('returns undefined timeline when no tool calls are present', () => {
    const mockSessionTracker = {
      getMetrics: () => ({
        sessionId: 'empty-timeline',
        sessionStartTime: Date.now() - 30_000,
        sessionDurationMs: 30_000,
        toolCallCount: 0,
        toolCallCountByTool: {},
        toolDurationMsByTool: {},
        toolSuccessRate: 1,
        toolSuccessRateByTool: {},
        toolErrorCount: 0,
        toolErrorsByType: {},
        uniqueFilesRead: 0,
        uniqueFilesWritten: 0,
        bashCommandsRun: 0,
        bashExitCodes: {},
        searchQueries: 0,
        toolCallTimeline: [],
      }),
    };

    const mockTaskDetector = {
      getCurrentTask: () => null,
      getMetrics: () => ({
        totalTasksCompleted: 0,
        currentTaskActive: false,
        currentTaskToolCalls: 0,
        averageTaskDurationMs: null,
        averageToolCallsPerTask: null,
        completedTasks: [],
      }),
    };

    const summary = buildSessionSummary({
      sessionTracker: mockSessionTracker as unknown as SessionTracker,
      taskDetector: mockTaskDetector as unknown as TaskDetector,
      developer: 'alice',
    });

    expect(summary.timeline).toBeUndefined();
  });

  it('deserialization handles sessions with and without timeline', () => {
    const store = new SessionStore({ storagePath: tmpDir });
    const sessionsDir = join(tmpDir, 'sessions');

    // Session WITH timeline
    const withTimeline = {
      ...makeSummary({ sessionId: 'with-tl' }),
      timeline: [
        { timestamp: 1000, toolName: 'Read', durationMs: 30, success: true, filePath: '/a.ts' },
      ],
    };
    writeFileSync(
      join(sessionsDir, '2026-01-01_with-tl.json'),
      JSON.stringify(withTimeline) + '\n',
    );

    // Session WITHOUT timeline (legacy)
    const withoutTimeline = makeSummary({ sessionId: 'no-tl' });
    writeFileSync(
      join(sessionsDir, '2026-01-01_no-tl.json'),
      JSON.stringify(withoutTimeline) + '\n',
    );

    const loaded1 = store.loadSession('with-tl') as Record<string, unknown> | null;
    expect(loaded1).not.toBeNull();
    expect(Array.isArray(loaded1!['timeline'])).toBe(true);

    const loaded2 = store.loadSession('no-tl') as Record<string, unknown> | null;
    expect(loaded2).not.toBeNull();
    expect(loaded2!['timeline']).toBeUndefined();
  });

  it('carries skillName through for Skill entries and agentType through for Agent entries', () => {
    const mockSessionTracker = {
      getMetrics: () => ({
        sessionId: 'skill-agent-session',
        sessionStartTime: 1700000000000,
        sessionDurationMs: 30_000,
        toolCallCount: 2,
        toolCallCountByTool: { Skill: 1, Agent: 1 },
        toolDurationMsByTool: {},
        toolSuccessRate: 1,
        toolSuccessRateByTool: {},
        toolErrorCount: 0,
        toolErrorsByType: {},
        uniqueFilesRead: 0,
        uniqueFilesWritten: 0,
        bashCommandsRun: 0,
        bashExitCodes: {},
        searchQueries: 0,
        toolCallTimeline: [],
      }),
    };

    const mockTaskDetector = {
      getCurrentTask: () => null,
      getMetrics: () => ({
        totalTasksCompleted: 1,
        currentTaskActive: false,
        currentTaskToolCalls: 0,
        averageTaskDurationMs: 30_000,
        averageToolCallsPerTask: 2,
        completedTasks: [
          {
            taskId: 't1',
            startTime: 1700000000000,
            endTime: 1700000030000,
            durationMs: 30_000,
            toolCallCount: 2,
            toolCallsByType: { Skill: 1, Agent: 1 },
            filesRead: [],
            filesModified: [],
            linesChanged: 0,
            linesAdded: 0,
            linesRemoved: 0,
            bashCommandsRun: 0,
            testsRun: 0,
            testsPassed: 0,
            buildRun: 0,
            buildPassed: 0,
            estimatedCostUsd: 0.02,
            tokensUsed: 1000,
            askedUserQuestions: 0,
            subAgentsSpawned: 1,
            toolCalls: [
              {
                id: 'tc1',
                sessionId: 'skill-agent-session',
                toolName: 'Skill',
                toolUseId: 'tu1',
                timestamp: 1700000001000,
                durationMs: 30,
                success: true,
                skillName: 'unslop',
              },
              {
                id: 'tc2',
                sessionId: 'skill-agent-session',
                toolName: 'Agent',
                toolUseId: 'tu2',
                timestamp: 1700000010000,
                durationMs: 5000,
                success: true,
                agentType: 'general-purpose',
              },
              {
                id: 'tc3',
                sessionId: 'skill-agent-session',
                toolName: 'Bash',
                toolUseId: 'tu3',
                timestamp: 1700000020000,
                durationMs: 900,
                success: true,
                command: 'gh pr create --fill',
                createdPrNumber: '42',
                createdPrRepo: 'acme/app',
                runInBackground: true,
              },
              {
                id: 'tc4',
                sessionId: 'skill-agent-session',
                toolName: 'mcp__github__merge_pull_request',
                toolUseId: 'tu4',
                timestamp: 1700000025000,
                durationMs: 700,
                success: true,
                mcpPrNumber: '42',
                mcpPrRepo: 'acme/app',
              },
            ],
          },
        ],
      }),
    };

    const summary = buildSessionSummary({
      sessionTracker: mockSessionTracker as unknown as SessionTracker,
      taskDetector: mockTaskDetector as unknown as TaskDetector,
      developer: 'alice',
    });

    expect(summary.timeline).toHaveLength(4);
    expect(summary.timeline![2]).toMatchObject({
      createdPrNumber: '42',
      createdPrRepo: 'acme/app',
    });
    expect(summary.timeline![3]).toMatchObject({ mcpPrNumber: '42', mcpPrRepo: 'acme/app' });
    expect(summary.timeline![0]!.mcpPrNumber).toBeUndefined();
    expect(summary.timeline![0]!.mcpPrRepo).toBeUndefined();

    // And through a save and reload.
    const store = new SessionStore({ storagePath: tmpDir });
    store.saveSession(summary);
    const reloaded = store.loadSession(summary.sessionId);
    expect(reloaded!.timeline![3]).toMatchObject({ mcpPrNumber: '42', mcpPrRepo: 'acme/app' });
    expect(reloaded!.timeline![2]).toMatchObject({
      createdPrNumber: '42',
      createdPrRepo: 'acme/app',
    });
    expect(summary.timeline![0]!.createdPrNumber).toBeUndefined();
    expect(summary.timeline![2]!.runInBackground).toBe(true);
    expect(summary.timeline![0]!.runInBackground).toBeUndefined();
    expect(summary.timeline![0]!.toolName).toBe('Skill');
    expect(summary.timeline![0]!.skillName).toBe('unslop');
    expect(summary.timeline![0]!.agentType).toBeUndefined();
    expect(summary.timeline![1]!.toolName).toBe('Agent');
    expect(summary.timeline![1]!.agentType).toBe('general-purpose');
    expect(summary.timeline![1]!.skillName).toBeUndefined();
  });
});

// deserializeSession — explicit field extraction
describe('SessionStore deserialization', () => {
  it('loads a session with prototype-shadowing toolBreakdown keys safely', () => {
    const store = new SessionStore({ storagePath: tmpDir });
    const sessionsDir = join(tmpDir, 'sessions');

    const raw = JSON.stringify({
      sessionId: 'proto-test',
      startTime: 1000,
      endTime: 2000,
      durationMs: 1000,
      toolCallCount: 3,
      developer: 'alice',
      toolBreakdown: { __proto__: 1, constructor: 2, Read: 3 },
      antiPatterns: [],
      filesRead: [],
      filesModified: [],
    });
    writeFileSync(join(sessionsDir, '2026-01-01_proto-test.json'), raw + '\n');

    const session = store.loadSession('proto-test');
    expect(session).not.toBeNull();
    expect(session!.toolBreakdown['Read']).toBe(3);
    // Object.prototype must have no unexpected own enumerable properties from pollution
    expect(Object.keys(Object.prototype)).toEqual([]);
  });

  it('keeps a numeric createdPrNumber on timeline entries and drops anything else', () => {
    const store = new SessionStore({ storagePath: tmpDir });
    const raw = JSON.stringify({
      sessionId: 'pr-num',
      startTime: 1000,
      endTime: 2000,
      durationMs: 1000,
      toolCallCount: 2,
      developer: 'alice',
      timeline: [
        { timestamp: 1100, toolName: 'Bash', createdPrNumber: '42' },
        { timestamp: 1200, toolName: 'Bash', createdPrNumber: 'not-a-number' },
      ],
    });
    writeFileSync(join(tmpDir, 'sessions', '2026-01-01_pr-num.json'), raw + '\n');

    const session = store.loadSession('pr-num');
    expect(session!.timeline![0]!.createdPrNumber).toBe('42');
    expect(session!.timeline![1]!.createdPrNumber).toBeUndefined();
  });

  it('keeps a well-formed createdPrRepo on timeline entries, lowercased, and drops anything else', () => {
    const store = new SessionStore({ storagePath: tmpDir });
    const raw = JSON.stringify({
      sessionId: 'pr-repo',
      startTime: 1000,
      endTime: 2000,
      durationMs: 1000,
      toolCallCount: 4,
      developer: 'alice',
      timeline: [
        { timestamp: 1100, toolName: 'Bash', createdPrNumber: '42', createdPrRepo: 'Acme/App' },
        { timestamp: 1200, toolName: 'Bash', createdPrNumber: '42', createdPrRepo: 'acme/app?x=1' },
        { timestamp: 1300, toolName: 'Bash', createdPrNumber: '42', createdPrRepo: 'a/b/c/d' },
        {
          timestamp: 1350,
          toolName: 'Bash',
          createdPrNumber: '42',
          createdPrRepo: 'GHE.Example.com/Acme/App',
        },
        { timestamp: 1400, toolName: 'Bash', createdPrNumber: '42', createdPrRepo: 7 },
      ],
    });
    writeFileSync(join(tmpDir, 'sessions', '2026-01-01_pr-repo.json'), raw + '\n');

    const session = store.loadSession('pr-repo');
    expect(session!.timeline!.map((e) => e.createdPrRepo)).toEqual([
      'acme/app',
      undefined,
      undefined,
      'ghe.example.com/acme/app',
      undefined,
    ]);
  });

  it('keeps a GitHub MCP PR target on timeline entries and drops a malformed one', () => {
    const store = new SessionStore({ storagePath: tmpDir });
    const raw = JSON.stringify({
      sessionId: 'mcp-pr',
      startTime: 1000,
      endTime: 2000,
      durationMs: 1000,
      toolCallCount: 2,
      developer: 'alice',
      timeline: [
        {
          timestamp: 1100,
          toolName: 'merge_pull_request',
          mcpPrNumber: '12',
          mcpPrRepo: 'acme/app',
        },
        { timestamp: 1200, toolName: 'merge_pull_request', mcpPrNumber: '1x', mcpPrRepo: 'a/b/c' },
      ],
    });
    writeFileSync(join(tmpDir, 'sessions', '2026-01-01_mcp-pr.json'), raw + '\n');

    const session = store.loadSession('mcp-pr');
    expect(session!.timeline![0]).toMatchObject({ mcpPrNumber: '12', mcpPrRepo: 'acme/app' });
    expect(session!.timeline![1]!.mcpPrNumber).toBeUndefined();
    expect(session!.timeline![1]!.mcpPrRepo).toBeUndefined();
  });

  it('keeps runInBackground on timeline entries only when it is true', () => {
    const store = new SessionStore({ storagePath: tmpDir });
    const raw = JSON.stringify({
      sessionId: 'bg-run',
      startTime: 1000,
      endTime: 2000,
      durationMs: 1000,
      toolCallCount: 2,
      developer: 'alice',
      timeline: [
        { timestamp: 1100, toolName: 'Bash', runInBackground: true },
        { timestamp: 1200, toolName: 'Bash', runInBackground: 'yes' },
      ],
    });
    writeFileSync(join(tmpDir, 'sessions', '2026-01-01_bg-run.json'), raw + '\n');

    const session = store.loadSession('bg-run');
    expect(session!.timeline![0]!.runInBackground).toBe(true);
    expect(session!.timeline![1]!.runInBackground).toBeUndefined();
  });

  it('returns null for a session file with non-object JSON', () => {
    const store = new SessionStore({ storagePath: tmpDir });
    const sessionsDir = join(tmpDir, 'sessions');
    writeFileSync(join(sessionsDir, '2026-01-01_bad-sess.json'), '"just a string"\n');

    const session = store.loadSession('bad-sess');
    expect(session).toBeNull();
  });

  it('applies defaults for missing optional fields', () => {
    const store = new SessionStore({ storagePath: tmpDir });
    const sessionsDir = join(tmpDir, 'sessions');

    const raw = JSON.stringify({
      sessionId: 'minimal',
      startTime: 1000,
      endTime: 2000,
      durationMs: 1000,
      toolCallCount: 0,
      developer: 'bob',
    });
    writeFileSync(join(sessionsDir, '2026-01-01_minimal.json'), raw + '\n');

    const session = store.loadSession('minimal');
    expect(session).not.toBeNull();
    expect(session!.toolCallCount).toBe(0);
    expect(session!.estimatedCostUsd).toBeNull();
    expect(session!.efficiencyScore).toBeNull();
    expect(session!.antiPatterns).toEqual([]);
    expect(session!.filesRead).toEqual([]);
    expect(session!.outcome).toBe('unknown');
  });
});

describe('modelBreakdown field', () => {
  it('buildSessionSummary populates modelBreakdown from modelUsageTracker.getRawBreakdown()', () => {
    const mockSessionTracker = {
      getMetrics: () => ({
        sessionId: 'test-session',
        sessionStartTime: 1700000000000,
        sessionDurationMs: 1000,
        toolCallCount: 0,
        toolCallCountByTool: {},
        toolDurationMsByTool: {},
        toolSuccessRate: null,
        toolSuccessRateByTool: {},
        toolErrorCount: 0,
        toolErrorsByType: {},
        uniqueFilesRead: 0,
        uniqueFilesWritten: 0,
        bashCommandsRun: 0,
        bashExitCodes: {},
        searchQueries: 0,
        toolCallTimeline: [],
      }),
    };
    const modelUsageTracker = {
      getRawBreakdown: () => ({
        'claude-sonnet-5': {
          requestCount: 3,
          totalInputTokens: 900,
          totalOutputTokens: 400,
          totalCostUsd: 0.12,
          totalCacheReadTokens: 0,
          totalCacheCreationTokens: 0,
          totalThinkingTokens: 0,
        },
      }),
    };

    const summary = buildSessionSummary({
      sessionTracker: mockSessionTracker as unknown as SessionTracker,
      modelUsageTracker: modelUsageTracker as unknown as ModelUsageTracker,
      developer: 'alice',
    });

    expect(summary.modelBreakdown).toEqual({
      'claude-sonnet-5': {
        requestCount: 3,
        totalInputTokens: 900,
        totalOutputTokens: 400,
        totalCostUsd: 0.12,
        totalCacheReadTokens: 0,
        totalCacheCreationTokens: 0,
        totalThinkingTokens: 0,
      },
    });
  });

  it('defaults modelBreakdown to {} when no modelUsageTracker is provided', () => {
    const mockSessionTracker = {
      getMetrics: () => ({
        sessionId: 'test-session',
        sessionStartTime: 1700000000000,
        sessionDurationMs: 1000,
        toolCallCount: 0,
        toolCallCountByTool: {},
        toolDurationMsByTool: {},
        toolSuccessRate: null,
        toolSuccessRateByTool: {},
        toolErrorCount: 0,
        toolErrorsByType: {},
        uniqueFilesRead: 0,
        uniqueFilesWritten: 0,
        bashCommandsRun: 0,
        bashExitCodes: {},
        searchQueries: 0,
        toolCallTimeline: [],
      }),
    };
    const summary = buildSessionSummary({
      sessionTracker: mockSessionTracker as unknown as SessionTracker,
      developer: 'alice',
    });
    expect(summary.modelBreakdown).toEqual({});
  });

  it('round-trips modelBreakdown through JSON serialization', () => {
    const original = makeSummary({
      modelBreakdown: {
        'claude-sonnet-5': {
          requestCount: 3,
          totalInputTokens: 900,
          totalOutputTokens: 400,
          totalCostUsd: 0.12,
          totalCacheReadTokens: 0,
          totalCacheCreationTokens: 0,
          totalThinkingTokens: 0,
        },
      },
    });
    const roundTripped = deserializeFullSessionSummary(
      JSON.parse(JSON.stringify(original)) as Parameters<typeof deserializeFullSessionSummary>[0],
    );
    expect(roundTripped.modelBreakdown).toEqual(original.modelBreakdown);
  });

  it('defaults modelBreakdown to {} for legacy session files missing the field', () => {
    const legacy = makeSummary();
    const { modelBreakdown: _modelBreakdown, ...withoutField } = legacy;
    const roundTripped = deserializeFullSessionSummary(
      JSON.parse(JSON.stringify(withoutField)) as Parameters<
        typeof deserializeFullSessionSummary
      >[0],
    );
    expect(roundTripped.modelBreakdown).toEqual({});
  });

  it('drops malformed entries (missing numeric fields) rather than throwing', () => {
    const raw = JSON.stringify({
      ...makeSummary(),
      modelBreakdown: {
        'good-model': {
          requestCount: 1,
          totalInputTokens: 10,
          totalOutputTokens: 10,
          totalCostUsd: 0.1,
          totalCacheReadTokens: 0,
          totalCacheCreationTokens: 0,
          totalThinkingTokens: 0,
        },
        'bad-model': { requestCount: 1 },
      },
    });
    const roundTripped = deserializeFullSessionSummary(
      JSON.parse(raw) as Parameters<typeof deserializeFullSessionSummary>[0],
    );
    expect(roundTripped.modelBreakdown).toEqual({
      'good-model': {
        requestCount: 1,
        totalInputTokens: 10,
        totalOutputTokens: 10,
        totalCostUsd: 0.1,
        totalCacheReadTokens: 0,
        totalCacheCreationTokens: 0,
        totalThinkingTokens: 0,
      },
    });
  });
});

describe('qualityProxy field', () => {
  it('buildSessionSummary populates qualityProxy from qualityProxyTracker.getRawCounts()', () => {
    const mockSessionTracker = {
      getMetrics: () => ({
        sessionId: 'test-session',
        sessionStartTime: 1700000000000,
        sessionDurationMs: 1000,
        toolCallCount: 0,
        toolCallCountByTool: {},
        toolDurationMsByTool: {},
        toolSuccessRate: null,
        toolSuccessRateByTool: {},
        toolErrorCount: 0,
        toolErrorsByType: {},
        uniqueFilesRead: 0,
        uniqueFilesWritten: 0,
        bashCommandsRun: 0,
        bashExitCodes: {},
        searchQueries: 0,
        toolCallTimeline: [],
      }),
    };
    const qualityProxyTracker = {
      getRawCounts: () => ({
        totalSignals: 4,
        diffApplyCleanCount: 2,
        diffFailCount: 1,
        testPassCount: 1,
        testFailCount: 0,
        backtrackCount: 0,
        selfCorrectionCount: 0,
      }),
    };

    const summary = buildSessionSummary({
      sessionTracker: mockSessionTracker as unknown as SessionTracker,
      qualityProxyTracker: qualityProxyTracker as unknown as QualityProxyTracker,
      developer: 'alice',
    });

    expect(summary.qualityProxy).toEqual({
      totalSignals: 4,
      diffApplyCleanCount: 2,
      diffFailCount: 1,
      testPassCount: 1,
      testFailCount: 0,
      backtrackCount: 0,
      selfCorrectionCount: 0,
    });
  });

  it('defaults qualityProxy to all-zero counts when no qualityProxyTracker is provided', () => {
    const mockSessionTracker = {
      getMetrics: () => ({
        sessionId: 'test-session',
        sessionStartTime: 1700000000000,
        sessionDurationMs: 1000,
        toolCallCount: 0,
        toolCallCountByTool: {},
        toolDurationMsByTool: {},
        toolSuccessRate: null,
        toolSuccessRateByTool: {},
        toolErrorCount: 0,
        toolErrorsByType: {},
        uniqueFilesRead: 0,
        uniqueFilesWritten: 0,
        bashCommandsRun: 0,
        bashExitCodes: {},
        searchQueries: 0,
        toolCallTimeline: [],
      }),
    };
    const summary = buildSessionSummary({
      sessionTracker: mockSessionTracker as unknown as SessionTracker,
      developer: 'alice',
    });
    expect(summary.qualityProxy).toEqual(ZERO_QUALITY_PROXY_COUNTS);
  });

  it('round-trips qualityProxy through JSON serialization', () => {
    const original = makeSummary({
      qualityProxy: {
        totalSignals: 4,
        diffApplyCleanCount: 2,
        diffFailCount: 1,
        testPassCount: 1,
        testFailCount: 0,
        backtrackCount: 0,
        selfCorrectionCount: 0,
      },
    });
    const roundTripped = deserializeFullSessionSummary(
      JSON.parse(JSON.stringify(original)) as Parameters<typeof deserializeFullSessionSummary>[0],
    );
    expect(roundTripped.qualityProxy).toEqual(original.qualityProxy);
  });

  it('defaults qualityProxy to all-zero counts for legacy session files missing the field', () => {
    const legacy = makeSummary();
    const { qualityProxy: _qualityProxy, ...withoutField } = legacy;
    const roundTripped = deserializeFullSessionSummary(
      JSON.parse(JSON.stringify(withoutField)) as Parameters<
        typeof deserializeFullSessionSummary
      >[0],
    );
    expect(roundTripped.qualityProxy).toEqual(ZERO_QUALITY_PROXY_COUNTS);
  });

  it('defaults qualityProxy to all-zero counts when a field is malformed (missing a numeric key)', () => {
    const raw = JSON.stringify({
      ...makeSummary(),
      qualityProxy: { totalSignals: 4 }, // missing the other required numeric fields
    });
    const roundTripped = deserializeFullSessionSummary(
      JSON.parse(raw) as Parameters<typeof deserializeFullSessionSummary>[0],
    );
    expect(roundTripped.qualityProxy).toEqual(ZERO_QUALITY_PROXY_COUNTS);
  });
});

describe('saveSession cross-process merge', () => {
  it('does not let a thinner writer erase a richer view of the same session', () => {
    const store = new SessionStore({ storagePath: tmpDir });
    const rich = makeSummary({
      sessionId: 'd0f6fceb-ecc5-4610-9c62-3b2c10415137',
      toolCallCount: 7,
      toolBreakdown: { Bash: 7 },
      model: 'claude-sonnet-4-6',
      tokensInput: 292,
      tokensOutput: 533,
      estimatedCostUsd: 0.008871,
      modelBreakdown: {
        'claude-sonnet-4-6': {
          requestCount: 1,
          totalInputTokens: 292,
          totalOutputTokens: 533,
          totalCostUsd: 0.008871,
          totalCacheReadTokens: 0,
          totalCacheCreationTokens: 0,
          totalThinkingTokens: 0,
        },
      },
    });
    store.saveSession(rich);

    // The MCP engine spawned by the same CLI session writes its own partial
    // view under the identical session id.
    const thin = makeSummary({
      sessionId: 'd0f6fceb-ecc5-4610-9c62-3b2c10415137',
      toolCallCount: 1,
      toolBreakdown: { Bash: 1 },
      model: null,
      tokensInput: 0,
      tokensOutput: 0,
      estimatedCostUsd: null,
      modelBreakdown: {},
    });
    store.saveSession(thin);

    const loaded = store.loadSession('d0f6fceb-ecc5-4610-9c62-3b2c10415137');
    expect(loaded?.toolCallCount).toBe(7);
    expect(loaded?.model).toBe('claude-sonnet-4-6');
    expect(loaded?.tokensInput).toBe(292);
    expect(loaded?.modelBreakdown).toEqual({
      'claude-sonnet-4-6': {
        requestCount: 1,
        totalInputTokens: 292,
        totalOutputTokens: 533,
        totalCostUsd: 0.008871,
        totalCacheReadTokens: 0,
        totalCacheCreationTokens: 0,
        totalThinkingTokens: 0,
      },
    });
  });

  it('still lets a later write add new activity', () => {
    const store = new SessionStore({ storagePath: tmpDir });
    const id = 'aaaa1111-2222-4333-8444-555566667777';
    store.saveSession(makeSummary({ sessionId: id, toolCallCount: 2, toolBreakdown: { Bash: 2 } }));
    store.saveSession(makeSummary({ sessionId: id, toolCallCount: 9, toolBreakdown: { Bash: 9 } }));
    const loaded = store.loadSession(id);
    expect(loaded?.toolCallCount).toBe(9);
    expect(loaded?.toolBreakdown).toEqual({ Bash: 9 });
  });

  it("lets a resumed session's newer checkpoint replace a stale completed outcome", () => {
    const store = new SessionStore({ storagePath: tmpDir });
    const id = 'cccc1111-2222-4333-8444-555566667777';
    store.saveSession(
      makeSummary({
        sessionId: id,
        outcome: 'completed',
        endTime: 1000,
        toolCallCount: 5,
        toolBreakdown: { Bash: 5 },
      }),
    );
    store.saveSession(
      makeSummary({
        sessionId: id,
        outcome: 'in progress',
        endTime: 2000,
        toolCallCount: 9,
        toolBreakdown: { Bash: 9 },
      }),
    );
    expect(store.loadSession(id)?.outcome).toBe('in progress');
  });

  it("lets a chat-only resume's newer checkpoint replace a stale completed outcome", () => {
    const store = new SessionStore({ storagePath: tmpDir });
    const id = 'eeee1111-2222-4333-8444-555566667777';
    store.saveSession(
      makeSummary({
        sessionId: id,
        outcome: 'completed',
        endTime: 1000,
        toolCallCount: 5,
        toolBreakdown: { Bash: 5 },
      }),
    );
    store.saveSession(
      makeSummary({
        sessionId: id,
        outcome: 'in progress',
        endTime: 2000,
        toolCallCount: 5,
        toolBreakdown: { Bash: 5 },
      }),
    );
    expect(store.loadSession(id)?.outcome).toBe('in progress');
  });

  it.each([
    ['equal endTime', 2000, 9, 'in progress'],
    ['older endTime', 1500, 9, 'in progress'],
    ['an unknown outcome', 3000, 9, 'unknown'],
  ])(
    'keeps a completed outcome against a non-completed write with %s',
    (_label, endTime, calls, outcome) => {
      const store = new SessionStore({ storagePath: tmpDir });
      const id = 'dddd1111-2222-4333-8444-555566667777';
      store.saveSession(
        makeSummary({
          sessionId: id,
          outcome: 'completed',
          endTime: 2000,
          toolCallCount: 5,
          toolBreakdown: { Bash: 5 },
        }),
      );
      store.saveSession(
        makeSummary({
          sessionId: id,
          outcome,
          endTime,
          toolCallCount: calls,
          toolBreakdown: { Bash: calls },
        }),
      );
      expect(store.loadSession(id)?.outcome).toBe('completed');
    },
  );

  it('unions per-model breakdowns contributed by different processes', () => {
    const store = new SessionStore({ storagePath: tmpDir });
    const id = 'bbbb1111-2222-4333-8444-555566667777';
    store.saveSession(
      makeSummary({
        sessionId: id,
        toolCallCount: 1,
        modelBreakdown: {
          'model-a': {
            requestCount: 1,
            totalInputTokens: 10,
            totalOutputTokens: 5,
            totalCostUsd: 0.1,
            totalCacheReadTokens: 0,
            totalCacheCreationTokens: 0,
            totalThinkingTokens: 0,
          },
        },
      }),
    );
    store.saveSession(
      makeSummary({
        sessionId: id,
        toolCallCount: 1,
        modelBreakdown: {
          'model-b': {
            requestCount: 2,
            totalInputTokens: 20,
            totalOutputTokens: 6,
            totalCostUsd: 0.2,
            totalCacheReadTokens: 0,
            totalCacheCreationTokens: 0,
            totalThinkingTokens: 0,
          },
        },
      }),
    );
    expect(Object.keys(store.loadSession(id)?.modelBreakdown ?? {}).sort()).toEqual([
      'model-a',
      'model-b',
    ]);
  });

  it('merges into one file instead of duplicating when a later write computes an earlier date than an existing file', () => {
    // A `--local`/synthetic-owner process rolling up a session it only
    // started observing after a date boundary computes its own startTime
    // from the first event *it* saw — which can be a different calendar
    // day than a prior save for the same real session id.
    const store = new SessionStore({ storagePath: tmpDir });
    const id = 'cccc1111-2222-4333-8444-555566667777';

    store.saveSession(
      makeSummary({
        sessionId: id,
        startTime: new Date('2026-03-01T10:00:00Z').getTime(),
        toolCallCount: 5,
        toolBreakdown: { Bash: 5 },
      }),
    );
    store.saveSession(
      makeSummary({
        sessionId: id,
        startTime: new Date('2026-03-02T09:00:00Z').getTime(),
        toolCallCount: 3,
        toolBreakdown: { Bash: 3 },
      }),
    );

    const files = readdirSync(join(tmpDir, 'sessions')).filter((f) => f.includes(id));
    expect(files).toEqual(['2026-03-01_cccc1111-2222-4333-8444-555566667777.json']);

    const loaded = store.loadSession(id);
    expect(loaded?.toolCallCount).toBe(5);
    expect(loaded?.toolBreakdown).toEqual({ Bash: 5 });
  });

  it('does not erase a real efficiencyScore/sampleCount/components/costByWorkflowRunId when a later write never seeded them', () => {
    // Simulates a process that resolved its session id via the cwd-only
    // fallback (rehydrateTrackersIfResumed() is skipped for that path in
    // src/index.ts) writing an unseeded shutdown save over a checkpoint that
    // already had a real efficiency score recorded.
    const store = new SessionStore({ storagePath: tmpDir });
    const id = 'dddd1111-2222-4333-8444-555566667777';

    store.saveSession(
      makeSummary({
        sessionId: id,
        efficiencyScore: 0.82,
        efficiencyScoreSampleCount: 5,
        efficiencyScoreComponents: {
          speed: 0.8,
          correctness: 0.9,
          autonomy: 0.7,
          firstAttemptQuality: 0.85,
        },
        costByWorkflowRunId: { 'run-1': { '2026-03-01': 1.5 } },
      }),
    );
    store.saveSession(
      makeSummary({
        sessionId: id,
        toolCallCount: 20,
        efficiencyScore: null,
        efficiencyScoreSampleCount: 0,
        efficiencyScoreComponents: null,
        costByWorkflowRunId: {},
      }),
    );

    const loaded = store.loadSession(id);
    expect(loaded?.toolCallCount).toBe(20);
    expect(loaded?.efficiencyScore).toBe(0.82);
    expect(loaded?.efficiencyScoreSampleCount).toBe(5);
    expect(loaded?.efficiencyScoreComponents).toEqual({
      speed: 0.8,
      correctness: 0.9,
      autonomy: 0.7,
      firstAttemptQuality: 0.85,
    });
    expect(loaded?.costByWorkflowRunId).toEqual({ 'run-1': { '2026-03-01': 1.5 } });
  });

  it('merges the efficiencyScore/sampleCount/components triple atomically when BOTH sides have a real score', () => {
    // sampleCount is a weight multiplier for EfficiencyScorer.seedFromPersisted()
    // (score * sampleCount), not just a display field — taking the score from
    // one side and the (larger) sampleCount from the other would attach a
    // thin sample's score to a much larger weight, corrupting every future
    // re-seed. The larger-sampleCount side's full triple must win together.
    const store = new SessionStore({ storagePath: tmpDir });
    const id = 'eeee1111-2222-4333-8444-555566667777';

    store.saveSession(
      makeSummary({
        sessionId: id,
        efficiencyScore: 0.8,
        efficiencyScoreSampleCount: 50,
        efficiencyScoreComponents: {
          speed: 0.8,
          correctness: 0.8,
          autonomy: 0.8,
          firstAttemptQuality: 0.8,
        },
      }),
    );
    store.saveSession(
      makeSummary({
        sessionId: id,
        toolCallCount: 20,
        efficiencyScore: 0.4,
        efficiencyScoreSampleCount: 3,
        efficiencyScoreComponents: {
          speed: 0.4,
          correctness: 0.4,
          autonomy: 0.4,
          firstAttemptQuality: 0.4,
        },
      }),
    );

    const loaded = store.loadSession(id);
    // The 50-sample side wins outright — score AND sampleCount AND
    // components together — not a mix of the two sides' fields.
    expect(loaded?.efficiencyScore).toBe(0.8);
    expect(loaded?.efficiencyScoreSampleCount).toBe(50);
    expect(loaded?.efficiencyScoreComponents).toEqual({
      speed: 0.8,
      correctness: 0.8,
      autonomy: 0.8,
      firstAttemptQuality: 0.8,
    });
  });
});

describe('attribution field', () => {
  function makeTurnCostAttributor(metrics: {
    costByToolType?: Record<
      string,
      {
        totalCost: number;
        callCount: number;
        avgCost: number;
        inputTokens?: number;
        outputTokens?: number;
        cacheReadTokens?: number;
        cacheCreationTokens?: number;
        tokens?: number;
      }
    >;
    costBySkill?: Record<
      string,
      {
        callCount: number;
        attributedCallCount: number;
        totalCost: number;
        avgCost: number;
        inputTokens: number;
        outputTokens: number;
        cacheReadTokens: number;
        cacheCreationTokens: number;
        totalDurationMs: number;
        tokens: number;
      }
    >;
  }) {
    return {
      getMetrics: () => ({
        turns: [],
        costByToolType: metrics.costByToolType ?? {},
        costBySkill: metrics.costBySkill ?? {},
        totalAttributedCost: 0,
        attributionRate: 0,
      }),
    } as unknown as import('../metrics/turn-cost-attributor.js').TurnCostAttributor;
  }

  it('composes buckets.tool and buckets.skill from the turn cost attributor', () => {
    const turnCostAttributor = makeTurnCostAttributor({
      costByToolType: {
        Read: {
          totalCost: 0.02,
          callCount: 4,
          avgCost: 0.005,
          inputTokens: 0,
          outputTokens: 0,
          cacheReadTokens: 0,
          cacheCreationTokens: 0,
          tokens: 0,
        },
      },
      costBySkill: {
        unslop: {
          callCount: 2,
          attributedCallCount: 2,
          totalCost: 0.03,
          avgCost: 0.015,
          inputTokens: 100,
          outputTokens: 50,
          cacheReadTokens: 10,
          cacheCreationTokens: 5,
          totalDurationMs: 4000,
          tokens: 165,
        },
      },
    });

    const summary = buildSessionSummary({
      sessionTracker: makeSessionTracker(),
      turnCostAttributor,
      developer: 'alice',
    });

    // Tool bucket carries no token signal from this fixture, so tokens stay
    // 0 and breakdown is omitted; skill tokens are now the four-category
    // sum (100 + 50 + 10 + 5 = 165, up from the pre-cache-creation 160).
    expect(summary.attribution).toEqual({
      buckets: {
        tool: { Read: { costUsd: 0.02, tokens: 0, count: 4, durationMs: 0 } },
        skill: {
          unslop: {
            costUsd: 0.03,
            tokens: 165,
            count: 2,
            durationMs: 4000,
            breakdown: {
              inputTokens: 100,
              outputTokens: 50,
              cacheReadTokens: 10,
              cacheCreationTokens: 5,
            },
          },
        },
      },
      highContextCostUsd: 0,
      apiDurationMs: null,
    });
  });

  it('reads subagentByAgentType/highContextCostUsd/apiDurationMs from CostMetrics when present, carrying the subagent breakdown', () => {
    const costTracker = {
      getMetrics: () => ({
        subagentByAgentType: {
          'general-purpose': {
            costUsd: 0.5,
            tokens: 2000,
            count: 3,
            durationMs: 0,
            breakdown: {
              inputTokens: 1500,
              outputTokens: 400,
              cacheReadTokens: 80,
              cacheCreationTokens: 20,
            },
          },
        },
        highContextCostUsd: 0.75,
        apiDurationMs: 12_000,
        firstActivityByDayMs: {},
        unpricedByModel: {},
        estimatedByModel: {},
        unpricedByDay: {},
        estimatedByDay: {},
      }),
      getUsageLedger: () => undefined,
    } as unknown as CostTracker;

    const summary = buildSessionSummary({
      sessionTracker: makeSessionTracker(),
      costTracker,
      developer: 'alice',
    });

    expect(summary.attribution).toEqual({
      buckets: {
        subagent: {
          'general-purpose': {
            costUsd: 0.5,
            tokens: 2000,
            count: 3,
            durationMs: 0,
            breakdown: {
              inputTokens: 1500,
              outputTokens: 400,
              cacheReadTokens: 80,
              cacheCreationTokens: 20,
            },
          },
        },
      },
      highContextCostUsd: 0.75,
      apiDurationMs: 12_000,
    });
  });

  it('drops facets with no entries instead of persisting an empty object', () => {
    const turnCostAttributor = makeTurnCostAttributor({
      costByToolType: { Read: { totalCost: 0.01, callCount: 1, avgCost: 0.01 } },
    });

    const summary = buildSessionSummary({
      sessionTracker: makeSessionTracker(),
      turnCostAttributor,
      developer: 'alice',
    });

    expect(summary.attribution?.buckets.skill).toBeUndefined();
    expect(summary.attribution?.buckets.subagent).toBeUndefined();
    expect(summary.attribution?.buckets.tool).toBeDefined();
  });

  it('leaves attribution undefined when neither costTracker nor turnCostAttributor is supplied', () => {
    const summary = buildSessionSummary({
      sessionTracker: makeSessionTracker(),
      developer: 'alice',
    });

    expect(summary.attribution).toBeUndefined();
  });

  it('round-trips attribution through JSON serialization', () => {
    const original = makeSummary({
      attribution: {
        buckets: {
          tool: { Read: { costUsd: 0.02, tokens: 0, count: 4, durationMs: 0 } },
          skill: { unslop: { costUsd: 0.03, tokens: 160, count: 2, durationMs: 4000 } },
        },
        highContextCostUsd: 0.75,
        apiDurationMs: 12_000,
      },
    });
    const roundTripped = deserializeFullSessionSummary(
      JSON.parse(JSON.stringify(original)) as Parameters<typeof deserializeFullSessionSummary>[0],
    );
    expect(roundTripped.attribution).toEqual(original.attribution);
  });

  it('parses to undefined for a legacy summary without the field', () => {
    const legacy = makeSummary();
    const roundTripped = deserializeFullSessionSummary(
      JSON.parse(JSON.stringify(legacy)) as Parameters<typeof deserializeFullSessionSummary>[0],
    );
    expect(roundTripped.attribution).toBeUndefined();
  });

  it('parses a legacy bucket with no breakdown field (pre-#692 file) without dropping the bucket', () => {
    const raw = JSON.stringify({
      ...makeSummary(),
      attribution: {
        buckets: {
          skill: { unslop: { costUsd: 0.03, tokens: 165, count: 2, durationMs: 4000 } },
        },
        highContextCostUsd: 0,
        apiDurationMs: null,
      },
    });
    const roundTripped = deserializeFullSessionSummary(
      JSON.parse(raw) as Parameters<typeof deserializeFullSessionSummary>[0],
    );
    expect(roundTripped.attribution?.buckets.skill).toEqual({
      unslop: { costUsd: 0.03, tokens: 165, count: 2, durationMs: 4000 },
    });
  });

  it('round-trips breakdownUsd and drops a malformed one while keeping the bucket', () => {
    const attributionWith = (breakdownUsd: unknown): unknown => ({
      buckets: {
        skill: {
          unslop: { costUsd: 0.03, tokens: 165, count: 2, durationMs: 4000, breakdownUsd },
        },
      },
      highContextCostUsd: 0,
      apiDurationMs: null,
    });
    const parse = (breakdownUsd: unknown) =>
      deserializeFullSessionSummary(
        JSON.parse(
          JSON.stringify({ ...makeSummary(), attribution: attributionWith(breakdownUsd) }),
        ) as Parameters<typeof deserializeFullSessionSummary>[0],
      ).attribution?.buckets.skill?.unslop;

    expect(
      parse({ inputUsd: 0.01, outputUsd: 0.02, cacheReadUsd: 0.003, cacheCreationUsd: 0 })
        ?.breakdownUsd,
    ).toEqual({ inputUsd: 0.01, outputUsd: 0.02, cacheReadUsd: 0.003, cacheCreationUsd: 0 });

    const malformed = parse({ inputUsd: 0.01, outputUsd: 'nope' });
    expect(malformed?.costUsd).toBe(0.03);
    expect(malformed?.breakdownUsd).toBeUndefined();
  });

  it("merge keeps the one side's breakdownUsd when the other side has none", () => {
    const store = new SessionStore({ storagePath: tmpDir });
    const id = `merge-breakdown-usd-${Date.now()}`;
    const bucket = (extra: object) => ({
      costUsd: 0.05,
      tokens: 40,
      count: 6,
      durationMs: 300,
      ...extra,
    });
    const save = (extra: object) =>
      store.saveSession(
        makeSummary({
          sessionId: id,
          attribution: {
            buckets: { skill: { unslop: bucket(extra) } },
            highContextCostUsd: 0,
            apiDurationMs: null,
          },
        }),
      );

    save({
      breakdownUsd: { inputUsd: 0.01, outputUsd: 0.02, cacheReadUsd: 0, cacheCreationUsd: 0 },
    });
    save({});

    expect(store.loadSession(id)?.attribution?.buckets.skill?.unslop.breakdownUsd).toEqual({
      inputUsd: 0.01,
      outputUsd: 0.02,
      cacheReadUsd: 0,
      cacheCreationUsd: 0,
    });
  });

  it('merge drops breakdownUsd when the side with the larger costUsd has none', () => {
    const store = new SessionStore({ storagePath: tmpDir });
    const id = `merge-breakdown-usd-older-${Date.now()}`;
    const save = (bucket: object) =>
      store.saveSession(
        makeSummary({
          sessionId: id,
          attribution: {
            buckets: { skill: { unslop: bucket as never } },
            highContextCostUsd: 0,
            apiDurationMs: null,
          },
        }),
      );

    save({ costUsd: 5, tokens: 500, count: 5, durationMs: 1 });
    save({
      costUsd: 2,
      tokens: 200,
      count: 2,
      durationMs: 1,
      breakdownUsd: { inputUsd: 1, outputUsd: 1, cacheReadUsd: 0, cacheCreationUsd: 0 },
    });

    const merged = store.loadSession(id)?.attribution?.buckets.skill?.unslop;
    expect(merged?.costUsd).toBe(5);
    expect(merged?.breakdownUsd).toBeUndefined();
  });

  it('drops a malformed breakdown but keeps the bucket', () => {
    const raw = JSON.stringify({
      ...makeSummary(),
      attribution: {
        buckets: {
          skill: {
            unslop: {
              costUsd: 0.03,
              tokens: 165,
              count: 2,
              durationMs: 4000,
              breakdown: { inputTokens: 100, outputTokens: 50, cacheReadTokens: 'nope' },
            },
          },
        },
        highContextCostUsd: 0,
        apiDurationMs: null,
      },
    });
    const roundTripped = deserializeFullSessionSummary(
      JSON.parse(raw) as Parameters<typeof deserializeFullSessionSummary>[0],
    );
    expect(roundTripped.attribution?.buckets.skill).toEqual({
      unslop: { costUsd: 0.03, tokens: 165, count: 2, durationMs: 4000 },
    });
  });

  it('drops a malformed bucket (missing numeric field) rather than throwing', () => {
    const raw = JSON.stringify({
      ...makeSummary(),
      attribution: {
        buckets: {
          tool: {
            Read: { costUsd: 0.02, tokens: 0, count: 4, durationMs: 0 },
            Bash: { costUsd: 0.01 }, // missing tokens/count/durationMs
          },
        },
        highContextCostUsd: 0.1,
        apiDurationMs: null,
      },
    });
    const roundTripped = deserializeFullSessionSummary(
      JSON.parse(raw) as Parameters<typeof deserializeFullSessionSummary>[0],
    );
    expect(roundTripped.attribution?.buckets.tool).toEqual({
      Read: { costUsd: 0.02, tokens: 0, count: 4, durationMs: 0 },
    });
  });

  it('merge takes a field-wise max across matching bucket keys', () => {
    const store = new SessionStore({ storagePath: tmpDir });
    const id = `merge-attr-${Date.now()}`;

    store.saveSession(
      makeSummary({
        sessionId: id,
        attribution: {
          buckets: {
            tool: { Read: { costUsd: 0.02, tokens: 100, count: 4, durationMs: 500 } },
          },
          highContextCostUsd: 0.1,
          apiDurationMs: 1000,
        },
      }),
    );
    store.saveSession(
      makeSummary({
        sessionId: id,
        toolCallCount: 20,
        attribution: {
          buckets: {
            tool: { Read: { costUsd: 0.05, tokens: 40, count: 6, durationMs: 300 } },
            skill: { unslop: { costUsd: 0.01, tokens: 20, count: 1, durationMs: 200 } },
          },
          highContextCostUsd: 0.05,
          apiDurationMs: 3000,
        },
      }),
    );

    const loaded = store.loadSession(id);
    expect(loaded?.attribution).toEqual({
      buckets: {
        tool: { Read: { costUsd: 0.05, tokens: 100, count: 6, durationMs: 500 } },
        skill: { unslop: { costUsd: 0.01, tokens: 20, count: 1, durationMs: 200 } },
      },
      highContextCostUsd: 0.1,
      apiDurationMs: 3000,
    });
  });

  it('merge takes a field-wise max on breakdown when both sides have one', () => {
    const store = new SessionStore({ storagePath: tmpDir });
    const id = `merge-breakdown-both-${Date.now()}`;

    store.saveSession(
      makeSummary({
        sessionId: id,
        attribution: {
          buckets: {
            skill: {
              unslop: {
                costUsd: 0.02,
                tokens: 100,
                count: 4,
                durationMs: 500,
                breakdown: {
                  inputTokens: 80,
                  outputTokens: 10,
                  cacheReadTokens: 5,
                  cacheCreationTokens: 40,
                },
              },
            },
          },
          highContextCostUsd: 0,
          apiDurationMs: null,
        },
      }),
    );
    store.saveSession(
      makeSummary({
        sessionId: id,
        attribution: {
          buckets: {
            skill: {
              unslop: {
                costUsd: 0.05,
                tokens: 40,
                count: 6,
                durationMs: 300,
                breakdown: {
                  inputTokens: 30,
                  outputTokens: 60,
                  cacheReadTokens: 2,
                  cacheCreationTokens: 10,
                },
              },
            },
          },
          highContextCostUsd: 0,
          apiDurationMs: null,
        },
      }),
    );

    const loaded = store.loadSession(id);
    expect(loaded?.attribution?.buckets.skill?.unslop.breakdown).toEqual({
      inputTokens: 80,
      outputTokens: 60,
      cacheReadTokens: 5,
      cacheCreationTokens: 40,
    });
  });

  it("merge keeps the one side's breakdown when the other side has none", () => {
    const store = new SessionStore({ storagePath: tmpDir });
    const id = `merge-breakdown-one-side-${Date.now()}`;

    store.saveSession(
      makeSummary({
        sessionId: id,
        attribution: {
          buckets: {
            skill: { unslop: { costUsd: 0.02, tokens: 100, count: 4, durationMs: 500 } },
          },
          highContextCostUsd: 0,
          apiDurationMs: null,
        },
      }),
    );
    store.saveSession(
      makeSummary({
        sessionId: id,
        attribution: {
          buckets: {
            skill: {
              unslop: {
                costUsd: 0.05,
                tokens: 165,
                count: 6,
                durationMs: 300,
                breakdown: {
                  inputTokens: 100,
                  outputTokens: 50,
                  cacheReadTokens: 10,
                  cacheCreationTokens: 5,
                },
              },
            },
          },
          highContextCostUsd: 0,
          apiDurationMs: null,
        },
      }),
    );

    const loaded = store.loadSession(id);
    expect(loaded?.attribution?.buckets.skill?.unslop.breakdown).toEqual({
      inputTokens: 100,
      outputTokens: 50,
      cacheReadTokens: 10,
      cacheCreationTokens: 5,
    });
  });
});

describe('deserializeFullSessionSummary repoName', () => {
  it.each([
    ['tok3n@github.com/widgets', 'github.com/widgets'],
    ['user:pass@host.example/org/repo', 'host.example/org/repo'],
    ['org/repo', 'org/repo'],
    ['github.com/widgets', 'github.com/widgets'],
    ['tok3n@', null],
  ])('loads %s as %s', (stored, expected) => {
    expect(deserializeFullSessionSummary({ repoName: stored }).repoName).toBe(expected);
  });
});

describe('SessionStore split and corrupt session files', () => {
  const id = 'split-session-1';
  const day0 = new Date('2026-02-28T10:00:00Z').getTime();
  const day1 = new Date('2026-03-01T10:00:00Z').getTime();
  const day2 = new Date('2026-03-02T10:00:00Z').getTime();
  const tail = '"tail": 1\n}\n';

  function sessionsDir(): string {
    return join(tmpDir, 'sessions');
  }

  function writeSessionFile(date: string, summary: FullSessionSummary, trailing = ''): string {
    const path = join(sessionsDir(), `${date}_${summary.sessionId}.json`);
    writeFileSync(path, JSON.stringify(summary, null, 2) + '\n' + trailing);
    return path;
  }

  function filesEndingIn(suffix: string): string[] {
    return readdirSync(sessionsDir())
      .filter((f) => f.endsWith(suffix))
      .sort();
  }

  function totalToolCalls(store: SessionStore): number {
    return store.loadAllSessions().reduce((sum, s) => sum + s.toolCallCount, 0);
  }

  it('recovers the first document from a file with a leftover tail', () => {
    const store = new SessionStore({ storagePath: tmpDir });
    const leftover = '  "toolBreakdown": { "Bash": 9 },\n  "note": "has } and \\" in it"\n}\n';
    writeSessionFile(
      '2026-03-01',
      makeSummary({ sessionId: id, startTime: day1, toolCallCount: 7 }),
      leftover,
    );

    expect(store.loadSession(id)?.toolCallCount).toBe(7);
    expect(store.loadAllSessions()).toHaveLength(1);
  });

  it('recovers a first document whose strings hold braces, quotes and backslashes', () => {
    const store = new SessionStore({ storagePath: tmpDir });
    const developer = 'a } b { c \\" d \\\\';
    writeSessionFile(
      '2026-03-01',
      makeSummary({ sessionId: id, startTime: day1, toolCallCount: 7, developer }),
      tail,
    );

    const loaded = store.loadSession(id);
    expect(loaded?.toolCallCount).toBe(7);
    expect(loaded?.developer).toBe(developer);
  });

  function activity(start: number, count: number): ReplayTimelineEntry[] {
    return Array.from({ length: count }, (_, i) => ({
      timestamp: start + i + 1,
      toolName: 'Read',
      durationMs: 5,
      success: true,
    }));
  }

  function withActivity(
    startTime: number,
    toolCallCount: number,
    timeline = activity(startTime, toolCallCount),
  ): FullSessionSummary {
    return makeSummary({ sessionId: id, startTime, toolCallCount, timeline });
  }

  it.each([
    ['older', '2026-03-01', day1, '2026-03-02', day2],
    ['newer', '2026-03-02', day2, '2026-03-01', day1],
  ])(
    'adds a recovered %s split file to a sibling holding separate activity',
    (_, recoveredDate, recoveredStart, readableDate, readableStart) => {
      const store = new SessionStore({ storagePath: tmpDir });
      const recovered = writeSessionFile(recoveredDate, withActivity(recoveredStart, 7), tail);
      const recoveredBytes = readFileSync(recovered, 'utf-8');
      writeSessionFile(readableDate, withActivity(readableStart, 4));

      expect(store.loadAllSessions().map((s) => s.toolCallCount)).toEqual([11]);
      expect(store.loadSession(id)?.toolCallCount).toBe(11);

      store.saveSession(withActivity(day1, 12, []));

      expect(filesEndingIn('.json')).toEqual([`2026-03-01_${id}.json`]);
      expect(totalToolCalls(store)).toBe(12);
      expect(
        [...filesEndingIn('.corrupt'), ...filesEndingIn('.merged')].map((f) =>
          readFileSync(join(sessionsDir(), f), 'utf-8'),
        ),
      ).toContain(recoveredBytes);
    },
  );

  it.each([
    ['repeats the entries of', activity(day1, 40)],
    ['has no timeline next to', []],
  ])('does not add a recovered file that %s its sibling', (_, recoveredTimeline) => {
    const store = new SessionStore({ storagePath: tmpDir });
    writeSessionFile('2026-03-01', withActivity(day1, 40, recoveredTimeline), tail);
    writeSessionFile('2026-03-02', withActivity(day2, 41, activity(day1, 41)));

    expect(store.loadAllSessions().map((s) => s.toolCallCount)).toEqual([41]);
    expect(store.loadSession(id)?.toolCallCount).toBe(41);
  });

  it('combines two recovered files for one id', () => {
    const store = new SessionStore({ storagePath: tmpDir });
    writeSessionFile('2026-03-01', withActivity(day1, 7), tail);
    writeSessionFile('2026-03-02', withActivity(day2, 4), tail);

    expect(store.loadAllSessions().map((s) => s.toolCallCount)).toEqual([11]);
    expect(store.loadSession(id)?.toolCallCount).toBe(11);

    const saved = store.saveSession(withActivity(day1, 12, []));

    expect(saved?.previous?.toolCallCount).toBe(11);
    expect(filesEndingIn('.json')).toEqual([`2026-03-01_${id}.json`]);
    expect(filesEndingIn('.corrupt')).toHaveLength(1);
    expect(filesEndingIn('.merged')).toHaveLength(1);
    expect(totalToolCalls(store)).toBe(12);
  });

  it('does not double count once a sibling that was truncated at a save reads whole again', () => {
    const store = new SessionStore({ storagePath: tmpDir });
    const whole = JSON.stringify(withActivity(day2, 40, activity(day1, 40)));
    writeSessionFile('2026-03-01', withActivity(day1, 40), tail);
    const sibling = join(sessionsDir(), `2026-03-02_${id}.json`);
    writeFileSync(sibling, whole.slice(0, 40));

    store.saveSession(withActivity(day1, 41));
    writeFileSync(sibling, whole);

    expect(store.loadAllSessions().map((s) => s.toolCallCount)).toEqual([41]);
  });

  it('skips a corrupt file and finds the good one', () => {
    const store = new SessionStore({ storagePath: tmpDir });
    writeFileSync(join(sessionsDir(), `2026-03-01_${id}.json`), '{ "sessionId": ');
    writeSessionFile(
      '2026-03-02',
      makeSummary({ sessionId: id, startTime: day2, toolCallCount: 4 }),
    );

    expect(store.loadSession(id)?.toolCallCount).toBe(4);
  });

  it('never moves or rewrites a file while only reading, split or unparsed', () => {
    const store = new SessionStore({ storagePath: tmpDir });
    const unreadable = join(sessionsDir(), `2026-02-28_${id}.json`);
    writeFileSync(unreadable, '{ "sessionId": ');
    const paths = [
      unreadable,
      writeSessionFile('2026-03-01', withActivity(day1, 3), tail),
      writeSessionFile('2026-03-02', withActivity(day2, 8)),
    ];
    const before = paths.map((path) => readFileSync(path, 'utf-8'));

    store.loadSession(id);
    store.loadAllSessions();
    store.listSessions({ developer: 'alice' });

    expect(readdirSync(sessionsDir()).sort()).toEqual(paths.map((path) => basename(path)));
    expect(paths.map((path) => readFileSync(path, 'utf-8'))).toEqual(before);
  });

  it('merges a save past an unreadable sibling into the readable file and leaves the sibling as it was', () => {
    const store = new SessionStore({ storagePath: tmpDir });
    const unreadable = join(sessionsDir(), `2026-03-01_${id}.json`);
    writeFileSync(unreadable, '{ "sessionId": ');
    writeSessionFile(
      '2026-03-02',
      makeSummary({ sessionId: id, startTime: day2, toolCallCount: 9 }),
    );

    store.saveSession(makeSummary({ sessionId: id, startTime: day2, toolCallCount: 5 }));

    expect(filesEndingIn('.json')).toEqual([`2026-03-01_${id}.json`, `2026-03-02_${id}.json`]);
    expect(readFileSync(unreadable, 'utf-8')).toBe('{ "sessionId": ');
    expect(store.loadSession(id)?.toolCallCount).toBe(9);
  });

  it('keeps the bytes of an unrecoverable file a save lands on as .corrupt', () => {
    const store = new SessionStore({ storagePath: tmpDir });
    writeFileSync(join(sessionsDir(), `2026-03-01_${id}.json`), '{ "sessionId": ');

    store.saveSession(makeSummary({ sessionId: id, startTime: day1, toolCallCount: 5 }));

    const corrupt = filesEndingIn('.corrupt');
    expect(corrupt).toHaveLength(1);
    expect(readFileSync(join(sessionsDir(), corrupt[0]), 'utf-8')).toBe('{ "sessionId": ');
    expect(store.loadSession(id)?.toolCallCount).toBe(5);
  });

  it.each([
    ['in place', day1, `2026-03-01_${id}.json`, '.corrupt'],
    ['at an earlier date', day0, `2026-02-28_${id}.json`, '.merged'],
  ])(
    'keeps the original bytes, tail included, of a recovered file a save replaces %s',
    (_, startTime, savedAs, keptAs) => {
      const store = new SessionStore({ storagePath: tmpDir });
      const recovered = writeSessionFile(
        '2026-03-01',
        makeSummary({ sessionId: id, startTime: day1, toolCallCount: 7 }),
        tail,
      );
      const original = readFileSync(recovered, 'utf-8');

      store.saveSession(makeSummary({ sessionId: id, startTime, toolCallCount: 8 }));

      expect(filesEndingIn('.json')).toEqual([savedAs]);
      expect(
        filesEndingIn(keptAs).map((f) => readFileSync(join(sessionsDir(), f), 'utf-8')),
      ).toEqual([original]);
      expect(store.loadSession(id)?.toolCallCount).toBe(8);
    },
  );

  it('warns once per recovered file however many scans read it', () => {
    const store = new SessionStore({ storagePath: tmpDir });
    writeSessionFile('2026-03-01', makeSummary({ sessionId: id, startTime: day1 }), tail);

    store.loadAllSessions();
    store.loadAllSessions();
    store.listSessions({ developer: 'alice' });
    store.loadSession(id);

    const warnings = stderrSpy.mock.calls.filter((call: unknown[]) =>
      String(call[0]).includes('Recovered first JSON document'),
    );
    expect(warnings).toHaveLength(1);
  });

  it('lists every parsing file for a developer, recovered ones too, as one record in loadAllSessions', () => {
    const store = new SessionStore({ storagePath: tmpDir });
    writeSessionFile('2026-03-01', withActivity(day1, 7), tail);
    writeSessionFile('2026-03-02', withActivity(day2, 4));

    expect(store.listSessions({ developer: 'alice' }).map((f) => f.filename)).toEqual([
      `2026-03-01_${id}.json`,
      `2026-03-02_${id}.json`,
    ]);
    expect(store.loadAllSessions({ developer: 'alice' })).toHaveLength(1);
  });

  it('reads a recovered file whose only sibling is unreadable, in every read path', () => {
    const store = new SessionStore({ storagePath: tmpDir });
    writeSessionFile(
      '2026-03-01',
      makeSummary({ sessionId: id, startTime: day1, toolCallCount: 7 }),
      '{"tail":',
    );
    writeFileSync(join(sessionsDir(), `2026-03-02_${id}.json`), '{"trunc');

    expect(store.loadSession(id)?.toolCallCount).toBe(7);
    expect(store.loadAllSessions().map((s) => s.toolCallCount)).toEqual([7]);
    expect(store.listSessions({ developer: 'alice' }).map((f) => f.filename)).toEqual([
      `2026-03-01_${id}.json`,
    ]);

    const saved = store.saveSession(
      makeSummary({ sessionId: id, startTime: day1, toolCallCount: 9 }),
    );

    expect(saved?.previous?.toolCallCount).toBe(7);
    expect(store.loadSession(id)?.toolCallCount).toBe(9);
    expect(readFileSync(join(sessionsDir(), `2026-03-02_${id}.json`), 'utf-8')).toBe('{"trunc');
  });

  it('warns again when a file that was recovered later becomes unreadable', () => {
    const store = new SessionStore({ storagePath: tmpDir });
    const path = writeSessionFile(
      '2026-03-01',
      makeSummary({ sessionId: id, startTime: day1 }),
      tail,
    );
    store.loadAllSessions();

    writeFileSync(path, '{ "sessionId": ');
    store.loadAllSessions();

    const failed = stderrSpy.mock.calls.filter((call: unknown[]) =>
      String(call[0]).includes('Failed to deserialize'),
    );
    expect(failed).toHaveLength(1);
  });

  it('saves past a .corrupt file already named for the same millisecond', () => {
    const store = new SessionStore({ storagePath: tmpDir });
    const path = join(sessionsDir(), `2026-03-01_${id}.json`);
    writeFileSync(path, '{ "sessionId": ');
    const now = Date.now();
    jest.spyOn(Date, 'now').mockReturnValue(now);
    writeFileSync(`${path}.${now}.corrupt`, 'someone else');

    try {
      store.saveSession(makeSummary({ sessionId: id, startTime: day1, toolCallCount: 5 }));
    } finally {
      jest.mocked(Date.now).mockRestore();
    }

    expect(store.loadSession(id)?.toolCallCount).toBe(5);
    expect(filesEndingIn('.corrupt')).toHaveLength(2);
  });
});

describe('combining a session split across files', () => {
  const id = 'split-session-2';
  const day1 = new Date('2026-03-01T10:00:00Z').getTime();
  const day2 = new Date('2026-03-02T10:00:00Z').getTime();
  const HOUR = 3_600_000;

  function entry(timestamp: number, toolName = 'Read'): ReplayTimelineEntry {
    return { timestamp, toolName, durationMs: 5, success: true };
  }

  function sessionsDir(): string {
    return join(tmpDir, 'sessions');
  }

  function writeSessionFile(summary: FullSessionSummary): void {
    const date = new Date(summary.startTime).toISOString().slice(0, 10);
    writeFileSync(
      join(sessionsDir(), `${date}_${summary.sessionId}.json`),
      JSON.stringify(summary, null, 2) + '\n',
    );
  }

  function jsonFiles(): string[] {
    return readdirSync(sessionsDir()).filter((f) => f.endsWith('.json'));
  }

  const first = (): FullSessionSummary =>
    makeSummary({
      sessionId: id,
      startTime: day1,
      endTime: day1 + HOUR,
      timeline: [entry(day1 + 1), entry(day1 + 2, 'Bash')],
      toolCallCount: 2,
      toolBreakdown: { Read: 1, Bash: 1 },
      estimatedCostUsd: 1,
      byteEstimates: {
        costUsd: 0.4,
        inputTokens: 100,
        outputTokens: 0,
        costByModel: {},
        costByDayUsd: { '2026-03-01': 0.4 },
      },
      costByDayUsd: { '2026-03-01': 1 },
      tokensInput: 1000,
      tokensOutput: 500,
      userMessages: 5,
      taskCount: 1,
      taskSuccessRate: 1,
      efficiencyScore: 0.6,
      efficiencyScoreSampleCount: 2,
      efficiencyScoreComponents: {
        speed: 0.6,
        correctness: 0.6,
        autonomy: 0.6,
        firstAttemptQuality: 0.6,
      },
    });

  const second = (): FullSessionSummary =>
    makeSummary({
      sessionId: id,
      startTime: day2,
      endTime: day2 + HOUR,
      timeline: [entry(day2 + 1)],
      toolCallCount: 1,
      toolBreakdown: { Read: 1 },
      estimatedCostUsd: 2,
      costByDayUsd: { '2026-03-02': 2 },
      tokensInput: 3000,
      tokensOutput: 700,
      userMessages: 8,
      taskCount: 1,
      taskSuccessRate: 0,
      efficiencyScore: 0.9,
      efficiencyScoreSampleCount: 1,
      efficiencyScoreComponents: {
        speed: 0.9,
        correctness: 0.9,
        autonomy: 0.9,
        firstAttemptQuality: 0.9,
      },
    });

  it('converges when a save wrote the combined file but crashed before setting a source aside', () => {
    const store = new SessionStore({ storagePath: tmpDir });
    writeSessionFile(combineSessionFiles([first(), second()]));
    writeSessionFile(second());

    const loaded = store.loadSession(id);
    expect(loaded?.toolCallCount).toBe(3);
    expect(loaded?.estimatedCostUsd).toBeCloseTo(3);

    for (let run = 0; run < 2; run++) {
      store.saveSession(store.loadSession(id)!);
      expect(jsonFiles()).toEqual([`2026-03-01_${id}.json`]);
      const healed = store.loadSession(id);
      expect(healed?.toolCallCount).toBe(3);
      expect(healed?.estimatedCostUsd).toBeCloseTo(3);
      expect(healed?.efficiencyScoreSampleCount).toBe(3);
    }
  });

  describe('a ledger through real files', () => {
    const day = (n: number) => day1 + n * 24 * HOUR;
    const costed = (n: number, exact: number, estimate: number, withTimeline = true) =>
      makeSummary({
        sessionId: id,
        startTime: day(n),
        endTime: day(n) + HOUR,
        timeline: withTimeline ? [entry(day(n))] : undefined,
        estimatedCostUsd: exact + estimate,
        exactTotals: { costUsd: exact, inputTokens: 0, outputTokens: 0, costByDayUsd: {} },
        byteEstimates: { ...first().byteEstimates!, costUsd: estimate },
      });
    const cost = () => new SessionStore({ storagePath: tmpDir }).loadSession(id)?.estimatedCostUsd;

    it.each([5, -1])('keeps the sum beside a file with no timeline on day %i', (n) => {
      [costed(0, 1, 4), costed(1, 1, 4), costed(n, 0, 1, false)].forEach(writeSessionFile);
      expect(cost()).toBeCloseTo(10);
    });

    it('keeps the sum beside a source a crashed save left in place', () => {
      [costed(0, 1, 4), costed(1, 1, 4)].forEach(writeSessionFile);
      const store = new SessionStore({ storagePath: tmpDir });
      store.saveSession(store.loadSession(id) as FullSessionSummary);
      writeSessionFile({ ...costed(1, 1, 4), endTime: day(9) });
      expect(cost()).toBeCloseTo(10);
    });
  });

  it('does not add a source again once the combined timeline cap pushed its entries out', () => {
    const store = new SessionStore({ storagePath: tmpDir });
    const middle = { ...second(), startTime: day1 + HOUR, endTime: day1 + 2 * HOUR };
    middle.timeline = [entry(day1 + HOUR + 1)];
    const latest = {
      ...second(),
      toolCallCount: 10_000,
      timeline: Array.from({ length: 10_000 }, (_, i) => entry(day2 + i)),
    };
    const combined = combineSessionFiles([first(), middle, latest]);
    expect(combined.toolCallCount).toBe(10_003);
    expect(combined.timeline?.some((e) => e.timestamp === day1 + HOUR + 1)).toBe(false);

    writeSessionFile(combined);
    writeFileSync(join(sessionsDir(), `2026-03-02_${id}.json`), JSON.stringify(middle));
    expect(store.loadSession(id)?.toolCallCount).toBe(10_003);
  });

  it('lists one record per id with the split files added together', () => {
    const store = new SessionStore({ storagePath: tmpDir });
    writeSessionFile(first());
    writeSessionFile(second());

    const all = store.loadAllSessions();
    expect(all).toHaveLength(1);
    expect(all[0].toolCallCount).toBe(3);
    expect(all[0].estimatedCostUsd).toBeCloseTo(3);
    expect(store.loadSession(id)).toEqual(all[0]);
  });

  // Fake only Date, leaving the timers fs and the test runner rely on real.
  const withPinnedClock = (now: Date, run: () => void) => {
    jest.useFakeTimers({
      now,
      doNotFake: [
        'hrtime',
        'nextTick',
        'performance',
        'queueMicrotask',
        'setImmediate',
        'clearImmediate',
        'setInterval',
        'clearInterval',
        'setTimeout',
        'clearTimeout',
      ],
    });
    try {
      run();
    } finally {
      jest.useRealTimers();
    }
  };

  describe('a load limited to a window', () => {
    const recent = (end: number) => ({ ...second(), startTime: end - HOUR, endTime: end });
    const setMtime = (date: string, ms: number) =>
      utimesSync(join(sessionsDir(), `${date}_${id}.json`), new Date(ms), new Date(ms));

    it('combines only the files in the window, leaving lifetime totals out', () => {
      const store = new SessionStore({ storagePath: tmpDir });
      writeSessionFile(first());
      writeSessionFile(second());
      const third = {
        ...second(),
        startTime: day2 + 24 * HOUR,
        endTime: day2 + 25 * HOUR,
        timeline: [entry(day2 + 24 * HOUR + 1)],
        toolCallCount: 5,
        estimatedCostUsd: 4,
      };
      writeSessionFile(third);

      const window = store.loadAllSessions({ since: new Date(day2) });
      expect(window.map((s) => [s.toolCallCount, s.estimatedCostUsd])).toEqual([[6, 6]]);
      expect(store.loadAllSessions({ since: new Date(day2 + 24 * HOUR) })).toHaveLength(1);
      expect(store.loadAllSessions({ since: new Date(day2 + 48 * HOUR) })).toEqual([]);
    });

    it('adds an older file only when it was modified since the cutoff', () => {
      const store = new SessionStore({ storagePath: tmpDir });
      writeSessionFile(first());
      writeSessionFile(second());
      const options = { since: new Date(day2), includeModifiedSince: new Date(day2) };

      setMtime('2026-03-01', day1);
      expect(store.loadAllSessions(options).map((s) => s.toolCallCount)).toEqual([1]);
      setMtime('2026-03-01', day2);
      expect(store.loadAllSessions(options).map((s) => s.toolCallCount)).toEqual([3]);
    });

    it('keeps the recent piece of a long session in today and week views', () => {
      // Midday, so the recent piece's hour-long span cannot cross local midnight.
      withPinnedClock(new Date(2026, 5, 15, 12), () => {
        const store = new SessionStore({ storagePath: tmpDir });
        const now = Date.now();
        writeSessionFile({ ...first(), startTime: now - 720 * HOUR, endTime: now - 719 * HOUR });
        const costByDayUsd = { [localDateKey(now)]: 2 };
        writeSessionFile({ ...recent(now), timeline: [entry(now - 60_000)], costByDayUsd });

        expect(store.loadTodaySessions().map((s) => s.toolCallCount)).toEqual([1]);
        expect(store.loadSessionsOverlappingToday().map((s) => s.toolCallCount)).toEqual([1]);
        expect(
          computeHistoricalCosts(store, 'another-session', now).priorWeeklyCostUsd,
        ).toBeCloseTo(2);
      });
    });
  });

  it("filters by developer per file, so one developer never gets another one's activity", () => {
    const store = new SessionStore({ storagePath: tmpDir });
    writeSessionFile({ ...first(), developer: 'alice' });
    writeSessionFile({ ...second(), developer: 'bob' });

    const calls = (developer: string) =>
      store.loadAllSessions({ developer }).map((s) => s.toolCallCount);
    expect(calls('alice')).toEqual([2]);
    expect(calls('bob')).toEqual([1]);
    expect(calls('carol')).toEqual([]);
    expect(store.loadAllSessions().map((s) => s.toolCallCount)).toEqual([3]);
  });

  it('saves into one file, sets the other split files aside, and leaves unreadable ones in place', () => {
    const store = new SessionStore({ storagePath: tmpDir });
    const unreadable = `2026-02-28_${id}.json`;
    writeFileSync(join(sessionsDir(), unreadable), '{ "sessionId": ');
    writeSessionFile(first());
    writeSessionFile(second());
    const secondBytes = readFileSync(join(sessionsDir(), `2026-03-02_${id}.json`), 'utf-8');

    const resumed = store.loadSession(id)!;
    store.saveSession({
      ...resumed,
      endTime: day2 + 2 * HOUR,
      timeline: [entry(day2 + HOUR + 1)],
      toolCallCount: resumed.toolCallCount + 1,
    });

    expect(jsonFiles()).toEqual([unreadable, `2026-03-01_${id}.json`]);
    const merged = readdirSync(sessionsDir()).filter((f) => f.endsWith('.merged'));
    expect(merged).toHaveLength(1);
    expect(merged[0]).toMatch(new RegExp(`^2026-03-02_${id}\\.json\\.\\d+\\.merged$`));
    expect(readFileSync(join(sessionsDir(), merged[0]), 'utf-8')).toBe(secondBytes);
    expect(readFileSync(join(sessionsDir(), unreadable), 'utf-8')).toBe('{ "sessionId": ');
    const saved = store.loadSession(id);
    expect(saved?.toolCallCount).toBe(4);
    expect(saved?.estimatedCostUsd).toBeCloseTo(3);
    expect(saved?.timeline).toHaveLength(4);
  });

  it('reports the combined record as previous, so a seeded resume does not double count', () => {
    const store = new SessionStore({ storagePath: tmpDir });
    writeSessionFile(first());
    writeSessionFile(second());
    const baselines = new FirstSaveBaselines();
    const own = (toolCallCount: number, estimatedCostUsd: number): FullSessionSummary =>
      makeSummary({
        sessionId: id,
        startTime: day2 + HOUR,
        endTime: day2 + 2 * HOUR,
        timeline: [entry(day2 + HOUR + 1), entry(day2 + HOUR + 2)],
        toolCallCount,
        estimatedCostUsd,
      });

    const saved = store.saveSession(own(2, 0.5));

    expect(saved?.previous?.toolCallCount).toBe(3);
    expect(saved?.previous?.estimatedCostUsd).toBeCloseTo(3);
    baselines.recordSave({ sessionId: id, previous: saved!.previous, ownSession: true });

    const { toolCalls, cost } = baselines.take(id, () => store.loadSession(id));
    expect(toolCalls?.sessionTracker.toolCallCount).toBe(3);
    expect(cost?.estimatedCostUsd).toBeCloseTo(3);
    const seeded = { ...own(3 + 2, 3 + 0.5), byteEstimates: saved!.previous?.byteEstimates };
    store.saveSession(seeded);

    expect(jsonFiles()).toEqual([`2026-03-01_${id}.json`]);
    const all = store.loadAllSessions();
    expect(all).toHaveLength(1);
    expect(all[0].toolCallCount).toBe(5);
    expect(all[0].estimatedCostUsd).toBeCloseTo(3.5);
    expect(store.loadSession(id)).toEqual(all[0]);
    expect(store.saveSession(seeded)?.previous?.toolCallCount).toBe(5);
  });

  it('saves a split session as it saves the same calls in one file, from every kind of writer', () => {
    const calls = (from: number, n: number) =>
      Array.from({ length: n }, (_, i) => entry(from + i + 1));
    const stretch = (start: number, timeline: ReplayTimelineEntry[], toolCallCount?: number) =>
      makeSummary({
        sessionId: id,
        startTime: start,
        endTime: timeline[timeline.length - 1].timestamp,
        timeline,
        toolCallCount: toolCallCount ?? timeline.length,
      });
    const [day1Calls, day2Calls] = [calls(day1, 5), calls(day2, 7)];
    const totalsAfterSaves = (storagePath: string, files: FullSessionSummary[]): number[] => {
      mkdirSync(join(storagePath, 'sessions'), { recursive: true });
      for (const file of files) {
        const date = new Date(file.startTime).toISOString().slice(0, 10);
        writeFileSync(join(storagePath, 'sessions', `${date}_${id}.json`), JSON.stringify(file));
      }
      const store = new SessionStore({ storagePath });
      const total = () => store.loadAllSessions().reduce((n, s) => n + s.toolCallCount, 0);
      const resumed = store.loadSession(id)!;
      const totals: number[] = [];
      // A resumed engine counts on from the loaded record, and its timeline restarts.
      const engine = stretch(day2, calls(day2 + HOUR, 1), resumed.toolCallCount + 1);
      store.saveSession({ ...resumed, ...engine, startTime: resumed.startTime });
      totals.push(total());
      // A rollup adds its own calls to the count on file.
      const onFile = store.loadSession(id)!.toolCallCount;
      store.saveSession(stretch(day2, calls(day2 + 2 * HOUR, 1), onFile + 1));
      totals.push(total());
      // A writer that never loaded the record, with its own piece and one more call.
      store.saveSession(stretch(day2, [...day2Calls, ...calls(day2 + 3 * HOUR, 1)]));
      totals.push(total());
      return totals;
    };

    const split = [stretch(day1, day1Calls), stretch(day2, day2Calls)];
    const oneFile = [stretch(day1, [...day1Calls, ...day2Calls])];
    expect(totalsAfterSaves(join(tmpDir, 'split'), split)).toEqual([13, 14, 14]);
    expect(totalsAfterSaves(join(tmpDir, 'one-file'), oneFile)).toEqual([13, 14, 14]);
  });
});
