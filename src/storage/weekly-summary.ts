/**
 * Weekly Summary Generation — aggregates session data into weekly reports.
 *
 * `WeeklySummaryGenerator` loads all sessions from a given ISO week,
 * computes aggregate stats (total cost, tool usage, task completion, etc.),
 * and writes a summary file to `weekly_summaries/{weekId}.json`.
 *
 * ISO week helpers use Monday as the first day of the week.
 */

import {
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  renameSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { join } from 'node:path';
import { createLogger } from '../core/index.js';
import { redactTokens } from '../redaction-patterns.js';
import type { SessionStore } from './session-store.js';
import {
  loadSessionsActiveIn,
  windowedSessions,
  type ActivityWindow,
  type WindowedSession,
} from './session-window.js';
import { getPlatformVisibilityMap } from '../platforms/platform-registry.js';
import type { PlatformVisibilityLevel } from '../platforms/types.js';

const logger = createLogger('weekly-summary');

/** Bump when a change to the totals would change a saved week. A file without it is older. */
const TOTALS_VERSION = 1;
/** How long after a week ends a session write for it may still land. */
const SETTLE_MS = 60 * 60 * 1000;
const DAY_MS = 86_400_000;

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

export interface DeveloperWeeklyStats {
  readonly sessionCount: number;
  readonly totalCostUsd: number;
  readonly avgEfficiencyScore: number | null;
  readonly totalToolCalls: number;
  readonly toolBreakdown: Record<string, number>;
  readonly totalTasksCompleted: number;
  readonly taskSuccessRate: number | null;
  readonly antiPatternCounts: Record<string, number>;
}

export interface PlatformWeeklyStats extends DeveloperWeeklyStats {
  readonly visibilityLevel: PlatformVisibilityLevel;
}

export interface WeeklySummary {
  readonly week: string;
  /** The totals logic that built it. Files saved by older builds have none. */
  readonly version?: number;
  readonly generatedAt: number;
  readonly developers: string[];
  readonly sessionCount: number;
  readonly totalCostUsd: number;
  readonly avgCostPerSession: number;
  readonly avgEfficiencyScore: number | null;
  readonly totalToolCalls: number;
  readonly toolBreakdown: Record<string, number>;
  readonly totalTasksCompleted: number;
  readonly taskSuccessRate: number | null;
  readonly antiPatternCounts: Record<string, number>;
  readonly perDeveloper: Record<string, DeveloperWeeklyStats>;
  readonly perPlatform: Record<string, PlatformWeeklyStats>;
}

// ---------------------------------------------------------------------------
// ISO week helpers
// ---------------------------------------------------------------------------

/**
 * Compute the ISO week identifier for a date (e.g., "2026-W16").
 * ISO weeks start on Monday.
 */
export function getIsoWeekId(date: Date): string {
  const d = new Date(Date.UTC(date.getFullYear(), date.getMonth(), date.getDate()));
  // Set to nearest Thursday: current date + 4 - current day number (Mon=1, Sun=7)
  const dayNum = d.getUTCDay() || 7;
  d.setUTCDate(d.getUTCDate() + 4 - dayNum);
  const yearStart = new Date(Date.UTC(d.getUTCFullYear(), 0, 1));
  const weekNo = Math.ceil(((d.getTime() - yearStart.getTime()) / 86_400_000 + 1) / 7);
  return `${d.getUTCFullYear()}-W${String(weekNo).padStart(2, '0')}`;
}

// UTC-safe mirror of getIsoWeekId(), used only to validate dates already
// computed via UTC arithmetic below. getIsoWeekId() itself intentionally
// reads local calendar fields (correct for the caller-supplied wall-clock
// dates it's used with elsewhere in this file) — reusing it here would make
// this validation depend on the server's local timezone.
function getUtcIsoWeekId(date: Date): string {
  const d = new Date(Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), date.getUTCDate()));
  const dayNum = d.getUTCDay() || 7;
  d.setUTCDate(d.getUTCDate() + 4 - dayNum);
  const yearStart = new Date(Date.UTC(d.getUTCFullYear(), 0, 1));
  const weekNo = Math.ceil(((d.getTime() - yearStart.getTime()) / 86_400_000 + 1) / 7);
  return `${d.getUTCFullYear()}-W${String(weekNo).padStart(2, '0')}`;
}

/**
 * Compute the date range for an ISO week: local Monday 00:00 up to the next
 * local Monday, so it holds whole local days, as `getIsoWeekId` and
 * `costByDayUsd` count them.
 */
export function getWeekDateRange(weekId: string): { start: Date; end: Date } {
  const match = weekId.match(/^(\d{4})-W(\d{2})$/);
  if (!match) throw new Error(`Invalid week ID: ${weekId}`);

  const year = parseInt(match[1]!, 10);
  const week = parseInt(match[2]!, 10);

  // Jan 4 is always in week 1 of the ISO year
  const jan4 = new Date(Date.UTC(year, 0, 4));
  const dayNum = jan4.getUTCDay() || 7;
  // Monday of week 1
  const week1Monday = new Date(jan4.getTime());
  week1Monday.setUTCDate(jan4.getUTCDate() - (dayNum - 1));

  // Monday of target week
  const targetMonday = new Date(week1Monday.getTime());
  targetMonday.setUTCDate(week1Monday.getUTCDate() + (week - 1) * 7);

  // Reject week IDs whose year has no such ISO week (e.g. "2025-W53" when
  // 2025 only has 52) by round-tripping the computed Monday back through
  // the ISO week calculation — a genuine week reproduces the ID it was given.
  if (getUtcIsoWeekId(targetMonday) !== weekId) {
    throw new Error(`Invalid week ID: ${weekId} (year ${year} has no such ISO week)`);
  }

  // Half-open, [start, end), ending at the next Monday's local midnight.
  const [y, m, d] = [
    targetMonday.getUTCFullYear(),
    targetMonday.getUTCMonth(),
    targetMonday.getUTCDate(),
  ];
  return { start: new Date(y, m, d), end: new Date(y, m, d + 7) };
}

/** The ISO week as a window. */
export function weekWindow(weekId: string): ActivityWindow {
  const { start, end } = getWeekDateRange(weekId);
  return { startMs: start.getTime(), endMs: end.getTime() };
}

// ---------------------------------------------------------------------------
// WeeklySummaryGenerator
// ---------------------------------------------------------------------------

/**
 * What a saved week needs. `fresh` was built after the week settled by this
 * totals logic or a newer one. `open` weeks can still change. `kept` weeks may have lost
 * session files to retention, so rebuilding them would undercount. `stale`
 * weeks can be rebuilt whole.
 */
type SavedWeekState = 'fresh' | 'open' | 'kept' | 'stale';

export class WeeklySummaryGenerator {
  private readonly summariesDir: string;
  private readonly sessionStore: SessionStore;
  private readonly retainMs: number | null;
  private readonly now: () => number;

  constructor(options: {
    storagePath: string;
    sessionStore: SessionStore;
    /** Session retention, as `runRetentionSweep` applies it. */
    retainSessionsDays?: number | null;
    now?: () => number;
  }) {
    this.summariesDir = join(options.storagePath, 'weekly_summaries');
    this.sessionStore = options.sessionStore;
    const days = options.retainSessionsDays ?? null;
    this.retainMs = days !== null && days > 0 ? days * DAY_MS : null;
    this.now = options.now ?? Date.now;
  }

  /**
   * Retention deletes a session file once its last write is older than the
   * retention period. A session active in a week was written after the week
   * started, so a week that started inside the period still has all of them.
   */
  private stateOf(summary: WeeklySummary, nowMs: number): SavedWeekState {
    const { startMs, endMs } = weekWindow(summary.week);
    const settledMs = endMs + SETTLE_MS;
    // A newer version counts as current, so servers of two versions that share
    // the files do not rebuild each other's weeks.
    const current = (summary.version ?? 0) >= TOTALS_VERSION;
    if (current && summary.generatedAt >= settledMs) return 'fresh';
    if (nowMs < settledMs) return 'open';
    if (this.retainMs !== null && startMs < nowMs - this.retainMs) return 'kept';
    return 'stale';
  }

  /** Rebuilds the stale weeks from one load of their sessions, and saves them. */
  private refreshed(summaries: WeeklySummary[]): WeeklySummary[] {
    const nowMs = this.now();
    try {
      const stale = summaries.filter((s) => {
        try {
          return this.stateOf(s, nowMs) === 'stale';
        } catch {
          return false; // not a valid ISO week, so nothing to rebuild it from
        }
      });
      if (stale.length === 0) return summaries;
      const windows = stale.map((s) => weekWindow(s.week));
      const sessions = loadSessionsActiveIn((o) => this.sessionStore.loadAllSessions(o), {
        startMs: Math.min(...windows.map((w) => w.startMs)),
        endMs: Math.max(...windows.map((w) => w.endMs)),
      }).map((w) => w.session);
      const rebuilt = new Map(
        stale.map((s, i) => [
          s.week,
          this.save(aggregateSessions(s.week, windowedSessions(sessions, windows[i]!), nowMs)),
        ]),
      );
      return summaries.map((s) => rebuilt.get(s.week) ?? s);
    } catch (err) {
      logger.warn('Failed to refresh weekly summaries; serving the saved ones', {
        error: String(err),
      });
      return summaries;
    }
  }

  /** The saved week when it is final or must be kept, else a newly generated one. */
  getWeek(weekId: string): WeeklySummary {
    // generate() rejects a malformed id, so it never reaches a file path here.
    const saved = /^\d{4}-W\d{2}$/.test(weekId) ? this.read(`${weekId}.json`) : null;
    const state = saved?.week === weekId ? this.stateOf(saved, this.now()) : null;
    return saved && (state === 'fresh' || state === 'kept') ? saved : this.generate(weekId);
  }

  private read(file: string): WeeklySummary | null {
    try {
      return JSON.parse(readFileSync(join(this.summariesDir, file), 'utf-8')) as WeeklySummary;
    } catch {
      return null;
    }
  }

  generate(weekId: string, options: { persist?: boolean } = {}): WeeklySummary {
    // defense-in-depth — reject non-conforming weekIds before filepath construction
    if (!/^\d{4}-W\d{2}$/.test(weekId)) {
      throw new Error(`Invalid weekId format: "${weekId}". Expected YYYY-Wnn.`);
    }
    const weekSessions = loadSessionsActiveIn(
      (o) => this.sessionStore.loadAllSessions(o),
      weekWindow(weekId),
    );

    const summary = aggregateSessions(weekId, weekSessions, this.now());
    return options.persist === false ? summary : this.save(summary);
  }

  /** Writes the summary through a temp file, so a failed write leaves the old file whole. */
  private save(summary: WeeklySummary): WeeklySummary {
    const weekId = summary.week;
    if (!existsSync(this.summariesDir)) {
      mkdirSync(this.summariesDir, { recursive: true, mode: 0o700 });
    }

    const filepath = join(this.summariesDir, `${weekId}.json`);
    const tmpFilepath = `${filepath}.tmp-${process.pid}`;
    try {
      writeFileSync(tmpFilepath, JSON.stringify(summary, null, 2) + '\n', { mode: 0o600 });
      renameSync(tmpFilepath, filepath);
      logger.debug('Weekly summary generated', { weekId, sessions: summary.sessionCount });
    } catch (err) {
      logger.error('Failed to write weekly summary to disk', { weekId, error: String(err) });
      try {
        unlinkSync(tmpFilepath);
      } catch {
        // tmp file may not have been created yet — nothing to clean up
      }
      // Return the in-memory summary even if the write fails so callers still get data
    }

    return summary;
  }

  getLatest(): WeeklySummary | null {
    if (!existsSync(this.summariesDir)) return null;

    // Only include zero-padded filenames (YYYY-Wnn.json); older non-padded
    // files (e.g. 2026-W9.json) sort incorrectly and are excluded.
    const files = readdirSync(this.summariesDir)
      .filter((f) => /^\d{4}-W\d{2}\.json$/.test(f))
      .sort();

    // Try newest-first; a single corrupted "latest" file shouldn't blind
    // callers to every older, still-valid summary.
    for (let i = files.length - 1; i >= 0; i--) {
      const file = files[i]!;
      const summary = this.read(file);
      if (summary) return this.refreshed([summary])[0]!;
      logger.warn('Failed to read weekly summary; trying next-most-recent', { file });
    }

    return null;
  }

  checkAndGenerateLastWeek(): WeeklySummary | null {
    const lastWeekDate = new Date(Date.now() - 7 * 86_400_000);
    const lastWeekId = getIsoWeekId(lastWeekDate);

    const filepath = join(this.summariesDir, `${lastWeekId}.json`);
    if (existsSync(filepath)) {
      return null;
    }

    return this.generate(lastWeekId);
  }

  loadRecentWeeks(count: number): WeeklySummary[] {
    if (!existsSync(this.summariesDir)) return [];

    const files = readdirSync(this.summariesDir)
      .filter((f) => /^\d{4}-W\d{2}\.json$/.test(f))
      .sort()
      .reverse() // newest first
      .slice(0, count);

    const results: WeeklySummary[] = [];
    for (const file of files) {
      const summary = this.read(file);
      if (summary) results.push(summary);
      else logger.warn('Skipping unreadable weekly summary', { file });
    }

    return this.refreshed(results);
  }
}

// ---------------------------------------------------------------------------
// Aggregation
// ---------------------------------------------------------------------------

/**
 * Sums each session's part of the week. Cost and tool calls come from the
 * session's in-window share, and the other counts and efficiency scale by its weight.
 */
function aggregateSessions(
  weekId: string,
  sessions: readonly WindowedSession[],
  generatedAt: number,
): WeeklySummary {
  const perDeveloper = new Map<string, WindowedSession[]>();
  const perPlatform = new Map<string, WindowedSession[]>();

  for (const windowed of sessions) {
    const { session } = windowed;
    const existing = perDeveloper.get(session.developer) ?? [];
    existing.push(windowed);
    perDeveloper.set(session.developer, existing);

    const platform = session.platform ?? 'claude-code';
    const existingPlatform = perPlatform.get(platform) ?? [];
    existingPlatform.push(windowed);
    perPlatform.set(platform, existingPlatform);
  }

  const devStats: Record<string, DeveloperWeeklyStats> = {};
  for (const [developer, devSessions] of perDeveloper) {
    devStats[developer] = aggregateDeveloperSessions(devSessions);
  }

  // Conservative fallback for a platform string not among the known adapters
  // (shouldn't happen in practice — only the 9 registered adapters ever
  // write session.platform) — assume the least-trusting visibility level
  // rather than overstating instrumentation coverage.
  const visibilityMap = getPlatformVisibilityMap();
  const platformStats: Record<string, PlatformWeeklyStats> = {};
  for (const [platform, platformSessions] of perPlatform) {
    platformStats[platform] = {
      ...aggregateDeveloperSessions(platformSessions),
      visibilityLevel: visibilityMap.get(platform) ?? 'mcp-tools-only',
    };
  }

  const totals = aggregateDeveloperSessions(sessions);
  return {
    week: weekId,
    version: TOTALS_VERSION,
    generatedAt,
    developers: [...perDeveloper.keys()].sort(),
    ...totals,
    avgCostPerSession: sessions.length > 0 ? round(totals.totalCostUsd / sessions.length, 4) : 0,
    perDeveloper: devStats,
    perPlatform: platformStats,
  };
}

function aggregateDeveloperSessions(sessions: readonly WindowedSession[]): DeveloperWeeklyStats {
  let totalCostUsd = 0;
  let totalToolCalls = 0;
  let totalTasksCompleted = 0;
  let totalTestsRun = 0;
  let totalTestsPassed = 0;
  let efficiencySum = 0;
  let efficiencyCount = 0;
  // null-proto accumulators — prevent prototype pollution from disk-sourced keys
  const toolBreakdown = Object.create(null) as Record<string, number>;
  const antiPatternCounts = Object.create(null) as Record<string, number>;

  for (const { session, share } of sessions) {
    totalCostUsd += share.costUsd;
    totalToolCalls += share.toolCalls;
    totalTasksCompleted += session.taskCount * share.weight;
    totalTestsRun += session.testRunCount * share.weight;
    totalTestsPassed += session.testPassCount * share.weight;

    if (session.efficiencyScore !== null) {
      efficiencySum += session.efficiencyScore * share.weight;
      efficiencyCount += share.weight;
    }

    // A file from an older build can hold a key in a tool name.
    for (const [tool, count] of Object.entries(share.toolBreakdown)) {
      const name = redactTokens(tool);
      toolBreakdown[name] = (toolBreakdown[name] ?? 0) + count;
    }

    for (const ap of session.antiPatterns) {
      antiPatternCounts[ap.type] = (antiPatternCounts[ap.type] ?? 0) + share.weight;
    }
  }

  for (const tool of Object.keys(toolBreakdown)) {
    toolBreakdown[tool] = Math.round(toolBreakdown[tool]!);
  }
  for (const type of Object.keys(antiPatternCounts)) {
    antiPatternCounts[type] = round(antiPatternCounts[type]!, 2);
    if (antiPatternCounts[type] === 0) delete antiPatternCounts[type];
  }

  return {
    sessionCount: sessions.length,
    totalCostUsd: round(totalCostUsd, 4),
    avgEfficiencyScore: efficiencyCount > 0 ? round(efficiencySum / efficiencyCount, 3) : null,
    totalToolCalls: Math.round(totalToolCalls),
    toolBreakdown,
    totalTasksCompleted: Math.round(totalTasksCompleted),
    taskSuccessRate:
      totalTestsRun > 0 ? round(Math.min(1, totalTestsPassed / totalTestsRun), 3) : null,
    antiPatternCounts,
  };
}

function round(value: number, decimals: number): number {
  const factor = Math.pow(10, decimals);
  return Math.round(value * factor) / factor;
}
