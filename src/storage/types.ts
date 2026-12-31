interface HookEventBase {
  readonly tool: string;
  readonly timestamp: number;
  /**
   * True originating platform, stamped by the collector in the hook
   * subprocess, where platform env signals actually exist. Absent on lines
   * written by older collectors and by watchers.
   */
  readonly platform?: string;
  /** Working directory the hook reported; the collector stamps it on every
   *  mode it emits. Absent on lines written by watchers. */
  readonly cwd?: string;
  /** Path to the session transcript; the collector stamps it on every mode it emits. */
  readonly transcriptPath?: string;
  readonly permissionMode?: string;
  /** Set when this tool call was made by a subagent (code.claude.com/docs/en/hooks.md). */
  readonly agentId?: string;
  /** The subagent's type, or the session's `--agent` type. */
  readonly agentType?: string;
}

/**
 * Emitted before a tool call executes. Buffered by the collector, paired
 * with a matching `PostHookEvent` by `HookEventProcessor`.
 */
export interface PreHookEvent extends HookEventBase {
  readonly mode: 'pre';
  readonly toolUseId?: string;
  readonly sessionId?: string;
  readonly toolInput?: unknown;
  readonly inputSize?: number;
  readonly inputHash?: string;
}

/**
 * Emitted after a tool call completes. Paired with its `PreHookEvent` by
 * toolUseId (or FIFO tool-name fallback) to produce a `ToolCallRecord`.
 */
export interface PostHookEvent extends HookEventBase {
  readonly mode: 'post';
  readonly toolUseId?: string;
  readonly sessionId?: string;
  readonly toolInput?: unknown;
  readonly toolOutput?: unknown;
  /** Set only by a post-only event (Cursor's beforeReadFile and afterFileEdit), with no pre event to carry it. */
  readonly inputSize?: number;
  readonly outputSize?: number;
  readonly success?: boolean;
  readonly error?: string;
  readonly isInterrupt?: boolean;
  /**
   * Claude Code's own reported tool-execution time (ms), excluding
   * permission-prompt wait time and PreToolUse hook execution. When present,
   * `HookEventProcessor` prefers this over the pre/post wall-clock delta for
   * `ToolCallRecord.durationMs`, and derives `permissionWaitMs` from the gap
   * between the two.
   */
  readonly nativeDurationMs?: number;
}

/**
 * Emitted when a gated tool call awaits user approval (Claude Code's
 * PermissionRequest hook). Marks the pending `PreHookEvent` as
 * permission-requested; a rejection produces no further hook event, so
 * `HookEventProcessor` infers it when the marked entry expires. A request with
 * no toolUseId (Claude Code sends none) carries the hash of its tool input
 * instead, and pairs with the one unmarked pre in its session that has the
 * same tool and hash.
 */
export interface PermissionRequestHookEvent extends HookEventBase {
  readonly mode: 'permission_request';
  readonly toolUseId?: string;
  readonly sessionId?: string;
  readonly inputHash?: string;
}

/**
 * Emitted when auto permission mode denies a tool call by policy (Claude
 * Code's PermissionDenied hook). Completes the pending `PreHookEvent` with
 * the same toolUseId as errorType 'denied'.
 */
export interface PermissionDeniedHookEvent extends HookEventBase {
  readonly mode: 'permission_denied';
  readonly toolUseId: string;
  readonly sessionId?: string;
  readonly deniedReason?: string;
}

export interface SelfReportHookEvent extends HookEventBase {
  readonly mode: 'self_report';
  readonly sessionId: string;
  readonly reportId: string;
  readonly model: string;
  readonly inputTokens: number;
  readonly outputTokens: number;
  readonly thinkingTokens: number;
  readonly cacheReadTokens: number;
  readonly cacheCreationTokens: number;
}

/** Emitted per LLM API turn with token usage; feeds CostTracker. */
export interface TokenHookEvent extends HookEventBase {
  readonly mode: 'token';
  readonly inputTokens?: number;
  readonly outputTokens?: number;
  readonly cacheReadTokens?: number;
  readonly cacheCreationTokens?: number;
  /** Subset of `cacheCreationTokens` written to the 1-hour cache. Omitted when zero. */
  readonly cacheCreation1hTokens?: number;
  readonly model?: string;
  readonly sessionId?: string;
  /** Anthropic message id (msg_...) — used to dedupe replayed turns after a cursor-based re-read. */
  readonly messageId?: string;
  /**
   * Time (ms) spent waiting on the model API for this turn, from
   * `ParentTranscriptWatcher`'s gap between this transcript line and the
   * line before it. Absent when no previous line was observed, the gap was
   * non-positive or exceeded 30 minutes, or this is not the first line seen
   * for `messageId`.
   */
  readonly responseMs?: number;
}

/** Emitted by the SubagentWatcher for each subagent assistant turn. */
export interface SubagentTokenHookEvent extends HookEventBase {
  readonly mode: 'subagent_token';
  readonly messageId?: string;
  readonly sessionId?: string;
  readonly workflowRunId?: string | null;
  readonly turnUuid?: string;
  readonly model?: string;
  readonly inputTokens?: number;
  readonly outputTokens?: number;
  readonly cacheReadTokens?: number;
  readonly cacheCreationTokens?: number;
  /** See `TokenHookEvent.cacheCreation1hTokens`. */
  readonly cacheCreation1hTokens?: number;
  readonly reasoningTokens?: number;
  readonly stopReason?: string | null;
  readonly schemaFingerprint?: string;
  readonly toolUseIds?: readonly string[];
  /** Subagent type from the transcript's `agent-<id>.meta.json` sidecar, when present. */
  readonly agentType?: string;
}

/** Emitted by the WorkflowWatcher / SubagentWatcher with pipeline health counters. */
export interface ObservabilityHealthHookEvent extends HookEventBase {
  readonly mode: 'observability_health';
  readonly watcher?: 'workflow' | 'subagent';
  readonly filesWatched?: number;
  readonly linesRead?: number;
  readonly bytesRead?: number;
  readonly parseErrors?: number;
  readonly schemaDrifts?: number;
  readonly lastError?: { code: string; class: string } | null;
  readonly event?: string;
  readonly dimension?: string;
  readonly fingerprint?: string;
  readonly workflowRunId?: string;
  readonly costSelfCheckDeltaPct?: number;
}

/**
 * Emitted by Claude Code's StopFailure hook when a turn ends because the
 * model-API call ultimately failed after Claude Code's own internal retries
 * are exhausted (code.claude.com/docs/en/hooks.md). `errorType` is the raw
 * Claude Code error string (e.g. 'rate_limit') — not yet mapped to
 * `ApiErrorType`; that mapping happens downstream in
 * `metrics/api-failure-tracker.ts`, which this file must not depend on.
 */
export interface ApiFailureHookEvent extends HookEventBase {
  readonly mode: 'api_failure';
  readonly sessionId?: string;
  readonly errorType: string;
  readonly errorDetails?: string;
  readonly lastAssistantMessage?: string;
}

/**
 * Emitted by Claude Code's SessionStart hook (code.claude.com/docs/en/hooks.md).
 * Fires on every session (startup/resume/clear/compact/fork) — `source`
 * distinguishes which. Only a `source` of `'resume'`/`'fork'` with a
 * transcript that already has a response carries the four resume-cost
 * fields below (Claude Code v2.1.251+); they're `undefined` for every other
 * `source`, and this event is only actionable when they're present.
 */
export interface SessionStartHookEvent extends HookEventBase {
  readonly mode: 'session_start';
  readonly sessionId?: string;
  readonly source?: string;
  readonly secondsSinceLastResponse?: number;
  readonly contextTokens?: number;
  readonly promptCacheLikelyExpired?: boolean;
  readonly estimatedCacheWriteUsd?: number;
}

/**
 * Emitted by Claude Code's InstructionsLoaded hook, which fires each time a
 * `CLAUDE.md` or `.claude/rules/*.md` file is loaded into context —
 * including at session start (`loadReason: 'session_start'`), a moment no
 * tool-call-based heuristic can observe at all, since Claude Code loads
 * eager instruction files internally with no visible `Read` call
 * (code.claude.com/docs/en/hooks.md).
 */
export interface InstructionsLoadedHookEvent extends HookEventBase {
  readonly mode: 'instructions_loaded';
  readonly sessionId?: string;
  readonly filePath: string;
  readonly memoryType?: string;
  readonly loadReason?: string;
}

/**
 * Emitted by Claude Code's PostModelSwitch hook after the session's model
 * changes (code.claude.com/docs/en/hooks.md). Only `PostModelSwitch` is
 * installed — `PreModelSwitch` exists to block/confirm a switch, which
 * Preflight has no reason to do, and every field here is also present on
 * PostModelSwitch's own input.
 *
 * `source` is `'command'`/`'picker'`/`'sdk'` for a deliberate switch,
 * `'auto'` for a persistent automatic change (e.g. a sustained fallback),
 * or `'resume'` for the model restored on session resume. Claude Code does
 * NOT fire this hook for a single-turn fallback-model-chain substitution
 * that leaves the session's nominal model unchanged — that specific case
 * stays invisible, `source: 'auto'` only covers a persistent switch.
 */
export interface ModelSwitchHookEvent extends HookEventBase {
  readonly mode: 'model_switch';
  readonly sessionId?: string;
  readonly fromModel: string;
  readonly toModel: string;
  readonly requestedModel?: string | null;
  readonly source?: string;
}

/**
 * Emitted by Claude Code's UserPromptSubmit hook, which fires when the user
 * submits a prompt, before Claude processes it (code.claude.com/docs/en/hooks.md).
 * The prompt body is never captured; only a leading `/name` token is, as a
 * skill identifier, so slash-invoked skills can be attributed the way
 * `Skill` tool calls are. The timestamp also serves as a precise "a new task
 * started here" boundary for `TaskDetector`.
 */
export interface UserPromptSubmitHookEvent extends HookEventBase {
  readonly mode: 'user_prompt_submit';
  readonly sessionId?: string;
  readonly slashCommand?: string;
}

/**
 * Emitted by Claude Code's Stop hook, which fires when the main agent has
 * finished responding — does NOT fire on a user interrupt, so this is a
 * corroborating precise signal, not a full replacement for the existing
 * idle-gap heuristics in `TurnTracker`/`TaskDetector` (code.claude.com/docs/en/hooks.md).
 * Deliberately carries no content — `last_assistant_message`,
 * `background_tasks`, and `session_crons` are all real fields on this hook's
 * input, but none of them are needed just to mark "a turn/task ended here".
 */
export interface StopHookEvent extends HookEventBase {
  readonly mode: 'stop';
  readonly sessionId?: string;
}

/**
 * Buffer line discriminated union. `pre`/`post`/`token` are the original
 * collector modes; `permission_request`/`permission_denied` are collector
 * modes for Claude Code's permission hooks. `subagent_token`, `workflow_run`,
 * and `observability_health` are emitted by the SubagentWatcher / WorkflowWatcher.
 * `api_failure` is emitted by the collector for Claude Code's StopFailure
 * hook, `session_start` for its SessionStart hook, `instructions_loaded` for
 * its InstructionsLoaded hook, `model_switch` for its PostModelSwitch hook,
 * `user_prompt_submit`/`stop` for its UserPromptSubmit/Stop hooks.
 */
export type HookEvent =
  | PreHookEvent
  | PostHookEvent
  | PermissionRequestHookEvent
  | PermissionDeniedHookEvent
  | TokenHookEvent
  | SelfReportHookEvent
  | SubagentTokenHookEvent
  | WorkflowRunEvent
  | ObservabilityHealthHookEvent
  | ApiFailureHookEvent
  | SessionStartHookEvent
  | InstructionsLoadedHookEvent
  | ModelSwitchHookEvent
  | UserPromptSubmitHookEvent
  | StopHookEvent;

export interface TokenEvent {
  readonly mode: 'token';
  readonly timestamp: number;
  readonly inputTokens: number;
  readonly outputTokens: number;
  readonly cacheReadTokens: number;
  readonly cacheCreationTokens: number;
  /** See `TokenHookEvent.cacheCreation1hTokens`. */
  readonly cacheCreation1hTokens?: number;
  readonly model: string;
  readonly sessionId?: string;
  /** The API call's id (`TokenHookEvent.messageId`): the key of its usage-ledger entry. */
  readonly usageId?: string;
  /** See `TokenHookEvent.responseMs`'s doc comment. */
  readonly responseMs?: number;
  /** The report's platform: the line's own stamp, else its source's (see `TOKEN_SOURCE_PLATFORM`). */
  readonly platform?: string;
}

export interface SessionSummary {
  readonly sessionId: string;
  readonly startTime: number;
  readonly endTime: number;
  readonly durationMs: number;
  readonly toolCallCount: number;
  readonly developer: string;
  readonly [key: string]: unknown;
}

export type SkillSource = 'tool' | 'slash';

/** The skill run a tool call happened inside; see SkillActivationTracker. */
export interface SkillStamp {
  readonly name: string;
  readonly source: SkillSource;
  readonly runId: string;
  /** The run that was open when this one started, e.g. the skill that invoked this one. */
  readonly parentRunId?: string;
}

export interface ToolCallRecord {
  readonly id: string;
  readonly sessionId: string | null;
  readonly toolName: string;
  readonly toolUseId: string;
  readonly timestamp: number;
  /**
   * Tool execution time. Sourced from Claude Code's own `duration_ms` (see
   * `PostHookEvent.nativeDurationMs`) when available — excludes
   * permission-prompt wait time and PreToolUse hook execution. Falls back to
   * the pre/post hook wall-clock delta on platforms/versions that don't send
   * `duration_ms`, in which case it still includes that wait time.
   */
  readonly durationMs: number | null;
  /**
   * Wall-clock time this tool call spent on permission-prompt/PreToolUse-hook
   * overhead, i.e. the gap `durationMs` above deliberately excludes: the
   * pre/post wall-clock delta minus the native `duration_ms`. `null` when no
   * native `duration_ms` was available to decompose against (in that case
   * `durationMs` itself is the undecomposed wall-clock delta, not 0 overhead).
   * A local single-developer dashboard is the intended consumer — this is
   * "time spent waiting on you", not a tool-speed metric.
   */
  readonly permissionWaitMs?: number | null;
  readonly success: boolean;
  readonly errorType?: string;
  readonly error?: string;
  readonly inputSizeBytes?: number;
  readonly outputSizeBytes?: number;
  readonly inputHash?: string;
  /**
   * Which subagent made this tool call. Taken from the hook payload's own
   * `agent_id` (`PreHookEvent.agentId`/`PostHookEvent.agentId`), which
   * Claude Code documents as present on every hook event fired inside a
   * subagent call. Some installs have been observed never sending it,
   * so when it is absent, empty, over 128 characters or holds control
   * characters (`normalizeAgentId()`), it is backfilled via `backfillAgentId()`
   * (agent-partition.ts), joining on `toolUseId` against tool_use blocks
   * `SubagentWatcher` finds while tailing that subagent's own transcript, which
   * `SubagentAttributionIndex.attributeAtIntake()` reads on demand when the
   * join has no entry yet. Absent for tool calls made by the parent/orchestrator
   * session, and for a subagent call whose tool_use line Claude Code had not
   * written to the transcript yet when the record arrived, or whose transcript
   * the watcher had not discovered yet (best-effort, not persisted
   * retroactively).
   */
  readonly agentId?: string;
  /**
   * Agent type from the hook envelope's `agent_type`, which recent Claude
   * Code sends: the subagent's type (e.g. `Explore`) on a call made inside a
   * subagent, or the session's own agent name (e.g. `claude`) on a parent
   * call when the session runs with `--agent` or the `agent` setting. So its
   * presence does not mean the call came from a subagent; `agentId` does.
   * When the envelope leaves it out (some installs never send it) or
   * sends a value `normalizeAgentType()` rejects, it is backfilled via
   * `backfillAgentType()` (agent-partition.ts) once `agentId` is known, from
   * the subagent transcript's `agent-<id>.meta.json` sidecar (written at
   * spawn), an earlier envelope from the same subagent that carried both
   * fields, or, failing those, the parent's own `Agent` tool call, with the
   * same best-effort timing window as `agentId`. An envelope value that
   * passes `normalizeAgentType()` is never overwritten.
   */
  readonly agentType?: string;
  /** The skill run this tool call happened inside. */
  readonly activeSkill?: SkillStamp;
  /** Skill invoked, from the hook's `tool_input.skill`; only on `toolName === 'Skill'` records. */
  readonly skillName?: string;
  /** Length of the free-text `tool_input.args`; the text itself is never recorded. */
  readonly skillArgsLength?: number;
  /** Number of the PR a `gh pr create` or MCP create_pull_request call opened, parsed from the PR URL in its output. */
  readonly createdPrNumber?: string;
  /** Lowercased `owner/repo` of the PR `createdPrNumber` names, from the same URL. */
  readonly createdPrRepo?: string;
  /** Number of the PR a GitHub MCP update_pull_request or merge_pull_request call named, from its `pullNumber` input. */
  readonly mcpPrNumber?: string;
  /** `owner/repo` a GitHub MCP PR tool call named, from its `owner` and `repo` inputs. */
  readonly mcpPrRepo?: string;
  readonly [key: string]: unknown;
}

const AMENDABLE_ERROR_TYPES = new Set(['timeout', 'rejected']);

export function isAwaitingLatePost(record: Pick<ToolCallRecord, 'errorType'>): boolean {
  return record.errorType !== undefined && AMENDABLE_ERROR_TYPES.has(record.errorType);
}

/**
 * Copies of one call, given oldest first, in the order every view keeps them:
 * a copy that saw the call end (its post or its failure) before one still
 * awaiting a late post, and otherwise the newer first.
 */
export function preferredCopiesFirst<T>(
  oldestFirst: readonly T[],
  copyOf: (item: T) => Pick<ToolCallRecord, 'errorType'>,
): T[] {
  return [...oldestFirst]
    .reverse()
    .sort((a, b) => Number(isAwaitingLatePost(copyOf(a))) - Number(isAwaitingLatePost(copyOf(b))));
}

export function amendRecord(previous: ToolCallRecord, amend: ToolCallRecord): ToolCallRecord {
  const { errorType: _replaced, ...intake } = previous;
  return { ...intake, ...amend };
}

export interface ReplayTimelineEntry {
  readonly timestamp: number;
  /** Identifies the call across saves. Absent in sessions persisted before it existed. */
  readonly toolUseId?: string;
  readonly toolName: string;
  readonly durationMs: number | null;
  readonly success: boolean;
  readonly filePath?: string;
  readonly command?: string;
  // Without cwd, replayed session git activity cannot be attributed to the specific git worktree.
  readonly cwd?: string;
  readonly isTestCommand?: boolean;
  readonly isBuildCommand?: boolean;
  readonly isLintCommand?: boolean;
  readonly errorType?: string;
  /**
   * Which subagent made this tool call — same signal as `ToolCallRecord.agentId`,
   * threaded through so Replay UI sequence detectors can partition by agent
   * (see `analyzeReplayTimeline` in `dashboard/routes/replay-analyzer.ts`).
   * Absent for tool calls made by the parent/orchestrator session.
   */
  readonly agentId?: string;
  /** Only on `toolName === 'Skill'` entries; lets History count loops and per-skill calls without the live attributor. */
  readonly skillName?: string;
  /** Only on `toolName === 'Agent'` entries, from the hook payload's `subagent_type`. */
  readonly agentType?: string;
  /** Same as `ToolCallRecord.createdPrNumber`; absent in sessions persisted before it existed. */
  readonly createdPrNumber?: string;
  /** Same as `ToolCallRecord.createdPrRepo`; absent in sessions persisted before it existed. */
  readonly createdPrRepo?: string;
  /** Same as `ToolCallRecord.mcpPrNumber`; absent in sessions persisted before it existed. */
  readonly mcpPrNumber?: string;
  /** Same as `ToolCallRecord.mcpPrRepo`; absent in sessions persisted before it existed. */
  readonly mcpPrRepo?: string;
  /** Only when true: a Bash call run in the background, whose `success` was reported when it started. */
  readonly runInBackground?: boolean;
}

/**
 * Where a session's spend went, sliced by one of these facets. Every facet
 * value is a {@link AttributionBucket}; History aggregates buckets across
 * sessions and expresses each as a share of total spend. `plugin` is not a
 * persisted facet: it is derived at read time from the `<plugin>:` prefix
 * Claude Code puts on plugin skills and agents.
 */
export type AttributionFacet = 'tool' | 'skill' | 'subagent';

export interface TokenBreakdown {
  readonly inputTokens: number;
  readonly outputTokens: number;
  readonly cacheReadTokens: number;
  readonly cacheCreationTokens: number;
}

/** Dollar cost of each {@link TokenBreakdown} category, priced per model at attribution time. */
export interface UsdBreakdown {
  readonly inputUsd: number;
  readonly outputUsd: number;
  readonly cacheReadUsd: number;
  readonly cacheCreationUsd: number;
}

export interface AttributionBucket {
  readonly costUsd: number;
  /** input + output + cache-read + cache-creation tokens; 0 when the facet has no token signal. */
  readonly tokens: number;
  /** Tool calls for `tool`/`skill`, API requests for `subagent`. */
  readonly count: number;
  /** Summed tool-call wall time; 0 when not measured. */
  readonly durationMs: number;
  /** Per-category split of `tokens`; absent on legacy files and when the facet has no per-category signal. */
  readonly breakdown?: TokenBreakdown;
  /** Per-category dollars of `costUsd`; absent on files written before it existed. */
  readonly breakdownUsd?: UsdBreakdown;
}

export interface SessionAttribution {
  readonly buckets: Partial<Record<AttributionFacet, Record<string, AttributionBucket>>>;
  /** USD spent on API requests whose prompt (input + cache read + cache creation) exceeded {@link HIGH_CONTEXT_TOKENS}. */
  readonly highContextCostUsd: number;
  /**
   * Sum over assistant turns of the gap between the assistant transcript line
   * and the line before it: an estimate of time spent waiting on the model
   * API. null when no transcript was observed.
   */
  readonly apiDurationMs: number | null;
}

/** Prompt size above which a request counts toward `highContextCostUsd`. */
export const HIGH_CONTEXT_TOKENS = 150_000;

export interface AuditEntry {
  readonly timestamp: number;
  readonly action: string;
  readonly tool?: string;
  readonly detail?: string;
  // Optional because legacy on-disk records predate this field.
  readonly id?: string;
  readonly [key: string]: unknown;
}

export interface SubagentTokenEvent {
  readonly mode: 'subagent_token';
  readonly timestamp: number;
  readonly agentId: string;
  readonly workflowRunId: string | null;
  readonly messageId: string;
  readonly model: string;
  readonly usage: {
    readonly inputTokens: number;
    readonly outputTokens: number;
    readonly cacheCreationTokens: number;
    readonly cacheReadTokens: number;
    readonly reasoningTokens: number;
  };
  readonly parentSessionId: string;
}

export interface WorkflowRunEvent extends HookEventBase {
  readonly mode: 'workflow_run';
  readonly workflowRunId: string;
  readonly status: string;
  readonly durationMs: number | null;
  readonly totalTokens: number;
  readonly agentCount: number;
  readonly workflowName: string;
  readonly phases: readonly string[];
  readonly workflowProgress: ReadonlyArray<{
    readonly type?: string;
    readonly state?: string;
    readonly agentId?: string;
  }>;
  readonly parentSessionId: string;
}
