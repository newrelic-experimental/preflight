import { jest, describe, it, expect, beforeEach, afterEach } from '@jest/globals';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { resolve, join } from 'node:path';
import { tmpdir } from 'node:os';
import { SessionStore } from './session-store.js';
import type { FullSessionSummary } from './session-store.js';
import { WeeklySummaryGenerator, getIsoWeekId, getWeekDateRange } from './weekly-summary.js';
import { ZERO_QUALITY_PROXY_COUNTS } from '../metrics/quality-proxy-tracker.js';
import { localDateKey } from '../lib/date.js';
import { saveAsWriter } from '../__test-utils__/save-as-writer.js';

let stderrSpy: ReturnType<typeof jest.spyOn>;
let tmpDir: string;

beforeEach(() => {
  stderrSpy = jest.spyOn(console, 'error').mockImplementation(() => undefined);
  tmpDir = resolve(tmpdir(), `nr-weekly-test-${Date.now()}-${Math.random().toString(36).slice(2)}`);
  mkdirSync(resolve(tmpDir, 'sessions'), { recursive: true });
  mkdirSync(resolve(tmpDir, 'weekly_summaries'), { recursive: true });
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

// null-proto accumulator tests
describe('aggregateSessions prototype-pollution resistance', () => {
  it('handles __proto__ and constructor keys in toolBreakdown without pollution', () => {
    const store = new SessionStore({ storagePath: tmpDir });
    const generator = new WeeklySummaryGenerator({ storagePath: tmpDir, sessionStore: store });

    const { start } = getWeekDateRange('2026-W16');
    saveAsWriter(
      store,
      makeSummary({
        sessionId: 'proto-sess',
        startTime: start.getTime() + 1000,
        // keys that would shadow Object.prototype on a regular {} accumulator
        toolBreakdown: {
          __proto__: 1,
          constructor: 2,
          Read: 5,
        } as unknown as Record<string, number>,
        skillBreakdown: {},
      }),
    );

    const summary = generator.generate('2026-W16');

    // Regular tool key survives in the aggregated output
    expect(summary.toolBreakdown['Read']).toBe(5);
    // Object.prototype must be unmodified — no pollution of enumerable properties
    expect(Object.keys(Object.prototype)).toEqual([]);
  });
});

describe('weekly toolBreakdown holding a key', () => {
  it('merges a key-holding tool name from an older file with a redacted one and writes no key', () => {
    const key = 'sk-ant-api03-' + 'A'.repeat(40);
    const store = new SessionStore({ storagePath: tmpDir });
    const generator = new WeeklySummaryGenerator({ storagePath: tmpDir, sessionStore: store });
    const { start } = getWeekDateRange('2026-W16');
    const older = makeSummary({
      sessionId: 'older-build',
      startTime: start.getTime() + 1000,
      toolBreakdown: { [`mcp__vault__${key}`]: 2, Read: 1 },
    });
    writeFileSync(
      resolve(tmpDir, 'sessions', `${localDateKey(older.startTime)}_older-build.json`),
      JSON.stringify(older),
    );
    saveAsWriter(
      store,
      makeSummary({
        sessionId: 'current-build',
        startTime: start.getTime() + 2000,
        toolBreakdown: { 'mcp__vault__[REDACTED]': 3 },
      }),
    );

    const summary = generator.generate('2026-W16');

    expect(summary.toolBreakdown).toEqual({ 'mcp__vault__[REDACTED]': 5, Read: 1 });
    const written = readdirSync(resolve(tmpDir, 'weekly_summaries'))
      .map((name) => readFileSync(resolve(tmpDir, 'weekly_summaries', name), 'utf8'))
      .join('\n');
    expect(written).not.toContain(key);
  });
});

describe('getWeekDateRange() nonexistent-week validation', () => {
  it('throws for "2025-W53" (2025 has no 53rd ISO week)', () => {
    expect(() => getWeekDateRange('2025-W53')).toThrow(/no such ISO week/);
  });

  it('throws for "2024-W53" and "2027-W53" (also no 53rd week)', () => {
    expect(() => getWeekDateRange('2024-W53')).toThrow(/no such ISO week/);
    expect(() => getWeekDateRange('2027-W53')).toThrow(/no such ISO week/);
  });

  it('does not throw for "2026-W53" (a genuine 53rd ISO week)', () => {
    expect(() => getWeekDateRange('2026-W53')).not.toThrow();
  });

  it('does not throw for ordinary weeks', () => {
    expect(() => getWeekDateRange('2026-W01')).not.toThrow();
    expect(() => getWeekDateRange('2026-W52')).not.toThrow();
  });
});

describe('WeeklySummaryGenerator', () => {
  it('generate() aggregates 5 sessions into correct weekly totals', () => {
    const store = new SessionStore({ storagePath: tmpDir });
    const generator = new WeeklySummaryGenerator({ storagePath: tmpDir, sessionStore: store });

    // Use a known ISO week: 2026-W16 = Mon 2026-04-13 to Sun 2026-04-19
    const { start } = getWeekDateRange('2026-W16');
    const baseTime = start.getTime();

    for (let i = 0; i < 5; i++) {
      saveAsWriter(
        store,
        makeSummary({
          sessionId: `s${i}`,
          startTime: baseTime + i * 3_600_000, // spread across the week
          estimatedCostUsd: 0.1,
          toolCallCount: 10,
          taskCount: 2,
          testRunCount: 3,
          testPassCount: 2,
          efficiencyScore: 0.8,
          toolBreakdown: { Read: 4, Edit: 3, Bash: 3 },
          skillBreakdown: {},
          antiPatterns: [{ type: 'thrashing' }],
        }),
      );
    }

    const summary = generator.generate('2026-W16');

    expect(summary.week).toBe('2026-W16');
    expect(summary.sessionCount).toBe(5);
    expect(summary.totalCostUsd).toBe(0.5);
    expect(summary.avgCostPerSession).toBe(0.1);
    expect(summary.avgEfficiencyScore).toBe(0.8);
    expect(summary.totalToolCalls).toBe(50);
    expect(summary.toolBreakdown).toEqual({ Read: 20, Edit: 15, Bash: 15 });
    expect(summary.totalTasksCompleted).toBe(10);
    // 10 passed / 15 run = 0.667
    expect(summary.taskSuccessRate).toBeCloseTo(0.667, 2);
    expect(summary.antiPatternCounts).toEqual({ thrashing: 5 });
  });

  it('per-developer breakdown correctly partitions metrics', () => {
    const store = new SessionStore({ storagePath: tmpDir });
    const generator = new WeeklySummaryGenerator({ storagePath: tmpDir, sessionStore: store });

    const { start } = getWeekDateRange('2026-W16');
    const baseTime = start.getTime();

    // Alice: 2 sessions
    saveAsWriter(
      store,
      makeSummary({
        sessionId: 'alice-1',
        developer: 'alice',
        startTime: baseTime + 1000,
        estimatedCostUsd: 0.1,
        toolCallCount: 8,
        taskCount: 1,
      }),
    );
    saveAsWriter(
      store,
      makeSummary({
        sessionId: 'alice-2',
        developer: 'alice',
        startTime: baseTime + 2000,
        estimatedCostUsd: 0.2,
        toolCallCount: 12,
        taskCount: 2,
      }),
    );

    // Bob: 1 session
    saveAsWriter(
      store,
      makeSummary({
        sessionId: 'bob-1',
        developer: 'bob',
        startTime: baseTime + 3000,
        estimatedCostUsd: 0.15,
        toolCallCount: 6,
        taskCount: 1,
      }),
    );

    const summary = generator.generate('2026-W16');

    expect(summary.developers).toEqual(['alice', 'bob']);
    expect(summary.sessionCount).toBe(3);

    const alice = summary.perDeveloper['alice']!;
    expect(alice.sessionCount).toBe(2);
    expect(alice.totalCostUsd).toBe(0.3);
    expect(alice.totalToolCalls).toBe(20);
    expect(alice.totalTasksCompleted).toBe(3);

    const bob = summary.perDeveloper['bob']!;
    expect(bob.sessionCount).toBe(1);
    expect(bob.totalCostUsd).toBe(0.15);
    expect(bob.totalToolCalls).toBe(6);
    expect(bob.totalTasksCompleted).toBe(1);
  });

  it('per-platform breakdown correctly partitions metrics and tags visibility level', () => {
    const store = new SessionStore({ storagePath: tmpDir });
    const generator = new WeeklySummaryGenerator({ storagePath: tmpDir, sessionStore: store });

    const { start } = getWeekDateRange('2026-W16');
    const baseTime = start.getTime();

    saveAsWriter(
      store,
      makeSummary({
        sessionId: 'cc-1',
        startTime: baseTime + 1000,
        platform: 'claude-code',
        estimatedCostUsd: 0.1,
        toolCallCount: 8,
      } as Partial<FullSessionSummary>),
    );
    saveAsWriter(
      store,
      makeSummary({
        sessionId: 'cc-2',
        startTime: baseTime + 2000,
        platform: 'claude-code',
        estimatedCostUsd: 0.2,
        toolCallCount: 12,
      } as Partial<FullSessionSummary>),
    );
    saveAsWriter(
      store,
      makeSummary({
        sessionId: 'zed-1',
        startTime: baseTime + 3000,
        platform: 'zed',
        estimatedCostUsd: 0.15,
        toolCallCount: 6,
      } as Partial<FullSessionSummary>),
    );

    const summary = generator.generate('2026-W16');

    const claudeCode = summary.perPlatform['claude-code']!;
    expect(claudeCode.sessionCount).toBe(2);
    expect(claudeCode.totalCostUsd).toBe(0.3);
    expect(claudeCode.totalToolCalls).toBe(20);
    expect(claudeCode.visibilityLevel).toBe('full-hooks');

    const zed = summary.perPlatform['zed']!;
    expect(zed.sessionCount).toBe(1);
    expect(zed.totalCostUsd).toBe(0.15);
    expect(zed.visibilityLevel).toBe('mcp-tools-only');
  });

  it('defaults sessions without a platform to claude-code in the per-platform breakdown', () => {
    const store = new SessionStore({ storagePath: tmpDir });
    const generator = new WeeklySummaryGenerator({ storagePath: tmpDir, sessionStore: store });

    const { start } = getWeekDateRange('2026-W16');
    saveAsWriter(
      store,
      makeSummary({ sessionId: 'no-platform', startTime: start.getTime() + 1000 }),
    );

    const summary = generator.generate('2026-W16');

    expect(summary.perPlatform['claude-code']).toBeDefined();
    expect(summary.perPlatform['claude-code']!.sessionCount).toBe(1);
  });

  it('falls back to mcp-tools-only for a session platform not in the known adapter map', () => {
    const store = new SessionStore({ storagePath: tmpDir });
    const generator = new WeeklySummaryGenerator({ storagePath: tmpDir, sessionStore: store });

    const { start } = getWeekDateRange('2026-W16');
    saveAsWriter(
      store,
      makeSummary({
        sessionId: 'unknown-platform',
        startTime: start.getTime() + 1000,
        platform: 'some-future-ide',
      } as Partial<FullSessionSummary>),
    );

    const summary = generator.generate('2026-W16');

    expect(summary.perPlatform['some-future-ide']!.visibilityLevel).toBe('mcp-tools-only');
  });

  // defense-in-depth validation in generate()
  it('generate() throws for path-traversal weekId', () => {
    const store = new SessionStore({ storagePath: tmpDir });
    const generator = new WeeklySummaryGenerator({ storagePath: tmpDir, sessionStore: store });
    expect(() => generator.generate('../../../etc/passwd')).toThrow(/Invalid weekId format/);
  });

  it('generate() throws for arbitrary string weekId', () => {
    const store = new SessionStore({ storagePath: tmpDir });
    const generator = new WeeklySummaryGenerator({ storagePath: tmpDir, sessionStore: store });
    expect(() => generator.generate('not-a-week')).toThrow(/Invalid weekId format/);
  });

  it('generate() accepts valid YYYY-Wnn weekId', () => {
    const store = new SessionStore({ storagePath: tmpDir });
    const generator = new WeeklySummaryGenerator({ storagePath: tmpDir, sessionStore: store });
    const { start } = getWeekDateRange('2026-W16');
    saveAsWriter(store, makeSummary({ sessionId: 'n03-sess', startTime: start.getTime() + 1000 }));
    expect(() => generator.generate('2026-W16')).not.toThrow();
  });

  it('generate() leaves no stray .tmp file behind after a successful write', () => {
    const store = new SessionStore({ storagePath: tmpDir });
    const generator = new WeeklySummaryGenerator({ storagePath: tmpDir, sessionStore: store });
    const { start } = getWeekDateRange('2026-W16');
    saveAsWriter(store, makeSummary({ sessionId: 'n04-sess', startTime: start.getTime() + 1000 }));

    generator.generate('2026-W16');

    const summariesDir = join(tmpDir, 'weekly_summaries');
    const leftovers = readdirSync(summariesDir).filter((f) => f.includes('.tmp'));
    expect(leftovers).toEqual([]);
  });

  it('generate() with persist: false returns the summary and writes no weekly_summaries file', () => {
    const store = new SessionStore({ storagePath: tmpDir });
    const generator = new WeeklySummaryGenerator({ storagePath: tmpDir, sessionStore: store });
    const { start } = getWeekDateRange('2026-W16');
    saveAsWriter(store, makeSummary({ sessionId: 'p01-sess', startTime: start.getTime() + 1000 }));
    const summariesDir = join(tmpDir, 'weekly_summaries');
    rmSync(summariesDir, { recursive: true, force: true });

    const summary = generator.generate('2026-W16', { persist: false });

    expect(summary.sessionCount).toBe(1);
    expect(existsSync(summariesDir)).toBe(false);
  });

  it('generate() called twice for the same week fully replaces the file (no corruption)', () => {
    const store = new SessionStore({ storagePath: tmpDir });
    const generator = new WeeklySummaryGenerator({ storagePath: tmpDir, sessionStore: store });
    const { start } = getWeekDateRange('2026-W16');

    saveAsWriter(store, makeSummary({ sessionId: 'n05-a', startTime: start.getTime() + 1000 }));
    const first = generator.generate('2026-W16');
    expect(first.sessionCount).toBe(1);

    saveAsWriter(store, makeSummary({ sessionId: 'n05-b', startTime: start.getTime() + 2000 }));
    const second = generator.generate('2026-W16');
    expect(second.sessionCount).toBe(2);

    const filepath = join(tmpDir, 'weekly_summaries', '2026-W16.json');
    const onDisk = JSON.parse(readFileSync(filepath, 'utf-8')) as { sessionCount: number };
    expect(onDisk.sessionCount).toBe(2);
  });

  it('auto-generation: generates last week summary if missing', () => {
    const store = new SessionStore({ storagePath: tmpDir });
    const generator = new WeeklySummaryGenerator({ storagePath: tmpDir, sessionStore: store });

    // Save a session in last week's range
    const lastWeekDate = new Date();
    lastWeekDate.setDate(lastWeekDate.getDate() - 7);
    const lastWeekId = getIsoWeekId(lastWeekDate);
    const { start } = getWeekDateRange(lastWeekId);

    saveAsWriter(
      store,
      makeSummary({
        sessionId: 'last-week-sess',
        startTime: start.getTime() + 3_600_000,
      }),
    );

    const result = generator.checkAndGenerateLastWeek();

    expect(result).not.toBeNull();
    expect(result!.week).toBe(lastWeekId);
    expect(result!.sessionCount).toBe(1);
  });

  it('auto-generation: skips if summary already exists', () => {
    const store = new SessionStore({ storagePath: tmpDir });
    const generator = new WeeklySummaryGenerator({ storagePath: tmpDir, sessionStore: store });

    const lastWeekDate = new Date();
    lastWeekDate.setDate(lastWeekDate.getDate() - 7);
    const lastWeekId = getIsoWeekId(lastWeekDate);

    // Pre-create the summary file
    const filepath = join(tmpDir, 'weekly_summaries', `${lastWeekId}.json`);
    writeFileSync(filepath, JSON.stringify({ week: lastWeekId }) + '\n');

    const result = generator.checkAndGenerateLastWeek();
    expect(result).toBeNull();
  });

  it('getLatest() returns the most recent weekly summary', () => {
    const store = new SessionStore({ storagePath: tmpDir });
    const generator = new WeeklySummaryGenerator({ storagePath: tmpDir, sessionStore: store });

    // Create summaries for W15 and W16
    for (const weekId of ['2026-W15', '2026-W16']) {
      const { start } = getWeekDateRange(weekId);
      saveAsWriter(
        store,
        makeSummary({
          sessionId: `sess-${weekId}`,
          startTime: start.getTime() + 1000,
        }),
      );
      generator.generate(weekId);
    }

    const latest = generator.getLatest();
    expect(latest).not.toBeNull();
    expect(latest!.week).toBe('2026-W16');
  });

  it('getLatest() falls back to the next-most-recent valid summary when the latest file is corrupt', () => {
    const store = new SessionStore({ storagePath: tmpDir });
    const generator = new WeeklySummaryGenerator({ storagePath: tmpDir, sessionStore: store });

    const { start } = getWeekDateRange('2026-W15');
    saveAsWriter(store, makeSummary({ sessionId: 'valid-w15', startTime: start.getTime() + 1000 }));
    generator.generate('2026-W15');

    // W16 is lexicographically later but corrupt — simulates a crash-truncated write.
    const corruptPath = join(tmpDir, 'weekly_summaries', '2026-W16.json');
    writeFileSync(corruptPath, '{"week": "2026-W16", "sessionCount":');

    const latest = generator.getLatest();
    expect(latest).not.toBeNull();
    expect(latest!.week).toBe('2026-W15');
  });

  it('getLatest() returns null when every summary file is corrupt', () => {
    const store = new SessionStore({ storagePath: tmpDir });
    const generator = new WeeklySummaryGenerator({ storagePath: tmpDir, sessionStore: store });

    writeFileSync(join(tmpDir, 'weekly_summaries', '2026-W16.json'), 'NOT VALID JSON');

    expect(generator.getLatest()).toBeNull();
  });

  it('generate() returns the in-memory summary (not a throw) when the disk write fails', () => {
    if (process.getuid?.() === 0) return; // root bypasses permission checks

    const store = new SessionStore({ storagePath: tmpDir });
    const generator = new WeeklySummaryGenerator({ storagePath: tmpDir, sessionStore: store });
    const { start } = getWeekDateRange('2026-W16');
    saveAsWriter(
      store,
      makeSummary({ sessionId: 'write-fail-sess', startTime: start.getTime() + 1000 }),
    );

    const summariesDir = join(tmpDir, 'weekly_summaries');
    // Read-only directory: writeFileSync(tmpFilepath) can't create the new
    // tmp file inside it, forcing generate()'s write-failure fallback path.
    chmodSync(summariesDir, 0o500);

    try {
      const summary = generator.generate('2026-W16');

      expect(summary.week).toBe('2026-W16');
      expect(summary.sessionCount).toBe(1);

      const leftovers = readdirSync(summariesDir).filter((f) => f.includes('.tmp'));
      expect(leftovers).toEqual([]);

      const logged = stderrSpy.mock.calls.map((call: unknown[]) => String(call[0]));
      expect(
        logged.some(
          (l: string) => l.includes('"error"') && l.includes('Failed to write weekly summary'),
        ),
      ).toBe(true);
    } finally {
      chmodSync(summariesDir, 0o700);
    }
  });
});

describe('WeeklySummaryGenerator saved weeks', () => {
  const DAY_MS = 86_400_000;
  const WEEK = '2026-W16';
  const { start, end } = getWeekDateRange(WEEK);
  const day = (n: number) => start.getTime() + n * DAY_MS + 12 * 3_600_000;
  const settled = end.getTime() + 2 * 3_600_000;
  const weekFile = (week = WEEK) => join(tmpDir, 'weekly_summaries', `${week}.json`);
  const onDisk = (week = WEEK) =>
    JSON.parse(readFileSync(weekFile(week), 'utf-8')) as {
      totalCostUsd: number;
      sessionCount: number;
      version?: number;
      generatedAt: number;
    };

  let store: SessionStore;
  beforeEach(() => {
    store = new SessionStore({ storagePath: tmpDir });
  });

  const saveOn = (id: string, n: number, usd = 1, week = WEEK) =>
    saveAsWriter(
      store,
      makeSummary({
        sessionId: id,
        startTime: getWeekDateRange(week).start.getTime() + n * DAY_MS + 12 * 3_600_000,
        estimatedCostUsd: usd,
      }),
    );
  const generatorAt = (nowMs: number, retainSessionsDays: number | null = null) =>
    new WeeklySummaryGenerator({
      storagePath: tmpDir,
      sessionStore: store,
      retainSessionsDays,
      now: () => nowMs,
    });
  // A week saved on Wednesday, with Monday's and Tuesday's sessions.
  const saveMidweek = () => {
    saveOn('mon', 0);
    saveOn('tue', 1);
    generatorAt(day(2)).generate(WEEK);
  };

  it('rebuilds a week saved mid-week once the week is over', () => {
    saveMidweek();
    saveOn('fri', 4);

    expect(generatorAt(day(6)).loadRecentWeeks(12)[0]!.totalCostUsd).toBe(2);
    const [week] = generatorAt(settled).loadRecentWeeks(12);
    expect(week!.totalCostUsd).toBe(3);
    expect(week!.sessionCount).toBe(3);
    expect(onDisk()).toMatchObject({ totalCostUsd: 3, version: 1, generatedAt: settled });
  });

  it('rebuilds a week saved after it ended by an older totals logic', () => {
    saveOn('mon', 0);
    writeFileSync(
      weekFile(),
      JSON.stringify({
        week: WEEK,
        generatedAt: settled + DAY_MS,
        sessionCount: 0,
        totalCostUsd: 0,
      }),
    );

    expect(generatorAt(settled + 2 * DAY_MS).loadRecentWeeks(12)[0]!.totalCostUsd).toBe(1);
    expect(onDisk()).toMatchObject({ totalCostUsd: 1, version: 1 });
  });

  it('leaves a week saved by a newer totals logic alone', () => {
    saveOn('mon', 0);
    generatorAt(settled).generate(WEEK);
    writeFileSync(weekFile(), JSON.stringify({ ...onDisk(), version: 2, totalCostUsd: 9 }));

    expect(generatorAt(settled + DAY_MS).loadRecentWeeks(12)[0]!.totalCostUsd).toBe(9);
    expect(onDisk()).toMatchObject({ totalCostUsd: 9, version: 2 });
  });

  it('leaves a current saved week alone and loads no sessions for it', () => {
    saveOn('mon', 0);
    generatorAt(settled).generate(WEEK);
    const before = readFileSync(weekFile(), 'utf-8');
    saveOn('late', 3);
    const load = jest.spyOn(store, 'loadAllSessions');

    expect(generatorAt(settled + DAY_MS).loadRecentWeeks(12)[0]!.totalCostUsd).toBe(1);
    expect(load).not.toHaveBeenCalled();
    expect(readFileSync(weekFile(), 'utf-8')).toBe(before);
  });

  it.each([
    ['partly', ['fri']],
    ['fully', []],
  ])('leaves a week alone when retention may have %s deleted its sessions', (_label, remaining) => {
    saveMidweek();
    const before = readFileSync(weekFile(), 'utf-8');
    rmSync(join(tmpDir, 'sessions'), { recursive: true, force: true });
    for (const id of remaining) saveOn(id, 4);
    const later = start.getTime() + 31 * DAY_MS;

    const generator = generatorAt(later, 30);
    expect(generator.loadRecentWeeks(12)[0]!.totalCostUsd).toBe(2);
    expect(generator.getLatest()!.totalCostUsd).toBe(2);
    expect(generator.getWeek(WEEK).totalCostUsd).toBe(2);
    expect(readFileSync(weekFile(), 'utf-8')).toBe(before);
  });

  it('rebuilds a week that started inside the retention period', () => {
    saveMidweek();
    saveOn('fri', 4);

    const generator = generatorAt(start.getTime() + 29 * DAY_MS, 30);
    expect(generator.loadRecentWeeks(12)[0]!.totalCostUsd).toBe(3);
  });

  it('serves the rebuilt week and keeps the old file readable when the write fails', () => {
    if (process.getuid?.() === 0) return; // root bypasses permission checks
    saveMidweek();
    saveOn('fri', 4);
    const before = readFileSync(weekFile(), 'utf-8');
    chmodSync(join(tmpDir, 'weekly_summaries'), 0o500);
    try {
      expect(generatorAt(settled).loadRecentWeeks(12)[0]!.totalCostUsd).toBe(3);
      expect(readFileSync(weekFile(), 'utf-8')).toBe(before);
    } finally {
      chmodSync(join(tmpDir, 'weekly_summaries'), 0o700);
    }
  });

  it('serves the saved week when loading sessions fails', () => {
    saveMidweek();
    jest.spyOn(store, 'loadAllSessions').mockImplementation(() => {
      throw new Error('EIO');
    });

    expect(generatorAt(settled).loadRecentWeeks(12)[0]!.totalCostUsd).toBe(2);
    expect(onDisk().totalCostUsd).toBe(2);
  });

  it('skips an unreadable file and still rebuilds the others', () => {
    saveMidweek();
    saveOn('fri', 4);
    writeFileSync(weekFile('2026-W15'), 'NOT VALID JSON');

    const weeks = generatorAt(settled).loadRecentWeeks(12);
    expect(weeks.map((w) => [w.week, w.totalCostUsd])).toEqual([[WEEK, 3]]);
  });

  it('loads sessions once for all stale weeks, and not again', () => {
    for (const week of ['2026-W14', '2026-W15', WEEK]) {
      saveOn(`${week}-a`, 0, 1, week);
      generatorAt(getWeekDateRange(week).start.getTime() + DAY_MS).generate(week);
      saveOn(`${week}-b`, 4, 1, week);
    }
    const load = jest.spyOn(store, 'loadAllSessions');

    const first = generatorAt(settled).loadRecentWeeks(12);
    expect(first.map((w) => w.totalCostUsd)).toEqual([2, 2, 2]);
    expect(load).toHaveBeenCalledTimes(1);
    generatorAt(settled + DAY_MS).loadRecentWeeks(12);
    expect(load).toHaveBeenCalledTimes(1);
  });

  it('gives the same week whichever of two servers rebuilds it', () => {
    saveMidweek();
    saveOn('fri', 4);
    const a = generatorAt(settled).loadRecentWeeks(12)[0];
    writeFileSync(weekFile(), JSON.stringify({ ...onDisk(), version: undefined }));
    const b = generatorAt(settled).loadRecentWeeks(12)[0];

    expect(b).toEqual(a);
    expect(onDisk()).toEqual(a);
  });

  it('getWeek rebuilds a stale week', () => {
    saveMidweek();
    saveOn('fri', 4);

    expect(generatorAt(settled).getWeek(WEEK).totalCostUsd).toBe(3);
    expect(onDisk().totalCostUsd).toBe(3);
  });
});

describe('WeeklySummaryGenerator and resumed sessions', () => {
  const HOUR_MS = 3_600_000;
  // Wednesday noon UTC, the same local date in almost every zone.
  const midweek = (week: string) => getWeekDateRange(week).start.getTime() + 2.5 * 86_400_000;
  const calls = (at: number, n: number) =>
    Array.from({ length: n }, (_, i) => ({
      timestamp: at + i * 60_000,
      toolName: 'Grep',
      durationMs: null,
      success: true,
    }));

  // One session active in each listed week, with `parts[i]` dollars and calls there.
  function saveResumed(weeks: string[], parts: number[], overrides = {}) {
    const store = new SessionStore({ storagePath: tmpDir });
    const times = weeks.map(midweek);
    const total = parts.reduce((a, b) => a + b, 0);
    saveAsWriter(
      store,
      makeSummary({
        sessionId: 'resumed',
        startTime: times[0]!,
        endTime: times[times.length - 1]! + HOUR_MS,
        durationMs: times[times.length - 1]! + HOUR_MS - times[0]!,
        estimatedCostUsd: total,
        costByDayUsd: Object.fromEntries(times.map((t, i) => [localDateKey(t), parts[i]!])),
        toolCallCount: total,
        toolBreakdown: { Grep: total },
        timeline: times.flatMap((t, i) => calls(t, parts[i]!)),
        taskCount: total,
        efficiencyScore: 0.5,
        ...overrides,
      }),
    );
    return new WeeklySummaryGenerator({ storagePath: tmpDir, sessionStore: store });
  }

  it('counts only the part of a resumed session inside each week', () => {
    const generator = saveResumed(['2026-W15', '2026-W16'], [3, 1]);

    const w16 = generator.generate('2026-W16');
    expect(w16.sessionCount).toBe(1);
    expect(w16.totalCostUsd).toBe(1);
    expect(w16.totalToolCalls).toBe(1);
    expect(w16.toolBreakdown).toEqual({ Grep: 1 });
    expect(w16.totalTasksCompleted).toBe(1);
    expect(w16.perDeveloper['alice']!.totalCostUsd).toBe(1);

    const w15 = generator.generate('2026-W15');
    expect(w15.totalCostUsd).toBe(3);
    expect(w15.totalToolCalls).toBe(3);
    expect(w15.totalTasksCompleted).toBe(3);
  });

  it('scales counts kept without a day split by the cost share, and rounds them once', () => {
    const store = new SessionStore({ storagePath: tmpDir });
    const [w15, w16] = [midweek('2026-W15'), midweek('2026-W16')];
    // $1 of $4 in W16, so its other counts scale by 0.25. Its timeline kept 2 of 6 calls.
    saveAsWriter(
      store,
      makeSummary({
        sessionId: 'resumed',
        startTime: w15,
        endTime: w16 + HOUR_MS,
        estimatedCostUsd: 4,
        costByDayUsd: { [localDateKey(w15)]: 3, [localDateKey(w16)]: 1 },
        toolCallCount: 6,
        toolBreakdown: { Grep: 5, Read: 1 },
        timeline: [...calls(w15, 1), ...calls(w16, 1)],
        taskCount: 2,
        testRunCount: 4,
        testPassCount: 4,
        efficiencyScore: 0.2,
      }),
    );
    saveAsWriter(
      store,
      makeSummary({
        sessionId: 'fresh',
        startTime: w16,
        estimatedCostUsd: 1,
        costByDayUsd: { [localDateKey(w16)]: 1 },
        toolCallCount: 1,
        toolBreakdown: { Read: 1 },
        timeline: calls(w16, 1),
        taskCount: 1,
        testRunCount: 1,
        testPassCount: 0,
      }),
    );

    const summary = new WeeklySummaryGenerator({
      storagePath: tmpDir,
      sessionStore: store,
    }).generate('2026-W16');
    expect(summary.totalCostUsd).toBe(2);
    // 6 × 0.25 + 1 = 2.5 calls, 2 × 0.25 + 1 = 1.5 tasks.
    expect(summary.totalToolCalls).toBe(3);
    expect(summary.toolBreakdown).toEqual({ Grep: 1, Read: 1 });
    expect(summary.totalTasksCompleted).toBe(2);
    // 4 × 0.25 + 1 = 2 test runs, 4 × 0.25 + 0 = 1 passed.
    expect(summary.taskSuccessRate).toBe(0.5);
    // 0.2 × 0.25 + 0.75 × 1 over 1.25.
    expect(summary.avgEfficiencyScore).toBe(0.64);
  });

  it("counts each tool's calls inside the week from the session's timeline", () => {
    const store = new SessionStore({ storagePath: tmpDir });
    const [w15, w16] = [midweek('2026-W15'), midweek('2026-W16')];
    const call = (timestamp: number, toolName: string) => ({
      timestamp,
      toolName,
      durationMs: null,
      success: true,
    });
    saveAsWriter(
      store,
      makeSummary({
        sessionId: 'resumed',
        startTime: w15,
        endTime: w16 + HOUR_MS,
        estimatedCostUsd: 2,
        costByDayUsd: { [localDateKey(w15)]: 1, [localDateKey(w16)]: 1 },
        toolCallCount: 4,
        toolBreakdown: { Read: 2, Edit: 1, Bash: 1 },
        timeline: [
          call(w15, 'Read'),
          call(w15 + 1, 'Read'),
          call(w16, 'Edit'),
          call(w16 + 1, 'Bash'),
        ],
      }),
    );

    const generator = new WeeklySummaryGenerator({ storagePath: tmpDir, sessionStore: store });
    expect(generator.generate('2026-W16').toolBreakdown).toEqual({ Edit: 1, Bash: 1 });
    expect(generator.generate('2026-W15').toolBreakdown).toEqual({ Read: 2 });
  });

  it('scales anti-patterns by the share of the session in the week', () => {
    const generator = saveResumed(['2026-W15', '2026-W16'], [20, 1], {
      antiPatterns: Array.from({ length: 10 }, () => ({ type: 'thrashing' })),
    });

    // 10 × 1/21 and 10 × 20/21.
    expect(generator.generate('2026-W16').antiPatternCounts).toEqual({ thrashing: 0.48 });
    expect(generator.generate('2026-W15').antiPatternCounts).toEqual({ thrashing: 9.52 });
  });

  it('gives a session resumed twice each week only its own part', () => {
    const generator = saveResumed(['2026-W14', '2026-W15', '2026-W16'], [1, 2, 3]);

    expect(
      ['2026-W14', '2026-W15', '2026-W16'].map((w) => generator.generate(w).totalCostUsd),
    ).toEqual([1, 2, 3]);
    expect(generator.generate('2026-W17').sessionCount).toBe(0);
  });
});
