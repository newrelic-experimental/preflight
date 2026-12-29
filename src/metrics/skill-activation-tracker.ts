import { randomUUID } from 'node:crypto';

import { BoundedMap } from '../lib/bounded-map.js';
import { canonicalPlatformName } from '../platforms/platform-names.js';
import type { SkillStamp, ToolCallRecord } from '../storage/types.js';
import { DEFAULT_IDLE_TIMEOUT_MS } from './task-detector.js';
import type { Resettable } from './tracker-contracts.js';

const NULL_SESSION_KEY = '__no_session__';
const MAIN_AGENT_KEY = '';
const DEFAULT_MAX_SESSIONS = 50;
/** Sessions the session cap evicted while a run was open, kept so the run survives. */
const MAX_EVICTED_SESSIONS_WITH_RUNS = 1000;
const MAX_AGENTS_PER_SESSION = 100;
const MAX_STARTED_CALLS = 2000;
const MAX_RUN_CHANGES = 32;

export interface SkillActivationMetrics {
  /** Every open run, main agent and subagents, across the sessions in view. */
  readonly openRuns: readonly SkillStamp[];
}

export interface SkillRunOpenContext {
  readonly sessionId: string | null;
  readonly timestamp: number | undefined;
  readonly platform?: string;
  /** The subagent whose Skill call opened the run. Absent for the main agent. */
  readonly agentId?: string;
  /** The working directory the hook reported, for finding the skill's file. */
  readonly cwd?: string;
}

/** A main-agent run change: the run that is open from `at` until the next change. */
interface RunChange {
  readonly at: number;
  readonly stamp: SkillStamp | null;
}

/** A session's main-agent run changes, oldest first, for `runAt`. */
interface RunHistory {
  readonly changes: RunChange[];
  /**
   * False once a change was dropped or arrived without a timestamp, so a
   * timestamp before the first kept change can't be answered from the history.
   */
  complete: boolean;
}

/**
 * What the tracker keeps per session. Evicting a session with an open run
 * moves all of it to the evicted tier, and its next use moves it back.
 */
interface SessionRuns {
  /** Per agent; `null` pins a subagent that appeared outside any run. */
  readonly runs: Map<string, SkillStamp | null>;
  /** End of the session's latest call, for measuring idle gaps. */
  lastActivity?: number;
  /** Set once the session sends a prompt; idle gaps then no longer close its run. */
  prompted: boolean;
  /** The main agent's run changes, for `runAt`. */
  history?: RunHistory;
}

export interface SkillActivationTrackerOptions {
  /**
   * Called once for each newly created run. Not called when a same-skill
   * slash run absorbs its Skill call, nor when a subagent pins an existing run.
   */
  readonly onRunOpened?: (stamp: SkillStamp, ctx: SkillRunOpenContext) => void;
  /** Called when an idle gap closes the main agent's run, at the record that ended the gap. */
  readonly onRunIdleClosed?: (stamp: SkillStamp, timestamp: number) => void;
}

/**
 * Tracks the open skill run per session and per agent, so every tool call can
 * be stamped with the skill whose work it is. A run opens on a successful,
 * named `Skill` tool call or a `/<skill>` prompt and lasts until the next
 * prompt, an idle gap, or the next skill (last wins: there is no signal for a
 * nested skill returning, so the new run records the one it replaced as its
 * parent instead). A subagent keeps the run the main agent had open when its
 * spawning call started, once its transcript sidecar names that call, and
 * until then the run open when the subagent first appeared; later prompts,
 * idle gaps, and skills on the main agent don't move it. A main-agent call
 * whose start was seen keeps the run open at its start, since its record can
 * arrive after a later prompt. `runAt` looks up the main run open at a given
 * time, so a reply takes the run it was written in even when the prompt that
 * ends that run is read first.
 */
export class SkillActivationTracker implements Resettable {
  /** Sessions evicted with an open run; their open runs still count as open. */
  private readonly evictedWithRuns = new BoundedMap<string, SessionRuns>({
    maxEntries: MAX_EVICTED_SESSIONS_WITH_RUNS,
  });
  private readonly sessions = new BoundedMap<string, SessionRuns>({
    maxEntries: DEFAULT_MAX_SESSIONS,
    onEvict: (key, session) => {
      if (hasOpenRun(session)) this.evictedWithRuns.set(key, session);
    },
  });
  /** Runs a subagent's own Skill call opened, which a spawn pin must not replace. */
  private readonly subagentOpenedRuns = new WeakSet<SkillStamp>();
  /** The main agent's open run when each call started, by session and toolUseId. */
  private readonly runAtStart = new BoundedMap<string, SkillStamp | null>({
    maxEntries: MAX_STARTED_CALLS,
  });
  private readonly subagentAwaitingStart = new BoundedMap<string, string>({
    maxEntries: MAX_STARTED_CALLS,
  });

  constructor(private readonly options: SkillActivationTrackerOptions = {}) {}

  /** The session's state, created if absent, marked as the most recently used. */
  private sessionFor(sessionId: string | null | undefined): SessionRuns {
    const key = sessionId ?? NULL_SESSION_KEY;
    let session = this.sessions.get(key);
    if (session === undefined) {
      session = this.evictedWithRuns.peek(key) ?? { runs: new Map(), prompted: false };
      this.evictedWithRuns.delete(key);
      this.sessions.set(key, session);
    }
    return session;
  }

  /** The session's state, without touching its eviction order. */
  private peekSession(sessionId: string | null | undefined): SessionRuns | undefined {
    const key = sessionId ?? NULL_SESSION_KEY;
    return this.sessions.peek(key) ?? this.evictedWithRuns.peek(key);
  }

  /** Remembers the run open as a call starts, for its record to carry. */
  recordToolStart(
    sessionId: string | null | undefined,
    toolUseId: string,
    timestamp: number,
  ): void {
    const key = startKey(sessionId, toolUseId);
    const open = this.idleGapEnds(this.peekSession(sessionId), timestamp)
      ? null
      : this.openRun(sessionId);
    this.runAtStart.set(key, open);
    const agentId = this.subagentAwaitingStart.get(key);
    if (agentId === undefined) return;
    this.subagentAwaitingStart.delete(key);
    this.pin(sessionId, agentId, open);
  }

  recordToolCall(record: ToolCallRecord): SkillStamp | null {
    const session = this.sessionFor(record.sessionId);
    const { runs } = session;
    this.closeMainRunAfterIdleGap(session, record);
    const agentKey = record.agentId ?? MAIN_AGENT_KEY;
    if (agentKey !== MAIN_AGENT_KEY && !runs.has(agentKey)) {
      admitAgent(runs, agentKey, runs.get(MAIN_AGENT_KEY) ?? null);
    }
    const atStart =
      agentKey === MAIN_AGENT_KEY
        ? this.runAtStart.get(startKey(record.sessionId, record.toolUseId))
        : undefined;
    const open = atStart !== undefined ? atStart : (runs.get(agentKey) ?? null);
    // An interrupted or failed Skill call never loaded the skill, and the
    // orphan sweep can emit it after later prompts; neither should open a run.
    if (record.toolName === 'Skill' && record.skillName && record.success) {
      // Claude Code expands a slash-invoked skill itself; a Skill call naming
      // the same skill right after is the same invocation, not a second one.
      if (open?.source === 'slash' && open.name === record.skillName) return open;
      const stamp: SkillStamp = {
        name: record.skillName,
        source: 'tool',
        runId: randomUUID(),
        ...(open && { parentRunId: open.runId }),
      };
      runs.set(agentKey, stamp);
      if (agentKey === MAIN_AGENT_KEY) this.recordRunChange(session, record.timestamp, stamp);
      if (agentKey !== MAIN_AGENT_KEY) this.subagentOpenedRuns.add(stamp);
      this.options.onRunOpened?.(stamp, {
        sessionId: record.sessionId ?? null,
        timestamp: record.timestamp,
        ...(typeof record.platform === 'string' && { platform: record.platform }),
        ...(typeof record.cwd === 'string' && { cwd: record.cwd }),
        ...(agentKey !== MAIN_AGENT_KEY && { agentId: agentKey }),
      });
      return stamp;
    }
    return open;
  }

  /**
   * Pins a subagent to the run the main agent had open when the subagent's
   * spawning call started. A background subagent's first call can be
   * recorded after a later prompt, so the main run open then is not its
   * spawner. Replaces that guess, but not a run the subagent opened itself.
   * Called before that call's start is seen, the pin waits for it.
   */
  pinSubagent(sessionId: string | null | undefined, agentId: string, spawnToolUseId: string): void {
    const key = startKey(sessionId, spawnToolUseId);
    const spawnRun = this.runAtStart.get(key);
    if (spawnRun === undefined) this.subagentAwaitingStart.set(key, agentId);
    else this.pin(sessionId, agentId, spawnRun);
  }

  private pin(
    sessionId: string | null | undefined,
    agentId: string,
    spawnRun: SkillStamp | null,
  ): void {
    const { runs } = this.sessionFor(sessionId);
    const current = runs.get(agentId);
    if (current && this.subagentOpenedRuns.has(current)) return;
    if (runs.has(agentId)) runs.set(agentId, spawnRun);
    else admitAgent(runs, agentId, spawnRun);
  }

  /** Whether a subagent already has a run (or `null`) pinned, without touching eviction order. */
  hasAgent(sessionId: string | null | undefined, agentId: string): boolean {
    return this.peekSession(sessionId)?.runs.has(agentId) ?? false;
  }

  /** The run the main agent has open in a session, without touching the session's eviction order. */
  openRun(sessionId: string | null | undefined): SkillStamp | null {
    return this.peekSession(sessionId)?.runs.get(MAIN_AGENT_KEY) ?? null;
  }

  /**
   * Measures the gap from the end of the session's latest call. Only a
   * main-agent call can end it, since a subagent's silence is the main agent
   * waiting on that subagent.
   */
  private closeMainRunAfterIdleGap(session: SessionRuns, record: ToolCallRecord): void {
    if (session.prompted) return;
    const open = session.runs.get(MAIN_AGENT_KEY);
    if (
      open &&
      (record.agentId ?? MAIN_AGENT_KEY) === MAIN_AGENT_KEY &&
      this.idleGapEnds(session, record.timestamp)
    ) {
      session.runs.set(MAIN_AGENT_KEY, null);
      this.recordRunChange(session, record.timestamp, null);
      this.options.onRunIdleClosed?.(open, record.timestamp);
    }
    const end = record.timestamp + (record.durationMs ?? 0);
    if (session.lastActivity === undefined || end > session.lastActivity) {
      session.lastActivity = end;
    }
  }

  /** Whether main-agent activity at `timestamp` ends an idle gap in a session that has sent no prompt. */
  private idleGapEnds(session: SessionRuns | undefined, timestamp: number): boolean {
    if (session === undefined || session.prompted) return false;
    const last = session.lastActivity;
    return last !== undefined && timestamp - last > DEFAULT_IDLE_TIMEOUT_MS;
  }

  /** Closes the main agent's run and returns the slash run it opens, if any. */
  recordPrompt(
    sessionId: string | null | undefined,
    slashCommand: string | null,
    timestamp?: number,
    cwd?: string,
    platform?: string,
  ): SkillStamp | null {
    // A Kiro `/<name>` is a skill, a manual steering file or a built-in
    // command, and the prompt cannot say which. A skill load shows up as its
    // own tool call that does, so Kiro prompts never open a run.
    const stamp: SkillStamp | null =
      slashCommand && canonicalPlatformName(platform) !== 'kiro'
        ? { name: slashCommand, source: 'slash', runId: randomUUID() }
        : null;
    const session = this.sessionFor(sessionId);
    session.runs.set(MAIN_AGENT_KEY, stamp);
    this.recordRunChange(session, timestamp, stamp);
    session.prompted = true;
    if (stamp)
      this.options.onRunOpened?.(stamp, {
        sessionId: sessionId ?? null,
        timestamp,
        ...(cwd !== undefined && { cwd }),
        ...(platform !== undefined && { platform }),
      });
    return stamp;
  }

  /**
   * The main agent's run open in a session at `timestamp`, the time a report
   * was written. Falls back to the live run when no timestamp is given, or
   * when the recorded changes can't answer for that time.
   */
  runAt(sessionId: string | null | undefined, timestamp: number | undefined): SkillStamp | null {
    const history = this.peekSession(sessionId)?.history;
    if (timestamp === undefined || history === undefined) return this.openRun(sessionId);
    let i = history.changes.length - 1;
    while (i >= 0 && history.changes[i].at > timestamp) i--;
    if (i >= 0) return history.changes[i].stamp;
    return history.complete ? null : this.openRun(sessionId);
  }

  /** Keeps a session's main-agent run changes in time order, bounded to the most recent. */
  private recordRunChange(
    session: SessionRuns,
    at: number | undefined,
    stamp: SkillStamp | null,
  ): void {
    const history = (session.history ??= { changes: [], complete: true });
    if (at === undefined) {
      history.changes.splice(0);
      history.complete = false;
      return;
    }
    let i = history.changes.length;
    while (i > 0 && history.changes[i - 1].at > at) i--;
    history.changes.splice(i, 0, { at, stamp });
    if (history.changes.length > MAX_RUN_CHANGES) {
      history.changes.shift();
      history.complete = false;
    }
  }

  getMetrics(sessionId?: string): SkillActivationMetrics {
    const sessions =
      sessionId === undefined
        ? [...this.evictedWithRuns.values(), ...this.sessions.values()]
        : [this.peekSession(sessionId)];
    // A subagent pinned to the main run holds the same stamp, so key by run id.
    const openRuns = new Map<string, SkillStamp>();
    for (const session of sessions) {
      for (const stamp of session?.runs.values() ?? []) if (stamp) openRuns.set(stamp.runId, stamp);
    }
    return { openRuns: [...openRuns.values()] };
  }

  reset(_sessionId?: string): void {
    this.sessions.clear();
    this.evictedWithRuns.clear();
  }
}

function startKey(sessionId: string | null | undefined, toolUseId: string): string {
  return `${sessionId ?? NULL_SESSION_KEY}\0${toolUseId}`;
}

function hasOpenRun(session: SessionRuns): boolean {
  for (const stamp of session.runs.values()) if (stamp) return true;
  return false;
}

/** Adds a subagent's run, evicting the oldest subagent past the per-session cap. */
function admitAgent(
  runs: Map<string, SkillStamp | null>,
  agentKey: string,
  stamp: SkillStamp | null,
): void {
  if (runs.size > MAX_AGENTS_PER_SESSION) {
    for (const key of runs.keys()) {
      if (key === MAIN_AGENT_KEY) continue;
      runs.delete(key);
      break;
    }
  }
  runs.set(agentKey, stamp);
}
