/**
 * New Relic Event Ingestion — converts ToolCallRecords into NR events and
 * metrics, then ships them via the HarvestScheduler.
 */

import type {
  NrEventData,
  NrMetric,
  NrLogEntry,
  TransportOptions,
  TransportResult,
} from '../core/index.js';
import {
  HarvestScheduler,
  MetricAggregator,
  sendEvents,
  sendMetrics,
  OtlpTransport,
  OtlpEventBridge,
  createLogger,
} from '../core/index.js';

const logger = createLogger('nr-ingest');
import { redactAttributes, redactSensitive } from '../config.js';
import { redactTokens } from '../redaction-patterns.js';
import { isSyntheticSessionId, isUnscopedAggregatorSessionId } from '../hooks/session-resolver.js';
import { VERSION } from '../version.js';
import type { SkillStamp, ToolCallRecord, SubagentTokenEvent } from '../storage/types.js';
import type { ClosedSkillRun } from '../metrics/skill-run-ledger.js';
import type { SkillRunOutcome } from '../metrics/skill-run-outcome.js';
import type { ProxyToolCallRecord, ProxyRequestRecord } from '../proxy/types.js';
import type { AiCodingTask } from '../metrics/task-detector.js';
import type { OutcomeType } from '../metrics/cost-per-outcome.js';
import { CostPerOutcomeAnalyzer } from '../metrics/cost-per-outcome.js';
import type { WorkflowRunMetrics } from '../metrics/workflow-run-tracker.js';
import type { AntiPattern } from '../metrics/anti-patterns.js';
import type { ThrashingAlert } from '../metrics/retry-detector.js';
import type { SessionTracker } from '../metrics/session-tracker.js';
import type { CostTracker } from '../metrics/cost-tracker.js';
import type { GitEfficiencyTracker } from '../metrics/git-efficiency-tracker.js';
import type { EfficiencyScorer } from '../metrics/efficiency-score.js';
import type { ApiFailureTracker } from '../metrics/api-failure-tracker.js';
import type { RetryDetector } from '../metrics/retry-detector.js';
import { classifyProvider } from '../metrics/model-provider.js';
import type { FeedbackCollector } from '../tools/workflow-tools.js';
import type { BudgetThresholdEvent } from '../metrics/budget-tracker.js';
import type { ContextTurnSnapshot, ToolContextContribution } from '../metrics/context-tracker.js';
import { ProxyMetricsTracker } from '../metrics/proxy-metrics.js';
import { AuditTrailManager, auditRecordToNrEvent } from '../security/index.js';
import type { AuditRecord } from '../security/index.js';
import type {
  TurnCostAttributor,
  ClosedTurn,
  TurnToolCall,
} from '../metrics/turn-cost-attributor.js';
import type { LocalStore } from '../storage/index.js';
import { LogIngestManager } from './log-ingest.js';
import { TierRouter } from './tier-router.js';
import {
  DEFAULT_TIER_NAME,
  WILDCARD_EVENT_TYPE,
  effectiveCollectorHost,
  summarizeTiers,
} from './tier-types.js';
import type { ResolvedTier } from './tier-types.js';
import { TierLocalWriter } from '../storage/tier-local-writer.js';

/**
 * Stamped onto every event leaving `routeEvent()` so downstream consumers can
 * tell Preflight-emitted events apart from other instrumentation.
 */
const INSTRUMENTATION_ATTRIBUTES: NrEventData = {
  'instrumentation.provider': 'preflight',
  'instrumentation.name': 'preflight',
  'instrumentation.version': VERSION,
};

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

type SendEventsFn = (
  events: NrEventData[],
  licenseKey: string,
  options: TransportOptions,
) => Promise<TransportResult>;

type SendMetricsFn = (
  metrics: NrMetric[],
  licenseKey: string,
  options: TransportOptions,
) => Promise<TransportResult>;

type SendLogsFn = (
  logs: NrLogEntry[],
  licenseKey: string,
  options: TransportOptions,
) => Promise<TransportResult>;

export interface NrIngestOptions {
  licenseKey: string;
  transportOptions: TransportOptions;
  developer: string;
  appName: string;
  sessionTracker: SessionTracker;
  eventHarvestIntervalMs?: number;
  metricHarvestIntervalMs?: number;
  /** Session ID for audit trail context. */
  sessionId?: string | null;
  /** Trace ID generated at server startup — threaded through all NR events and metrics. */
  sessionTraceId?: string;
  /** LocalStore for persisting audit entries to disk. */
  localStore?: LocalStore;
  /**
   * Optional pre-constructed AuditTrailManager. When provided, NrIngestManager
   * uses it instead of constructing its own — lets the dashboard share the
   * same audit log instance in both `local` and `cloud`/`both` modes.
   */
  auditTrail?: AuditTrailManager;
  /** Override for testing; defaults to the core sendEvents transport. */
  sendEventsFn?: SendEventsFn;
  /** Override for testing; defaults to the core sendMetrics transport. */
  sendMetricsFn?: SendMetricsFn;
  /** Harvest interval for NR Logs API delivery. Default: 5000ms. */
  logHarvestIntervalMs?: number;
  /** Override for testing; defaults to the core sendLogs transport. */
  sendLogsFn?: SendLogsFn;
  /** Cost tracker for emitting ai.cost.* metrics. */
  costTracker?: CostTracker;
  /** Efficiency scorer for emitting ai.efficiency.* metrics. */
  efficiencyScorer?: EfficiencyScorer;
  /** Feedback collector for emitting ai.feedback.count metrics. */
  feedbackCollector?: FeedbackCollector;
  /** API failure tracker for emitting ai.api.* metrics. */
  apiFailureTracker?: ApiFailureTracker;
  retryDetector?: RetryDetector;
  /** Git efficiency tracker for emitting ai.git.* metrics. */
  gitEfficiencyTracker?: GitEfficiencyTracker;
  teamId?: string | null;
  projectId?: string | null;
  orgId?: string | null;
  repoUrl?: string | null;
  /** OTLP/HTTP endpoint URL. Used when `transport` is `otlp` or `both`. */
  otlpEndpoint?: string | null;
  /** Additional HTTP headers for the OTLP exporter. */
  otlpHeaders?: Record<string, string>;
  /** Transport mode: 'nr-events-api', 'otlp', or 'both'. */
  transport?: 'nr-events-api' | 'otlp' | 'both';
  /** Turn cost attributor for enriching AiToolCall events with cost data. */
  turnCostAttributor?: TurnCostAttributor;
  /**
   * Whether `emitSessionGauges()` should emit the `ai.session.duration_ms` /
   * `unique_files_read` / `unique_files_written` gauges. Default true.
   * Proxy mode multiplexes many concurrent clients through one process, so
   * `sessionTracker` reflects no single coherent session — set false there
   * to avoid emitting a misleading aggregate (e.g. a week-long proxy process
   * reporting `duration_ms≈604800000` with file-activity counts stuck at 0).
   */
  trackSessionGauges?: boolean;
  /**
   * When true, `emitSessionGauges()` suppresses the `ai.cost.*` gauge family
   * and cost-bearing Claude-Code-sourced events are tagged
   * `cost_authority: 'external'` instead of dropped. Set this when the same
   * org also enables Claude Code's built-in OTel export, so a blended
   * "org AI spend" dashboard doesn't double the true cost (the two exports
   * share `session_id` === OTel's `session.id`). Default false.
   */
  companionMode?: boolean;
  /**
   * Multi-tier telemetry routing. Threaded from `config.tiers`.
   * Absent or empty → one implicit `default` tier is synthesized from
   * `licenseKey`, reproducing the existing
   * single-scheduler behavior exactly.
   *
   * The FIRST nr-type tier in array order is the **primary tier**: it always
   * carries the aggregated Metric API stream, and alone carries the NR Logs
   * API audit entries, the OTLP bridge/transport, and the
   * `getEventSendHealth()` counters. Another nr tier gets the Metric API
   * stream when it sets `metrics: true`. At least one nr-type tier is
   * required.
   */
  tiers?: readonly ResolvedTier[];
}

// ---------------------------------------------------------------------------
// Serializer
// ---------------------------------------------------------------------------

/** Standard ToolCallRecord keys that are handled explicitly. */
const STANDARD_KEYS = new Set([
  'id',
  'sessionId',
  'toolName',
  'toolUseId',
  'timestamp',
  'durationMs',
  'success',
  'errorType',
  'error',
  'inputSizeBytes',
  'outputSizeBytes',
  'inputHash',
  'platform',
  'agentId',
  'agentType',
  'skillName',
  'activeSkill',
  // The transcript path embeds the home directory and so the OS username.
  'transcriptPath',
]);

/** The skill-run attributes shared by AiToolCall and AiTurnCost. */
function skillRunAttributes(stamp: SkillStamp): NrEventData {
  return {
    skill_name: redactSensitive(stamp.name),
    skill_source: stamp.source,
    skill_run_id: stamp.runId,
    ...(stamp.parentRunId !== undefined && { skill_parent_run_id: stamp.parentRunId }),
  };
}

export function attachTeamAttribution(
  event: NrEventData,
  attrs: {
    teamId?: string | null;
    projectId?: string | null;
    orgId?: string | null;
    repoUrl?: string | null;
  },
): void {
  if (attrs.teamId) event.team_id = attrs.teamId;
  if (attrs.projectId) event.project_id = attrs.projectId;
  if (attrs.orgId) event.org_id = attrs.orgId;
  if (attrs.repoUrl) event.repo_url = attrs.repoUrl;
}

/**
 * Convert a ToolCallRecord into a flat NR event object.
 *
 * Standard fields are mapped to snake_case NR attributes; any extra
 * tool-specific fields (string | number | boolean) are included as-is.
 */
export function toolCallToNrEvent(
  record: ToolCallRecord,
  attrs: {
    developer: string;
    appName: string;
    sessionTraceId?: string;
    teamId?: string | null;
    projectId?: string | null;
    orgId?: string | null;
    repoUrl?: string | null;
  },
): NrEventData {
  const event: NrEventData = {
    eventType: 'AiToolCall',
    event_version: 1,
    timestamp: record.timestamp,
    tool: redactTokens(record.toolName),
    tool_use_id: record.toolUseId,
    success: record.success,
    developer: attrs.developer,
    app_name: attrs.appName,
  };

  attachTeamAttribution(event, attrs);

  if (attrs.sessionTraceId != null) event.session_id = attrs.sessionTraceId;
  if (record.durationMs != null) event.duration_ms = record.durationMs;
  if (record.errorType != null) event.error_type = redactTokens(record.errorType);
  // Tool error messages occasionally include URLs from failed curl commands
  // and similar — possible to embed an Authorization header or token query
  // string in the message. Same redaction policy as the tool-specific fields.
  if (record.error != null) event.error = redactSensitive(record.error);
  if (record.inputSizeBytes != null) event.input_size_bytes = record.inputSizeBytes;
  if (record.outputSizeBytes != null) event.output_size_bytes = record.outputSizeBytes;
  if (record.inputHash != null) event.input_hash = record.inputHash;
  if (typeof record.agentId === 'string') event.agent_id = redactTokens(record.agentId);
  if (typeof record.agentType === 'string') event.agent_type = redactTokens(record.agentType);

  // Platform attribution — defaults to 'claude-code' for backward compatibility
  event.platform = typeof record.platform === 'string' ? record.platform : 'claude-code';

  // Include tool-specific fields from parsers. Every string is redacted: the
  // parsers copy free text from tool input and output (commands, paths, agent
  // names, edit errors), and a field set that must name each secret-bearing key
  // leaks whenever a parser gains one it forgot to name.
  for (const [key, value] of Object.entries(record)) {
    if (STANDARD_KEYS.has(key)) continue;
    if (typeof value === 'string') {
      event[key] = redactSensitive(value);
    } else if (typeof value === 'number' || typeof value === 'boolean') {
      event[key] = value;
    }
  }

  if (record.activeSkill) {
    Object.assign(event, skillRunAttributes(record.activeSkill));
  } else if (record.toolName === 'Skill' && typeof record.skillName === 'string') {
    // A failed Skill call opens no run, so outside any run it would carry no skill name.
    event.skill_name = redactSensitive(record.skillName);
    event.skill_source = 'tool';
  }

  return event;
}

/** Type guard for ProxyToolCallRecord (has serverName and upstreamLatencyMs with correct types). */
export function isProxyToolCall(record: ToolCallRecord): record is ProxyToolCallRecord {
  return (
    'serverName' in record &&
    typeof (record as Record<string, unknown>).serverName === 'string' &&
    'upstreamLatencyMs' in record &&
    typeof (record as Record<string, unknown>).upstreamLatencyMs === 'number'
  );
}

/**
 * Convert a ProxyToolCallRecord into an NR event with proxy-specific attributes.
 */
export function proxyToolCallToNrEvent(
  record: ProxyToolCallRecord,
  attrs: {
    developer: string;
    appName: string;
    sessionTraceId?: string;
    teamId?: string | null;
    projectId?: string | null;
    orgId?: string | null;
    repoUrl?: string | null;
  },
): NrEventData {
  const event: NrEventData = {
    eventType: 'AiMcpToolCall',
    event_version: 1,
    timestamp: record.timestamp,
    server: record.serverName,
    tool: record.toolName,
    duration_ms: record.durationMs ?? 0,
    upstream_latency_ms: record.upstreamLatencyMs,
    success: record.success,
    developer: attrs.developer,
    app_name: attrs.appName,
  };

  attachTeamAttribution(event, attrs);

  // Prefer the record's own per-connection sessionId (the real per-client
  // identity — see ProxyManager.resolveSessionId) over the process-wide
  // sessionTraceId, which is a shared fallback that would otherwise collapse
  // every concurrent proxy client into one fake session.
  const sessionId = record.sessionId ?? attrs.sessionTraceId;
  if (sessionId != null) event.session_id = sessionId;
  if (record.proxyOverheadMs != null) event.proxy_overhead_ms = record.proxyOverheadMs;
  if (record.errorType != null) event.error_type = record.errorType;
  if (record.inputSizeBytes != null) event.request_size_bytes = record.inputSizeBytes;
  if (record.outputSizeBytes != null) event.response_size_bytes = record.outputSizeBytes;

  return event;
}

/**
 * Convert a ProxyRequestRecord (discovery methods like tools/list) into an NR event.
 */
export function proxyRequestToNrEvent(
  record: ProxyRequestRecord,
  attrs: {
    developer: string;
    appName: string;
    teamId?: string | null;
    projectId?: string | null;
    orgId?: string | null;
    repoUrl?: string | null;
  },
): NrEventData {
  const event: NrEventData = {
    eventType: 'AiProxyRequest',
    event_version: 1,
    timestamp: record.timestamp,
    server: record.serverName,
    method: record.method,
    duration_ms: record.durationMs,
    upstream_latency_ms: record.upstreamLatencyMs,
    success: record.success,
    developer: attrs.developer,
    app_name: attrs.appName,
  };

  attachTeamAttribution(event, attrs);

  if (record.proxyOverheadMs != null) event.proxy_overhead_ms = record.proxyOverheadMs;
  if (record.responseSizeBytes != null) event.response_size_bytes = record.responseSizeBytes;

  return event;
}

/**
 * Convert an AiCodingTask into a flat NR event object.
 *
 * All fields use snake_case to match the convention of AiToolCall/AiAuditEvent.
 * File path arrays are emitted as counts to keep event size small.
 */
export function codingTaskToNrEvent(
  task: AiCodingTask,
  attrs: {
    developer: string;
    appName: string;
    sessionTraceId?: string;
    teamId?: string | null;
    projectId?: string | null;
    orgId?: string | null;
    repoUrl?: string | null;
    /** See `NrIngestOptions.companionMode`. */
    companionMode?: boolean;
    /** Outcome classification from `CostPerOutcomeAnalyzer.classifyOutcome()`. */
    outcomeType?: OutcomeType;
    /** Model active when the task completed, from `CostTracker.getMetrics().model`. */
    model?: string | null;
  },
): NrEventData {
  const firstRecord = task.toolCalls[0];
  const platform = typeof firstRecord?.platform === 'string' ? firstRecord.platform : 'claude-code';

  const event: NrEventData = {
    eventType: 'AiCodingTask',
    event_version: 1,
    timestamp: task.endTime,
    task_id: task.taskId,
    developer: attrs.developer,
    app_name: attrs.appName,
    platform,
    start_time: task.startTime,
    end_time: task.endTime,
    duration_ms: task.durationMs,
    tool_call_count: task.toolCallCount,
    files_read: task.filesRead.length,
    files_modified: task.filesModified.length,
    lines_added: task.linesAdded,
    lines_removed: task.linesRemoved,
    bash_commands_run: task.bashCommandsRun,
    tests_run: task.testsRun,
    tests_passed: task.testsPassed,
    build_run: task.buildRun,
    build_passed: task.buildPassed,
    estimated_cost_usd: task.estimatedCostUsd ?? 0,
    // Distinguish genuine zero-cost from "cost was never computed" so NRQL
    // sum(estimated_cost_usd) doesn't silently undercount.
    cost_estimated: task.estimatedCostUsd !== null,
    tokens_used: task.tokensUsed,
    asked_user_questions: task.askedUserQuestions,
    sub_agents_spawned: task.subAgentsSpawned,
  };

  attachTeamAttribution(event, attrs);
  if (attrs.outcomeType) event.outcome_type = attrs.outcomeType;
  if (attrs.model) event.model = attrs.model;

  // sessionTraceId is the resolved Claude Code session_id; the
  // firstRecord?.sessionId fallback was only meaningful when the MCP fabricated
  // its own UUID and lost cross-reference with the tool-call records.
  if (attrs.sessionTraceId != null) event.session_id = attrs.sessionTraceId;

  // Only claude-code-platform cost has an OTel twin to reconcile against —
  // other platforms' cost fields have no double-count to flag.
  if (attrs.companionMode && platform === 'claude-code') {
    event.cost_authority = 'external';
  }

  return event;
}

/**
 * Re-export `WorkflowRunMetrics` so call sites that import the shape from
 * `nr-ingest.ts` continue to resolve. The single source of truth lives in
 * the workflow-run-tracker module.
 */
export type { WorkflowRunMetrics } from '../metrics/workflow-run-tracker.js';

// ---------------------------------------------------------------------------
// Wire-shape types — script-driven workflow / subagent observability
// ---------------------------------------------------------------------------

/**
 * Aggregated record produced by `WorkflowWatcher` from a `wf_*.json` file.
 * Mirrors the wire shape on `AiWorkflowRun` for `run_source='script'`.
 * Used as input to `ingestScriptWorkflowRun` — distinct from
 * `WorkflowRunMetrics` (the agent-tool-spawn record from hooks).
 */
export interface ScriptWorkflowRunMetrics {
  readonly workflow_run_id: string; // wf_<hex>-<hex>
  readonly parent_session_id: string;
  readonly task_id: string | null;
  readonly workflow_name: string;
  readonly status: string;
  readonly default_model: string;
  readonly started_at: number;
  /**
   * `null` when the on-disk rollup has no numeric `durationMs` yet (e.g. a
   * run still in progress or killed before it wrote one) — distinct from a
   * confirmed 0ms run. See `WorkflowRunRow.duration_ms`'s docstring
   * (`workflow-store.ts`) for the same distinction on the read side.
   */
  readonly duration_ms: number | null;
  readonly agent_count: number;
  /** Re-derived from sum of subagent JSONL usage; falls back to rollup totalTokens. */
  readonly total_tokens: number;
  readonly total_usd: number | null;
  readonly declared_phases: number | null;
  readonly observed_phases: number;
  /** JSON-encoded array, e.g. `[3,"dynamic",6]`. */
  readonly declared_parallel_widths: string;
  /**
   * (rollup.totalTokens − Σ subagent tokens) / rollup.totalTokens, in [-1,+∞).
   * `null` when no subagent token data has been collected for this run yet —
   * distinct from a genuine 0% delta.
   */
  readonly token_reconciliation_delta: number | null;
  readonly incomplete: boolean;
  readonly backfilled: boolean;
}

export interface SubagentTurnMetrics {
  readonly workflow_run_id: string | null;
  readonly agent_id: string;
  /**
   * Best-effort subagent type — see `TokenRecordContext.agentType` in
   * cost-tracker.ts. Absent when no type has been seen yet for this agent.
   */
  readonly agent_type?: string;
  readonly parent_session_id: string;
  readonly message_id: string;
  readonly turn_uuid: string;
  readonly timestamp_ms: number;
  readonly model: string;
  readonly input_tokens: number;
  readonly output_tokens: number;
  readonly cache_creation_tokens: number;
  readonly cache_read_tokens: number;
  readonly reasoning_tokens: number;
  readonly usd: number | null;
  readonly stop_reason: string | null;
  readonly schema_fingerprint: string;
}

export interface ObservabilityHealthMetrics {
  readonly timestamp: number;
  readonly watcher: 'workflow' | 'subagent';
  readonly files_watched: number;
  readonly lines_read: number;
  readonly bytes_read: number;
  readonly parse_errors: number;
  readonly schema_drifts: number;
  readonly last_error: { code: string; class: string } | null;
  readonly event?: string;
  readonly dimension?: string;
  readonly fingerprint?: string;
  readonly workflow_run_id?: string;
  readonly cost_self_check_delta_pct?: number;
}

export function subagentTurnToNrEvent(
  metrics: SubagentTurnMetrics,
  attrs: {
    developer: string;
    appName: string;
    teamId?: string | null;
    projectId?: string | null;
    orgId?: string | null;
    repoUrl?: string | null;
    /** See `NrIngestOptions.companionMode`. */
    companionMode?: boolean;
  },
): NrEventData {
  const event: NrEventData = {
    eventType: 'AiSubagentTurn',
    event_version: 1,
    timestamp: metrics.timestamp_ms,
    workflow_run_id: metrics.workflow_run_id ?? '',
    agent_id: metrics.agent_id,
    parent_session_id: metrics.parent_session_id,
    message_id: metrics.message_id,
    turn_uuid: metrics.turn_uuid,
    timestamp_ms: metrics.timestamp_ms,
    // Declarative metadata: NOT redacted. The model identifier is
    // author-declared and must remain stable for grouping in NR.
    model: metrics.model,
    input_tokens: metrics.input_tokens,
    output_tokens: metrics.output_tokens,
    cache_creation_tokens: metrics.cache_creation_tokens,
    cache_read_tokens: metrics.cache_read_tokens,
    reasoning_tokens: metrics.reasoning_tokens,
    developer: attrs.developer,
    app_name: attrs.appName,
  };
  if (metrics.usd !== null) event.usd = metrics.usd;
  if (metrics.stop_reason !== null) event.stop_reason = metrics.stop_reason;
  if (metrics.schema_fingerprint) event.schema_fingerprint = metrics.schema_fingerprint;
  if (metrics.agent_type) event.agent_type = metrics.agent_type;
  attachTeamAttribution(event, attrs);
  // Subagent turns are always derived from a Claude Code transcript — no
  // platform check needed, unlike codingTaskToNrEvent.
  if (attrs.companionMode) event.cost_authority = 'external';
  return event;
}

/**
 * Convert a `SubagentTokenEvent` (storage-layer record from the watcher
 * pipeline) into a flat NR event object.  Distinct from
 * `subagentTurnToNrEvent` which accepts the richer `SubagentTurnMetrics`
 * shape produced after USD computation.
 */
export function subagentTokenEventToNrEvent(
  event: SubagentTokenEvent,
  attrs: {
    developer: string;
    appName: string;
    teamId?: string | null;
    projectId?: string | null;
    orgId?: string | null;
    repoUrl?: string | null;
    /** See `NrIngestOptions.companionMode`. */
    companionMode?: boolean;
  },
): NrEventData {
  const ev: NrEventData = {
    eventType: 'AiSubagentTurn',
    event_version: 1,
    timestamp: event.timestamp,
    agent_id: event.agentId,
    parent_session_id: event.parentSessionId,
    message_id: event.messageId,
    model: event.model,
    input_tokens: event.usage.inputTokens,
    output_tokens: event.usage.outputTokens,
    cache_creation_tokens: event.usage.cacheCreationTokens,
    cache_read_tokens: event.usage.cacheReadTokens,
    reasoning_tokens: event.usage.reasoningTokens,
    developer: attrs.developer,
    app_name: attrs.appName,
  };
  if (event.workflowRunId != null) ev.workflow_run_id = event.workflowRunId;
  attachTeamAttribution(ev, attrs);
  // Subagent token events are always derived from a Claude Code transcript —
  // no platform check needed, unlike codingTaskToNrEvent.
  if (attrs.companionMode) ev.cost_authority = 'external';
  return ev;
}

export function scriptWorkflowRunToNrEvent(
  metrics: ScriptWorkflowRunMetrics,
  attrs: {
    developer: string;
    appName: string;
    teamId?: string | null;
    projectId?: string | null;
    orgId?: string | null;
    repoUrl?: string | null;
    /** See `NrIngestOptions.companionMode`. */
    companionMode?: boolean;
  },
): NrEventData {
  const event: NrEventData = {
    eventType: 'AiWorkflowRun',
    event_version: 1,
    // duration_ms can be null (unfinished/killed run); fall back to 0 for
    // this derived timestamp only — the event's own duration_ms field below
    // still omits the value entirely rather than reporting a false 0.
    timestamp: metrics.started_at + (metrics.duration_ms ?? 0),
    run_source: 'script',
    workflow_run_id: metrics.workflow_run_id,
    // Declarative metadata: NOT redacted. meta.name is author-declared
    // and must remain stable for grouping in NR.
    workflow_name: metrics.workflow_name,
    parent_session_id: metrics.parent_session_id,
    status: metrics.status,
    default_model: metrics.default_model,
    started_at: metrics.started_at,
    agent_count: metrics.agent_count,
    total_tokens: metrics.total_tokens,
    observed_phases: metrics.observed_phases,
    declared_parallel_widths: metrics.declared_parallel_widths,
    incomplete: metrics.incomplete,
    backfilled: metrics.backfilled,
    developer: attrs.developer,
    app_name: attrs.appName,
  };
  if (metrics.duration_ms !== null) event.duration_ms = metrics.duration_ms;
  if (metrics.task_id !== null) event.task_id = metrics.task_id;
  if (metrics.declared_phases !== null) event.declared_phases = metrics.declared_phases;
  if (metrics.total_usd !== null) event.total_usd = metrics.total_usd;
  if (metrics.token_reconciliation_delta !== null) {
    event.token_reconciliation_delta = metrics.token_reconciliation_delta;
  }
  attachTeamAttribution(event, attrs);
  // Script-driven workflow runs are always derived from a Claude Code
  // transcript — no platform check needed, unlike codingTaskToNrEvent.
  if (attrs.companionMode) event.cost_authority = 'external';
  return event;
}

export function observabilityHealthToNrEvent(
  metrics: ObservabilityHealthMetrics,
  attrs: {
    developer: string;
    appName: string;
    teamId?: string | null;
    projectId?: string | null;
    orgId?: string | null;
    repoUrl?: string | null;
  },
): NrEventData {
  const event: NrEventData = {
    eventType: 'AiObservabilityHealth',
    event_version: 1,
    timestamp: metrics.timestamp,
    watcher: metrics.watcher,
    files_watched: metrics.files_watched,
    lines_read: metrics.lines_read,
    bytes_read: metrics.bytes_read,
    parse_errors: metrics.parse_errors,
    schema_drifts: metrics.schema_drifts,
    developer: attrs.developer,
    app_name: attrs.appName,
  };
  if (metrics.last_error !== null) {
    event.last_error_code = metrics.last_error.code;
    event.last_error_class = metrics.last_error.class;
  }
  if (metrics.event) event.event = metrics.event;
  if (metrics.dimension) event.dimension = metrics.dimension;
  if (metrics.fingerprint) event.fingerprint = metrics.fingerprint;
  if (metrics.workflow_run_id) event.workflow_run_id = metrics.workflow_run_id;
  if (typeof metrics.cost_self_check_delta_pct === 'number') {
    event.cost_self_check_delta_pct = metrics.cost_self_check_delta_pct;
  }
  attachTeamAttribution(event, attrs);
  return event;
}

/**
 * Convert a WorkflowRunMetrics into a flat NR event object.
 *
 * Mirrors the shape of `codingTaskToNrEvent` — snake_case attributes, team
 * attribution merged from `attrs`, the workflow agent description redacted
 * to match the policy applied to `Agent` tool input on the AiToolCall path.
 */
export function workflowRunToNrEvent(
  metrics: WorkflowRunMetrics,
  attrs: {
    developer: string;
    appName: string;
    sessionTraceId?: string;
    teamId?: string | null;
    projectId?: string | null;
    orgId?: string | null;
    repoUrl?: string | null;
    /** See `NrIngestOptions.companionMode`. */
    companionMode?: boolean;
  },
): NrEventData {
  const event: NrEventData = {
    eventType: 'AiWorkflowRun',
    event_version: 1,
    // Identifier-space discriminator: hook-derived agent-tool runs
    // (toolu_*) coexist with script-driven runs (wf_<hex>-<hex>) in this
    // event type — `run_source` is the load-bearing field that lets NRQL
    // separate the two populations without colliding the id space.
    run_source: 'agent_tool',
    timestamp: metrics.started_at + metrics.duration_ms,
    workflow_run_id: metrics.workflow_run_id,
    developer: attrs.developer,
    app_name: attrs.appName,
    subagent_type: redactTokens(metrics.subagent_type ?? ''),
    agent_name: redactTokens(metrics.agent_name ?? ''),
    agent_model: redactTokens(metrics.agent_model ?? ''),
    // Same redaction policy as the AiToolCall path — Agent descriptions are
    // user-supplied prompts that occasionally contain secrets.
    agent_description: redactSensitive(metrics.agent_description ?? ''),
    run_in_background: metrics.run_in_background ?? false,
    started_at: metrics.started_at,
    duration_ms: metrics.duration_ms,
    tool_call_count: metrics.tool_call_count,
    child_agent_count: metrics.child_agent_count,
    status: metrics.status,
  };

  if (metrics.exit_error != null) {
    // Workflow exit messages occasionally include URLs from failed curl/HTTP
    // calls inside the agent — same egress channel as `event.error` on
    // AiToolCall, so apply the same redaction.
    event.exit_error = redactSensitive(metrics.exit_error);
  }

  attachTeamAttribution(event, attrs);

  // Prefer the resolved Claude Code session ID when threaded through the
  // manager (matches codingTaskToNrEvent); otherwise fall back to
  // the session ID baked into the tracker output.
  const resolvedSessionId = attrs.sessionTraceId ?? metrics.session_id;
  if (resolvedSessionId) event.session_id = resolvedSessionId;

  // Agent-tool workflow runs are always derived from a Claude Code
  // transcript — no platform check needed, unlike codingTaskToNrEvent.
  if (attrs.companionMode) event.cost_authority = 'external';

  return event;
}

/**
 * Convert an AntiPattern into a flat NR event object.
 *
 * Optional fields are only included when defined on the source pattern.
 */
export function antiPatternToNrEvent(
  pattern: AntiPattern,
  attrs: {
    developer: string;
    appName: string;
    sessionId?: string;
    platform?: string;
    taskId: string;
    teamId?: string | null;
    projectId?: string | null;
    orgId?: string | null;
    repoUrl?: string | null;
    /** Detection wall-clock time in ms. Defaults to now if not provided. */
    detectedAt?: number;
  },
): NrEventData {
  const event: NrEventData = {
    eventType: 'AiAntiPattern',
    event_version: 1,
    timestamp: attrs.detectedAt ?? Date.now(),
    // Field name is intentionally 'type' (not 'patternType') — used by all NRQL queries and dashboards. Do not rename.
    type: pattern.type,
    task_id: attrs.taskId,
    developer: attrs.developer,
    app_name: attrs.appName,
    platform: attrs.platform ?? 'claude-code',
    suggestion: pattern.suggestion,
  };

  attachTeamAttribution(event, attrs);

  if (attrs.sessionId != null) event.session_id = attrs.sessionId;
  // pattern.file is sourced from raw call.filePath in detectThrashing, and
  // pattern.command from raw Bash commands in other detectors — both can
  // carry query-string tokens or Authorization headers. Same egress channel
  // as toolCallToNrEvent, so the same redaction policy applies.
  if (pattern.file != null) event.file = redactSensitive(pattern.file);
  if (pattern.command != null) event.command = redactSensitive(pattern.command);
  if (pattern.iterations != null) event.iterations = pattern.iterations;
  if (pattern.readCount != null) event.read_count = pattern.readCount;
  if (pattern.repeatCount != null) event.repeat_count = pattern.repeatCount;
  if (pattern.editCount != null) event.edit_count = pattern.editCount;
  if (pattern.agentCount != null) event.agent_count = pattern.agentCount;

  return event;
}

/**
 * Convert a ThrashingAlert into a flat NR event object.
 *
 * session_id comes from `attrs.sessionId` (the ingesting process's resolved
 * sessionTraceId) — the same single-source-of-truth convention every other
 * ingest*() method uses (see ingestAntiPattern, ingestToolCall). This is
 * deliberately NOT `alert.sessionId`: that field exists for in-process
 * attribution (the --local dashboard's per-session breakdown, which drains
 * every session's buffer into one RetryDetector) and is a different concern
 * from "which process is reporting this event to NR".
 */
export function retryAlertToNrEvent(
  alert: ThrashingAlert,
  attrs: {
    developer: string;
    appName: string;
    sessionId?: string;
    platform?: string;
    teamId?: string | null;
    projectId?: string | null;
    orgId?: string | null;
    repoUrl?: string | null;
  },
): NrEventData {
  const event: NrEventData = {
    eventType: 'AiRetryAlert',
    event_version: 1,
    timestamp: alert.timestamp,
    tool_name: alert.toolName,
    occurrences: alert.occurrences,
    window_size: alert.windowSize,
    similarity: alert.similarity,
    tokens_wasted: alert.tokensWastedEstimate,
    developer: attrs.developer,
    app_name: attrs.appName,
    platform: attrs.platform ?? 'claude-code',
  };

  attachTeamAttribution(event, attrs);
  if (attrs.sessionId != null) event.session_id = attrs.sessionId;

  return event;
}

/**
 * One `AiTurnCost` row per tool call in a closed turn, each carrying the
 * turn's cost and tokens split evenly. `tool_use_id` cross-references the
 * call's `AiToolCall` row.
 *
 * A response turn (no calls) yields a single row with no `tool` or
 * `tool_use_id`, carrying the whole report's cost and tokens. It carries the
 * skill of the run open when the report arrived, if any.
 * Its `turn_tool_call_count` is 0.
 */
export function turnCostToNrEvents(
  turn: ClosedTurn,
  attrs: {
    developer: string;
    appName: string;
    sessionTraceId?: string;
    teamId?: string | null;
    projectId?: string | null;
    orgId?: string | null;
    companionMode?: boolean;
  },
): NrEventData[] {
  const { attribution } = turn;
  const shares: readonly (TurnToolCall | null)[] = turn.calls.length > 0 ? turn.calls : [null];
  const platform = turn.platform ?? 'claude-code';

  const rowFor = (call: TurnToolCall | null): NrEventData => {
    const event: NrEventData = {
      eventType: 'AiTurnCost',
      event_version: 1,
      timestamp: attribution.endTime,
      turn_id: turn.id,
      cost_usd: attribution.costPerToolCall,
      input_tokens: attribution.inputTokens / shares.length,
      output_tokens: attribution.outputTokens / shares.length,
      cache_read_tokens: attribution.cacheReadTokens / shares.length,
      cache_creation_tokens: attribution.cacheCreationTokens / shares.length,
      turn_cost_usd: attribution.estimatedCostUsd,
      turn_tool_call_count: turn.calls.length,
      model: attribution.model,
      developer: attrs.developer,
      app_name: attrs.appName,
      platform,
    };

    if (call !== null) {
      event.tool_use_id = call.toolUseId;
      event.tool = call.toolName;
    }
    const skill = call !== null ? call.skill : turn.skill;
    if (skill !== null) Object.assign(event, skillRunAttributes(skill));

    if (attrs.teamId) event.team_id = attrs.teamId;
    if (attrs.projectId) event.project_id = attrs.projectId;
    if (attrs.orgId) event.org_id = attrs.orgId;

    // The turn's own session wins over this process's trace id for the same
    // reason ingestToolCall() prefers the record's: a --local daemon's trace
    // id is synthetic.
    const sessionId = attribution.sessionId ?? attrs.sessionTraceId;
    if (sessionId != null) event.session_id = sessionId;

    // Only an explicit claude-code stamp has an OTel twin to defer to; an
    // unstamped turn keeps the display default above but is not tagged.
    if (attrs.companionMode && turn.platform === 'claude-code') {
      event.cost_authority = 'external';
    }

    return event;
  };

  return shares.map(rowFor);
}

/**
 * One `AiSkillRun` row, emitted when a skill run opens. A run that makes no
 * tool calls (a text-only `/<skill>` prompt) has no `AiToolCall` row, so this
 * is the only row that counts it. `skill_run_id` matches the `AiToolCall` and
 * `AiTurnCost` rows of the same run.
 */
export function skillRunToNrEvent(
  stamp: SkillStamp,
  attrs: {
    timestamp: number;
    developer: string;
    appName: string;
    sessionId?: string | null;
    platform?: string;
    teamId?: string | null;
    projectId?: string | null;
    orgId?: string | null;
  },
): NrEventData {
  const event: NrEventData = {
    eventType: 'AiSkillRun',
    event_version: 1,
    timestamp: attrs.timestamp,
    ...skillRunAttributes(stamp),
    developer: attrs.developer,
    app_name: attrs.appName,
    platform: attrs.platform ?? 'claude-code',
  };

  attachTeamAttribution(event, attrs);
  if (attrs.sessionId != null) event.session_id = attrs.sessionId;

  return event;
}

/**
 * One `AiWorkUnit` row per closed skill run, with the run's cost, tokens and
 * wall-clock duration. Cost and tokens add up the run's `AiTurnCost` rows.
 */
export function workUnitToNrEvent(
  run: ClosedSkillRun,
  attrs: {
    developer: string;
    appName: string;
    sessionId?: string | null;
    teamId?: string | null;
    projectId?: string | null;
    orgId?: string | null;
    companionMode?: boolean;
  },
): NrEventData {
  const platform = run.platform ?? 'claude-code';
  const event: NrEventData = {
    eventType: 'AiWorkUnit',
    event_version: 1,
    timestamp: run.endedAt,
    unit_kind: 'skill_run',
    ...skillRunAttributes(run.stamp),
    started_at: run.startedAt,
    duration_ms: run.endedAt - run.startedAt,
    cost_usd: run.costUsd,
    input_tokens: run.inputTokens,
    output_tokens: run.outputTokens,
    cache_read_tokens: run.cacheReadTokens,
    cache_creation_tokens: run.cacheCreationTokens,
    tool_call_count: run.toolCallCount,
    priced_call_count: run.pricedCallCount,
    developer: attrs.developer,
    app_name: attrs.appName,
    platform,
  };

  attachTeamAttribution(event, attrs);
  if (attrs.sessionId != null) event.session_id = attrs.sessionId;
  if (run.agentId !== undefined) {
    event.agent_id = run.agentId;
    if (attrs.sessionId != null) event.parent_session_id = attrs.sessionId;
  }
  if (attrs.companionMode && run.platform === 'claude-code') event.cost_authority = 'external';

  return event;
}

/**
 * One `AiSkillRunSummary` row per closed skill run: how the run went (failed
 * calls, retry alerts, anti-patterns). Cost, tokens and duration stay on the
 * run's `AiWorkUnit` row, and `skill_run_id` joins the two.
 */
export function skillRunSummaryToNrEvent(
  run: ClosedSkillRun,
  outcome: SkillRunOutcome,
  attrs: {
    developer: string;
    appName: string;
    sessionId?: string | null;
    teamId?: string | null;
    projectId?: string | null;
    orgId?: string | null;
  },
): NrEventData {
  const event: NrEventData = {
    eventType: 'AiSkillRunSummary',
    event_version: 1,
    timestamp: run.endedAt,
    ...skillRunAttributes(run.stamp),
    ...(run.identity?.hash !== undefined && { skill_hash: run.identity.hash }),
    ...(run.identity?.origin !== undefined && { skill_origin: run.identity.origin }),
    ...(run.identity?.owner !== undefined && { skill_owner: run.identity.owner }),
    started_at: run.startedAt,
    tool_call_count: run.toolCallCount,
    error_count: run.errorCount,
    retry_alert_count: run.retryAlertCount,
    anti_pattern_count: run.antiPatternCount,
    outcome: outcome.outcome,
    outcome_source: outcome.outcomeSource,
    inferred_outcome: outcome.inferredOutcome,
    developer: attrs.developer,
    app_name: attrs.appName,
    platform: run.platform ?? 'claude-code',
  };

  if (outcome.reason !== undefined) event.outcome_reason = outcome.reason;
  attachTeamAttribution(event, attrs);
  if (attrs.sessionId != null) event.session_id = attrs.sessionId;
  if (run.agentId !== undefined) {
    event.agent_id = run.agentId;
    if (attrs.sessionId != null) event.parent_session_id = attrs.sessionId;
  }

  return event;
}

/**
 * The free-text notes a run's model attached to its reported outcome. They sit
 * on their own event, not on `AiSkillRunSummary`, because they are
 * `personal-only` and the summary is `safe-shared`.
 */
export function skillRunNoteToNrEvent(
  note: { skillRunId: string; notes: string; timestamp: number },
  attrs: {
    developer: string;
    appName: string;
    sessionId?: string | null;
    teamId?: string | null;
    projectId?: string | null;
    orgId?: string | null;
  },
): NrEventData {
  const event: NrEventData = {
    eventType: 'AiSkillRunNote',
    event_version: 1,
    timestamp: note.timestamp,
    skill_run_id: note.skillRunId,
    notes: redactSensitive(note.notes),
    developer: attrs.developer,
    app_name: attrs.appName,
  };
  attachTeamAttribution(event, attrs);
  if (attrs.sessionId != null) event.session_id = attrs.sessionId;
  return event;
}

function sessionsReportedBy(
  reportingId: string | undefined,
): (sessionId: string | null) => boolean {
  if (isUnscopedAggregatorSessionId(reportingId)) return (sessionId) => sessionId !== null;
  return (sessionId) => sessionId === reportingId;
}

// ---------------------------------------------------------------------------
// Retry classification
// ---------------------------------------------------------------------------

// 4xx errors that the transport already dropped as permanent failures — re-queuing them
// would cause an infinite retry loop since the same request will fail again. Exclude 408
// (Request Timeout, network-level, worth retrying) and 429 (Too Many Requests, rate-limited,
// worth retrying on the next harvest cycle).
function isNonRetryable4xx(statusCode: number): boolean {
  return statusCode >= 400 && statusCode < 500 && statusCode !== 408 && statusCode !== 429;
}

// ---------------------------------------------------------------------------
// Developer-attributed metric aggregation
// ---------------------------------------------------------------------------

/**
 * A `MetricAggregator` whose `record()` forwards straight to a callback
 * instead of bucketing samples itself — used to inject developer/team
 * attribution onto every metric a tracker's `emitMetrics(aggregator)` call
 * records, without a cast-based monkey patch. Always returns `true` from
 * `record()` regardless of what the callback does, matching the pre-existing
 * monkey-patched behavior exactly (the original replacement never delegated
 * to the base class's own validation).
 */
class DeveloperAttributedMetricAggregator extends MetricAggregator {
  constructor(
    private readonly onRecord: (
      name: string,
      value: number,
      attrs: Record<string, string | number>,
    ) => void,
  ) {
    super();
  }

  override record(
    name: string,
    value: number,
    attrs: Record<string, string | number> = {},
  ): boolean {
    this.onRecord(name, value, attrs);
    return true;
  }
}

// ---------------------------------------------------------------------------
// NrIngestManager
// ---------------------------------------------------------------------------

export class NrIngestManager {
  private readonly schedulers: Map<string, HarvestScheduler>;
  private readonly localWriters: Map<string, TierLocalWriter>;
  private readonly router: TierRouter;
  /**
   * Schedulers that receive the aggregated gauges: the primary tier (the first
   * nr-type tier, which alone also carries logs, OTLP, and send-health) plus
   * every other `nr` tier that set `metrics: true`.
   */
  private readonly metricSchedulers: readonly HarvestScheduler[];
  private readonly primaryTierName: string;
  /** False when the primary tier set `logs: false`: audit entries are not sent to the NR Logs API. */
  private readonly primaryAuditLogs: boolean;
  private readonly logIngest: LogIngestManager;
  private readonly sessionTracker: SessionTracker;
  private readonly proxyMetrics: ProxyMetricsTracker;
  private readonly costTracker?: CostTracker;
  // classifyOutcome() reads only the task it's given, so one shared instance
  // with default options serves every ingest.
  private readonly outcomeAnalyzer = new CostPerOutcomeAnalyzer();
  private readonly efficiencyScorer?: EfficiencyScorer;
  private readonly feedbackCollector?: FeedbackCollector;
  private readonly apiFailureTracker?: ApiFailureTracker;
  private readonly retryDetector?: RetryDetector;
  private readonly gitEfficiencyTracker?: GitEfficiencyTracker;
  readonly auditTrail: AuditTrailManager;
  private readonly developer: string;
  private readonly appName: string;
  private readonly sessionTraceId: string | undefined;
  private readonly teamId: string | null | undefined;
  private readonly projectId: string | null | undefined;
  private readonly orgId: string | null | undefined;
  private readonly repoUrl: string | null | undefined;
  private readonly metricHarvestIntervalMs: number;
  private readonly turnCostAttributor?: TurnCostAttributor;
  private readonly otlpTransport: OtlpTransport | null;
  private readonly otlpEventBridge: OtlpEventBridge | null;
  private readonly trackSessionGauges: boolean;
  private readonly companionMode: boolean;
  private sessionGaugeIntervalId: ReturnType<typeof setInterval> | null = null;
  private running = false;
  private consecutiveEventSendFailures = 0;
  private lastEventSendFailureAt: number | null = null;
  private lastEventSendSuccessAt: number | null = null;

  constructor(options: NrIngestOptions) {
    this.developer = options.developer;
    this.appName = options.appName;
    this.sessionTraceId = options.sessionTraceId;
    this.teamId = options.teamId;
    this.projectId = options.projectId;
    this.orgId = options.orgId;
    this.repoUrl = options.repoUrl;
    this.sessionTracker = options.sessionTracker;
    this.proxyMetrics = new ProxyMetricsTracker();
    this.costTracker = options.costTracker;
    this.efficiencyScorer = options.efficiencyScorer;
    this.feedbackCollector = options.feedbackCollector;
    this.apiFailureTracker = options.apiFailureTracker;
    this.retryDetector = options.retryDetector;
    this.gitEfficiencyTracker = options.gitEfficiencyTracker;
    this.turnCostAttributor = options.turnCostAttributor;
    this.auditTrail =
      options.auditTrail ??
      new AuditTrailManager({
        developer: options.developer,
        sessionId: options.sessionId ?? null,
        localStore: options.localStore,
      });
    this.metricHarvestIntervalMs = options.metricHarvestIntervalMs ?? 60_000;
    this.trackSessionGauges = options.trackSessionGauges ?? true;
    this.companionMode = options.companionMode ?? false;

    let otlpTransport: OtlpTransport | null = null;
    let otlpEventBridge: OtlpEventBridge | null = null;

    // `otlp.endpoint` can come from the standard OTEL_EXPORTER_OTLP_ENDPOINT,
    // which is often set for another exporter, so only build the OTLP
    // pipeline when this transport mode actually sends over it.
    let transport = options.transport;
    if (options.otlpEndpoint && (transport === 'otlp' || transport === 'both')) {
      try {
        const otlpOptions = {
          endpoint: options.otlpEndpoint,
          headers: options.otlpHeaders,
          appName: options.appName,
          clientName: 'newrelic-preflight',
          clientVersion: VERSION,
        };
        otlpTransport = new OtlpTransport(otlpOptions);
        otlpEventBridge = new OtlpEventBridge(otlpOptions);
      } catch (err) {
        // A rejected endpoint must not stop the server: send over the NR
        // Events API alone, as `transport` did before it was wired.
        logger.warn('otlp.endpoint rejected; falling back to transport nr-events-api', {
          error: redactSensitive(err instanceof Error ? err.message : String(err)),
        });
        otlpTransport = null;
        otlpEventBridge = null;
        transport = 'nr-events-api';
      }
    }
    this.otlpTransport = otlpTransport;
    this.otlpEventBridge = otlpEventBridge;

    // Wrap send functions so non-retryable 4xx failures (400, 403, etc.) are not
    // re-queued by HarvestScheduler. Returning success=true suppresses the requeue
    // without masking the original error — we log a warning before returning.
    //
    // One wrapper per tier so the tier name appears in the drop log. Only the
    // primary tier moves the `getEventSendHealth()` counters: those describe
    // "is this process's own telemetry landing", and a secondary team-account
    // tier being unreachable must not make the primary look unhealthy.
    const rawSendEventsFn = options.sendEventsFn ?? sendEvents;
    const makeClassifyingEventsFn = (tierName: string, isPrimary: boolean): SendEventsFn => {
      return async (events, licenseKey, opts) => {
        const result = await rawSendEventsFn(events, licenseKey, opts);
        if (isPrimary) {
          if (result.success) {
            this.consecutiveEventSendFailures = 0;
            this.lastEventSendSuccessAt = Date.now();
          } else {
            this.consecutiveEventSendFailures += 1;
            this.lastEventSendFailureAt = Date.now();
          }
        }
        if (!result.success && result.statusCode !== null && isNonRetryable4xx(result.statusCode)) {
          logger.warn('Dropping non-retryable event batch', {
            tier: tierName,
            statusCode: result.statusCode,
            batchSize: events.length,
          });
          return { ...result, success: true };
        }
        return result;
      };
    };

    const rawSendMetricsFn = options.sendMetricsFn ?? sendMetrics;
    const makeClassifyingMetricsFn = (tierName: string): SendMetricsFn => {
      return async (metrics, licenseKey, opts) => {
        const result = await rawSendMetricsFn(metrics, licenseKey, opts);
        if (!result.success && result.statusCode !== null && isNonRetryable4xx(result.statusCode)) {
          logger.warn('Dropping non-retryable metric batch', {
            tier: tierName,
            statusCode: result.statusCode,
            batchSize: metrics.length,
          });
          return { ...result, success: true };
        }
        return result;
      };
    };

    const transportOptions: TransportOptions = {
      ...options.transportOptions,
      clientName: 'newrelic-preflight',
      clientVersion: VERSION,
    };

    // Absent/empty tiers → one implicit tier reproducing the existing
    // single-scheduler behavior exactly (same licenseKey, same
    // transportOptions, same OTLP objects, same transport mode).
    const tiers: readonly ResolvedTier[] =
      options.tiers !== undefined && options.tiers.length > 0
        ? options.tiers
        : [
            {
              name: DEFAULT_TIER_NAME,
              destination: {
                type: 'nr',
                licenseKey: options.licenseKey,
              },
              eventTypes: [WILDCARD_EVENT_TYPE],
            },
          ];

    this.router = new TierRouter(tiers);
    this.schedulers = new Map();
    this.localWriters = new Map();

    let primaryScheduler: HarvestScheduler | null = null;
    const metricSchedulers: HarvestScheduler[] = [];
    let primaryTierName: string | null = null;
    let primaryLicenseKey: string | null = null;
    let primaryTransportOptions: TransportOptions | null = null;
    let primaryAuditLogs = true;
    const seenTierNames = new Set<string>();

    for (const tier of tiers) {
      // validateTiers() already rejects duplicate names at config load; this
      // guard covers direct programmatic construction (several existing
      // tests build a `tiers` array by hand, bypassing validateTiers()). Without
      // it, `this.schedulers.set(tier.name, scheduler)` /
      // `this.localWriters.set(tier.name, ...)` would silently let the second
      // tier's scheduler/writer overwrite the first's, so events meant for two
      // destinations would silently double up on whichever survives instead
      // of reaching both — with no error.
      if (seenTierNames.has(tier.name)) {
        throw new Error(
          `NrIngestManager received duplicate tier name "${tier.name}" — tier names must be unique.`,
        );
      }
      seenTierNames.add(tier.name);

      if (tier.destination.type === 'local') {
        this.localWriters.set(
          tier.name,
          new TierLocalWriter({ tierName: tier.name, path: tier.destination.path }),
        );
        continue;
      }

      const isPrimary: boolean = primaryScheduler === null;
      const tierTransportOptions: TransportOptions = {
        ...transportOptions,
        collectorHost: effectiveCollectorHost(tier.destination, transportOptions.collectorHost),
      };
      const scheduler: HarvestScheduler = new HarvestScheduler({
        licenseKey: tier.destination.licenseKey,
        transportOptions: tierTransportOptions,
        eventHarvestIntervalMs: options.eventHarvestIntervalMs,
        metricHarvestIntervalMs: options.metricHarvestIntervalMs,
        sendEventsFn: makeClassifyingEventsFn(tier.name, isPrimary),
        sendMetricsFn: makeClassifyingMetricsFn(tier.name),
        // Per-tier OTLP is an explicit non-goal — OTLP stays bound to the
        // primary tier, so secondary tiers are NR-events-only.
        otlpEventBridge: isPrimary ? (otlpEventBridge ?? undefined) : undefined,
        otlpTransport: isPrimary ? (otlpTransport ?? undefined) : undefined,
        transport: isPrimary ? transport : 'nr-events-api',
        allowProcessExit: true,
      });
      this.schedulers.set(tier.name, scheduler);
      if (isPrimary || tier.metrics === true) metricSchedulers.push(scheduler);

      if (isPrimary) {
        primaryScheduler = scheduler;
        primaryTierName = tier.name;
        primaryLicenseKey = tier.destination.licenseKey;
        primaryTransportOptions = tierTransportOptions;
        primaryAuditLogs = tier.logs !== false;
      }
    }

    if (
      primaryScheduler === null ||
      primaryTierName === null ||
      primaryLicenseKey === null ||
      primaryTransportOptions === null
    ) {
      // validateTiers() already enforces this at config load; this guard covers
      // direct programmatic construction.
      throw new Error(
        'NrIngestManager requires at least one nr-type tier — the aggregated Metric API stream ' +
          'and NR Logs API audit entries are delivered through the primary tier.',
      );
    }
    this.metricSchedulers = metricSchedulers;
    this.primaryTierName = primaryTierName;
    this.primaryAuditLogs = primaryAuditLogs;

    logger.info('Telemetry tiers resolved', {
      tiers: summarizeTiers(tiers),
      primaryTier: primaryTierName,
    });

    this.logIngest = new LogIngestManager({
      licenseKey: primaryLicenseKey,
      transportOptions: primaryTransportOptions,
      developer: options.developer,
      appName: options.appName,
      logHarvestIntervalMs: options.logHarvestIntervalMs,
      sendLogsFn: options.sendLogsFn,
    });
  }

  getEventSendHealth(): {
    consecutiveFailures: number;
    lastFailureAt: number | null;
    lastSuccessAt: number | null;
  } {
    return {
      consecutiveFailures: this.consecutiveEventSendFailures,
      lastFailureAt: this.lastEventSendFailureAt,
      lastSuccessAt: this.lastEventSendSuccessAt,
    };
  }

  /**
   * All configured tier names — NOT in overall declaration order. All
   * nr-type tier names come first (in their own declaration order relative
   * to each other), followed by all local-type tier names (likewise in
   * their own relative declaration order). A local tier declared before an
   * nr tier in config still appears after every nr tier here, because this
   * reads `this.schedulers.keys()` (nr tiers) then `this.localWriters.keys()`
   * (local tiers) — two separate maps keyed by destination type.
   */
  getTierNames(): readonly string[] {
    return [...this.schedulers.keys(), ...this.localWriters.keys()];
  }

  /** Write and failure counts per local tier, keyed by tier name. */
  getLocalTierStats(): Readonly<Record<string, { writes: number; failures: number }>> {
    const stats: Record<string, { writes: number; failures: number }> = {};
    for (const [name, writer] of this.localWriters) stats[name] = writer.getStats();
    return stats;
  }

  /** The tier carrying metrics, logs, OTLP, and send-health. */
  getPrimaryTierName(): string {
    return this.primaryTierName;
  }

  /**
   * Fan one NR event out to every tier whose `eventTypes` matches, in tier
   * declaration order. The single choke point through which all ~15
   * `ingestX()` methods emit events.
   *
   * The caller's event is never mutated. Stamping happens on a copy built once
   * per call, and that copy is shared by reference across tiers. Field-level
   * redaction/projection per tier is an explicit non-goal (routing is
   * event-type-level only). Neither `HarvestScheduler.addEvent()` nor
   * `TierLocalWriter.addEvent()` mutates it.
   *
   * Every string value is redacted once for token shapes, before the fan-out, so no serializer can
   * send a key unredacted whichever tier or transport receives it. The free-text fields already got
   * the full rules in their serializers; names and ids get token shapes only, which do not clip
   * words such as `secret:scan`. A new free-text field needs its own redactSensitive() in its
   * serializer, because this pass would leave a `password=…` or a `curl -u` pair in it.
   *
   * The stamp is spread last so no caller-supplied field can override it.
   *
   * An event whose type matches no tier is dropped silently: a narrow tier
   * list is a deliberate operator choice, and logging per dropped event would
   * flood stderr at tool-call volume.
   */
  private routeEvent(event: NrEventData): void {
    const stamped: NrEventData = {
      ...redactAttributes(event),
      ...INSTRUMENTATION_ATTRIBUTES,
    };
    const rawEventType = event.eventType;
    const eventType = typeof rawEventType === 'string' ? rawEventType : '';
    for (const tierName of this.router.resolveEventType(eventType)) {
      const scheduler = this.schedulers.get(tierName);
      if (scheduler !== undefined) {
        scheduler.addEvent(stamped);
        continue;
      }
      this.localWriters.get(tierName)?.addEvent(stamped);
    }
  }

  ingestProxyRequest(record: ProxyRequestRecord): void {
    const event = proxyRequestToNrEvent(record, {
      developer: this.developer,
      appName: this.appName,
      teamId: this.teamId,
      projectId: this.projectId,
      orgId: this.orgId,
      repoUrl: this.repoUrl,
    });
    this.routeEvent(event);

    const server = record.serverName;
    this.recordMetric('ai.mcp.proxy_request_count', 1, {
      server,
      method: record.method,
    });
    if (record.durationMs != null) {
      this.recordMetric('ai.mcp.proxy_request_duration_ms', record.durationMs, {
        server,
      });
    }

    // Aggregate into proxy metrics tracker
    this.proxyMetrics.recordProxyRequest(record);
  }

  get isRunning(): boolean {
    return this.running;
  }

  /**
   * Sends an audit record as an AiAuditEvent and an NR Logs API entry. The log
   * entry goes to the primary tier only, and not at all when that tier sets `logs: false`.
   */
  ingestAuditRecord(record: AuditRecord): void {
    // The audit trail drops synthetic ids (pending-, local-, proxy-), so the
    // fallback does too, or a placeholder id would reach New Relic.
    const fallbackSessionId = isSyntheticSessionId(this.sessionTraceId)
      ? null
      : (this.sessionTraceId ?? null);
    const attributed =
      record.sessionId == null ? { ...record, sessionId: fallbackSessionId } : record;
    this.routeEvent(
      auditRecordToNrEvent(attributed, {
        teamId: this.teamId,
        projectId: this.projectId,
        orgId: this.orgId,
        repoUrl: this.repoUrl,
      }),
    );
    if (this.primaryAuditLogs) this.logIngest.addAuditRecord(attributed);
  }

  ingestToolCall(record: ToolCallRecord, auditRecord?: AuditRecord): void {
    // Buffer event for NR Events API. Prefer the record's own sessionId over
    // this process's sessionTraceId: a scoped engine's own records always
    // carry a sessionId matching its sessionTraceId anyway, but a record
    // drained on behalf of an unowned session (e.g. --local's unscoped
    // drainAllSessions, or a proxy client's own connection) carries its
    // true, more specific sessionId — without this, every such record was
    // silently re-attributed to this process's own session_id, making the
    // real session's activity unqueryable under its own id.
    const event = toolCallToNrEvent(record, {
      developer: this.developer,
      appName: this.appName,
      sessionTraceId: record.sessionId ?? this.sessionTraceId,
      teamId: this.teamId,
      projectId: this.projectId,
      orgId: this.orgId,
      repoUrl: this.repoUrl,
    });

    // Cost attribution is available via the nr_observe_get_cost_per_tool MCP tool only.
    // Enriching NR events here would always produce null because the token event
    // (which finalizes turn cost) arrives asynchronously after ingestToolCall is called.

    this.routeEvent(event);

    // Record per-call metrics for NR Metric API. Prefer the record's own
    // sessionId (see the comment on the AiToolCall event above) — this also
    // covers proxy calls' own per-connection sessionId (see
    // ProxyManager.resolveSessionId), so metrics from concurrent proxy
    // clients don't all collapse onto one fake session.
    const tool = record.toolName;
    const sessionId = record.sessionId ?? this.sessionTraceId;
    const teamDims: Record<string, string> = {};
    if (this.teamId) teamDims.team_id = this.teamId;
    if (this.projectId) teamDims.project_id = this.projectId;
    if (this.orgId) teamDims.org_id = this.orgId;
    if (this.repoUrl) teamDims.repo_url = this.repoUrl;

    this.recordMetric(
      'ai.tool.call_count',
      1,
      sessionId != null ? { tool, session_id: sessionId, ...teamDims } : { tool, ...teamDims },
    );
    if (record.durationMs != null) {
      this.recordMetric(
        'ai.tool.duration_ms',
        record.durationMs,
        sessionId != null ? { tool, session_id: sessionId, ...teamDims } : { tool, ...teamDims },
      );
    }
    this.recordMetric(
      'ai.tool.success',
      record.success ? 1 : 0,
      sessionId != null ? { tool, session_id: sessionId, ...teamDims } : { tool, ...teamDims },
    );

    // If this is a proxied tool call, also emit AiMcpToolCall event and aggregate
    if (isProxyToolCall(record)) {
      const proxyEvent = proxyToolCallToNrEvent(record, {
        developer: this.developer,
        appName: this.appName,
        sessionTraceId: this.sessionTraceId,
        teamId: this.teamId,
        projectId: this.projectId,
        orgId: this.orgId,
        repoUrl: this.repoUrl,
      });
      this.routeEvent(proxyEvent);
      this.proxyMetrics.recordProxyCall(record);
    }

    // Security audit trail. The caller may pass a pre-computed auditRecord
    // (e.g. from the onRecord pipeline so audit recording works in local mode);
    // fall back to recording here for any callers that don't.
    const finalAuditRecord =
      auditRecord ??
      (isProxyToolCall(record)
        ? this.auditTrail.recordProxyCall(record)
        : this.auditTrail.recordToolCall(record));
    this.ingestAuditRecord(finalAuditRecord);
  }

  ingestCodingTask(task: AiCodingTask): void {
    const event = codingTaskToNrEvent(task, {
      developer: this.developer,
      appName: this.appName,
      sessionTraceId: this.sessionTraceId,
      teamId: this.teamId,
      projectId: this.projectId,
      orgId: this.orgId,
      repoUrl: this.repoUrl,
      companionMode: this.companionMode,
      outcomeType: this.outcomeAnalyzer.classifyOutcome(task),
      model: this.costTracker?.getMetrics().model ?? null,
    });
    this.routeEvent(event);
  }

  /**
   * Buffer a completed workflow run as a single `AiWorkflowRun` event.
   * Designed to be called from the runtime wiring (`src/index.ts`) for each
   * entry returned by `WorkflowRunTracker.drainCompleted()`. Mirrors
   * `ingestCodingTask` — single buffered event, no additional metric
   * emission for v0.
   */
  ingestWorkflowRun(metrics: WorkflowRunMetrics): void {
    const event = workflowRunToNrEvent(metrics, {
      developer: this.developer,
      appName: this.appName,
      sessionTraceId: this.sessionTraceId,
      teamId: this.teamId,
      projectId: this.projectId,
      orgId: this.orgId,
      repoUrl: this.repoUrl,
      companionMode: this.companionMode,
    });
    this.routeEvent(event);
  }

  /**
   * Buffer a script-watcher-derived workflow run (`run_source='script'`).
   * Distinct from `ingestWorkflowRun` — that path serializes the agent-tool
   * `WorkflowRunMetrics` shape; this one serializes the on-disk `wf_*.json`
   * rollup with subagent reconciliation.
   */
  ingestScriptWorkflowRun(metrics: ScriptWorkflowRunMetrics): void {
    const event = scriptWorkflowRunToNrEvent(metrics, {
      developer: this.developer,
      appName: this.appName,
      teamId: this.teamId,
      projectId: this.projectId,
      orgId: this.orgId,
      repoUrl: this.repoUrl,
      companionMode: this.companionMode,
    });
    this.routeEvent(event);
  }

  /**
   * Buffer a single subagent assistant turn (`AiSubagentTurn`).
   * Called per ToolCallRecord-equivalent by the SubagentWatcher pipeline
   * after `CostTracker.recordTokenUsage` has computed the per-turn USD.
   */
  ingestSubagentTurn(metrics: SubagentTurnMetrics): void {
    const event = subagentTurnToNrEvent(metrics, {
      developer: this.developer,
      appName: this.appName,
      teamId: this.teamId,
      projectId: this.projectId,
      orgId: this.orgId,
      repoUrl: this.repoUrl,
      companionMode: this.companionMode,
    });
    this.routeEvent(event);
  }

  /**
   * Buffer a `SubagentTokenEvent` (storage-layer record) as an `AiSubagentTurn`
   * NR event.  Distinct from `ingestSubagentTurn` which accepts the richer
   * `SubagentTurnMetrics` shape produced after USD computation.
   */
  ingestSubagentTokenEvent(event: SubagentTokenEvent): void {
    const ev = subagentTokenEventToNrEvent(event, {
      developer: this.developer,
      appName: this.appName,
      teamId: this.teamId,
      projectId: this.projectId,
      orgId: this.orgId,
      repoUrl: this.repoUrl,
      companionMode: this.companionMode,
    });
    this.routeEvent(ev);
  }

  /** Buffer an `AiObservabilityHealth` event from the watcher pipeline. */
  ingestObservabilityHealth(metrics: ObservabilityHealthMetrics): void {
    const event = observabilityHealthToNrEvent(metrics, {
      developer: this.developer,
      appName: this.appName,
      teamId: this.teamId,
      projectId: this.projectId,
      orgId: this.orgId,
      repoUrl: this.repoUrl,
    });
    this.routeEvent(event);
  }

  ingestAntiPattern(
    pattern: AntiPattern,
    context: { sessionId?: string; platform?: string; taskId: string; detectedAt?: number },
  ): void {
    const event = antiPatternToNrEvent(pattern, {
      developer: this.developer,
      appName: this.appName,
      sessionId: this.sessionTraceId,
      platform: context.platform,
      taskId: context.taskId,
      teamId: this.teamId,
      projectId: this.projectId,
      orgId: this.orgId,
      repoUrl: this.repoUrl,
      detectedAt: context.detectedAt,
    });
    this.routeEvent(event);
  }

  ingestRetryAlert(alert: ThrashingAlert, context: { platform?: string } = {}): void {
    const event = retryAlertToNrEvent(alert, {
      developer: this.developer,
      appName: this.appName,
      sessionId: this.sessionTraceId,
      platform: context.platform,
      teamId: this.teamId,
      projectId: this.projectId,
      orgId: this.orgId,
      repoUrl: this.repoUrl,
    });
    this.routeEvent(event);
  }

  ingestTurnCost(turn: ClosedTurn): void {
    const events = turnCostToNrEvents(turn, {
      developer: this.developer,
      appName: this.appName,
      sessionTraceId: this.sessionTraceId,
      teamId: this.teamId,
      projectId: this.projectId,
      orgId: this.orgId,
      companionMode: this.companionMode,
    });
    for (const event of events) {
      this.routeEvent(event);
    }
  }

  ingestSkillRun(
    stamp: SkillStamp,
    context: { timestamp: number; sessionId: string | null; platform?: string },
  ): void {
    const event = skillRunToNrEvent(stamp, {
      timestamp: context.timestamp,
      developer: this.developer,
      appName: this.appName,
      sessionId: context.sessionId ?? this.sessionTraceId,
      platform: context.platform,
      teamId: this.teamId,
      projectId: this.projectId,
      orgId: this.orgId,
    });
    this.routeEvent(event);
  }

  ingestWorkUnit(run: ClosedSkillRun): void {
    const event = workUnitToNrEvent(run, {
      developer: this.developer,
      appName: this.appName,
      sessionId: run.sessionId ?? this.sessionTraceId,
      teamId: this.teamId,
      projectId: this.projectId,
      orgId: this.orgId,
      companionMode: this.companionMode,
    });
    this.routeEvent(event);
  }

  ingestSkillRunSummary(run: ClosedSkillRun, outcome: SkillRunOutcome): void {
    const event = skillRunSummaryToNrEvent(run, outcome, {
      developer: this.developer,
      appName: this.appName,
      sessionId: run.sessionId ?? this.sessionTraceId,
      teamId: this.teamId,
      projectId: this.projectId,
      orgId: this.orgId,
    });
    this.routeEvent(event);
  }

  ingestSkillRunNote(note: { skillRunId: string; notes: string; timestamp: number }): void {
    this.routeEvent(
      skillRunNoteToNrEvent(note, {
        developer: this.developer,
        appName: this.appName,
        sessionId: this.sessionTraceId,
        teamId: this.teamId,
        projectId: this.projectId,
        orgId: this.orgId,
      }),
    );
  }

  ingestContextSnapshot(
    snapshot: ContextTurnSnapshot,
    topTools: readonly ToolContextContribution[],
    sessionId?: string,
  ): void {
    const nrEvent: NrEventData = {
      eventType: 'AiContextSnapshot',
      event_version: 1,
      timestamp: snapshot.timestamp,
      developer: this.developer,
      appName: this.appName,
      turn_number: snapshot.turnNumber,
      total_context_tokens: snapshot.inputTokens,
      output_tokens: snapshot.outputTokens,
      cache_read_tokens: snapshot.cacheReadTokens,
      cache_creation_tokens: snapshot.cacheCreationTokens,
      fill_percent: snapshot.fillPercent,
      system_tokens: snapshot.breakdown.system,
      tool_tokens: snapshot.breakdown.tools,
      user_tokens: snapshot.breakdown.user,
      assistant_tokens: snapshot.breakdown.assistant,
    };
    if (topTools.length > 0) {
      nrEvent.top_tool = topTools[0].tool;
      nrEvent.top_tool_bytes = topTools[0].totalBytes;
      nrEvent.top_tool_tokens = topTools[0].estimatedTokens;
    }
    if (this.teamId) nrEvent.team_id = this.teamId;
    if (this.projectId) nrEvent.project_id = this.projectId;
    if (this.orgId) nrEvent.org_id = this.orgId;
    if (this.repoUrl) nrEvent.repo_url = this.repoUrl;
    const snapshotSessionId = sessionId ?? this.sessionTraceId;
    if (snapshotSessionId != null) nrEvent.session_id = snapshotSessionId;
    this.routeEvent(nrEvent);
  }

  ingestBudgetWarning(event: BudgetThresholdEvent): void {
    const nrEvent: NrEventData = {
      eventType: 'AiBudgetWarning',
      event_version: 1,
      timestamp: event.timestamp,
      developer: this.developer,
      appName: this.appName,
      budget_period: event.period,
      threshold_pct: event.thresholdPct,
      spent_usd: event.spentUsd,
      budget_usd: event.budgetUsd,
      remaining_usd: Math.max(0, event.budgetUsd - event.spentUsd),
    };
    if (this.teamId) nrEvent.team_id = this.teamId;
    if (this.projectId) nrEvent.project_id = this.projectId;
    if (this.orgId) nrEvent.org_id = this.orgId;
    if (this.repoUrl) nrEvent.repo_url = this.repoUrl;
    if (this.sessionTraceId != null) nrEvent.session_id = this.sessionTraceId;
    this.routeEvent(nrEvent);
  }

  start(): void {
    if (this.running) return;
    this.running = true;
    for (const scheduler of this.schedulers.values()) scheduler.start();
    this.logIngest.start();

    // Emit session-level gauges on the metric harvest cadence
    this.sessionGaugeIntervalId = setInterval(() => {
      this.emitSessionGauges();
    }, this.metricHarvestIntervalMs);
    this.sessionGaugeIntervalId.unref();
  }

  async stop(): Promise<void> {
    if (!this.running) return;

    // Emit final session gauges before clearing interval and stopping scheduler
    this.emitSessionGauges();

    // Clear session gauge interval
    if (this.sessionGaugeIntervalId !== null) {
      clearInterval(this.sessionGaugeIntervalId);
      this.sessionGaugeIntervalId = null;
    }

    this.running = false;

    const cleanupPromises: Promise<void>[] = [
      ...[...this.schedulers.values()].map((scheduler) => scheduler.stop()),
      this.logIngest.stop(),
    ];
    if (this.otlpTransport) {
      cleanupPromises.push(this.otlpTransport.shutdown());
    }
    if (this.otlpEventBridge) {
      cleanupPromises.push(this.otlpEventBridge.shutdown());
    }
    const results = await Promise.allSettled(cleanupPromises);
    for (const r of results) {
      if (r.status === 'rejected') {
        logger.warn('Error stopping NrIngest service', { error: String(r.reason) });
      }
    }
  }

  /**
   * Records one gauge sample on every tier that carries metrics. Each
   * scheduler owns its aggregator, so a tier's retry buffer and backoff stay
   * independent of the others.
   */
  private recordMetric(
    name: string,
    value: number,
    attributes?: Record<string, string | number>,
  ): void {
    const redacted = attributes === undefined ? undefined : redactAttributes(attributes);
    for (const scheduler of this.metricSchedulers) {
      scheduler.recordMetric(name, value, redacted);
    }
  }

  private emitSessionGauges(): void {
    if (!this.running) return;
    const sessionId = this.sessionTraceId;

    const teamAttrs: Record<string, string> = {};
    if (this.teamId) teamAttrs.team_id = this.teamId;
    if (this.projectId) teamAttrs.project_id = this.projectId;
    if (this.orgId) teamAttrs.org_id = this.orgId;
    if (this.repoUrl) teamAttrs.repo_url = this.repoUrl;

    const record = (name: string, value: number, attrs: Record<string, string | number> = {}) => {
      this.recordMetric(
        name,
        value,
        sessionId != null ? { session_id: sessionId, ...attrs } : attrs,
      );
    };

    if (this.trackSessionGauges) {
      const metrics = this.sessionTracker.getMetrics();
      record('ai.session.duration_ms', metrics.sessionDurationMs, { ...teamAttrs });
      record('ai.session.unique_files_read', metrics.uniqueFilesRead, { ...teamAttrs });
      record('ai.session.unique_files_written', metrics.uniqueFilesWritten, { ...teamAttrs });
    }

    // Emit cost and efficiency metrics with developer dimension so Team View
    // FACET developer queries return per-developer breakdowns.
    if (
      this.costTracker ||
      this.efficiencyScorer ||
      this.feedbackCollector ||
      this.apiFailureTracker ||
      this.retryDetector ||
      this.gitEfficiencyTracker
    ) {
      const developer = this.developer;
      const devAggregator = new DeveloperAttributedMetricAggregator((name, value, attrs) => {
        const providerAttrs: Record<string, string> = {};
        const model = attrs.model;
        if (typeof model === 'string') {
          const provider = classifyProvider(model);
          if (provider) providerAttrs.provider = provider;
        }
        this.recordMetric(
          name,
          value,
          sessionId != null
            ? { developer, session_id: sessionId, ...teamAttrs, ...providerAttrs, ...attrs }
            : { developer, ...teamAttrs, ...providerAttrs, ...attrs },
        );
      });
      // Gauges carry no platform attribute, so suppression is the only way to
      // stop the blended-dashboard double-count against Claude Code's own
      // OTel export — cost-bearing events are tagged instead (see below).
      if (!this.companionMode) this.costTracker?.emitMetrics(devAggregator);
      this.efficiencyScorer?.emitMetrics(devAggregator);
      this.feedbackCollector?.emitMetrics(devAggregator);
      this.apiFailureTracker?.emitMetrics(devAggregator);
      this.retryDetector?.emitMetrics(devAggregator);
      this.gitEfficiencyTracker?.emitMetrics(devAggregator, sessionsReportedBy(sessionId));
    }

    // Emit aggregated proxy metrics
    const proxyMetrics = this.proxyMetrics.getMetrics();
    for (const [server, stats] of Object.entries(proxyMetrics.perServer)) {
      this.recordMetric('ai.mcp.server_call_count', stats.callCount, {
        server,
        ...teamAttrs,
      });
      if (stats.latencyMs.count > 0) {
        const avg = stats.latencyMs.sum / stats.latencyMs.count;
        this.recordMetric('ai.mcp.server_latency_ms', avg, {
          server,
          ...teamAttrs,
        });
      }
      if (stats.errorRate > 0) {
        this.recordMetric('ai.mcp.server_error_rate', stats.errorRate, {
          server,
          ...teamAttrs,
        });
      }
    }
    if (proxyMetrics.avgProxyOverheadMs > 0) {
      this.recordMetric('ai.mcp.proxy_overhead_ms', proxyMetrics.avgProxyOverheadMs, {
        ...teamAttrs,
      });
    }
    // Cap at 100 (tool, server) combinations to stay within NR Metric API cardinality limits.
    const MAX_TOOL_POPULARITY_ENTRIES = 100;
    for (const entry of proxyMetrics.toolPopularity.slice(0, MAX_TOOL_POPULARITY_ENTRIES)) {
      this.recordMetric('ai.mcp.tool_popularity', entry.count, {
        tool: entry.tool,
        server: entry.server,
        ...teamAttrs,
      });
    }
  }
}
