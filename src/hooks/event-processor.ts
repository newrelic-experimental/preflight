/**
 * Hook Event Processor — pairs raw pre/post HookEvents into ToolCallRecords.
 *
 * Polls the JSONL buffer via LocalStore.drainBuffer(), matches PreToolUse
 * events with their corresponding PostToolUse/PostToolUseFailure by toolUseId,
 * computes duration, and emits completed ToolCallRecords via a callback.
 *
 * Handles orphans:
 *   - Pre events without a post within their wait (pendingTtlMs) → timeout record
 *   - Permission-requested pre events (PermissionRequest seen, then nothing —
 *     Claude Code fires no hook event for an interactive user rejection)
 *     without a post within their permission wait (pendingTtlMs) → rejected record
 *   - Post events with no pending pre whose call was not already counted,
 *     here or in counted/ → record with durationMs: null
 *   - A second post for a session's toolUseId that already has a record and
 *     no pending pre → amends that record
 */

import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { createLogger } from '../core/index.js';
import { normalizeAgentId, normalizeAgentType } from '../lib/agent-id.js';
import { createDefaultRegistry, GENERIC_MCP_PLATFORM_NAME } from '../platforms/index.js';
import type { PlatformAdapter } from '../platforms/types.js';
import type { LocalStore } from '../storage/local-store.js';
import type {
  HookEvent,
  PreHookEvent,
  PostHookEvent,
  PermissionRequestHookEvent,
  PermissionDeniedHookEvent,
  TokenHookEvent,
  SelfReportHookEvent,
  SubagentTokenHookEvent,
  ObservabilityHealthHookEvent,
  ApiFailureHookEvent,
  SessionStartHookEvent,
  InstructionsLoadedHookEvent,
  ModelSwitchHookEvent,
  UserPromptSubmitHookEvent,
  StopHookEvent,
  ToolCallRecord,
  TokenEvent,
  SubagentTokenEvent,
  WorkflowRunEvent,
} from '../storage/types.js';
import { DedupRingRegistry } from './dedup-ring.js';
import { clampToken, MODEL_RE, reportKey } from './self-report.js';
import { isMintedToolUseId } from './minted-tool-use-ids.js';
import {
  KIRO_CONTEXT_LOADER_TOOL,
  parseToolSpecificFields,
  skillCallName,
} from './tool-parsers.js';

const logger = createLogger('event-processor');

/**
 * Maps a raw platform tool name via the adapter, falling back to the raw
 * name when the adapter can't recognize it (i.e. returns the literal string
 * `'Unknown'`). Without this fallback, every unmapped tool would collapse
 * into the same `'Unknown'` bucket — losing the original name in telemetry
 * and letting distinct unmapped tools collide on the same pairing key.
 */
function mapToolNameOrOriginal(adapter: PlatformAdapter, rawToolName: string): string {
  const mapped = adapter.mapToolName(rawToolName);
  return mapped === 'Unknown' ? rawToolName : mapped;
}

export interface HookEventProcessorOptions {
  store: LocalStore;
  pollIntervalMs?: number;
  orphanTimeoutMs?: number;
  /** Maximum pre-events held in memory awaiting a post. Defaults to 2000. */
  maxPendingEvents?: number;
  /**
   * When true, each poll cycle drains every per-session buffer file
   * (`buffer-*.jsonl`) via `LocalStore.drainAllBuffers()` instead of the
   * single per-session file. Used by `--local` mode where the dashboard
   * owns no specific Claude Code session and must surface events from every
   * live session.
   */
  drainAllSessions?: boolean;
  admitRecord?: (record: ToolCallRecord) => ToolCallRecord | null;
  onRecord: (record: ToolCallRecord) => void;
  /** Fires for every pre event as it is processed, before its record exists; errors swallowed. */
  onPreToolUse?: (event: PreHookEvent) => void;
  onRecordAmend?: (record: ToolCallRecord) => void;
  onTokenEvent?: (event: TokenEvent) => void;
  onSelfReport?: (event: SelfReportHookEvent) => void;
  /**
   * Fires for every ToolCallRecord whose `toolName === 'Agent'` that
   * `admitRecord` admits, and again for the late post of a counted call it
   * admitted. Feeds WorkflowRunTracker without altering the existing onRecord
   * pipeline. Invoked AFTER onRecord; errors are logged and swallowed.
   */
  onWorkflowAgent?: (record: ToolCallRecord) => void;
  /** Fires for every `mode: 'subagent_token'` line; errors swallowed. */
  onSubagentTurn?: (turn: SubagentTurnEvent) => void;
  /** Fires for every `mode: 'observability_health'` line; errors swallowed. */
  onObservabilityHealth?: (event: ObservabilityHealthFrame) => void;
  /** Fires for every `mode: 'subagent_token'` line as the typed wire shape. */
  onSubagentToken?: (event: SubagentTokenEvent) => void;
  /** Fires for every `mode: 'workflow_run'` line; errors swallowed. */
  onWorkflowRun?: (event: WorkflowRunEvent) => void;
  /** Fires for every `mode: 'api_failure'` line; errors swallowed. */
  onApiFailure?: (event: ApiFailureFrame) => void;
  /** Fires for every `mode: 'session_start'` line; errors swallowed. */
  onSessionStart?: (event: SessionStartFrame) => void;
  /** Fires for every `mode: 'instructions_loaded'` line; errors swallowed. */
  onInstructionsLoaded?: (event: InstructionsLoadedFrame) => void;
  /** Fires for every `mode: 'model_switch'` line; errors swallowed. */
  onModelSwitch?: (event: ModelSwitchFrame) => void;
  /** Fires for every `mode: 'user_prompt_submit'` line; errors swallowed. */
  onUserPromptSubmit?: (event: BoundaryFrame) => void;
  /** Fires for every `mode: 'stop'` line; errors swallowed. */
  onStop?: (event: BoundaryFrame) => void;
  /**
   * Adapter used to map each platform's raw tool names (e.g. Kiro's `fs_read`)
   * to Preflight's canonical vocabulary (`Read`) before pairing/emitting.
   * Defaults to the process's auto-detected platform (env-var based via
   * `createDefaultRegistry().getActive()`), which resolves to `GenericMcpAdapter`
   * (identity mapping) when no platform-specific env vars are present.
   */
  platformAdapter?: PlatformAdapter;
}

/**
 * Flattened processor-internal shape extracted from a `mode: 'subagent_token'`
 * buffer entry, with all-numeric defaults applied. This is DISTINCT from the
 * storage `SubagentTokenEvent` wire shape (imported above): token counts are
 * hoisted to top-level fields here (rather than nested under `usage`), and it
 * carries extra processor-derived fields (`turnUuid`, `stopReason`,
 * `schemaFingerprint`). Not a duplicate of `SubagentTokenEvent`.
 */
export interface SubagentTurnEvent {
  readonly timestampMs: number;
  readonly parentSessionId: string;
  readonly agentId: string;
  readonly workflowRunId: string | null;
  readonly messageId: string;
  readonly turnUuid: string;
  readonly model: string;
  readonly inputTokens: number;
  readonly outputTokens: number;
  readonly cacheReadTokens: number;
  readonly cacheCreationTokens: number;
  /** Subset of `cacheCreationTokens` written to the 1-hour cache. Omitted when zero. */
  readonly cacheCreation1hTokens?: number;
  readonly reasoningTokens: number;
  readonly stopReason: string | null;
  readonly schemaFingerprint: string;
  readonly toolUseIds: readonly string[];
  /** Subagent type from the transcript's meta sidecar; absent when unknown or invalid. */
  readonly agentType?: string;
}

/** Wire-shape data extracted from a `mode: 'observability_health'` entry. */
export interface ObservabilityHealthFrame {
  readonly timestamp: number;
  readonly watcher: 'workflow' | 'subagent';
  readonly filesWatched: number;
  readonly linesRead: number;
  readonly bytesRead: number;
  readonly parseErrors: number;
  readonly schemaDrifts: number;
  readonly lastError: { code: string; class: string } | null;
  readonly event?: string;
  readonly dimension?: string;
  readonly fingerprint?: string;
  readonly workflowRunId?: string;
  readonly costSelfCheckDeltaPct?: number;
}

/**
 * Wire-shape data extracted from a `mode: 'api_failure'` entry. `rawErrorType`
 * is deliberately kept as Claude Code's raw error string (e.g. 'overloaded'),
 * NOT mapped to `ApiErrorType` — this file must not depend on `metrics/`, so
 * mapping happens downstream in the callback wiring, mirroring how
 * `ObservabilityHealthFrame` stays domain-agnostic too.
 */
export interface ApiFailureFrame {
  readonly timestamp: number;
  readonly sessionId: string | null;
  readonly rawErrorType: string;
  readonly errorDetails?: string;
  readonly lastAssistantMessage?: string;
}

/** Wire-shape data extracted from a `mode: 'session_start'` entry. */
export interface SessionStartFrame {
  readonly timestamp: number;
  readonly sessionId: string | null;
  readonly source?: string;
  readonly secondsSinceLastResponse?: number;
  readonly contextTokens?: number;
  readonly promptCacheLikelyExpired?: boolean;
  readonly estimatedCacheWriteUsd?: number;
}

/** Wire-shape data extracted from a `mode: 'instructions_loaded'` entry. */
export interface InstructionsLoadedFrame {
  readonly timestamp: number;
  readonly sessionId: string | null;
  readonly filePath: string;
  readonly memoryType?: string;
  readonly loadReason?: string;
}

/** Wire-shape data extracted from a `mode: 'model_switch'` entry. */
export interface ModelSwitchFrame {
  readonly timestamp: number;
  readonly sessionId: string | null;
  readonly fromModel: string;
  readonly toModel: string;
  readonly requestedModel?: string | null;
  readonly source?: string;
}

/**
 * Wire-shape data extracted from a `mode: 'user_prompt_submit'` or
 * `mode: 'stop'` entry — both carry nothing beyond a timestamp/sessionId
 * (see the doc comments on `UserPromptSubmitHookEvent`/`StopHookEvent` in
 * storage/types.ts for why), so one shared frame type covers both.
 */
export interface BoundaryFrame {
  readonly timestamp: number;
  readonly sessionId: string | null;
  readonly slashCommand?: string;
  readonly cwd?: string;
  /** The collector's platform stamp on the hook line, when it carried one. */
  readonly platform?: string;
}

function numAttr(v: unknown): number {
  return typeof v === 'number' && Number.isFinite(v) && v >= 0 ? v : 0;
}

function tokenCount(v: unknown): number {
  return clampToken(numAttr(v));
}

const MAX_REPORT_AGE_MS = 30 * 24 * 60 * 60 * 1000;
const MAX_REPORT_SKEW_MS = 5 * 60 * 1000;

function reportTimestamp(t: unknown, now: number): number {
  return typeof t === 'number' && t >= now - MAX_REPORT_AGE_MS && t <= now + MAX_REPORT_SKEW_MS
    ? t
    : now;
}

/**
 * The attribution fields every record shape carries. Pre wins over post for
 * `transcriptPath`, `permissionMode`, `cwd`, `agentId`, `agentType`, and
 * `platform`: the collector stamps both, and pre is the event that observed
 * the call start. `inputSize` comes from pre, or from the post of a call that
 * has no pre event. The collector copies the
 * envelope's `agent_id` and `agent_type` raw, so they pass `normalizeAgentId()`
 * and `normalizeAgentType()` here like every other id and type source; an
 * invalid value counts as absent, which leaves it for `backfillAgentId()` /
 * `backfillAgentType()` to fill.
 */
function attributionFields(pre: PreHookEvent | undefined, post?: PostHookEvent) {
  const transcriptPath = pre?.transcriptPath ?? post?.transcriptPath;
  const permissionMode = pre?.permissionMode ?? post?.permissionMode;
  const cwd = pre?.cwd ?? post?.cwd;
  const agentId = normalizeAgentId(pre?.agentId) ?? normalizeAgentId(post?.agentId);
  const agentType = normalizeAgentType(pre?.agentType) ?? normalizeAgentType(post?.agentType);
  const platform = pre?.platform ?? post?.platform;
  const inputSize = pre?.inputSize ?? post?.inputSize;
  return {
    ...(inputSize !== undefined && { inputSizeBytes: inputSize }),
    ...(pre?.inputHash !== undefined && { inputHash: pre.inputHash }),
    ...(transcriptPath !== undefined && { transcriptPath }),
    ...(permissionMode !== undefined && { permissionMode }),
    ...(cwd !== undefined && { cwd }),
    ...(agentId !== undefined && { agentId }),
    ...(agentType !== undefined && { agentType }),
    ...(platform !== undefined && { platform }),
  };
}

/** What the post event says about how the call ended. */
function outcomeFields(post: PostHookEvent) {
  return {
    success: post.success ?? true,
    ...(post.isInterrupt === true && { errorType: 'interrupted' }),
    ...(post.error !== undefined && { error: post.error }),
    ...(post.outputSize !== undefined && { outputSizeBytes: post.outputSize }),
  };
}

// Matches the synthetic tool_result Claude Code writes into the transcript
// when a PreToolUse hook exits 2 (e.g. "PreToolUse:Bash hook error: [...]:
// <stderr>"), captured empirically — code.claude.com/docs/en/hooks does not
// document this transcript shape, so this is a best-effort signal that may
// need updating if Claude Code changes the message format.
const HOOK_BLOCK_MESSAGE_RE = /^PreToolUse:\S+ hook error:/;

/**
 * A blocked PreToolUse hook (exit code 2, or a JSON deny decision) leaves no
 * hook event of its own — every configured PreToolUse hook runs to
 * completion regardless of another hook's decision, so Preflight's own hook
 * still fires and records the pre event normally. The only place the block
 * is visible is the transcript: Claude Code appends a synthetic tool_result
 * for the original tool_use_id, `is_error: true`, whose content starts with
 * "PreToolUse:<Tool> hook error:". Reads the transcript fresh on every call
 * (only reached for already-orphaned entries, not the hot path) rather than
 * maintaining cursor state — see ParentTranscriptWatcher for the tailing
 * approach used on the hot path instead.
 */
function wasBlockedByPreToolUseHook(
  transcriptPath: string | undefined,
  toolUseId: string,
): boolean {
  if (!transcriptPath) return false;
  let raw: string;
  try {
    raw = readFileSync(transcriptPath, 'utf-8');
  } catch {
    return false;
  }
  for (const line of raw.split('\n')) {
    if (!line.includes(toolUseId)) continue;
    let parsed: unknown;
    try {
      parsed = JSON.parse(line);
    } catch {
      continue;
    }
    const content = (parsed as { message?: { content?: unknown } }).message?.content;
    if (!Array.isArray(content)) continue;
    for (const block of content as unknown[]) {
      if (typeof block !== 'object' || block === null) continue;
      const b = block as Record<string, unknown>;
      if (
        b.type === 'tool_result' &&
        b.tool_use_id === toolUseId &&
        b.is_error === true &&
        typeof b.content === 'string' &&
        HOOK_BLOCK_MESSAGE_RE.test(b.content)
      ) {
        return true;
      }
    }
  }
  return false;
}

/**
 * Platform of each token-report source, keyed by the line's `tool` tag.
 * Watchers run in the server, not the hook subprocess, so their lines carry
 * no platform stamp. Each value is what that source's sessions' own hooks
 * stamp, so a token report and its session's tool calls agree:
 * `claude-code` per ClaudeCodeAdapter.platformName, `copilot` per the
 * `NEW_RELIC_AI_PLATFORM=copilot` hook command in CopilotAdapter and
 * CopilotSdkAdapter's setup instructions, and `copilot-app` per the
 * `MCP_CLIENT=copilot-app` hook command in CopilotAppAdapter's.
 */
const TOKEN_SOURCE_PLATFORM: ReadonlyMap<string, string> = new Map([
  ['transcript', 'claude-code'],
  ['copilot-usage', 'copilot'],
  ['copilot-sdk-usage', 'copilot'],
  ['copilot-app-usage', 'copilot-app'],
  ['copilot-session-usage', 'copilot'],
]);

const DEFAULT_POLL_INTERVAL_MS = 100;
const DEFAULT_ORPHAN_TIMEOUT_MS = 60_000;
const PERMISSION_REQUESTED_TIMEOUT_MS = 300_000;
export const DEFAULT_MAX_PENDING = 2_000;
// Claude Code caps a Bash call at 10 minutes; a subagent (Agent, or Task on
// older clients) has no cap.
const LONG_RUNNING_TOOL_TTL_MS: ReadonlyMap<string, number> = new Map([
  ['Bash', 11 * 60_000],
  ['Agent', 30 * 60_000],
  ['Task', 30 * 60_000],
]);
const FALLBACK_LATE_POST_WINDOW_MS = DEFAULT_ORPHAN_TIMEOUT_MS;
const KIRO_PLATFORM_NAME = 'kiro';
/**
 * VS Code's subagent tools. VS Code agent hooks send the subagent's own events
 * under the parent's session id. Copilot CLI, stamped `copilot` too, runs its
 * `task` subagent under a session of its own, so only these raw names count.
 */
const VSCODE_SUBAGENT_TOOLS: ReadonlySet<string> = new Set([
  'runSubagent',
  'search_subagent',
  'explore_subagent',
  'execution_subagent',
]);
const SUBAGENT_TOOL = 'Agent';

/**
 * Lifecycle of a pre event awaiting its completion. `awaiting_post` is the
 * normal path; `permission_requested` means Claude Code asked the user to
 * approve this call, matched by tool_use_id when the request carries one and
 * otherwise by session, tool and input hash (see findPermissionRequestedKey).
 * A rejection fires no further hook event, so an entry that expires in this
 * phase is classified 'rejected' rather than 'timeout'.
 */
interface PendingEntry {
  readonly event: PreHookEvent;
  readonly phase: 'awaiting_post' | 'permission_requested';
}

interface CountedUnpaired {
  readonly event: PreHookEvent;
  readonly recordId: string;
  readonly recordToolUseId: string;
  readonly matchUntil: number;
  readonly admitted: boolean;
}

function findOldestFallbackKey(
  entries: ReadonlyMap<string, { readonly event: PreHookEvent; readonly matchUntil?: number }>,
  post: PostHookEvent,
): string | undefined {
  let oldestKey: string | undefined;
  let oldestTimestamp = Infinity;
  for (const [k, { event: pre, matchUntil }] of entries) {
    if (
      (pre.toolUseId === undefined || isMintedToolUseId(pre.toolUseId)) &&
      pre.tool.toLowerCase() === post.tool.toLowerCase() &&
      (pre.sessionId ?? post.sessionId) === (post.sessionId ?? pre.sessionId) &&
      (matchUntil === undefined || post.timestamp <= matchUntil) &&
      pre.timestamp < oldestTimestamp
    ) {
      oldestKey = k;
      oldestTimestamp = pre.timestamp;
    }
  }
  return oldestKey;
}

export class HookEventProcessor {
  private store: LocalStore;
  private readonly pollIntervalMs: number;
  private readonly orphanTimeoutMs: number;
  private drainAllSessions: boolean;
  private readonly admitRecord: (record: ToolCallRecord) => ToolCallRecord | null;
  private readonly onRecord: (record: ToolCallRecord) => void;
  private readonly onPreToolUse: ((event: PreHookEvent) => void) | null;
  private readonly onRecordAmend: ((record: ToolCallRecord) => void) | null;
  private readonly onTokenEvent: ((event: TokenEvent) => void) | null;
  private readonly onSelfReport: ((event: SelfReportHookEvent) => void) | null;
  private readonly onWorkflowAgent: ((record: ToolCallRecord) => void) | null;
  private readonly onSubagentTurn: ((turn: SubagentTurnEvent) => void) | null;
  private readonly onObservabilityHealth: ((event: ObservabilityHealthFrame) => void) | null;
  private readonly onSubagentToken: ((event: SubagentTokenEvent) => void) | null;
  private readonly onWorkflowRun: ((event: WorkflowRunEvent) => void) | null;
  private readonly onApiFailure: ((event: ApiFailureFrame) => void) | null;
  private readonly onSessionStart: ((event: SessionStartFrame) => void) | null;
  private readonly onInstructionsLoaded: ((event: InstructionsLoadedFrame) => void) | null;
  private readonly onModelSwitch: ((event: ModelSwitchFrame) => void) | null;
  private readonly onUserPromptSubmit: ((event: BoundaryFrame) => void) | null;
  private readonly onStop: ((event: BoundaryFrame) => void) | null;
  private readonly platformAdapter: PlatformAdapter;
  /**
   * Kiro CLI engine v3 runs a subagent as a nested session under the parent's
   * session id, so its `SessionStart` and `UserPromptSubmit` look like a new
   * session and a new user prompt. Per session, the start time of each open
   * subagent call (pre seen, post not yet); the nested boundary events that
   * arrive while one is open are dropped. A call that never returns stops
   * counting after the subagent TTL, and a `Stop` ends the turn.
   */
  private readonly openSubagentCalls = new Map<string, number[]>();
  /**
   * VS Code agent hooks send one `UserPromptSubmit` holding the subagent's
   * prompt under the parent's session id, right after the subagent starts.
   * Per session, the VS Code subagent calls whose nested prompt has not come
   * yet, oldest first. Each drops exactly one prompt, so once its nested
   * prompt has come, a call that never reports back (a cancelled chat, say)
   * cannot drop the user's next one. A call cancelled before then drops the
   * user's next prompt instead. The call's own post or denial, a `Stop`, or
   * the subagent TTL clears it.
   */
  private readonly vsCodeSubagentPrompts = new Map<
    string,
    { readonly toolUseId: string | undefined; readonly startedAt: number }[]
  >();
  /**
   * Set from a non-generic `platform` value carried on a pre/post event (see
   * `applyStampedPlatform`) — overrides `platformAdapter` once a hook-time
   * stamp names a registered adapter. Last non-generic stamp wins; a
   * `generic-mcp` or unrecognized stamp never overrides. This process-level
   * field only feeds `activePlatform` (the session-summary label); tool-name
   * mapping uses the per-session map below, so in `drainAllSessions` mode
   * concurrent sessions from different platforms each map with their own
   * stamped adapter.
   */
  private stampedPlatformAdapter: PlatformAdapter | null = null;
  /**
   * Per-session stamped adapters, scoped by sessionId like
   * subagentDedupRegistry/tokenDedupRegistry below — without this, one
   * mutable process-level adapter would mis-map tool names for interleaved
   * sessions from different platforms in `drainAllSessions` mode.
   * FIFO-bounded; values are shared singletons from one registry.
   */
  private readonly stampedAdapterBySession = new Map<string, PlatformAdapter>();
  private static readonly MAX_STAMPED_SESSIONS = 100;
  private registeredAdaptersByName: Map<string, PlatformAdapter> | null = null;
  /**
   * In-memory, per-agent dedup of subagent turns by messageId (one DedupRing
   * per agent, LRU-bounded across agents). Session cost does not depend on
   * it: CostTracker keys each subagent turn by its messageId, across restarts
   * too.
   */
  private readonly subagentDedupRegistry = new DedupRingRegistry(50, 4096);
  /**
   * Dedup ring of `(workflowRunId, timestamp)` for recent workflow_run
   * events, mirroring subagentDedup above. This path only matters for
   * `--local` mode's buffer.jsonl route — `--stdio` mode's WorkflowWatcher
   * calls ingestScriptWorkflowRun() directly in-process, bypassing the
   * buffer/crash-recovery path entirely. The drain-claim crash-recovery
   * path can re-deliver the same buffered line after a crash mid-write;
   * without this, that redelivery emits a duplicate AiWorkflowRun event
   * (doubling cost/token metrics for that run) since a new poll cycle's
   * legitimate re-emission for the SAME run uses a different timestamp.
   */
  private readonly workflowRunDedup = new Set<string>();
  private readonly workflowRunDedupOrder: string[] = [];
  /**
   * In-memory, per-session dedup of token events by messageId, a cheap first
   * filter for consumers such as AiTurnCost. Session cost does not depend on
   * it: CostTracker keys every usage by the same id (`TokenEvent.usageId`),
   * across restarts too. Across sessions (a fork), the BilledTurnLedger in
   * the watchers decides.
   */
  private readonly tokenDedupRegistry = new DedupRingRegistry(50, 4096);

  private readonly pending: Map<string, PendingEntry> = new Map();
  private readonly countedUnpaired: Map<string, CountedUnpaired> = new Map();
  private readonly unpersistedCountedIds = new Map<string, string>();
  private readonly completedCalls = new Map<string, ToolCallRecord>();
  private readonly maxPendingEvents: number;
  private intervalId: ReturnType<typeof setInterval> | null = null;
  private running = false;

  private readonly boundBeforeExit: () => void;
  private readonly boundSigterm: () => void;

  constructor(options: HookEventProcessorOptions) {
    this.store = options.store;
    this.pollIntervalMs = options.pollIntervalMs ?? DEFAULT_POLL_INTERVAL_MS;
    this.orphanTimeoutMs = options.orphanTimeoutMs ?? DEFAULT_ORPHAN_TIMEOUT_MS;
    this.drainAllSessions = options.drainAllSessions ?? false;
    this.maxPendingEvents = options.maxPendingEvents ?? DEFAULT_MAX_PENDING;
    this.admitRecord = options.admitRecord ?? ((record) => record);
    this.onRecord = options.onRecord;
    this.onPreToolUse = options.onPreToolUse ?? null;
    this.onRecordAmend = options.onRecordAmend ?? null;
    this.onTokenEvent = options.onTokenEvent ?? null;
    this.onSelfReport = options.onSelfReport ?? null;
    this.onWorkflowAgent = options.onWorkflowAgent ?? null;
    this.onSubagentTurn = options.onSubagentTurn ?? null;
    this.onObservabilityHealth = options.onObservabilityHealth ?? null;
    this.onSubagentToken = options.onSubagentToken ?? null;
    this.onWorkflowRun = options.onWorkflowRun ?? null;
    this.onApiFailure = options.onApiFailure ?? null;
    this.onSessionStart = options.onSessionStart ?? null;
    this.onInstructionsLoaded = options.onInstructionsLoaded ?? null;
    this.onModelSwitch = options.onModelSwitch ?? null;
    this.onUserPromptSubmit = options.onUserPromptSubmit ?? null;
    this.onStop = options.onStop ?? null;
    this.platformAdapter = options.platformAdapter ?? createDefaultRegistry().getActive();

    this.boundBeforeExit = () => {
      this.stop();
    };
    this.boundSigterm = () => {
      this.stop();
    };
  }

  /**
   * The platform name currently in effect — the last non-generic
   * hook-stamped adapter (see `applyStampedPlatform`) if one has been seen,
   * else the explicitly injected `platformAdapter`, else the auto-detected
   * default. Not construction-time-only: a stamped event can flip this on
   * any later read.
   */
  get activePlatform(): string {
    return this.currentAdapter.platformName;
  }

  private get currentAdapter(): PlatformAdapter {
    return this.stampedPlatformAdapter ?? this.platformAdapter;
  }

  /**
   * Lazily builds the platformName → adapter map from the full registry, once
   * per process — avoids the registry-construction cost for the common case
   * where no event ever carries a `platform` stamp.
   */
  private getRegisteredAdaptersByName(): Map<string, PlatformAdapter> {
    if (this.registeredAdaptersByName === null) {
      this.registeredAdaptersByName = new Map(
        createDefaultRegistry()
          .getRegistered()
          .map((adapter) => [adapter.platformName, adapter]),
      );
    }
    return this.registeredAdaptersByName;
  }

  /**
   * See `stampedPlatformAdapter`'s and `stampedAdapterBySession`'s doc
   * comments for the override rules. The name-equality shortcut skips
   * registry construction for the common case where every stamp names the
   * already-active adapter.
   */
  private applyStampedPlatform(sessionId: string | undefined, platformName: string): void {
    if (platformName === GENERIC_MCP_PLATFORM_NAME) return;
    const adapter =
      platformName === this.currentAdapter.platformName
        ? this.currentAdapter
        : this.getRegisteredAdaptersByName().get(platformName);
    if (!adapter) return;
    this.stampedPlatformAdapter = adapter;
    if (sessionId === undefined) return;
    if (
      !this.stampedAdapterBySession.has(sessionId) &&
      this.stampedAdapterBySession.size >= HookEventProcessor.MAX_STAMPED_SESSIONS
    ) {
      const oldest = this.stampedAdapterBySession.keys().next().value;
      if (oldest !== undefined) this.stampedAdapterBySession.delete(oldest);
    }
    this.stampedAdapterBySession.set(sessionId, adapter);
  }

  /**
   * The adapter used to map this session's tool names — its own stamped
   * adapter when one has been seen, else the process-level current adapter
   * (which covers events from collectors too old to stamp).
   */
  private adapterForSession(sessionId: string | undefined): PlatformAdapter {
    const stamped =
      sessionId !== undefined ? this.stampedAdapterBySession.get(sessionId) : undefined;
    return stamped ?? this.currentAdapter;
  }

  start(): void {
    if (this.running) {
      logger.warn('HookEventProcessor already running');
      return;
    }

    this.running = true;

    this.intervalId = setInterval(() => {
      this.poll();
    }, this.pollIntervalMs);
    this.intervalId.unref();

    process.once('beforeExit', this.boundBeforeExit);
    process.once('SIGTERM', this.boundSigterm);

    logger.info('Event processor started', {
      pollIntervalMs: this.pollIntervalMs,
      orphanTimeoutMs: this.orphanTimeoutMs,
    });
  }

  stop(): void {
    if (this.running) this.store.giveUpHeldOrder();
    this.halt();
    // Always flush remaining pre-events as orphans — even on a second stop() call
    // or when stop() is called without start(). A second call on an already-empty
    // pending map is a no-op.
    this.flushPending();
  }

  halt(): void {
    if (this.running) {
      this.running = false;

      if (this.intervalId !== null) {
        clearInterval(this.intervalId);
        this.intervalId = null;
      }

      process.removeListener('beforeExit', this.boundBeforeExit);
      process.removeListener('SIGTERM', this.boundSigterm);

      // Final drain
      try {
        const events = this.drainOnce();
        if (events.length > 0) {
          this.processEvents(events);
        }
      } catch {
        logger.warn('Failed to drain buffer during shutdown');
      }

      logger.info('Event processor stopped');
    }
  }

  /**
   * Hot-swap the underlying LocalStore and session-drain mode without
   * recreating the processor or its callbacks. Used when the provisional
   * unscoped store is replaced by the real session-scoped store once the
   * Claude Code session ID is resolved asynchronously. The last drain of the
   * old store still holds claims in order, and the new store takes them later,
   * so the new session's pending pres stay pending for the posts in those
   * claims. A scoped store never drains another session's buffer, so that
   * session's pending pres count once now, as timeouts. A post of theirs left
   * in this process's claims amends its timeout record.
   */
  replaceStore(newStore: LocalStore, drainAllSessions: boolean): void {
    this.halt();
    if (!drainAllSessions) this.flushPending(newStore.getSessionId());
    this.store = newStore;
    this.drainAllSessions = drainAllSessions;
    this.start();
  }

  /**
   * Process a batch of hook events, pairing pre/post by toolUseId.
   * Exported for direct testing — in production, called by poll().
   */
  processEvents(events: HookEvent[]): void {
    for (const rawEvent of events) {
      if (
        (rawEvent.mode === 'pre' || rawEvent.mode === 'post') &&
        rawEvent.platform !== undefined
      ) {
        this.applyStampedPlatform(rawEvent.sessionId, rawEvent.platform);
      }
      const event: HookEvent =
        rawEvent.mode === 'pre' || rawEvent.mode === 'post'
          ? {
              ...rawEvent,
              tool: mapToolNameOrOriginal(
                this.adapterForSession(rawEvent.sessionId),
                rawEvent.tool,
              ),
            }
          : rawEvent;
      try {
        if (event.mode === 'token') {
          this.handleTokenEvent(event);
        } else if (event.mode === 'self_report') {
          this.handleSelfReportEvent(event);
        } else if (event.mode === 'pre') {
          this.handlePreEvent(event);
          this.openSubagentCall(event, rawEvent.tool);
        } else if (event.mode === 'post') {
          this.closeSubagentCall(event, rawEvent.tool);
          this.handlePostEvent(event);
        } else if (event.mode === 'permission_request') {
          this.handlePermissionRequestEvent(event);
        } else if (event.mode === 'permission_denied') {
          this.closeSubagentCall(event, event.tool);
          this.handlePermissionDeniedEvent(event);
        } else if (event.mode === 'subagent_token') {
          this.handleSubagentTokenEvent(event);
        } else if (event.mode === 'observability_health') {
          this.handleObservabilityHealthEvent(event);
        } else if (event.mode === 'workflow_run') {
          this.handleWorkflowRunEvent(event);
        } else if (event.mode === 'api_failure') {
          this.handleApiFailureEvent(event);
        } else if (event.mode === 'session_start') {
          if (this.isInsideSubagentCall(event)) continue;
          this.handleSessionStartEvent(event);
        } else if (event.mode === 'instructions_loaded') {
          this.handleInstructionsLoadedEvent(event);
        } else if (event.mode === 'model_switch') {
          this.handleModelSwitchEvent(event);
        } else if (event.mode === 'user_prompt_submit') {
          if (this.isInsideSubagentCall(event) || this.takeVsCodeSubagentPrompt(event)) continue;
          this.handleBoundaryEvent(event, this.onUserPromptSubmit, 'onUserPromptSubmit');
        } else if (event.mode === 'stop') {
          if (event.sessionId !== undefined) {
            this.openSubagentCalls.delete(event.sessionId);
            this.vsCodeSubagentPrompts.delete(event.sessionId);
          }
          this.handleBoundaryEvent(event, this.onStop, 'onStop');
        }
      } catch (err) {
        logger.warn('Error processing hook event', {
          tool: event.tool,
          error: err instanceof Error ? err.message : String(err),
        });
      }
    }
  }

  private isKiroSubagentCall(event: PreHookEvent | PostHookEvent): boolean {
    return (
      event.tool === SUBAGENT_TOOL &&
      event.sessionId !== undefined &&
      this.adapterForSession(event.sessionId).platformName === KIRO_PLATFORM_NAME
    );
  }

  private isVsCodeSubagentCall(event: { readonly sessionId?: string }, rawTool: string): boolean {
    return (
      VSCODE_SUBAGENT_TOOLS.has(rawTool) &&
      event.sessionId !== undefined &&
      this.adapterForSession(event.sessionId).platformName === 'copilot'
    );
  }

  private openSubagentCall(event: PreHookEvent, rawTool: string): void {
    if (event.sessionId === undefined) return;
    if (this.isVsCodeSubagentCall(event, rawTool)) {
      const pending = this.vsCodeSubagentPrompts.get(event.sessionId) ?? [];
      pending.push({ toolUseId: event.toolUseId, startedAt: event.timestamp });
      this.vsCodeSubagentPrompts.set(event.sessionId, pending);
      return;
    }
    if (!this.isKiroSubagentCall(event)) return;
    const open = this.openSubagentCalls.get(event.sessionId) ?? [];
    open.push(event.timestamp);
    this.openSubagentCalls.set(event.sessionId, open);
  }

  private closeSubagentCall(
    event: PostHookEvent | PermissionDeniedHookEvent,
    rawTool: string,
  ): void {
    if (event.sessionId === undefined) return;
    if (this.isVsCodeSubagentCall(event, rawTool)) {
      const pending = this.vsCodeSubagentPrompts.get(event.sessionId) ?? [];
      const left = pending.filter((p) => p.toolUseId !== event.toolUseId);
      if (left.length === 0) this.vsCodeSubagentPrompts.delete(event.sessionId);
      else this.vsCodeSubagentPrompts.set(event.sessionId, left);
      return;
    }
    if (event.mode !== 'post' || !this.isKiroSubagentCall(event)) return;
    const open = this.openSubagentCalls.get(event.sessionId);
    open?.shift();
    if (open?.length === 0) this.openSubagentCalls.delete(event.sessionId);
  }

  /** True, and consumed, for the one nested prompt an open VS Code subagent call sends. */
  private takeVsCodeSubagentPrompt(event: UserPromptSubmitHookEvent): boolean {
    if (event.sessionId === undefined) return false;
    const ttl = LONG_RUNNING_TOOL_TTL_MS.get(SUBAGENT_TOOL) ?? 0;
    const live = (this.vsCodeSubagentPrompts.get(event.sessionId) ?? []).filter(
      (p) => event.timestamp - p.startedAt < ttl,
    );
    const taken = live.shift() !== undefined;
    if (live.length === 0) this.vsCodeSubagentPrompts.delete(event.sessionId);
    else this.vsCodeSubagentPrompts.set(event.sessionId, live);
    return taken;
  }

  /** True for a boundary event a subagent raised while its call was open. */
  private isInsideSubagentCall(event: SessionStartHookEvent | UserPromptSubmitHookEvent): boolean {
    if (event.sessionId === undefined) return false;
    const open = this.openSubagentCalls.get(event.sessionId);
    if (open === undefined) return false;
    const live = open.filter(
      (startedAt) =>
        event.timestamp - startedAt < (LONG_RUNNING_TOOL_TTL_MS.get(SUBAGENT_TOOL) ?? 0),
    );
    if (live.length === 0) this.openSubagentCalls.delete(event.sessionId);
    else this.openSubagentCalls.set(event.sessionId, live);
    return live.length > 0;
  }

  /** Number of pre events awaiting a matching post. */
  get pendingCount(): number {
    return this.pending.size;
  }

  // ---------------------------------------------------------------------------
  // Private
  // ---------------------------------------------------------------------------

  private poll(): void {
    try {
      const events = this.drainOnce();
      if (events.length > 0) {
        this.processEvents(events);
      }
      this.sweepOrphans();
    } catch (err) {
      logger.warn('Poll cycle failed', {
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }

  private drainOnce(): HookEvent[] {
    return this.drainAllSessions ? this.store.drainAllBuffers() : this.store.drainBuffer();
  }

  private handlePreEvent(event: PreHookEvent): void {
    if (this.pending.size >= this.maxPendingEvents) {
      // Prefer evicting events that are already past the orphan timeout
      const now = Date.now();
      // Named to avoid core/redact.ts's SECRET_KEY_RE (which matches any key
      // name containing "key") — that would silently blank this diagnostic value.
      let evictedPairingId: string | undefined;
      for (const [key, entry] of this.pending) {
        if (now - entry.event.timestamp >= this.pendingTtlMs(entry)) {
          evictedPairingId = key;
          break;
        }
      }
      if (evictedPairingId === undefined) {
        evictedPairingId = this.pending.keys().next().value as string | undefined;
        logger.warn('Evicting non-orphan pre-event due to capacity overflow', {
          evictedPairingId,
        });
      }
      if (evictedPairingId) {
        const evicted = this.pending.get(evictedPairingId)!;
        this.pending.delete(evictedPairingId);
        // Emit a synthetic orphan record so the eviction is visible in metrics,
        // matching the behavior of sweepOrphans() and flushPending().
        this.emitUnpairedPreRecord(evictedPairingId, evicted);
      }
    }
    this.pending.set(this.pairingKey(event), { event, phase: 'awaiting_post' });
    try {
      this.onPreToolUse?.(event);
    } catch (err) {
      logger.warn('onPreToolUse callback failed', {
        tool: event.tool,
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }

  private handlePermissionRequestEvent(event: PermissionRequestHookEvent): void {
    const key = event.toolUseId ?? this.findPermissionRequestedKey(event);
    const entry = key === undefined ? undefined : this.pending.get(key);
    if (key === undefined || entry === undefined) {
      logger.debug('Permission request without a pending pre — dropped', {
        tool: event.tool,
        toolUseId: event.toolUseId,
      });
      return;
    }
    this.pending.set(key, { event: entry.event, phase: 'permission_requested' });
  }

  /**
   * The pending key of the one pre awaiting its post in the request's session
   * with the request's tool and input hash. Undefined when none or several
   * match, since marking the wrong call would misreport it as rejected.
   */
  private findPermissionRequestedKey(event: PermissionRequestHookEvent): string | undefined {
    if (event.sessionId === undefined || event.inputHash === undefined) return undefined;
    const tool = mapToolNameOrOriginal(this.adapterForSession(event.sessionId), event.tool);
    let found: string | undefined;
    for (const [key, { event: pre, phase }] of this.pending) {
      if (
        phase !== 'awaiting_post' ||
        pre.sessionId !== event.sessionId ||
        pre.tool !== tool ||
        pre.inputHash !== event.inputHash
      ) {
        continue;
      }
      if (found !== undefined) return undefined;
      found = key;
    }
    return found;
  }

  private handlePermissionDeniedEvent(event: PermissionDeniedHookEvent): void {
    const entry = this.pending.get(event.toolUseId);
    if (entry === undefined) {
      logger.debug('Permission denied without a pending pre — dropped', {
        tool: event.tool,
        toolUseId: event.toolUseId,
      });
      return;
    }
    this.pending.delete(event.toolUseId);

    const pre = entry.event;
    const toolFields = parseToolSpecificFields(pre.tool, pre.toolInput, undefined);
    this.emitRecord({
      id: randomUUID(),
      sessionId: pre.sessionId ?? event.sessionId ?? null,
      toolName: pre.tool,
      toolUseId: pre.toolUseId ?? event.toolUseId,
      timestamp: pre.timestamp,
      // null, not denial latency — durationMs means execution time and the
      // tool never executed, same convention as swept orphans.
      durationMs: null,
      success: false,
      errorType: 'denied',
      ...(event.deniedReason !== undefined && { error: event.deniedReason }),
      ...attributionFields(pre),
      ...toolFields,
    });
  }

  private handlePostEvent(event: PostHookEvent): void {
    const toolUseId = event.toolUseId;
    // When toolUseId is present use it directly; otherwise find the oldest pending
    // pre-event with the same tool name (FIFO) so parallel same-tool calls don't
    // collide — the counter in pairingKey() gives each pre-event a unique key.
    const key =
      toolUseId ??
      findOldestFallbackKey(this.pending, event) ??
      `${event.tool}:${event.timestamp}:${randomUUID()}`;
    const pendingPre = this.pending.get(key)?.event;
    this.pending.delete(key);
    const completedKey =
      toolUseId === undefined ? undefined : `${event.sessionId ?? ''}\u0000${toolUseId}`;
    const completed =
      pendingPre || completedKey === undefined ? undefined : this.completedCalls.get(completedKey);
    if (completed) {
      this.amendCompletedCall(completedKey!, completed, event);
      return;
    }
    const counted = pendingPre ? undefined : this.takeCountedUnpaired(event);
    if (counted === 'counted-elsewhere') {
      logger.debug('Late post for a call already counted — dropped', {
        tool: event.tool,
        key,
      });
      return;
    }
    const preEvent = pendingPre ?? counted?.event;

    if (preEvent) {
      // Matched pair
      // Kiro's loader fires both pre-hooks before either post-hook, and the
      // engines that send no call id pair by order. The post carries the same input as the
      // response it is paired with, so its name is the one that stays right
      // when the posts arrive in the other order.
      const input =
        preEvent.tool === KIRO_CONTEXT_LOADER_TOOL
          ? (event.toolInput ?? preEvent.toolInput)
          : (preEvent.toolInput ?? event.toolInput);
      const toolFields = parseToolSpecificFields(preEvent.tool, input, event.toolOutput);
      const wallClockMs = Math.max(0, event.timestamp - preEvent.timestamp);
      const hasNativeDuration =
        typeof event.nativeDurationMs === 'number' && Number.isFinite(event.nativeDurationMs);
      const record: ToolCallRecord = {
        id: counted?.recordId ?? randomUUID(),
        sessionId: preEvent.sessionId ?? event.sessionId ?? null,
        toolName: skillCallName(preEvent.tool, toolFields),
        toolUseId: counted?.recordToolUseId ?? preEvent.toolUseId ?? key,
        timestamp: preEvent.timestamp,
        durationMs: hasNativeDuration ? (event.nativeDurationMs as number) : wallClockMs,
        permissionWaitMs: hasNativeDuration
          ? Math.max(0, wallClockMs - (event.nativeDurationMs as number))
          : null,
        ...outcomeFields(event),
        ...attributionFields(preEvent, event),
        ...toolFields,
      };
      this.rememberCompletedCall(completedKey, record);
      if (counted) {
        this.emitAmend(record);
        if (counted.admitted) this.emitWorkflowAgent(record);
        return;
      }
      this.emitRecord(record);
    } else {
      // Orphaned post — no matching pre; use post-event's toolInput if present.
      // There's no pre-event timestamp to build a wall-clock delta from, but
      // a native duration_ms (if the platform sent one) is still real data —
      // no reason to discard it just because pairing failed. The post fires
      // when the call ends, so the call started one native duration earlier.
      logger.debug('Orphaned post event — no matching pre', { tool: event.tool, key });
      const toolFields = parseToolSpecificFields(event.tool, event.toolInput, event.toolOutput);
      const nativeDurationMs =
        typeof event.nativeDurationMs === 'number' && Number.isFinite(event.nativeDurationMs)
          ? event.nativeDurationMs
          : null;
      const record: ToolCallRecord = {
        id: randomUUID(),
        sessionId: event.sessionId ?? null,
        toolName: skillCallName(event.tool, toolFields),
        toolUseId: event.toolUseId ?? key,
        timestamp: event.timestamp - (nativeDurationMs ?? 0),
        durationMs: nativeDurationMs,
        ...outcomeFields(event),
        ...attributionFields(undefined, event),
        ...toolFields,
      };
      this.rememberCompletedCall(completedKey, record);
      this.emitRecord(record);
    }
  }

  private amendCompletedCall(key: string, first: ToolCallRecord, event: PostHookEvent): void {
    const outcome = outcomeFields(event);
    const record: ToolCallRecord = {
      ...parseToolSpecificFields(first.toolName, undefined, event.toolOutput),
      ...outcome,
      ...first,
      success: first.success && outcome.success,
    };
    if (Object.keys(record).every((field) => record[field] === first[field])) return;
    this.completedCalls.set(key, record);
    this.emitAmend(record);
  }

  private rememberCompletedCall(key: string | undefined, record: ToolCallRecord): void {
    if (key === undefined) return;
    if (this.completedCalls.size >= this.maxPendingEvents) {
      const oldest = this.completedCalls.keys().next().value;
      if (oldest !== undefined) this.completedCalls.delete(oldest);
    }
    this.completedCalls.set(key, record);
  }

  private handleSelfReportEvent(event: SelfReportHookEvent): void {
    if (!this.onSelfReport) return;
    const { sessionId, reportId, model } = event;
    if (typeof sessionId !== 'string' || typeof reportId !== 'string') return;
    if (typeof model !== 'string' || !MODEL_RE.test(model)) return;
    const report = {
      ...event,
      timestamp: reportTimestamp(event.timestamp, Date.now()),
      inputTokens: tokenCount(event.inputTokens),
      outputTokens: tokenCount(event.outputTokens),
      thinkingTokens: tokenCount(event.thinkingTokens),
      cacheReadTokens: tokenCount(event.cacheReadTokens),
      cacheCreationTokens: tokenCount(event.cacheCreationTokens),
    };
    if (this.tokenDedupRegistry.hasAndAdd(sessionId, reportKey(report))) return;
    try {
      this.onSelfReport(report);
    } catch (err) {
      logger.warn('onSelfReport callback failed', {
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }

  private handleTokenEvent(event: TokenHookEvent): void {
    if (!this.onTokenEvent) return;

    if (typeof event.messageId === 'string' && event.messageId.length > 0) {
      const scopeKey = event.sessionId ?? '';
      if (this.tokenDedupRegistry.hasAndAdd(scopeKey, event.messageId)) return;
    }

    const platform = event.platform ?? TOKEN_SOURCE_PLATFORM.get(event.tool);
    const cacheCreation1hTokens = numAttr(event.cacheCreation1hTokens);
    const tokenEvent: TokenEvent = {
      mode: 'token',
      timestamp: event.timestamp,
      inputTokens:
        typeof event.inputTokens === 'number' && !isNaN(event.inputTokens) ? event.inputTokens : 0,
      outputTokens:
        typeof event.outputTokens === 'number' && !isNaN(event.outputTokens)
          ? event.outputTokens
          : 0,
      cacheReadTokens:
        typeof event.cacheReadTokens === 'number' && !isNaN(event.cacheReadTokens)
          ? event.cacheReadTokens
          : 0,
      cacheCreationTokens:
        typeof event.cacheCreationTokens === 'number' && !isNaN(event.cacheCreationTokens)
          ? event.cacheCreationTokens
          : 0,
      ...(cacheCreation1hTokens > 0 && { cacheCreation1hTokens }),
      model: event.model ?? 'unknown',
      sessionId: event.sessionId,
      ...(typeof event.messageId === 'string' &&
        event.messageId.length > 0 && { usageId: event.messageId.slice(0, 256) }),
      ...(event.responseMs !== undefined && { responseMs: event.responseMs }),
      ...(platform !== undefined && { platform }),
    };
    try {
      this.onTokenEvent(tokenEvent);
    } catch (err) {
      logger.warn('onTokenEvent callback failed', {
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }

  /**
   * How long a pending entry may dwell before it's flushed as an orphan.
   * Permission-requested entries wait out the longer TTL — the user is being
   * asked, and prompts dwell far longer than a healthy tool execution.
   */
  private pendingTtlMs(entry: PendingEntry): number {
    const longRunningTtlMs = LONG_RUNNING_TOOL_TTL_MS.get(entry.event.tool) ?? 0;
    return entry.phase === 'permission_requested'
      ? PERMISSION_REQUESTED_TIMEOUT_MS + longRunningTtlMs
      : Math.max(this.orphanTimeoutMs, longRunningTtlMs);
  }

  /**
   * Emit the record for a pending pre that will never pair: a swept orphan,
   * a capacity eviction, or a shutdown flush. The phase decides the
   * classification — a permission-requested entry expired because the user
   * never approved ('rejected'); a bare entry expired either because a
   * PreToolUse hook (e.g. a worktree-isolation guard) blocked it — visible
   * only in the transcript, since Claude Code fires no hook event for this
   * case ('hook_blocked') — or because the tool genuinely never reported
   * back ('timeout').
   */
  private emitUnpairedPreRecord(key: string, entry: PendingEntry): void {
    const event = entry.event;
    const toolFields = parseToolSpecificFields(event.tool, event.toolInput, undefined);
    const toolUseId = event.toolUseId ?? key;
    const errorType =
      entry.phase === 'permission_requested'
        ? 'rejected'
        : wasBlockedByPreToolUseHook(event.transcriptPath, toolUseId)
          ? 'hook_blocked'
          : 'timeout';
    const id = randomUUID();
    const record = this.admit({
      id,
      sessionId: event.sessionId ?? null,
      toolName: event.tool,
      toolUseId,
      timestamp: event.timestamp,
      durationMs: null,
      success: false,
      errorType,
      ...attributionFields(event),
      ...toolFields,
    });
    if (errorType !== 'hook_blocked') {
      this.rememberCountedUnpaired(key, entry, id, toolUseId, record !== null);
    }
    if (record) this.emitAdmitted(record);
  }

  private rememberCountedUnpaired(
    key: string,
    entry: PendingEntry,
    recordId: string,
    recordToolUseId: string,
    admitted: boolean,
  ): void {
    const { tool, timestamp, sessionId, toolUseId } = entry.event;
    this.countedUnpaired.delete(key);
    if (this.countedUnpaired.size >= this.maxPendingEvents) {
      const oldest = this.countedUnpaired.keys().next().value;
      if (oldest !== undefined) this.countedUnpaired.delete(oldest);
    }
    if (toolUseId === key && sessionId) this.unpersistedCountedIds.set(key, sessionId);
    const matchUntil = timestamp + this.pendingTtlMs(entry) + FALLBACK_LATE_POST_WINDOW_MS;
    if (toolUseId !== undefined && isMintedToolUseId(toolUseId)) {
      this.store.countMintedToolUseId(sessionId, toolUseId, matchUntil);
    }
    this.countedUnpaired.set(key, {
      event: { mode: 'pre', tool, timestamp, sessionId, toolUseId },
      recordId,
      recordToolUseId,
      matchUntil,
      admitted,
    });
  }

  private sweepOrphans(): void {
    const now = Date.now();
    const expired: string[] = [];

    for (const [key, entry] of this.pending) {
      if (now - entry.event.timestamp >= this.pendingTtlMs(entry)) {
        expired.push(key);
      }
    }

    for (const key of expired) {
      const entry = this.pending.get(key)!;
      this.pending.delete(key);
      this.emitUnpairedPreRecord(key, entry);
    }
  }

  private flushPending(keptSessionId?: string | null): void {
    for (const [key, entry] of this.pending) {
      const { sessionId } = entry.event;
      if (keptSessionId !== undefined && (sessionId === undefined || sessionId === keptSessionId))
        continue;
      this.pending.delete(key);
      this.emitUnpairedPreRecord(key, entry);
    }
  }

  private pairingKey(event: PreHookEvent): string {
    const toolUseId = event.toolUseId;
    if (toolUseId) return toolUseId;
    // Append UUID so parallel pre-events for the same tool at the same timestamp
    // each get a unique slot in this.pending instead of overwriting each other.
    return `${event.tool}:${event.timestamp}:${randomUUID()}`;
  }

  private takeCountedUnpaired(
    event: PostHookEvent,
  ): CountedUnpaired | 'counted-elsewhere' | undefined {
    const key = event.toolUseId ?? findOldestFallbackKey(this.countedUnpaired, event);
    const counted = key === undefined ? undefined : this.countedUnpaired.get(key);
    if (key !== undefined && counted !== undefined) {
      this.countedUnpaired.delete(key);
      this.unpersistedCountedIds.delete(key);
      return counted;
    }
    const id = event.toolUseId;
    return id !== undefined &&
      (this.unpersistedCountedIds.has(id) ||
        (event.sessionId !== undefined && this.store.hasCountedToolUseId(event.sessionId, id)))
      ? 'counted-elsewhere'
      : undefined;
  }

  persistCountedIdsOfSavedSessions(sessionIds: Iterable<string>): void {
    const idsBySession = new Map<string, string[]>();
    for (const sessionId of sessionIds) idsBySession.set(sessionId, []);
    for (const [key, sessionId] of this.unpersistedCountedIds) {
      idsBySession.get(sessionId)?.push(key);
    }
    for (const [sessionId, ids] of idsBySession) {
      if (!this.store.rememberCountedToolUseIds(sessionId, ids, this.maxPendingEvents)) continue;
      for (const key of ids) this.unpersistedCountedIds.delete(key);
    }
  }

  private handleSubagentTokenEvent(event: SubagentTokenHookEvent): void {
    if (!this.onSubagentTurn && !this.onSubagentToken) return;
    const agentId = event.agentId ?? '';
    const messageId = event.messageId ?? '';
    if (!agentId || !messageId) return;
    if (this.subagentDedupRegistry.hasAndAdd(agentId, messageId)) return;

    const agentType = normalizeAgentType(event.agentType);
    const cacheCreation1hTokens = numAttr(event.cacheCreation1hTokens);
    const turn: SubagentTurnEvent = {
      timestampMs:
        typeof event.timestamp === 'number' && Number.isFinite(event.timestamp)
          ? event.timestamp
          : Date.now(),
      parentSessionId: event.sessionId ?? '',
      agentId,
      workflowRunId: event.workflowRunId ?? null,
      messageId,
      turnUuid: event.turnUuid ?? '',
      model: event.model ?? 'unknown',
      inputTokens: numAttr(event.inputTokens),
      outputTokens: numAttr(event.outputTokens),
      cacheReadTokens: numAttr(event.cacheReadTokens),
      cacheCreationTokens: numAttr(event.cacheCreationTokens),
      ...(cacheCreation1hTokens > 0 && { cacheCreation1hTokens }),
      reasoningTokens: numAttr(event.reasoningTokens),
      stopReason: event.stopReason ?? null,
      schemaFingerprint: event.schemaFingerprint ?? '',
      toolUseIds: event.toolUseIds ?? [],
      ...(agentType !== undefined ? { agentType } : {}),
    };
    if (this.onSubagentTurn) {
      try {
        this.onSubagentTurn(turn);
      } catch (err) {
        logger.warn('onSubagentTurn callback failed', {
          error: err instanceof Error ? err.message : String(err),
        });
      }
    }
    if (this.onSubagentToken) {
      const tokenEvent: SubagentTokenEvent = {
        mode: 'subagent_token',
        timestamp: turn.timestampMs,
        agentId: turn.agentId,
        workflowRunId: turn.workflowRunId,
        messageId: turn.messageId,
        model: turn.model,
        usage: {
          inputTokens: turn.inputTokens,
          outputTokens: turn.outputTokens,
          cacheCreationTokens: turn.cacheCreationTokens,
          cacheReadTokens: turn.cacheReadTokens,
          reasoningTokens: turn.reasoningTokens,
        },
        parentSessionId: turn.parentSessionId,
      };
      try {
        this.onSubagentToken(tokenEvent);
      } catch (err) {
        logger.warn('onSubagentToken callback failed', {
          error: err instanceof Error ? err.message : String(err),
        });
      }
    }
  }

  private handleWorkflowRunEvent(event: WorkflowRunEvent): void {
    if (!this.onWorkflowRun) return;
    const dedupKey = `${event.workflowRunId}|${event.timestamp}`;
    if (this.workflowRunDedup.has(dedupKey)) return;
    this.workflowRunDedup.add(dedupKey);
    this.workflowRunDedupOrder.push(dedupKey);
    if (this.workflowRunDedupOrder.length > 4096) {
      const evicted = this.workflowRunDedupOrder.shift();
      if (evicted) this.workflowRunDedup.delete(evicted);
    }
    try {
      this.onWorkflowRun(event);
    } catch (err) {
      logger.warn('onWorkflowRun callback failed', {
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }

  private handleObservabilityHealthEvent(event: ObservabilityHealthHookEvent): void {
    if (!this.onObservabilityHealth) return;
    const frame: ObservabilityHealthFrame = {
      timestamp:
        typeof event.timestamp === 'number' && Number.isFinite(event.timestamp)
          ? event.timestamp
          : Date.now(),
      watcher: event.watcher ?? 'subagent',
      filesWatched: numAttr(event.filesWatched),
      linesRead: numAttr(event.linesRead),
      bytesRead: numAttr(event.bytesRead),
      parseErrors: numAttr(event.parseErrors),
      schemaDrifts: numAttr(event.schemaDrifts),
      lastError: event.lastError && typeof event.lastError === 'object' ? event.lastError : null,
      ...(typeof event.event === 'string' ? { event: event.event } : {}),
      ...(typeof event.dimension === 'string' ? { dimension: event.dimension } : {}),
      ...(typeof event.fingerprint === 'string' ? { fingerprint: event.fingerprint } : {}),
      ...(typeof event.workflowRunId === 'string' ? { workflowRunId: event.workflowRunId } : {}),
      ...(typeof event.costSelfCheckDeltaPct === 'number'
        ? { costSelfCheckDeltaPct: event.costSelfCheckDeltaPct }
        : {}),
    };
    try {
      this.onObservabilityHealth(frame);
    } catch (err) {
      logger.warn('onObservabilityHealth callback failed', {
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }

  private handleApiFailureEvent(event: ApiFailureHookEvent): void {
    if (!this.onApiFailure) return;
    const frame: ApiFailureFrame = {
      timestamp:
        typeof event.timestamp === 'number' && Number.isFinite(event.timestamp)
          ? event.timestamp
          : Date.now(),
      sessionId: event.sessionId ?? null,
      rawErrorType: event.errorType,
      ...(typeof event.errorDetails === 'string' ? { errorDetails: event.errorDetails } : {}),
      ...(typeof event.lastAssistantMessage === 'string'
        ? { lastAssistantMessage: event.lastAssistantMessage }
        : {}),
    };
    try {
      this.onApiFailure(frame);
    } catch (err) {
      logger.warn('onApiFailure callback failed', {
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }

  private handleSessionStartEvent(event: SessionStartHookEvent): void {
    if (!this.onSessionStart) return;
    const frame: SessionStartFrame = {
      timestamp:
        typeof event.timestamp === 'number' && Number.isFinite(event.timestamp)
          ? event.timestamp
          : Date.now(),
      sessionId: event.sessionId ?? null,
      ...(typeof event.source === 'string' ? { source: event.source } : {}),
      ...(typeof event.secondsSinceLastResponse === 'number'
        ? { secondsSinceLastResponse: event.secondsSinceLastResponse }
        : {}),
      ...(typeof event.contextTokens === 'number' ? { contextTokens: event.contextTokens } : {}),
      ...(typeof event.promptCacheLikelyExpired === 'boolean'
        ? { promptCacheLikelyExpired: event.promptCacheLikelyExpired }
        : {}),
      ...(typeof event.estimatedCacheWriteUsd === 'number'
        ? { estimatedCacheWriteUsd: event.estimatedCacheWriteUsd }
        : {}),
    };
    try {
      this.onSessionStart(frame);
    } catch (err) {
      logger.warn('onSessionStart callback failed', {
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }

  private handleInstructionsLoadedEvent(event: InstructionsLoadedHookEvent): void {
    if (!this.onInstructionsLoaded) return;
    const frame: InstructionsLoadedFrame = {
      timestamp:
        typeof event.timestamp === 'number' && Number.isFinite(event.timestamp)
          ? event.timestamp
          : Date.now(),
      sessionId: event.sessionId ?? null,
      filePath: event.filePath,
      ...(typeof event.memoryType === 'string' ? { memoryType: event.memoryType } : {}),
      ...(typeof event.loadReason === 'string' ? { loadReason: event.loadReason } : {}),
    };
    try {
      this.onInstructionsLoaded(frame);
    } catch (err) {
      logger.warn('onInstructionsLoaded callback failed', {
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }

  private handleModelSwitchEvent(event: ModelSwitchHookEvent): void {
    if (!this.onModelSwitch) return;
    const frame: ModelSwitchFrame = {
      timestamp:
        typeof event.timestamp === 'number' && Number.isFinite(event.timestamp)
          ? event.timestamp
          : Date.now(),
      sessionId: event.sessionId ?? null,
      fromModel: event.fromModel,
      toModel: event.toModel,
      ...(event.requestedModel !== undefined ? { requestedModel: event.requestedModel } : {}),
      ...(typeof event.source === 'string' ? { source: event.source } : {}),
    };
    try {
      this.onModelSwitch(frame);
    } catch (err) {
      logger.warn('onModelSwitch callback failed', {
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }

  /** Shared handler for `user_prompt_submit`/`stop` — both carry nothing beyond timestamp/sessionId. */
  private handleBoundaryEvent(
    event: UserPromptSubmitHookEvent | StopHookEvent,
    callback: ((event: BoundaryFrame) => void) | null,
    callbackName: string,
  ): void {
    if (!callback) return;
    const slashCommand = event.mode === 'user_prompt_submit' ? event.slashCommand : undefined;
    const frame: BoundaryFrame = {
      timestamp:
        typeof event.timestamp === 'number' && Number.isFinite(event.timestamp)
          ? event.timestamp
          : Date.now(),
      sessionId: event.sessionId ?? null,
      ...(slashCommand !== undefined ? { slashCommand } : {}),
      ...(typeof event.cwd === 'string' ? { cwd: event.cwd } : {}),
      ...(typeof event.platform === 'string' ? { platform: event.platform } : {}),
    };
    try {
      callback(frame);
    } catch (err) {
      logger.warn(`${callbackName} callback failed`, {
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }

  private emitAmend(record: ToolCallRecord): void {
    try {
      this.onRecordAmend?.(record);
    } catch (err) {
      logger.warn('onRecordAmend callback failed', {
        recordId: record.id,
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }

  replayRecord(record: ToolCallRecord): void {
    this.emitAdmitted(record);
  }

  private admit(drained: ToolCallRecord): ToolCallRecord | null {
    try {
      return this.admitRecord(drained);
    } catch (err) {
      logger.warn('admitRecord callback failed', {
        recordId: drained.id,
        error: err instanceof Error ? err.message : String(err),
      });
      return null;
    }
  }

  private emitRecord(drained: ToolCallRecord): void {
    const record = this.admit(drained);
    if (record) this.emitAdmitted(record);
  }

  private emitAdmitted(record: ToolCallRecord): void {
    try {
      this.onRecord(record);
    } catch (err) {
      logger.warn('onRecord callback failed', {
        recordId: record.id,
        error: err instanceof Error ? err.message : String(err),
      });
    }
    this.emitWorkflowAgent(record);
  }

  // Workflow observability — additively notify any registered tracker when
  // an Agent tool call completes. Failures here MUST NOT propagate.
  private emitWorkflowAgent(record: ToolCallRecord): void {
    if (this.onWorkflowAgent !== null && record.toolName === 'Agent') {
      try {
        this.onWorkflowAgent(record);
      } catch (err) {
        logger.warn('onWorkflowAgent callback failed', {
          recordId: record.id,
          error: err instanceof Error ? err.message : String(err),
        });
      }
    }
  }
}
