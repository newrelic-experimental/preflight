import { localEndOfDay } from '../lib/date.js';
import type { SessionOutcomeRecord } from '../metrics/instruction-drift-tracker.js';
import {
  hasAttributableActivity,
  sessionSummaryToDriftRecord,
  type AttributableActivity,
  type FullSessionSummary,
  type LoadSessionsOptions,
  type SessionStore,
} from './session-store.js';

const DAY_MS = 86_400_000;

/** A half-open span of wall-clock time, `[startMs, endMs)`. */
export interface ActivityWindow {
  readonly startMs: number;
  readonly endMs: number;
}

type WindowSource = Pick<
  FullSessionSummary,
  | 'startTime'
  | 'endTime'
  | 'durationMs'
  | 'toolCallCount'
  | 'estimatedCostUsd'
  | 'costByDayUsd'
  | 'timeline'
> &
  Partial<Pick<FullSessionSummary, 'toolBreakdown'>> &
  AttributableActivity;

/** The part of one session's activity that falls inside a window. */
export interface WindowShare {
  /** Share of the session's cost in the window, in [0, 1]. Scales any total kept without a day split. */
  readonly weight: number;
  readonly costUsd: number;
  /** The in-window part of each day in `costByDayUsd`; empty when the session has no day map. */
  readonly costByDayUsd: Readonly<Record<string, number>>;
  /** Timeline calls in the window, or `toolCallCount * weight` when the timeline dropped calls. */
  readonly toolCalls: number;
  /** `toolCalls` by tool name, counted the same way. */
  readonly toolBreakdown: Readonly<Record<string, number>>;
}

/** The last `days` local calendar days, today included, as History counts them. */
export function lastDaysWindow(nowMs: number, days: number): ActivityWindow {
  const start = new Date(nowMs);
  start.setDate(start.getDate() - (days - 1));
  start.setHours(0, 0, 0, 0);
  return { startMs: start.getTime(), endMs: Infinity };
}

export interface WindowedSession {
  readonly session: FullSessionSummary;
  readonly share: WindowShare;
}

// The deserializer maps a missing endTime to 0. Treat that, or an end before
// the start, as unknown rather than as an end before the window, and never end
// before the last recorded call.
export function lastActivityMs(s: WindowSource): number {
  const end = s.endTime >= s.startTime ? s.endTime : s.startTime + (s.durationMs ?? 0);
  return (s.timeline ?? []).reduce((last, t) => Math.max(last, t.timestamp), end);
}

function overlapMs(a0: number, a1: number, b0: number, b1: number): number {
  return Math.max(0, Math.min(a1, b1) - Math.max(a0, b0));
}

export function dayStartOfKey(key: string): number {
  const [y, m, d] = key.split('-').map(Number);
  return new Date(y, m - 1, d).getTime();
}

/**
 * Splits a session's cost and tool calls at the window's edges. Cost comes
 * from the per-day map, and a day the window cuts is split by its tool calls,
 * or by elapsed time when it has none. A session without the map splits its
 * whole cost the same way, unless it has no calls, subagent cost or timeline.
 * Then nothing dates its cost, so the window it started in takes it all.
 */
export function windowShare(s: WindowSource, w: ActivityWindow): WindowShare {
  const start = s.startTime;
  const last = lastActivityMs(s);
  const lifetimeUsd = Math.max(0, s.estimatedCostUsd ?? 0);
  const whole: WindowShare = {
    weight: 1,
    costUsd: lifetimeUsd,
    costByDayUsd: s.costByDayUsd ?? {},
    toolCalls: s.toolCallCount,
    toolBreakdown: s.toolBreakdown ?? {},
  };
  if (s.costByDayUsd === undefined && !hasAttributableActivity(s)) {
    return start >= w.startMs && start < w.endMs
      ? whole
      : { weight: 0, costUsd: 0, costByDayUsd: {}, toolCalls: 0, toolBreakdown: {} };
  }
  // Cost can be booked to a day outside the session's recorded span, such as
  // a turn before the tracker started, so a span inside the window is not enough.
  const daysInWindow = Object.keys(s.costByDayUsd ?? {}).every((day) => {
    const dayStart = dayStartOfKey(day);
    return dayStart >= w.startMs && localEndOfDay(dayStart) <= w.endMs;
  });
  if (start >= w.startMs && last < w.endMs && daysInWindow) return whole;

  const timeline = s.timeline ?? [];
  const inWindow = (ts: number): boolean => ts >= w.startMs && ts < w.endMs;
  const shareIn = (from: number, to: number): number => {
    let calls = 0;
    let callsIn = 0;
    for (const t of timeline) {
      if (t.timestamp < from || t.timestamp >= to) continue;
      calls++;
      if (inWindow(t.timestamp)) callsIn++;
    }
    if (calls > 0) return callsIn / calls;
    const active = overlapMs(start, last, from, to);
    if (active > 0) {
      return overlapMs(start, last, Math.max(from, w.startMs), Math.min(to, w.endMs)) / active;
    }
    // Cost can land on a day the recorded span misses, such as a reply after
    // the last tool call that crosses midnight. Spread it over that day.
    return Number.isFinite(to - from) ? overlapMs(from, to, w.startMs, w.endMs) / (to - from) : 0;
  };

  const costByDayUsd: Record<string, number> = {};
  for (const [day, usd] of Object.entries(s.costByDayUsd ?? {})) {
    const dayStart = dayStartOfKey(day);
    const inWindowUsd = usd * shareIn(dayStart, localEndOfDay(dayStart));
    if (inWindowUsd !== 0) costByDayUsd[day] = inWindowUsd;
  }
  const costUsd =
    s.costByDayUsd === undefined
      ? lifetimeUsd * shareIn(-Infinity, Infinity)
      : Object.values(costByDayUsd).reduce((sum, usd) => sum + usd, 0);
  const weight =
    lifetimeUsd > 0 ? Math.min(1, costUsd / lifetimeUsd) : shareIn(-Infinity, Infinity);
  // null-proto: tool names come from disk.
  const toolBreakdown = Object.create(null) as Record<string, number>;
  if (timeline.length >= s.toolCallCount) {
    for (const t of timeline) {
      if (inWindow(t.timestamp)) toolBreakdown[t.toolName] = (toolBreakdown[t.toolName] ?? 0) + 1;
    }
  } else {
    for (const [tool, n] of Object.entries(s.toolBreakdown ?? {})) toolBreakdown[tool] = n * weight;
  }
  const toolCalls =
    timeline.length >= s.toolCallCount
      ? timeline.filter((t) => inWindow(t.timestamp)).length
      : s.toolCallCount * weight;
  return { weight, costUsd, costByDayUsd, toolCalls, toolBreakdown };
}

/** The session with its cost, and the share of its outcome, cut to the window's part. */
export function inWindowCost({
  session,
  share,
}: WindowedSession): FullSessionSummary & { readonly outcomeShare: number } {
  return { ...session, estimatedCostUsd: share.costUsd, outcomeShare: share.weight };
}

/** A session counted whole, for a view with no window. */
export function wholeSession(session: FullSessionSummary): WindowedSession {
  return {
    session,
    share: {
      weight: 1,
      costUsd: session.estimatedCostUsd ?? 0,
      costByDayUsd: session.costByDayUsd ?? {},
      toolCalls: session.toolCallCount,
      toolBreakdown: session.toolBreakdown,
    },
  };
}

/**
 * The sessions with activity in the window, each with its in-window share. A
 * session counts when it started in the window or has cost or calls inside it.
 */
export function windowedSessions(
  sessions: readonly FullSessionSummary[],
  w: ActivityWindow,
): WindowedSession[] {
  return sessions.flatMap((session) => {
    const share = windowShare(session, w);
    const startedIn = session.startTime >= w.startMs && session.startTime < w.endMs;
    return startedIn || share.costUsd > 0 || share.toolCalls > 0 ? [{ session, share }] : [];
  });
}

/**
 * Loads the sessions with activity in the window. A resumed session keeps its
 * start-date filename, so a file is read when that date is in the window or
 * when it was written after the window opened.
 */
export function loadSessionsActiveIn(
  loadAllSessions: (options: LoadSessionsOptions) => readonly FullSessionSummary[],
  w: ActivityWindow,
): WindowedSession[] {
  // Filename dates are UTC, so reach back a day to cover any local offset.
  const sessions = loadAllSessions({
    since: new Date(w.startMs - DAY_MS),
    includeModifiedSince: new Date(w.startMs),
  });
  return windowedSessions(sessions, w);
}

/** The sessions with activity at or after `since`, or every session, whole, without it. */
export function loadSessionsActiveSince(
  loadAllSessions: (options: LoadSessionsOptions) => readonly FullSessionSummary[],
  since: Date | undefined,
): WindowedSession[] {
  return since
    ? loadSessionsActiveIn(loadAllSessions, { startMs: since.getTime(), endMs: Infinity })
    : loadAllSessions({}).map(wholeSession);
}

/** The drift records of the sessions with activity at or after `since`, each counted whole. */
export function loadDriftRecords(
  store: Pick<SessionStore, 'loadAllSessions'>,
  since: Date,
): SessionOutcomeRecord[] {
  return loadSessionsActiveSince((o) => store.loadAllSessions(o), since).flatMap(
    ({ session }) => sessionSummaryToDriftRecord(session) ?? [],
  );
}
