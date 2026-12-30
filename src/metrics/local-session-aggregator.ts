/**
 * Per-real-session aggregation for `--local` (and other unscoped) dashboard
 * processes.
 *
 * Background: a session's own MCP engine normally owns `buffer-<sessionId>.jsonl`
 * (announced via an `active-<sessionId>.pid` heartbeat) and persists that
 * session itself. A `--local` dashboard has no such ownership — it drains every
 * *unowned* buffer destructively and folds the events into trackers keyed by its
 * own synthetic `local-<ts>` identity, which `persistSession()` deliberately
 * skips. Under Claude Code that is fine, because every session has an engine.
 *
 * Under GitHub Copilot it is not: VS Code runs one MCP server per *window* and
 * that engine pins a single session id at startup, while a window has many chat
 * sessions. Tool calls made in any other chat land in an unowned buffer, get
 * drained by the dashboard, and are therefore never written to disk — the live
 * view is correct and rich while `sessions/` stays empty or all-zero.
 *
 * Every drained record already carries its true `sessionId` (that is how
 * `/api/sessions/live` reconstructs per-session timelines), so the dashboard has
 * everything it needs to persist real sessions itself. This module keeps a
 * lightweight per-session rollup so it can do exactly that.
 */

import { spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';

import type { TokenUsage } from '../core/index.js';

import { SESSION_ID_RE } from '../hooks/self-report.js';
import { isSyntheticSessionId } from '../hooks/synthetic-session-id.js';
import { commitUrlFromRemote, repoNameFromRemote } from '../lib/git-remote.js';
import {
  amendRecord,
  type ReplayTimelineEntry,
  type SessionAttribution,
  type ToolCallRecord,
} from '../storage/types.js';
import {
  toOpenSkillRun,
  toPersistedSkillRun,
  unionSkillRuns,
  type OpenSkillRun,
  type PersistedSkillRun,
} from '../storage/skill-runs.js';
import {
  addAttribution,
  addRecord,
  buildAttribution,
  costFieldsOfLedger,
  hasRecordedUsage,
  skillInvocationCounts,
  usageLedgerOf,
  type FullSessionSummary,
  type SessionStore,
} from '../storage/session-store.js';
import type { CostTracker } from './cost-tracker.js';
import {
  UsageLedger,
  ZERO_TOTALS,
  dayOf,
  estimatedUsage,
  isZeroTotals,
  subtractTotals,
  tokenCount,
} from './usage-ledger.js';
import type { PricingMark } from './usage-ledger.js';
import type { ClosedSkillRun, PendingSkillRun } from './skill-run-ledger.js';
import type { SkillRunOutcome } from './skill-run-outcome.js';
import type { CostAttributionMetrics } from './turn-cost-attributor.js';
import type { ModelBreakdownEntry } from './model-usage-tracker.js';
import { parsePrRepo } from './pr-ref.js';
import { resolvePricingDetail } from './pricing-overlay.js';
import { readShell, type ShellReading } from './shell-lexer.js';
import {
  QualityProxyTracker,
  ZERO_QUALITY_PROXY_COUNTS,
  type QualityProxyRawCounts,
} from './quality-proxy-tracker.js';
import { TaskDetector } from './task-detector.js';
import { ToolSelectionScorer, toToolSelectionSummary } from './tool-selection-scorer.js';
import { hashInstructionFile, instructionFilePatterns } from './instruction-drift-tracker.js';

/** Matches SessionTracker's own cap so session files stay bounded. */
const MAX_TIMELINE_ENTRIES = 10_000;

const GIT_OPTS = {
  encoding: 'utf-8' as const,
  timeout: 2000,
  stdio: ['ignore', 'pipe', 'ignore'] as ['ignore', 'pipe', 'ignore'],
  // GIT_DIR/GIT_WORK_TREE (set by git for hook subprocesses, among other
  // cases) override `-C <dir>`, silently redirecting these calls to whatever
  // repo the ambient env points at instead of the target directory.
  get env() {
    return { ...process.env, GIT_DIR: undefined, GIT_WORK_TREE: undefined };
  },
};

export interface ModelBreakdownTally {
  requestCount: number;
  input: number;
  output: number;
  cost: number;
  cacheRead: number;
  cacheCreation: number;
  thinking: number;
}

/**
 * Platforms whose hooks carry no token counts, so this rollup estimates their
 * conversations from payload sizes until a token report arrives.
 */
const ESTIMATED_PLATFORMS: ReadonlySet<string> = new Set(['cursor', 'devin', 'qwen-code']);

/** How the rollup prices and gates a byte-size estimate. */
export interface ByteEstimator {
  /** Prices one estimated call. */
  price(usage: TokenUsage): { readonly model: string; readonly costUsd: number };
  /** Whether the saved session already holds exact usage. */
  hasExactUsageOnFile(sessionId: string): boolean;
}

/**
 * Whether a session's tool calls are still estimated: `unread` until the
 * saved session is checked, then `open` until exact usage arrives, then
 * `closed` for good, as the engine stops at its first report.
 */
type EstimateGate = 'unread' | 'open' | 'closed';

export interface LocalSessionRollup {
  sessionId: string;
  startTime: number;
  endTime: number;
  toolCallCount: number;
  toolBreakdown: Record<string, number>;
  filesRead: Set<string>;
  filesModified: Set<string>;
  cwd: string | null;
  /**
   * First non-null platform seen on this session's own records. A drained
   * session almost never belongs to the draining process — e.g. a
   * dashboard's own `activePlatform` reflects *its* environment, not the
   * Copilot/Claude Code process whose buffer it drained (see the module doc
   * above) — so this must win over `toSummaries()`'s `context.platform`
   * fallback, the same way `nr-ingest.ts` prefers `record.sessionId` over
   * the ingesting process's own trace id.
   */
  platform: string | null;
  /** Hash of the instruction file this session read or loaded last, as the stdio engine keeps it. */
  instructionPromptHash: string | null;
  timeline: ReplayTimelineEntry[];
  /** Live records kept for sequence-sensitive tool-selection scoring. */
  records: ToolCallRecord[];
  /** Per-session quality tracker, so raw counts survive into the summary. */
  quality: QualityProxyTracker;
  /** Per-session task boundaries, so a saved `taskCount` is this session's alone. */
  tasks: TaskDetector;
  modelBreakdown: Map<string, ModelBreakdownTally>;
  /**
   * Every API call this rollup saw, keyed by its id; the cost and token
   * fields of `toSummaries()` are computed from it.
   */
  ledger: UsageLedger;
  selfReportCount: number;
  /** The session's closed skill runs with their outcomes, oldest first. */
  skillRuns: readonly PersistedSkillRun[];
  /** Holds something no confirmed save has written yet. */
  unsaved: boolean;
  /** What the attributor held for this session when its session cap dropped it. */
  evictedAttribution: {
    readonly attribution: SessionAttribution;
    readonly skillCounts: Record<string, number>;
  } | null;
  models: Set<string>;
  successCount: number;
  estimates: EstimateGate;
}

/**
 * Directory a git command actually acts on. Work is often driven from one
 * workspace but targeted at another repo (`git -C <path>`, or `cd <path> &&
 * git ...`), so the tool call's cwd alone would mislabel those events with the
 * driving repo instead of the one being changed.
 */
export function gitCommandTargetDir(
  { text: command }: ShellReading,
  cwd: string | null | undefined,
): string | null {
  const dashC = /(?:^|[|&;]\s*)git\s+(?:-c\s+\S+\s+)*-C\s+(?:"([^"]+)"|'([^']+)'|(\S+))/.exec(
    command,
  );
  if (dashC) return dashC[1] ?? dashC[2] ?? dashC[3] ?? null;

  // `cd <path> && git ...` — the last cd before the git call wins.
  const cd = /(?:^|[|&;]\s*)cd\s+(?:"([^"]+)"|'([^']+)'|(\S+))\s*(?:&&|;)/.exec(command);
  if (cd) {
    const dir = cd[1] ?? cd[2] ?? cd[3] ?? null;
    if (dir && !dir.startsWith('-')) return dir;
  }

  return typeof cwd === 'string' && cwd.length > 0 ? cwd : null;
}

/**
 * Resolves a directory to its repo's `owner/name`, shelling out at most once per
 * distinct directory. Returns null for non-repos and for repos with no origin.
 */
export class RepoNameResolver {
  private readonly cache = new Map<string, string | null>();

  resolve(dir: string | null | undefined): string | null {
    if (typeof dir !== 'string' || dir.length === 0) return null;
    const cached = this.cache.get(dir);
    if (cached !== undefined) return cached;

    let repoName: string | null = null;
    try {
      const remote = spawnSync('git', ['-C', dir, 'remote', 'get-url', 'origin'], GIT_OPTS);
      if (remote.status === 0 && typeof remote.stdout === 'string') {
        repoName = repoNameFromRemote(remote.stdout);
      }
    } catch {
      repoName = null;
    }
    this.cache.set(dir, repoName);
    return repoName;
  }

  /** Repo root (`git rev-parse --show-toplevel`) for a directory, or null. */
  root(dir: string | null | undefined): string | null {
    if (typeof dir !== 'string' || dir.length === 0) return null;
    try {
      const result = spawnSync('git', ['-C', dir, 'rev-parse', '--show-toplevel'], GIT_OPTS);
      if (result.status === 0 && typeof result.stdout === 'string') {
        const root = result.stdout.trim();
        return root.length > 0 ? root : null;
      }
    } catch {
      /* not a repo */
    }
    return null;
  }
}

/**
 * Accumulates tool-call and token activity per real session id. Synthetic ids
 * (`local-`, `proxy-`, `pending-`) are rejected: they are MCP-internal
 * bookkeeping, not real sessions, and persisting them produces the confusing
 * duplicate rows `persistSession()` already guards against.
 */
export class LocalSessionAggregator {
  private readonly sessions = new Map<string, LocalSessionRollup>();
  /** Repo dirs targeted by git commands but never entered as a cwd. */
  private readonly gitTargetDirs = new Set<string>();
  /** Numbers the usages recorded without an id, which are never deduplicated. */
  private anonymousUsageSeq = 0;
  /** Unique per process, so the ids it gives usages without one never collide across restarts. */
  private readonly instanceId = randomUUID().slice(0, 8);
  private readonly instructionFilePaths: readonly string[];
  private readonly estimator?: ByteEstimator;
  private readonly pendingSkillRuns?: (sessionId: string) => readonly PendingSkillRun[];
  private estimateSeq = 0;

  constructor(
    options: {
      readonly instructionFilePaths?: readonly string[];
      readonly estimator?: ByteEstimator;
      /** The skill runs of a session whose outcome is not known yet, as `SkillRunLedger.pendingRunsOf` holds them. */
      readonly pendingSkillRuns?: (sessionId: string) => readonly PendingSkillRun[];
    } = {},
  ) {
    this.instructionFilePaths = instructionFilePatterns(options.instructionFilePaths);
    this.estimator = options.estimator;
    this.pendingSkillRuns = options.pendingSkillRuns;
  }

  private static isReal(sessionId: string | null | undefined): sessionId is string {
    if (typeof sessionId !== 'string' || !SESSION_ID_RE.test(sessionId)) return false;
    return sessionId !== 'unknown' && !isSyntheticSessionId(sessionId);
  }

  private ensure(sessionId: string, timestamp: number): LocalSessionRollup {
    let rollup = this.sessions.get(sessionId);
    if (!rollup) {
      rollup = {
        sessionId,
        startTime: timestamp,
        endTime: timestamp,
        toolCallCount: 0,
        toolBreakdown: {},
        filesRead: new Set(),
        filesModified: new Set(),
        cwd: null,
        platform: null,
        instructionPromptHash: null,
        timeline: [],
        records: [],
        quality: new QualityProxyTracker(),
        tasks: new TaskDetector(),
        modelBreakdown: new Map(),
        ledger: new UsageLedger(),
        selfReportCount: 0,
        skillRuns: [],
        unsaved: true,
        evictedAttribution: null,
        models: new Set(),
        successCount: 0,
        estimates: 'unread',
      };
      this.sessions.set(sessionId, rollup);
    }
    rollup.unsaved = true;
    if (timestamp < rollup.startTime) rollup.startTime = timestamp;
    if (timestamp > rollup.endTime) rollup.endTime = timestamp;
    return rollup;
  }

  startTask(sessionId: string | null, timestamp: number): void {
    if (sessionId) this.sessions.get(sessionId)?.tasks.startTaskIfNone(timestamp);
  }

  markTaskBoundary(sessionId: string | null, timestamp: number): void {
    if (sessionId) this.sessions.get(sessionId)?.tasks.markBoundary(timestamp);
  }

  taskCountOf(sessionId: string): number | null {
    const rollup = this.sessions.get(sessionId);
    return rollup ? taskCountOf(rollup.tasks) : null;
  }

  qualityOf(sessionId: string): QualityProxyRawCounts {
    return this.sessions.get(sessionId)?.quality.getRawCounts() ?? ZERO_QUALITY_PROXY_COUNTS;
  }

  recordsOf(sessionId: string): readonly ToolCallRecord[] {
    return this.sessions.get(sessionId)?.records ?? [];
  }

  /**
   * Keeps a closed run on its session's rollup. A run's summary can come after
   * the session's last call was saved, so it marks the session unsaved. A run
   * for a session the aggregator never saw a call for has nothing to join.
   */
  recordSkillRun(run: ClosedSkillRun, outcome: SkillRunOutcome): void {
    const rollup = run.sessionId ? this.sessions.get(run.sessionId) : undefined;
    if (!rollup) return;
    rollup.skillRuns = unionSkillRuns(rollup.skillRuns, [toPersistedSkillRun(run, outcome)]) ?? [];
    rollup.unsaved = true;
  }

  /** Keeps the cost an attributor dropped for a session, so its saves still count it. */
  carryAttribution(sessionId: string, metrics: CostAttributionMetrics): void {
    const rollup = this.sessions.get(sessionId);
    if (!rollup) return;
    const attribution = buildAttribution(metrics, null);
    const skillCounts = skillInvocationCounts(metrics);
    const carried = rollup.evictedAttribution;
    rollup.evictedAttribution = carried
      ? {
          attribution: addAttribution(carried.attribution, attribution),
          skillCounts: addRecord(carried.skillCounts, skillCounts),
        }
      : { attribution, skillCounts };
  }

  skillRunsOf(sessionId: string): readonly PersistedSkillRun[] {
    return this.sessions.get(sessionId)?.skillRuns ?? [];
  }

  /**
   * The session's runs with no outcome yet, to save beside its closed ones. A
   * session with no rollup gets none: its runs' closed copies would never join
   * it, so an open copy saved for it would never be replaced.
   */
  openSkillRunsOf(sessionId: string): readonly OpenSkillRun[] {
    if (!this.sessions.has(sessionId)) return [];
    return (this.pendingSkillRuns?.(sessionId) ?? []).map(toOpenSkillRun);
  }

  isUnsaved(sessionId: string): boolean {
    return this.sessions.get(sessionId)?.unsaved === true;
  }

  /**
   * Records that the store wrote this session's file with what the rollup
   * holds now. A rollup still estimating reads the saved session again, so a
   * report another process saved ends its estimates here.
   */
  markSaved(sessionId: string): void {
    const rollup = this.sessions.get(sessionId);
    if (!rollup) return;
    rollup.unsaved = false;
    if (rollup.estimates === 'open' && this.estimator?.hasExactUsageOnFile(sessionId)) {
      rollup.estimates = 'closed';
    }
  }

  amendToolCall(record: ToolCallRecord): void {
    const rollup = record.sessionId ? this.sessions.get(record.sessionId) : undefined;
    if (!rollup) return;
    rollup.quality.amendToolCall(record);
    const index = rollup.records.findIndex((r) => r.id === record.id);
    const previous = rollup.records[index];
    const entry = rollup.timeline[index];
    if (!previous || !entry) return;
    rollup.successCount += Number(record.success) - Number(previous.success !== false);
    rollup.unsaved = true;
    rollup.records[index] = amendRecord(previous, record);
    const { errorType: _replaced, ...rest } = entry;
    rollup.timeline[index] = {
      ...rest,
      durationMs: record.durationMs,
      success: record.success,
      ...(record.errorType !== undefined && { errorType: record.errorType }),
    };
  }

  recordToolCall(record: {
    sessionId?: string | null;
    toolName?: string;
    timestamp?: number;
    durationMs?: number | null;
    success?: boolean;
    cwd?: unknown;
    filePath?: unknown;
    command?: unknown;
    isTestCommand?: boolean;
    isBuildCommand?: boolean;
    isLintCommand?: boolean;
    errorType?: unknown;
    platform?: string | null;
    agentId?: unknown;
    createdPrNumber?: unknown;
    createdPrRepo?: unknown;
    mcpPrNumber?: unknown;
    mcpPrRepo?: unknown;
    runInBackground?: unknown;
    toolUseId?: unknown;
    inputSizeBytes?: number;
    outputSizeBytes?: number;
  }): void {
    if (!LocalSessionAggregator.isReal(record.sessionId)) return;
    const timestamp = record.timestamp ?? Date.now();
    const rollup = this.ensure(record.sessionId, timestamp);
    rollup.toolCallCount += 1;
    if (record.success !== false) rollup.successCount += 1;
    const tool = record.toolName ?? 'unknown';
    rollup.toolBreakdown[tool] = (rollup.toolBreakdown[tool] ?? 0) + 1;
    if (typeof record.cwd === 'string' && record.cwd.length > 0) rollup.cwd = record.cwd;
    if (
      rollup.platform === null &&
      typeof record.platform === 'string' &&
      record.platform.length > 0
    ) {
      rollup.platform = record.platform;
    }
    this.recordEstimate(rollup, record, timestamp);
    // A `git -C <path>` / `cd <path> && git` command works on a repo that the
    // cwd never names, so without this the repo would be invisible to commit
    // hydration — the whole point of driving other repos from one workspace.
    if (typeof record.command === 'string' && /(?:^|[|&;]\s*)(?:cd\s|git\s)/.test(record.command)) {
      const target = gitCommandTargetDir(
        readShell(record.command),
        record.cwd as string | undefined,
      );
      if (target) this.gitTargetDirs.add(target);
    }
    // Matches TaskDetector's Read-vs-Write/Edit split (task-detector.ts) —
    // without gating by tool, a read-only exploration session would come
    // back as filesModified: [...everything it opened], which misclassifies
    // it in cost-per-outcome (classifySessionOutcome branches on
    // filesModified.length > 0) and, once merged into a real engine's own
    // accurate list via mergeSummaries()'s union, permanently pollutes it.
    if (typeof record.filePath === 'string' && record.filePath.length > 0) {
      if (tool === 'Read') {
        rollup.filesRead.add(record.filePath);
        rollup.instructionPromptHash =
          hashInstructionFile(record.filePath, this.instructionFilePaths) ??
          rollup.instructionPromptHash;
      } else if (tool === 'Write' || tool === 'Edit') {
        rollup.filesModified.add(record.filePath);
      }
    }

    // Persisting the per-call timeline is what lets a restarted process replay
    // this session (git activity, anti-pattern analysis). Capped the same way
    // SessionTracker caps its own timeline so a long session can't grow the
    // session file without bound. Keeps the most recent entries.
    if (rollup.timeline.length >= MAX_TIMELINE_ENTRIES) rollup.timeline.shift();
    const createdPrRepo = parsePrRepo(record.createdPrRepo);
    rollup.timeline.push({
      timestamp,
      ...(typeof record.toolUseId === 'string' && { toolUseId: record.toolUseId }),
      toolName: tool,
      durationMs: record.durationMs ?? null,
      success: record.success !== false,
      ...(typeof record.filePath === 'string' && { filePath: record.filePath }),
      ...(typeof record.command === 'string' && { command: record.command }),
      ...(typeof record.cwd === 'string' && { cwd: record.cwd }),
      ...(record.isTestCommand === true && { isTestCommand: true }),
      ...(record.isBuildCommand === true && { isBuildCommand: true }),
      ...(record.isLintCommand === true && { isLintCommand: true }),
      ...(typeof record.errorType === 'string' && { errorType: record.errorType }),
      ...(typeof record.agentId === 'string' && { agentId: record.agentId }),
      ...(typeof record.createdPrNumber === 'string' && {
        createdPrNumber: record.createdPrNumber,
      }),
      ...(createdPrRepo !== undefined && { createdPrRepo }),
      ...(typeof record.mcpPrNumber === 'string' && { mcpPrNumber: record.mcpPrNumber }),
      ...(typeof record.mcpPrRepo === 'string' && { mcpPrRepo: record.mcpPrRepo }),
      ...(record.runInBackground === true && { runInBackground: true }),
    });

    // Feed the real trackers rather than reimplementing their heuristics, so a
    // rehydrated panel shows exactly what the live one would have shown.
    const fullRecord = record as unknown as ToolCallRecord;
    rollup.quality.recordToolCall(fullRecord);
    rollup.tasks.recordToolCall({ ...fullRecord, timestamp });
    if (rollup.records.length >= MAX_TIMELINE_ENTRIES) rollup.records.shift();
    rollup.records.push(fullRecord);
  }

  recordInstructionsLoaded(frame: {
    readonly sessionId: string | null;
    readonly filePath: string;
    readonly timestamp: number;
  }): void {
    if (!LocalSessionAggregator.isReal(frame.sessionId)) return;
    const hash = hashInstructionFile(frame.filePath, this.instructionFilePaths);
    if (hash !== null) this.ensure(frame.sessionId, frame.timestamp).instructionPromptHash = hash;
  }

  recordTokenUsage(
    sessionId: string | null | undefined,
    usage: {
      timestamp?: number;
      costUsd?: number;
      model?: string;
      inputTokens?: number;
      outputTokens?: number;
      cacheReadTokens?: number;
      cacheCreationTokens?: number;
      thinkingTokens?: number;
      cacheSavingsUsd?: number;
      /**
       * Present iff this usage came from a subagent transcript turn — the SAME
       * discriminator `CostTracker.recordTokenUsage`'s `ctx.agentId` uses, so
       * "what counts as subagent cost" has one definition across both
       * trackers. Absent for parent-transcript token events.
       */
      agentId?: string;
      /** The API call's id (see `TokenRecordContext.usageId`); a repeat adds nothing. */
      usageId?: string;
      /** A subagent turn's agent type and workflow run, as CostTracker records them. */
      agentType?: string;
      workflowRunId?: string;
      /**
       * Prices part of this usage, for when only the tail of a Copilot app
       * range is new to this session. Without it the tail gets the whole
       * usage's cost in proportion to its tokens.
       */
      priceTail?: (usage: TokenUsage) => { costUsd: number; cacheSavingsUsd: number };
      platform?: string;
      selfReported?: boolean;
    },
  ): void {
    if (!LocalSessionAggregator.isReal(sessionId)) return;
    const timestamp = usage.timestamp ?? Date.now();
    const rollup = this.ensure(sessionId, timestamp);
    if (rollup.platform === null && usage.platform) rollup.platform = usage.platform;
    const model = usage.model ?? 'unknown';
    let id = usage.usageId ?? `anon:aggregator:${this.instanceId}:${++this.anonymousUsageSeq}`;
    let tokens: TokenUsage = {
      inputTokens: usage.inputTokens ?? 0,
      outputTokens: usage.outputTokens ?? 0,
      thinkingTokens: usage.thinkingTokens ?? 0,
      cacheReadTokens: usage.cacheReadTokens ?? 0,
      cacheCreationTokens: usage.cacheCreationTokens ?? 0,
      totalTokens: 0,
    };
    let costUsd = usage.costUsd ?? 0;
    let cacheSavingsUsd = usage.cacheSavingsUsd ?? 0;
    if (usage.usageId !== undefined) {
      const claim = rollup.ledger.claim(usage.usageId, tokens);
      if (!claim) return;
      if (claim.id !== usage.usageId) {
        // Only the tail of a Copilot app range is new: price that part.
        const whole = tokenCount(tokens);
        const share = whole > 0 ? tokenCount(claim.usage) / whole : 0;
        const priced = usage.priceTail?.(claim.usage);
        id = claim.id;
        tokens = claim.usage;
        costUsd = priced?.costUsd ?? costUsd * share;
        cacheSavingsUsd = priced?.cacheSavingsUsd ?? cacheSavingsUsd * share;
      }
    }
    const pricing = usage.model && tokenCount(tokens) > 0 ? pricingOf(usage.model) : undefined;
    // The same late-arrival rule as CostTracker, so both writers' copies of
    // a call agree on its day.
    const day = dayOf(timestamp, Date.now());
    const recorded = rollup.ledger.insert({
      id,
      provisional: false,
      // A self-report covers one response, so as in CostTracker it retires no estimate.
      replaces: usage.agentId === undefined && usage.selfReported !== true,
      ts: timestamp,
      day,
      model,
      inputTokens: tokens.inputTokens,
      outputTokens: tokens.outputTokens,
      thinkingTokens: tokens.thinkingTokens,
      cacheReadTokens: tokens.cacheReadTokens,
      cacheCreationTokens: tokens.cacheCreationTokens,
      costUsd,
      cacheSavingsUsd,
      ...(usage.agentId !== undefined && { agentId: usage.agentId }),
      ...(usage.agentId !== undefined &&
        usage.agentType !== undefined && { agentType: usage.agentType }),
      ...(usage.workflowRunId && day !== null && { workflowRunId: usage.workflowRunId }),
      ...(pricing && { pricing }),
    });
    if (recorded) rollup.estimates = 'closed';
    if (recorded && usage.selfReported) rollup.selfReportCount += 1;
    if (!recorded || !usage.model) return;
    rollup.models.add(usage.model);
    const entry = rollup.modelBreakdown.get(usage.model) ?? {
      requestCount: 0,
      input: 0,
      output: 0,
      cost: 0,
      cacheRead: 0,
      cacheCreation: 0,
      thinking: 0,
    };
    entry.requestCount += 1;
    entry.input += tokens.inputTokens;
    entry.output += tokens.outputTokens;
    entry.cost += costUsd;
    entry.cacheRead += tokens.cacheReadTokens;
    entry.cacheCreation += tokens.cacheCreationTokens;
    entry.thinking += tokens.thinkingTokens;
    rollup.modelBreakdown.set(usage.model, entry);
  }

  /**
   * Estimates a Cursor, Devin or Qwen Code call from its payload sizes, as the engine
   * does for its own session before its first report. The estimate is
   * provisional in the ledger, so any writer's replaying report retires it.
   */
  private recordEstimate(
    rollup: LocalSessionRollup,
    record: { inputSizeBytes?: number; outputSizeBytes?: number },
    timestamp: number,
  ): void {
    const inputChars = record.inputSizeBytes ?? 0;
    const outputChars = record.outputSizeBytes ?? 0;
    if (!this.estimator || inputChars + outputChars <= 0) return;
    if (!ESTIMATED_PLATFORMS.has(rollup.platform ?? '')) return;
    if (rollup.estimates === 'unread') {
      rollup.estimates = this.estimator.hasExactUsageOnFile(rollup.sessionId) ? 'closed' : 'open';
    }
    if (rollup.estimates === 'closed') return;
    const usage = estimatedUsage(inputChars, outputChars);
    const { model, costUsd } = this.estimator.price(usage);
    const pricing = pricingOf(model);
    rollup.ledger.insert({
      id: `est:aggregator:${this.instanceId}:${++this.estimateSeq}`,
      provisional: true,
      replaces: false,
      ts: timestamp,
      day: dayOf(timestamp, Date.now()),
      model,
      inputTokens: usage.inputTokens,
      outputTokens: usage.outputTokens,
      thinkingTokens: 0,
      cacheReadTokens: 0,
      cacheCreationTokens: 0,
      costUsd,
      cacheSavingsUsd: 0,
      ...(pricing && { pricing }),
    });
  }

  /** Distinct working directories seen across all sessions. */
  cwds(): string[] {
    const out = new Set<string>(this.gitTargetDirs);
    for (const rollup of this.sessions.values()) {
      if (rollup.cwd) out.add(rollup.cwd);
    }
    return [...out];
  }

  size(): number {
    return this.sessions.size;
  }

  toSummaries(context: {
    developer: string;
    platform?: string | null;
    outcome: string;
    repoResolver: RepoNameResolver;
    toolSelectionScorer: ToolSelectionScorer;
    /**
     * Re-runs the agent attribution join on each record before tool-selection
     * scoring. By save time `SubagentWatcher` has tailed far more transcript
     * than at hook intake, so more records resolve to their subagent.
     */
    backfillRecord?: (record: ToolCallRecord) => ToolCallRecord;
    savesSession?: (sessionId: string) => boolean;
    /**
     * The tool and skill cost buckets this process attributed to one session.
     * Without it the summaries carry no `attribution`. An engine leaves it out:
     * its own contribution already holds the turns of the session it adopts.
     */
    turnAttributionOf?: (sessionId: string) => CostAttributionMetrics;
  }): Array<Record<string, unknown>> {
    const out: Array<Record<string, unknown>> = [];
    for (const rollup of this.sessions.values()) {
      if (context.savesSession?.(rollup.sessionId) === false) continue;
      const cost = costFieldsOfLedger(rollup.ledger, true);
      if (
        !hasRecordedUsage({
          toolCallCount: rollup.toolCallCount,
          subagentCostUsd: cost.subagentCostUsd,
          timeline: rollup.timeline,
          estimatedCostUsd: cost.estimatedCostUsd,
          tokensInput: cost.tokensInput,
          tokensOutput: cost.tokensOutput,
          selfReportCount: rollup.selfReportCount,
        })
      )
        continue;
      const models = [...rollup.models];
      const turnAttribution = context.turnAttributionOf?.(rollup.sessionId);
      const current = turnAttribution && buildAttribution(turnAttribution, rollup.ledger.fold());
      const carried = turnAttribution && rollup.evictedAttribution;
      const built = current && carried ? addAttribution(carried.attribution, current) : current;
      // Omitted when empty: a session with an attribution counts as attributed in the
      // dashboard's attribution rates, so an empty one would read as 0% attributed.
      const attribution =
        built && (Object.keys(built.buckets).length > 0 || built.highContextCostUsd > 0)
          ? built
          : undefined;
      const openSkillRuns = this.openSkillRunsOf(rollup.sessionId);
      out.push({
        sessionId: rollup.sessionId,
        sessionName: null,
        repoName: context.repoResolver.resolve(rollup.cwd),
        startTime: rollup.startTime,
        endTime: rollup.endTime,
        durationMs: Math.max(0, rollup.endTime - rollup.startTime),
        toolCallCount: rollup.toolCallCount,
        toolBreakdown: { ...rollup.toolBreakdown },
        developer: context.developer,
        model: models.length === 1 ? models[0] : null,
        filesRead: [...rollup.filesRead],
        filesModified: [...rollup.filesModified],
        timeline: rollup.timeline.length > 0 ? [...rollup.timeline] : undefined,
        // These three fields are what let the dashboard rebuild its
        // Model Usage / Quality / Tool Selection panels after a restart: the
        // API combines them across today's persisted sessions. Without them a
        // restarted process shows empty panels despite having the history.
        modelBreakdown: modelBreakdownOf(rollup),
        qualityProxy: rollup.quality.getRawCounts(),
        toolSelectionMetrics:
          rollup.records.length > 0
            ? toToolSelectionSummary(
                context.toolSelectionScorer.scoreSession(
                  context.backfillRecord
                    ? rollup.records.map(context.backfillRecord)
                    : rollup.records,
                ),
              )
            : null,
        linesAdded: 0,
        linesRemoved: 0,
        bashCommandCount: rollup.toolBreakdown.Bash ?? 0,
        testRunCount: 0,
        testPassCount: 0,
        buildRunCount: 0,
        buildPassCount: 0,
        estimatedCostUsd:
          cost.estimatedCostUsd !== null && cost.estimatedCostUsd > 0
            ? cost.estimatedCostUsd
            : null,
        subagentCostUsd: cost.subagentCostUsd,
        // Emitted ONLY when non-empty. `undefined` is the documented "this
        // rollup has no per-day buckets, fall back to the timeline pro-rate"
        // signal the aggregate route keys on; writing `{}` would assert
        // "authoritatively $0 today" and silently zero a row that should have
        // pro-rated. Absent and empty are NOT the same value here.
        ...(Object.keys(cost.costByDayUsd ?? {}).length > 0 && { costByDayUsd: cost.costByDayUsd }),
        ...(Object.keys(cost.firstActivityByDayMs ?? {}).length > 0 && {
          firstActivityByDayMs: cost.firstActivityByDayMs,
        }),
        ...(Object.keys(cost.costByWorkflowRunId).length > 0 && {
          costByWorkflowRunId: cost.costByWorkflowRunId,
        }),
        ...(Object.keys(cost.subagentCostByDayUsd ?? {}).length > 0 && {
          subagentCostByDayUsd: cost.subagentCostByDayUsd,
        }),
        ...(cost.unpricedByModel && {
          unpricedByModel: cost.unpricedByModel,
          unpricedByDay: cost.unpricedByDay,
        }),
        ...(cost.estimatedByModel && {
          estimatedByModel: cost.estimatedByModel,
          estimatedByDay: cost.estimatedByDay,
        }),
        tokensInput: cost.tokensInput,
        tokensOutput: cost.tokensOutput,
        tokensThinking: cost.tokensThinking,
        ...(rollup.selfReportCount > 0 && { selfReportCount: rollup.selfReportCount }),
        tokensCacheRead: cost.tokensCacheRead,
        tokensCacheCreation: cost.tokensCacheCreation,
        cacheSavingsUsd: cost.cacheSavingsUsd,
        ...(cost.usageLedger && { usageLedger: cost.usageLedger }),
        ...(rollup.skillRuns.length > 0 && { skillRuns: rollup.skillRuns }),
        ...(openSkillRuns.length > 0 && { openSkillRuns }),
        ...(attribution && { attribution }),
        skillBreakdown: addRecord(
          carried ? carried.skillCounts : {},
          skillInvocationCounts(turnAttribution),
        ),
        efficiencyScore: null,
        antiPatterns: [],
        taskCount: taskCountOf(rollup.tasks),
        taskSuccessRate: null,
        toolSuccessRate:
          rollup.toolCallCount > 0 ? rollup.successCount / rollup.toolCallCount : null,
        contextCompressions: 0,
        agentSpawns: 0,
        userMessages: 0,
        assistantMessages: 0,
        userCorrections: 0,
        outcome: context.outcome,
        platform: rollup.platform ?? context.platform ?? null,
        instructionPromptHash: rollup.instructionPromptHash,
      });
    }
    return out;
  }
}

function pricingOf(model: string): PricingMark | undefined {
  const resolution = resolvePricingDetail(model);
  if (resolution.kind === 'unpriced') return { kind: 'unpriced' };
  return resolution.source === 'estimated'
    ? { estimatedFrom: resolution.estimatedFrom }
    : undefined;
}

/**
 * Prices estimates at `model` and gates them on the session saved in `store`.
 * A store it cannot read counts as holding no report: the next save reads it
 * again, and a replaying report retires what was estimated in between.
 */
export function sessionByteEstimator(
  store: Pick<SessionStore, 'loadSession'>,
  costTracker: Pick<CostTracker, 'priceUsage'>,
  model: string,
): ByteEstimator {
  return {
    price: (usage) => ({ model, costUsd: costTracker.priceUsage(usage, model).totalUsd }),
    hasExactUsageOnFile: (sessionId) => {
      try {
        const saved = store.loadSession(sessionId);
        return saved !== null && holdsExactUsage(saved);
      } catch {
        return false;
      }
    },
  };
}

/**
 * Whether a saved session holds exact usage, which ends its estimates. An
 * older build saves days and runs booked at $0 with no usage behind them, so
 * those keys are dropped before the check.
 */
function holdsExactUsage(saved: FullSessionSummary): boolean {
  const { entries, base } = usageLedgerOf(saved);
  return !isZeroTotals(subtractTotals(base, ZERO_TOTALS)) || entries.some((e) => !e.provisional);
}

function taskCountOf(tasks: TaskDetector): number {
  return tasks.getMetrics().totalTasksCompleted;
}

/**
 * Collects today's commits across several repos.
 *
 * The stock hydration runs `git log` with no `cwd`, so it inherits the dashboard
 * process's own working directory — reporting whichever repo the dashboard
 * happens to have been started in rather than the repos actually being worked
 * on, and (having no `--author` filter) counting other people's commits in it.
 * Scanning an explicit set of roots and filtering by author fixes both.
 *
 * `since` is passed per call rather than captured once so a long-lived process
 * rolls over at midnight instead of reporting "today" relative to its start day.
 */
export interface CollectedCommit {
  hash: string;
  timestamp: number;
  repo: string | null;
  subject: string | null;
  url: string | null;
  /** The worktree root this commit is attributed to — see
   *  `collectCommitsAcrossRepos`'s two-pass ordering for how that's chosen
   *  among several roots that can all see the same commit. */
  root: string;
}

function gitOut(root: string, args: readonly string[]): string | null {
  try {
    const result = spawnSync('git', ['-C', root, ...args], GIT_OPTS);
    if (result.status !== 0 || typeof result.stdout !== 'string') return null;
    const out = result.stdout.trim();
    return out.length > 0 ? out : null;
  } catch {
    return null;
  }
}

/**
 * A root is its own primary checkout when its `--git-dir` and
 * `--git-common-dir` are the same path — true for a normal clone, false for
 * a linked worktree (whose `--git-dir` is `<repoKey>/worktrees/<name>`).
 * Both are read from one `rev-parse` call to keep this to a single extra
 * `gitOut` per root.
 */
const primaryCheckoutCache = new Map<string, boolean>();

function isPrimaryCheckout(root: string): boolean {
  const cached = primaryCheckoutCache.get(root);
  if (cached !== undefined) return cached;
  const out = gitOut(root, [
    'rev-parse',
    '--path-format=absolute',
    '--git-dir',
    '--git-common-dir',
  ]);
  const [gitDir, commonDir] = (out ?? '').split('\n');
  const primary = out === null || gitDir === commonDir;
  primaryCheckoutCache.set(root, primary);
  return primary;
}

export function collectCommitsAcrossRepos(
  repoRoots: readonly string[],
  since: string,
  authorEmail: string | null,
): CollectedCommit[] {
  const seen = new Set<string>();
  const commits: CollectedCommit[] = [];

  // Primary checkouts first: a commit on `main` is reachable from both the
  // primary and a feature worktree, and the first root to see it wins.
  const primary = new Map(repoRoots.map((root) => [root, isPrimaryCheckout(root)]));
  const orderedRoots = [...repoRoots].sort(
    (a, b) => Number(!primary.get(a)) - Number(!primary.get(b)),
  );

  const remotes = new Map<string, string | null>();
  const collect = (root: string, extraArgs: readonly string[]): void => {
    // %x1f (unit separator) can't appear in a hash, epoch, or subject, so it is
    // a safe delimiter where a space would break on multi-word subjects.
    // Author date (%at), not committer date: a rebase restamps every commit
    // with one committer time, which would move commits across days and
    // defeat pairing with the hook records that saw them being made.
    const args = ['log', `--since=${since}T00:00:00`, '--format=%H%x1f%at%x1f%s', ...extraArgs];
    if (authorEmail) args.push(`--author=${authorEmail}`);

    const stdout = gitOut(root, args);
    if (stdout === null) return;

    if (!remotes.has(root)) remotes.set(root, gitOut(root, ['remote', 'get-url', 'origin']));
    const remote = remotes.get(root) ?? null;
    const repo = repoNameFromRemote(remote);

    for (const line of stdout.split('\n')) {
      if (!line) continue;
      const [hash, epochStr, subject] = line.split('\x1f');
      if (!hash || seen.has(hash)) continue;
      seen.add(hash);
      commits.push({
        hash,
        timestamp: parseInt(epochStr ?? '0', 10) * 1000,
        repo,
        subject: subject ?? null,
        url: commitUrlFromRemote(remote, hash),
        root,
      });
    }
  };

  // Pass 1: HEAD-only, same as before — covers the overwhelmingly common
  // case (commits on the branch actually checked out) cheaply.
  for (const root of orderedRoots) collect(root, []);
  // Pass 2: every branch, so a commit whose worktree was since removed (the
  // branch itself still exists) still gets counted, attributed to whichever
  // remaining root can still see it.
  for (const root of orderedRoots) collect(root, ['--branches']);

  return commits;
}

/** Current git identity, used to keep other contributors' commits out of the count. */
export function resolveAuthorEmail(dir: string): string | null {
  try {
    const result = spawnSync('git', ['-C', dir, 'config', 'user.email'], GIT_OPTS);
    if (result.status === 0 && typeof result.stdout === 'string') {
      const email = result.stdout.trim();
      return email.length > 0 ? email : null;
    }
  } catch {
    /* no git identity */
  }
  return null;
}

/** Shape the per-model tallies the way `combineBreakdowns()` expects them. */
function modelBreakdownOf(rollup: {
  modelBreakdown: Map<string, ModelBreakdownTally>;
}): Record<string, ModelBreakdownEntry> {
  const out: Record<string, ModelBreakdownEntry> = {};
  for (const [model, e] of rollup.modelBreakdown) {
    out[model] = {
      requestCount: e.requestCount,
      totalInputTokens: e.input,
      totalOutputTokens: e.output,
      totalCostUsd: e.cost,
      totalCacheReadTokens: e.cacheRead,
      totalCacheCreationTokens: e.cacheCreation,
      totalThinkingTokens: e.thinking,
    };
  }
  return out;
}
