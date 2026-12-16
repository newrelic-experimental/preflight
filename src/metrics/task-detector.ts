/**
 * Task Boundary Detection — heuristically detects discrete "tasks" from
 * the stream of tool calls.
 *
 * A task is the work Claude does between user messages: the user gives an
 * instruction, Claude executes a series of tool calls, and eventually responds.
 *
 * Detection signals:
 *   1. Idle gap > threshold (configurable, default 30s) → task complete
 *   2. AskUserQuestion tool call → task complete (Claude is asking for direction)
 *   3. TaskUpdate with status=completed → explicit task completion
 */

import { randomUUID } from 'node:crypto';
import type { MetricAggregator } from '../core/index.js';
import { createLogger } from '../core/index.js';
import { amendRecord, type ToolCallRecord } from '../storage/types.js';
import type { CostTracker } from './cost-tracker.js';
import type { Resettable } from './tracker-contracts.js';

const logger = createLogger('task-detector');

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

export interface AiCodingTask {
  readonly taskId: string;
  readonly startTime: number;
  readonly endTime: number;
  readonly durationMs: number;
  readonly toolCallCount: number;
  readonly toolCallsByType: Record<string, number>;
  readonly filesRead: string[];
  readonly filesModified: string[];
  readonly linesChanged: number;
  readonly linesAdded: number;
  readonly linesRemoved: number;
  readonly bashCommandsRun: number;
  readonly testsRun: number;
  readonly testsPassed: number;
  readonly buildRun: number;
  readonly buildPassed: number;
  readonly estimatedCostUsd: number | null;
  readonly tokensUsed: number;
  readonly askedUserQuestions: number;
  readonly subAgentsSpawned: number;
  readonly toolCalls: ToolCallRecord[];
}

export interface TaskMetrics {
  readonly totalTasksCompleted: number;
  readonly currentTaskActive: boolean;
  readonly currentTaskToolCalls: number;
  readonly averageTaskDurationMs: number | null;
  readonly averageToolCallsPerTask: number | null;
  readonly completedTasks: AiCodingTask[];
  /**
   * Pre-restart file/line/test/build/agent-spawn totals recovered by
   * `seedFromPersisted()`, folded in by `buildSessionSummary()` alongside
   * the totals it derives from `completedTasks` (session-store.ts). null
   * when nothing has been seeded. Deliberately NOT represented as a
   * synthetic entry inside `completedTasks` itself — that would skew
   * `averageTaskDurationMs`/`averageToolCallsPerTask` above (both derived
   * from `completedTasks.length`) and has no real `toolCalls` list to
   * attach — the per-task tool-call list isn't reconstructable from a
   * scalar checkpoint.
   */
  readonly seededAggregate: TaskSeedAggregate | null;
}

/** See `TaskMetrics.seededAggregate`'s doc comment. */
export interface TaskSeedAggregate {
  readonly filesRead: string[];
  readonly filesModified: string[];
  readonly linesAdded: number;
  readonly linesRemoved: number;
  readonly testsRun: number;
  readonly testsPassed: number;
  readonly buildRun: number;
  readonly buildPassed: number;
  readonly agentSpawns: number;
}

/**
 * Input shape for `TaskDetector.seedFromPersisted()` — built from a
 * previous process's last `FullSessionSummary` checkpoint for this same
 * session by `buildTaskDetectorSeed()` (task-detector-seed.ts). Kept as a
 * separate type/file rather than importing `FullSessionSummary` directly
 * into this file, which would create a circular import (session-store.ts
 * already imports from this file).
 */
export interface TaskDetectorSeed {
  readonly filesRead: readonly string[];
  readonly filesModified: readonly string[];
  readonly linesAdded: number;
  readonly linesRemoved: number;
  readonly testsRun: number;
  readonly testsPassed: number;
  readonly buildRun: number;
  readonly buildPassed: number;
  readonly agentSpawns: number;
  readonly taskCount: number;
}

export interface TaskDetectorOptions {
  readonly idleTimeoutMs?: number;
  /**
   * When provided, TaskDetector reads this tracker's cumulative totals at
   * task-start and task-close to compute a per-task cost/token delta. Those
   * totals must only increase between the two reads — calling
   * `CostTracker.reset()` while a task is active silently zeroes that task's
   * delta (a warning is logged; see `computeCostDelta()`).
   */
  readonly costTracker?: CostTracker;
  readonly maxCompletedTasks?: number;
  readonly onClose?: () => void;
}

// ---------------------------------------------------------------------------
// Task contents, derived from its calls
// ---------------------------------------------------------------------------

type CallTotals = Omit<
  AiCodingTask,
  'taskId' | 'startTime' | 'endTime' | 'durationMs' | 'estimatedCostUsd' | 'tokensUsed'
>;

function totalsOf(calls: readonly ToolCallRecord[]): CallTotals {
  const toolCallsByType: Record<string, number> = {};
  const filesRead = new Set<string>();
  const filesModified = new Set<string>();
  let linesChanged = 0;
  let linesAdded = 0;
  let linesRemoved = 0;
  let bashCommandsRun = 0;
  let testsRun = 0;
  let testsPassed = 0;
  let buildRun = 0;
  let buildPassed = 0;
  let askedUserQuestions = 0;
  let subAgentsSpawned = 0;

  for (const record of calls) {
    const tool = record.toolName;
    toolCallsByType[tool] = (toolCallsByType[tool] ?? 0) + 1;

    const filePath = record.filePath as string | undefined;
    if (filePath) {
      if (tool === 'Read') filesRead.add(filePath);
      else if (tool === 'Write' || tool === 'Edit') filesModified.add(filePath);
    }

    if (tool === 'Write') {
      const lineCount = record.lineCount as number | undefined;
      if (lineCount != null) {
        linesAdded += lineCount;
        linesChanged += lineCount;
      }
    } else if (tool === 'Edit') {
      const newLines = (record.newLineCount as number | undefined) ?? 0;
      const oldLines = (record.oldLineCount as number | undefined) ?? 0;
      // Track actual additions and removals, not just net diff.
      // An edit that replaces 10 lines with 15 lines: removed=10, added=15 (not added=5).
      linesAdded += newLines;
      linesRemoved += oldLines;
      linesChanged += Math.abs(newLines - oldLines);
    }

    if (tool === 'Bash') {
      bashCommandsRun++;
      if (record.isTestCommand) {
        testsRun++;
        if (record.success) testsPassed++;
      }
      if (record.isBuildCommand) {
        buildRun++;
        if (record.success) buildPassed++;
      }
    }

    if (tool === 'AskUserQuestion') askedUserQuestions++;
    if (tool === 'Agent') subAgentsSpawned++;
  }

  return {
    toolCallCount: calls.length,
    toolCallsByType,
    filesRead: [...filesRead].sort(),
    filesModified: [...filesModified].sort(),
    linesChanged,
    linesAdded,
    linesRemoved,
    bashCommandsRun,
    testsRun,
    testsPassed,
    buildRun,
    buildPassed,
    askedUserQuestions,
    subAgentsSpawned,
    toolCalls: [...calls],
  };
}

/** The calls with the one `amend` names merged in, or null when none of them is that call. */
function withAmend(
  calls: readonly ToolCallRecord[],
  amend: ToolCallRecord,
): ToolCallRecord[] | null {
  const index = calls.findIndex((call) => call.id === amend.id);
  if (index < 0) return null;
  const amended = [...calls];
  amended[index] = amendRecord(calls[index]!, amend);
  return amended;
}

class ActiveTask {
  readonly taskId: string;
  readonly startTime: number;
  calls: ToolCallRecord[] = [];

  constructor(taskId: string, startTime: number) {
    this.taskId = taskId;
    this.startTime = startTime;
  }

  toCompleted(endTime: number, estimatedCostUsd: number | null, tokensUsed: number): AiCodingTask {
    return {
      taskId: this.taskId,
      startTime: this.startTime,
      endTime,
      // Cap at 4 hours to guard against inflated durations from process suspension
      // (laptop sleep or container pause) causing the idle timer to fire on resume.
      durationMs: Math.min(endTime - this.startTime, 4 * 60 * 60 * 1000),
      ...totalsOf(this.calls),
      estimatedCostUsd,
      tokensUsed,
    };
  }
}

// ---------------------------------------------------------------------------
// TaskDetector
// ---------------------------------------------------------------------------

export const DEFAULT_IDLE_TIMEOUT_MS = 30_000;
const DEFAULT_MAX_COMPLETED_TASKS = 100;

export class TaskDetector implements Resettable {
  private readonly idleTimeoutMs: number;
  private readonly costTracker: CostTracker | null;
  private readonly maxCompletedTasks: number;
  private readonly onClose: (() => void) | null;

  private activeTask: ActiveTask | null = null;
  private completedTasks: AiCodingTask[] = [];
  private pendingEmission: AiCodingTask[] = [];
  private lifetimeCompletedCount = 0;
  private seededTaskCount = 0;
  private idleTimer: ReturnType<typeof setTimeout> | null = null;

  // Additive seed from a previous process's last checkpoint for this same
  // session — see seedFromPersisted()'s doc comment for why these are kept
  // separate from `completedTasks` rather than added as a synthetic entry.
  private readonly seededFilesRead = new Set<string>();
  private readonly seededFilesModified = new Set<string>();
  private seededLinesAdded = 0;
  private seededLinesRemoved = 0;
  private seededTestsRun = 0;
  private seededTestsPassed = 0;
  private seededBuildRun = 0;
  private seededBuildPassed = 0;
  private seededAgentSpawns = 0;

  // Cost/token snapshots at task start for computing deltas
  private costAtTaskStart = 0;
  private tokensAtTaskStart = 0;

  constructor(options?: TaskDetectorOptions) {
    this.idleTimeoutMs = options?.idleTimeoutMs ?? DEFAULT_IDLE_TIMEOUT_MS;
    this.costTracker = options?.costTracker ?? null;
    this.maxCompletedTasks = options?.maxCompletedTasks ?? DEFAULT_MAX_COMPLETED_TASKS;
    this.onClose = options?.onClose ?? null;
  }

  recordToolCall(record: ToolCallRecord): void {
    // Start a new task if none is active
    if (this.activeTask === null) {
      this.startNewTask(record.timestamp);
    }

    // Accumulate the tool call
    this.activeTask!.calls.push(record);

    // Check for boundary signals
    if (record.toolName === 'AskUserQuestion') {
      this.closeCurrentTask(record.timestamp);
      return; // Timer not needed — task is already closed
    }

    if (
      record.toolName === 'TaskUpdate' &&
      (record.taskStatus as string | undefined) === 'completed'
    ) {
      this.closeCurrentTask(record.timestamp);
      return;
    }

    // Reset idle timer
    this.resetIdleTimer();
  }

  /**
   * Takes a later report for a call this detector already holds, in the open
   * task or a kept completed one. The task's counts follow the amended call.
   * A call it never held, or one already amended the same way, changes nothing.
   */
  amendToolCall(amend: ToolCallRecord): void {
    const active = this.activeTask && withAmend(this.activeTask.calls, amend);
    if (active) {
      this.activeTask!.calls = active;
      return;
    }
    for (const [index, task] of this.completedTasks.entries()) {
      const calls = withAmend(task.toolCalls, amend);
      if (!calls) continue;
      const amended = { ...task, ...totalsOf(calls) };
      this.completedTasks[index] = amended;
      this.pendingEmission = this.pendingEmission.map((t) => (t === task ? amended : t));
      return;
    }
  }

  getCurrentTask(): AiCodingTask | null {
    if (this.activeTask === null) return null;

    const { costUsd, tokens } = this.computeCostDelta();

    return this.activeTask.toCompleted(Date.now(), costUsd, tokens);
  }

  getCompletedTasks(): AiCodingTask[] {
    return [...this.completedTasks];
  }

  /**
   * Returns tasks completed since the last drain and clears the emission queue.
   * Safe to call on every poll cycle — each task is returned exactly once.
   */
  drainNewlyCompletedTasks(): AiCodingTask[] {
    const tasks = [...this.pendingEmission];
    this.pendingEmission = [];
    return tasks;
  }

  getActiveTaskId(): string | null {
    return this.activeTask?.taskId ?? null;
  }

  /**
   * Explicitly close the current task, if one is active. This is the
   * universal task-boundary signal any platform's calling agent can invoke
   * via `nr_observe_mark_task_boundary` — the only boundary signal available
   * on platforms that have no equivalent to Claude Code's
   * `AskUserQuestion`/`TaskUpdate` tools. On Claude Code itself, this is
   * also called from its native `Stop` hook (see the `onStop` wiring in
   * index.ts) — Stop fires once the main agent finishes responding, a more
   * precise "this task is over" signal than waiting for `idleTimeoutMs` of
   * silence, though it doesn't fire on a user interrupt, so the idle timer
   * stays as a fallback for that case. Returns `null` (nothing recorded)
   * when the active task never received a tool call — see the
   * toolCallCount === 0 branch in `closeCurrentTask()`.
   */
  markBoundary(timestamp: number): AiCodingTask | null {
    const closed = this.closeCurrentTask(timestamp);
    this.notifyClosed();
    return closed;
  }

  /**
   * Starts a new task at `timestamp` if none is currently active — a no-op
   * otherwise, so it's always safe to call even if a task is already open.
   * Wired to Claude Code's `UserPromptSubmit` hook (see index.ts) so a
   * task's `startTime` reflects the moment the user actually submitted
   * their instruction, not the timestamp of whatever tool call Claude
   * happens to make first — which could be several seconds later, and
   * would otherwise understate the task's true duration by that much.
   */
  startTaskIfNone(timestamp: number): void {
    if (this.activeTask === null) {
      this.startNewTask(timestamp);
    }
  }

  /**
   * Seeds cumulative file/line/test/build/agent-spawn totals (plus the
   * lifetime completed-task count) from a previous process's last
   * checkpoint for this same session — same restart-recovery problem as
   * `CostTracker.seedFromPersisted()`. See `TaskMetrics.seededAggregate`'s
   * doc comment for why this doesn't touch `completedTasks` directly.
   *
   * Adds to current totals rather than overwriting, so callers must invoke
   * this at most once per (re)adopted session id, with totals this tracker
   * has not already counted — see `rehydrateTrackersIfResumed` in `index.ts`.
   */
  seedFromPersisted(seed: TaskDetectorSeed): void {
    const hasAnything =
      seed.filesRead.length > 0 ||
      seed.filesModified.length > 0 ||
      seed.linesAdded !== 0 ||
      seed.linesRemoved !== 0 ||
      seed.testsRun !== 0 ||
      seed.buildRun !== 0 ||
      seed.agentSpawns !== 0 ||
      seed.taskCount !== 0;
    if (!hasAnything) return;

    for (const f of seed.filesRead) this.seededFilesRead.add(f);
    for (const f of seed.filesModified) this.seededFilesModified.add(f);
    this.seededLinesAdded += seed.linesAdded;
    this.seededLinesRemoved += seed.linesRemoved;
    this.seededTestsRun += seed.testsRun;
    this.seededTestsPassed += seed.testsPassed;
    this.seededBuildRun += seed.buildRun;
    this.seededBuildPassed += seed.buildPassed;
    this.seededAgentSpawns += seed.agentSpawns;
    this.seededTaskCount += seed.taskCount;
  }

  /** `getMetrics().totalTasksCompleted` without any seed. */
  getOwnTasksCompleted(): number {
    return this.lifetimeCompletedCount;
  }

  getMetrics(): TaskMetrics {
    const completed = this.completedTasks;

    let avgDuration: number | null = null;
    let avgToolCalls: number | null = null;

    if (completed.length > 0) {
      let totalDuration = 0;
      let totalToolCalls = 0;
      for (const task of completed) {
        totalDuration += task.durationMs;
        totalToolCalls += task.toolCallCount;
      }
      avgDuration = Math.round(totalDuration / completed.length);
      avgToolCalls = Math.round((totalToolCalls / completed.length) * 100) / 100;
    }

    const hasSeededAggregate =
      this.seededFilesRead.size > 0 ||
      this.seededFilesModified.size > 0 ||
      this.seededLinesAdded !== 0 ||
      this.seededLinesRemoved !== 0 ||
      this.seededTestsRun !== 0 ||
      this.seededBuildRun !== 0 ||
      this.seededAgentSpawns !== 0;

    return {
      totalTasksCompleted: this.lifetimeCompletedCount + this.seededTaskCount,
      currentTaskActive: this.activeTask !== null,
      currentTaskToolCalls: this.activeTask?.calls.length ?? 0,
      averageTaskDurationMs: avgDuration,
      averageToolCallsPerTask: avgToolCalls,
      completedTasks: [...completed],
      seededAggregate: hasSeededAggregate
        ? {
            filesRead: [...this.seededFilesRead],
            filesModified: [...this.seededFilesModified],
            linesAdded: this.seededLinesAdded,
            linesRemoved: this.seededLinesRemoved,
            testsRun: this.seededTestsRun,
            testsPassed: this.seededTestsPassed,
            buildRun: this.seededBuildRun,
            buildPassed: this.seededBuildPassed,
            agentSpawns: this.seededAgentSpawns,
          }
        : null,
    };
  }

  emitMetrics(aggregator: MetricAggregator): void {
    aggregator.record('ai.task.completed_count', this.completedTasks.length);
    aggregator.record('ai.task.active', this.activeTask !== null ? 1 : 0);

    for (const task of this.completedTasks) {
      aggregator.record('ai.task.duration_ms', task.durationMs);
      aggregator.record('ai.task.tool_call_count', task.toolCallCount);
      if (task.estimatedCostUsd !== null) {
        aggregator.record('ai.task.cost_usd', task.estimatedCostUsd);
      }
    }
  }

  reset(_sessionId: string): void {
    this.clearIdleTimer();
    this.activeTask = null;
    this.completedTasks = [];
    this.pendingEmission = [];
    this.costAtTaskStart = 0;
    this.tokensAtTaskStart = 0;
    this.lifetimeCompletedCount = 0;
    this.seededTaskCount = 0;
    this.seededFilesRead.clear();
    this.seededFilesModified.clear();
    this.seededLinesAdded = 0;
    this.seededLinesRemoved = 0;
    this.seededTestsRun = 0;
    this.seededTestsPassed = 0;
    this.seededBuildRun = 0;
    this.seededBuildPassed = 0;
    this.seededAgentSpawns = 0;
  }

  dispose(): void {
    this.clearIdleTimer();
    if (this.activeTask !== null) {
      this.closeCurrentTask(Date.now());
    }
  }

  // ---------------------------------------------------------------------------
  // Private
  // ---------------------------------------------------------------------------

  private startNewTask(timestamp: number): void {
    this.activeTask = new ActiveTask(randomUUID(), timestamp);
    this.snapshotCostState();
  }

  private closeCurrentTask(endTime: number): AiCodingTask | null {
    if (this.activeTask === null) return null;

    if (this.activeTask.calls.length === 0) {
      // A boundary fired (Stop/AskUserQuestion/markBoundary) before this
      // task ever received a tool call — e.g. `startTaskIfNone` opened it
      // on UserPromptSubmit for a purely conversational turn. Per this
      // tracker's own definition of a task ("the user gives an instruction,
      // Claude executes a series of tool calls, and eventually responds"),
      // that's not a task — drop it rather than recording a zero-tool-call
      // completion that would inflate totalTasksCompleted and dilute
      // averageToolCallsPerTask/averageTaskDurationMs. Deliberately does
      // NOT call computeCostDelta()/reset the cost baseline: any cost
      // incurred during this turn simply carries forward and gets swept
      // into the next task's delta when snapshotCostState() re-snapshots
      // at that task's start — the same behavior as before UserPromptSubmit
      // was wired to startTaskIfNone.
      this.activeTask = null;
      this.clearIdleTimer();
      return null;
    }

    const { costUsd, tokens } = this.computeCostDelta();

    const completed = this.activeTask.toCompleted(endTime, costUsd, tokens);
    this.completedTasks.push(completed);
    this.pendingEmission.push(completed);
    this.lifetimeCompletedCount++;

    // Cap completed tasks to prevent unbounded memory
    while (this.completedTasks.length > this.maxCompletedTasks) {
      this.completedTasks.shift();
    }
    // Cap pendingEmission to the same limit (drainNewlyCompletedTasks may
    // never be called in abnormal shutdown paths)
    while (this.pendingEmission.length > this.maxCompletedTasks) {
      this.pendingEmission.shift();
    }

    this.activeTask = null;
    this.clearIdleTimer();
    return completed;
  }

  private snapshotCostState(): void {
    if (this.costTracker === null) {
      this.costAtTaskStart = 0;
      this.tokensAtTaskStart = 0;
      return;
    }

    const metrics = this.costTracker.getMetrics();
    this.costAtTaskStart = metrics.sessionTotalCostUsd ?? 0;
    this.tokensAtTaskStart =
      metrics.totalInputTokens + metrics.totalOutputTokens + metrics.totalThinkingTokens;
  }

  private computeCostDelta(): { costUsd: number | null; tokens: number } {
    if (this.costTracker === null) {
      return { costUsd: null, tokens: 0 };
    }

    const metrics = this.costTracker.getMetrics();
    const currentCost = metrics.sessionTotalCostUsd ?? 0;
    const currentTokens =
      metrics.totalInputTokens + metrics.totalOutputTokens + metrics.totalThinkingTokens;

    const rawCostDelta = currentCost - this.costAtTaskStart;
    const rawTokenDelta = currentTokens - this.tokensAtTaskStart;

    if (rawCostDelta < 0 || rawTokenDelta < 0) {
      // See TaskDetectorOptions.costTracker: this only happens if the
      // CostTracker was reset (or otherwise had its totals decrease) while
      // this task was active.
      logger.warn('TaskDetector: negative cost/token delta clamped to 0', {
        rawCostDelta,
        rawTokenDelta,
      });
    }

    return {
      costUsd: Math.max(0, rawCostDelta),
      tokens: Math.max(0, rawTokenDelta),
    };
  }

  private notifyClosed(): void {
    try {
      this.onClose?.();
    } catch (err) {
      logger.warn('TaskDetector: onClose handler failed', { error: String(err) });
    }
  }

  private resetIdleTimer(): void {
    this.clearIdleTimer();
    this.idleTimer = setTimeout(() => {
      this.closeCurrentTask(Date.now());
      this.notifyClosed();
    }, this.idleTimeoutMs);
    this.idleTimer.unref();
  }

  private clearIdleTimer(): void {
    if (this.idleTimer !== null) {
      clearTimeout(this.idleTimer);
      this.idleTimer = null;
    }
  }
}
