#!/usr/bin/env node
import 'dotenv/config';

import { Command, Option } from 'commander';
import { readFileSync, realpathSync } from 'node:fs';
import { timingSafeEqual } from 'node:crypto';
import { homedir } from 'node:os';
import { resolve } from 'node:path';
import { AlertLog } from './alerts/alert-log.js';
import { AlertSnapshotCollector } from './alerts/alert-snapshot-collector.js';
import { LocalAlertEngine } from './alerts/local-alert-engine.js';
import { parseLocalAlertRules } from './alerts/local-alert-rule.js';
import { OsNotifier } from './alerts/os-notifier.js';
import type { LoadMcpConfigOptions, McpServerConfig } from './config.js';
import {
  DEFAULT_STORAGE_PATH,
  digestWebhookUrlOverride,
  loadMcpConfig,
  parseLogLevel,
  redactSensitive,
  resolveStartupLogLevel,
} from './config.js';
import { checkBasicAuthToken } from './dashboard/basic-auth.js';
import { DashboardServer } from './dashboard/dashboard-server.js';
import { LiveEventBus } from './dashboard/index.js';
import type { ObservabilityHealthSnapshot } from './dashboard/routes/api-handler.js';
import { SubagentTimelineStore } from './dashboard/subagent-timeline-store.js';
import { WorkflowStore } from './dashboard/workflow-store.js';
import { isCopilotSdkExtensionMissing } from './hooks/copilot-sdk-extension-health.js';
import { CopilotAppUsageWatcher } from './hooks/copilot-app-usage-watcher.js';
import { CopilotSessionUsageWatcher } from './hooks/copilot-session-usage-watcher.js';
import { CopilotUsageWatcher } from './hooks/copilot-usage-watcher.js';
import { DEFAULT_MAX_PENDING, HookEventProcessor } from './hooks/index.js';
import { isNpmExecWrapper, readParentAndCommand } from './hooks/process-ancestry.js';
import { isPlatformDetectionFellBack } from './hooks/platform-detection-health.js';
import { ParentTranscriptWatcher } from './hooks/parent-transcript-watcher.js';
import { BilledTurnLedger, pruneBilledTurns } from './hooks/billed-turn-ledger.js';
import { pruneSelfReportClaims, reportKey } from './hooks/self-report.js';
import {
  isSyntheticSessionId,
  readJobState,
  readTranscriptTitle,
  resolveSessionId,
  resolveSessionName,
  sessionBreadcrumbs,
  type SessionIdSource,
  watchCwdBreadcrumbForCorrection,
  watchPpidBreadcrumb,
} from './hooks/session-resolver.js';
import { SubagentWatcher, type SubagentTokenEvent } from './hooks/subagent-watcher.js';
import { WorkflowWatcher } from './hooks/workflow-watcher.js';
import { migrateStoragePath } from './install/migrate.js';
import { createHeadlessInstaller } from './install/headless-install.js';
import { areHooksInstalledAtAnyScope } from './install/install-helper.js';
import { checkNodeVersion } from './install/node-version-check.js';
import { localDateKey } from './lib/date.js';
import { repoNameFromRemote } from './lib/git-remote.js';
import { SubagentAttributionIndex } from './metrics/subagent-attribution.js';
import { AntiPatternDetector } from './metrics/anti-patterns.js';
import { ApiFailureTracker, mapClaudeCodeErrorType } from './metrics/api-failure-tracker.js';
import { SessionResumeTracker } from './metrics/session-resume-tracker.js';
import { BudgetTracker } from './metrics/budget-tracker.js';
import { ClaudeMdTracker } from './metrics/claudemd-tracker.js';
import { CollaborationProfiler } from './metrics/collaboration-profile.js';
import { isForThisProcess, shouldApplyCostEstimate } from './metrics/cost-estimate-gate.js';
import { ContextCompositionTracker } from './metrics/context-composition-tracker.js';
import { ContextTrackerRegistry } from './metrics/context-tracker.js';
import { ContextWindowTracker } from './metrics/context-window-tracker.js';
import { initModelPricing } from './metrics/pricing-init.js';
import { buildCostForecastFromInputs } from './metrics/cost-forecast.js';
import { CostPerOutcomeAnalyzer } from './metrics/cost-per-outcome.js';
import { CostTracker } from './metrics/cost-tracker.js';
import {
  addHeldCost,
  heldOwnSessionCost,
  heldSessionCostOf,
  settledCostTrackerSeed,
} from './metrics/cost-tracker-seed.js';
import type { HeldSessionCost, UnbookedSeedCost } from './metrics/cost-tracker-seed.js';
import { DecisionTracker } from './metrics/decision-tracker.js';
import { EfficiencyScorer } from './metrics/efficiency-score.js';
import { FirstSaveBaselines, seedSavedRollups } from './metrics/first-save-baselines.js';
import type { RepoContext } from './metrics/git-efficiency-tracker.js';
import {
  GitEfficiencyTracker,
  parseDefaultBranchFromSymbolicRef,
} from './metrics/git-efficiency-tracker.js';
import { WorktreeIdentityResolver } from './metrics/git-workspace-identity.js';
import {
  GitWorkspaceReporter,
  replaySessionToActivityRecords,
} from './metrics/git-workspace-reporter.js';
import { InstructionDriftTracker } from './metrics/instruction-drift-tracker.js';
import { LatencyDecompositionTracker } from './metrics/latency-decomposition.js';
import { LatencyTracker } from './metrics/latency-tracker.js';
import { LiveSessionRegistry } from './metrics/live-session-registry.js';
import {
  collectCommitsAcrossRepos,
  LocalSessionAggregator,
  RepoNameResolver,
  resolveAuthorEmail,
  sessionByteEstimator,
} from './metrics/local-session-aggregator.js';
import { ModelUsageTracker } from './metrics/model-usage-tracker.js';
import { PersonalCoach } from './metrics/personal-coach.js';
import { PromptFeedbackEngine } from './metrics/prompt-feedback.js';
import {
  QualityProxyTracker,
  subtractQualityProxyRawCounts,
  type QualityProxyRawCounts,
} from './metrics/quality-proxy-tracker.js';
import { RecommendationEngine } from './metrics/recommendation-engine.js';
import { RetryDetector } from './metrics/retry-detector.js';
import { SessionTracker } from './metrics/session-tracker.js';
import { SkillActivationTracker } from './metrics/skill-activation-tracker.js';
import { createSkillIdentityResolver, skillIdentityBlocked } from './metrics/skill-identity.js';
import {
  createSkillRunEmitter,
  createSkillRunSummaryEmitter,
  createWorkUnitEmitter,
} from './metrics/skill-run-emitter.js';
import { SkillRunLedger } from './metrics/skill-run-ledger.js';
import { TaskCompletionTracker } from './metrics/task-completion-tracker.js';
import { TaskDetector, type AiCodingTask } from './metrics/task-detector.js';
import { HeldTaskSends } from './metrics/held-task-sends.js';
import { ToolSelectionScorer } from './metrics/tool-selection-scorer.js';
import { TranscriptMessageTracker } from './metrics/transcript-message-tracker.js';
import { TrendAnalyzer } from './metrics/trend-analyzer.js';
import { startModelRecommendationPublisher } from './metrics/model-recommendation-publisher.js';
import { recordSubagentTurnUsage, recordTokenEventUsage } from './metrics/usage-recording.js';
import { TurnCostAttributor } from './metrics/turn-cost-attributor.js';
import { TurnTracker } from './metrics/turn-tracker.js';
import { WorkflowRunTracker } from './metrics/workflow-run-tracker.js';
import { CLAUDE_CODE_PLATFORM_NAME } from './platforms/claude-code-adapter.js';
import { ClaudeCodeAdapter, createDefaultRegistry, GenericMcpAdapter } from './platforms/index.js';
import { canonicalPlatformName } from './platforms/platform-names.js';
import { sessionBreadcrumbWriters } from './platforms/types.js';
import type { ProxyRequestRecord, ProxyToolCallRecord } from './proxy/index.js';
import { ProxyManager } from './proxy/index.js';
import { AuditTrailManager } from './security/audit-trail.js';
import { createArtifactIndex } from './artifacts/artifact-index.js';
import { createServer } from './server.js';
import { createLogger } from './core/index.js';
import { LocalStore } from './storage/index.js';
import { hasLiveOwningEngine } from './storage/local-store.js';
import { computeHistoricalCosts } from './storage/historical-costs.js';
import { purgeOldSessions, purgeOldWeeklySummaries } from './storage/retention.js';
import {
  buildContribution,
  buildSessionSummary,
  hasRecordedUsage,
  type BuildSessionSummarySources,
  type FullSessionSummary,
  SessionStore,
  sessionSummaryToDriftRecord,
  deserializeFullSessionSummary,
  type SerializedFullSessionSummary,
} from './storage/session-store.js';
import { loadDriftRecords } from './storage/session-window.js';
import type { SaveResult, WriterContribution } from './storage/session-writers.js';
import { amendRecord, type ToolCallRecord } from './storage/types.js';
import { WeeklySummaryGenerator } from './storage/weekly-summary.js';
import type { ConfigSummary } from './tools/session-stats.js';
import { registerPendingTools, registerTools } from './tools/session-stats.js';
import { primaryTierName, summarizeTiers } from './transport/tier-types.js';
import { hooksDetected, type HookRecordedReportOptions } from './tools/cost-tools.js';
import { FeedbackCollector } from './tools/workflow-tools.js';
import { createSkillNotesRecorder, type SkillOutcomeReporter } from './tools/skill-outcome-tool.js';
import { initMcpTracer } from './tracing/mcp-tracer.js';
import { SessionSpan } from './tracing/session-span.js';
import { TaskSpanTracker } from './tracing/task-span-tracker.js';
import { emitToolCallSpan } from './tracing/tool-call-span.js';
import { nrIngestOptionsFromConfig, sendAuditRecord } from './transport/audit-record-sender.js';
import { NrIngestManager } from './transport/nr-ingest.js';
import {
  unforwardedSessionsHint,
  UnforwardedSessionMonitor,
  detectCloudForwardingGap,
} from './transport/unforwarded-session-monitor.js';
import type { CliOptions } from './types.js';
import { HomelabAccumulator, HomelabForwarder } from './homelab/index.js';
import { VERSION } from './version.js';
import { UsageReportsService } from './usage-reports/service.js';
import { setActiveUsageReports } from './usage-reports/active.js';
import { detectAdapterName } from './usage-reports/install-info.js';

export { loadMcpConfig, redactSensitive } from './config.js';
export type { McpServerConfig } from './config.js';
export {
  AmazonQAdapter,
  ClaudeCodeAdapter,
  ContinueAdapter,
  CopilotAdapter,
  createDefaultRegistry,
  CursorAdapter,
  GenericMcpAdapter,
  parseCopilotUsageResponse,
  PlatformRegistry,
  REPORT_SESSION_END_TOOL,
  REPORT_SESSION_START_TOOL,
  REPORT_TOOL_CALL_TOOL,
  validateReportToolCallInput,
  DevinAdapter,
  QwenCodeAdapter,
  ZedAdapter,
} from './platforms/index.js';
export type {
  NormalizedToolCall,
  PlatformAdapter,
  PlatformConfig,
  PlatformSessionMetadata,
  ReportSessionEndInput,
  ReportSessionStartInput,
  ReportToolCallInput,
} from './platforms/index.js';
export { UNATTRIBUTED_BREADCRUMB_WRITER } from './platforms/types.js';
export { ProxyManager } from './proxy/index.js';
export type { ProxyRequestRecord, ProxyToolCallRecord, UpstreamConfig } from './proxy/index.js';
export { createServer, NrMcpServer } from './server.js';
export { LocalStore } from './storage/index.js';
export type { AuditEntry, HookEvent, SessionSummary } from './storage/index.js';
export type { CliOptions, ServerOptions } from './types.js';
export { VERSION };

const logger = createLogger('mcp-cli');

// Show first-4 and last-4 chars of a credential. Guards against short values
// (e.g. test stubs) that would otherwise expose the full secret.
export function maskCredential(key: string): string {
  if (key.length <= 8) return '***';
  return key.slice(0, 4) + '...' + key.slice(-4);
}

/**
 * Wraps loadMcpConfig to append a diagnostic pointer on error.
 * Helps users troubleshoot configuration issues without requiring
 * manual diagnosis steps.
 */
function loadConfigOrDie(
  options: Partial<CliOptions>,
  loadOptions?: LoadMcpConfigOptions,
): Readonly<McpServerConfig> {
  try {
    return loadMcpConfig(options, loadOptions);
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    throw new Error(`${msg}\n\nRun 'preflight doctor' to diagnose.`, { cause: err });
  }
}

/**
 * Structural subset of NrIngestManager consumed by the proxy-mode telemetry
 * callbacks. Declared separately (rather than importing the class type
 * directly into the callback signature) so tests can pass a plain object of
 * jest.fn()s without constructing a real NrIngestManager.
 */
type ProxyTelemetrySink = Pick<NrIngestManager, 'ingestToolCall' | 'ingestProxyRequest'>;

/**
 * Builds the ProxyManager onToolCall/onRequest callbacks for standalone proxy
 * mode. When nrIngest is undefined (proxy running with mode: 'local', i.e. no
 * cloud egress configured), the callbacks still log locally but do not
 * attempt telemetry ingestion.
 */
export function buildProxyTelemetryCallbacks(nrIngest: ProxyTelemetrySink | undefined): {
  onToolCall: (record: ProxyToolCallRecord) => void;
  onRequest: (record: ProxyRequestRecord) => void;
} {
  return {
    onToolCall: (record) => {
      logger.debug('Proxy tool call', {
        server: record.serverName,
        tool: record.toolName,
        durationMs: record.durationMs,
      });
      nrIngest?.ingestToolCall(record);
    },
    onRequest: (record) => {
      logger.debug('Proxy request', {
        server: record.serverName,
        method: record.method,
        durationMs: record.durationMs,
      });
      nrIngest?.ingestProxyRequest(record);
    },
  };
}

/**
 * Result of evaluating a dashboard-server start error.
 *
 * - kind: 'skip' — EADDRINUSE was observed; caller should drop the dashboard
 *   server reference and continue without binding. The `message` field is a
 *   human-readable INFO-level log line explaining the situation.
 * - kind: 'rethrow' — non-EADDRINUSE error (or non-error value); caller should
 *   re-throw `error` unchanged.
 */
export type DashboardStartFailure =
  { kind: 'skip'; message: string } | { kind: 'rethrow'; error: unknown };

/**
 * Decide how to handle a failure returned from `DashboardServer.start()`.
 *
 * When N concurrent `preflight --stdio` instances launch (one per
 * Claude Code session) only one can bind the dashboard port; the rest receive
 * EADDRINUSE. Rather than fataling the whole MCP server (which would render
 * the session's tools unusable in Claude Code's UI), we log an INFO line and
 * continue without the dashboard. Other errors still propagate.
 */
export function classifyDashboardStartError(
  err: unknown,
  host: string,
  port: number,
): DashboardStartFailure {
  if (
    err &&
    typeof err === 'object' &&
    'code' in err &&
    (err as { code?: string }).code === 'EADDRINUSE'
  ) {
    return {
      kind: 'skip',
      message:
        `Dashboard already owned by another preflight instance at ` +
        `http://${host}:${port}; continuing without dashboard.`,
    };
  }
  return { kind: 'rethrow', error: err };
}

/**
 * Default interval (ms) between dashboard re-bind attempts when this MCP
 * started in headless mode (EADDRINUSE skip). Overridable via
 * NR_AI_DASHBOARD_REPOLL_MS — kept simple to avoid threading a new config
 * field through the loader for what is essentially a knob for tests.
 */
export const DEFAULT_DASHBOARD_REPOLL_MS = 30_000;

export function getDashboardRepollIntervalMs(): number {
  const raw = process.env.NR_AI_DASHBOARD_REPOLL_MS;
  if (raw === undefined || raw === '') return DEFAULT_DASHBOARD_REPOLL_MS;
  const parsed = Number.parseInt(raw, 10);
  if (!Number.isFinite(parsed) || parsed <= 0) return DEFAULT_DASHBOARD_REPOLL_MS;
  return parsed;
}

/**
 * Interval (ms) between periodic session-JSON checkpoints. Overridable via
 * NR_AI_SESSION_PERSIST_INTERVAL_MS — kept simple to avoid threading a new
 * config field through the loader for what is essentially a knob for tests.
 */
export const DEFAULT_SESSION_PERSIST_INTERVAL_MS = 30_000;

export function getSessionPersistIntervalMs(): number {
  const raw = process.env.NR_AI_SESSION_PERSIST_INTERVAL_MS;
  if (raw === undefined || raw === '') return DEFAULT_SESSION_PERSIST_INTERVAL_MS;
  const parsed = Number.parseInt(raw, 10);
  if (!Number.isFinite(parsed) || parsed <= 0) return DEFAULT_SESSION_PERSIST_INTERVAL_MS;
  return parsed;
}

/**
 * Cap (ms) on how long a cwd-fallback-resolved session id is treated as
 * "pending confirmation" before periodic checkpointing resumes
 * unconditionally. Overridable via NR_AI_PENDING_CONFIRMATION_CAP_MS — kept
 * simple to avoid threading a new config field through the loader for what
 * is essentially a knob for tests.
 */
export const DEFAULT_PENDING_CONFIRMATION_CAP_MS = 120_000;

export function getPendingConfirmationCapMs(): number {
  const raw = process.env.NR_AI_PENDING_CONFIRMATION_CAP_MS;
  if (raw === undefined || raw === '') return DEFAULT_PENDING_CONFIRMATION_CAP_MS;
  const parsed = Number.parseInt(raw, 10);
  if (!Number.isFinite(parsed) || parsed <= 0) return DEFAULT_PENDING_CONFIRMATION_CAP_MS;
  return parsed;
}

const RETENTION_SWEEP_INTERVAL_MS = 6 * 60 * 60 * 1000;
// Matches the per-session record cap of the rollups the held calls also sit in.
const MAX_HELD_STEPS_PER_SESSION = 10_000;

export interface RetentionSweepDeps {
  readonly storagePath: string;
  readonly retainSessionsDays: number | null;
}

/** Purge old session and weekly-summary files. No-op when retention is disabled. */
export function runRetentionSweep(deps: RetentionSweepDeps): void {
  if (deps.retainSessionsDays === null || deps.retainSessionsDays <= 0) return;
  const deletedSessionFiles = purgeOldSessions(deps.storagePath, deps.retainSessionsDays);
  const deletedWeeklySummaryFiles = purgeOldWeeklySummaries(
    deps.storagePath,
    deps.retainSessionsDays,
  );
  const deletedBilledTurnDays = pruneBilledTurns(
    deps.storagePath,
    deps.retainSessionsDays,
    Date.now(),
  );
  const deletedSelfReportClaims = pruneSelfReportClaims(deps.storagePath, Date.now());
  if (
    deletedSessionFiles > 0 ||
    deletedWeeklySummaryFiles > 0 ||
    deletedBilledTurnDays > 0 ||
    deletedSelfReportClaims > 0
  ) {
    logger.info('Retention purge complete', {
      deletedSessionFiles,
      deletedWeeklySummaryFiles,
      deletedBilledTurnDays,
      deletedSelfReportClaims,
    });
  }
}

/**
 * Run the retention sweep once immediately, then every 6 hours. Runs in
 * every mode (cloud/local/both) — retention isn't gated on the dashboard
 * binding a port. Returns null (and schedules nothing) when
 * `retainSessionsDays` is disabled.
 */
export function startRetentionSweep(deps: RetentionSweepDeps): NodeJS.Timeout | null {
  if (deps.retainSessionsDays === null || deps.retainSessionsDays <= 0) return null;
  runRetentionSweep(deps);
  const interval = setInterval(() => runRetentionSweep(deps), RETENTION_SWEEP_INTERVAL_MS);
  interval.unref?.();
  return interval;
}

export interface MaintenanceGcDeps {
  readonly localStore: LocalStore;
  readonly liveSessionRegistry: LiveSessionRegistry | undefined;
}

/** Default cold-scan window for SubagentWatcher/WorkflowWatcher — mirrors DEFAULT_DISCOVERY_HOURS in subagent-watcher.ts. */
const WATCHER_DISCOVERY_HOURS_DEFAULT = 24;

/**
 * One orphan-buffer/breadcrumb/dead-instance/cursor-file GC pass.
 * `gcOrphanBuffers()` is rename-based, so concurrent processes each running
 * this independently just means an occasional benign "already moved"
 * warning — no leader election needed to call this from every process.
 */
export function runMaintenanceGcPass(deps: MaintenanceGcDeps): void {
  const log = createLogger('mcp-cli');
  const { localStore, liveSessionRegistry } = deps;
  try {
    localStore.gcStaleBreadcrumbs();
    localStore.gcDeadLocalInstances();
    localStore.gcCountedToolUseIds();
    const live = localStore.getActiveSessionIdsFromHeartbeats();
    if (liveSessionRegistry) {
      for (const id of liveSessionRegistry.getLiveSessions({ includeSynthetic: true })) {
        live.add(id);
      }
      // Also protect sessions seen at any point today but no longer within the
      // 3-minute live window (e.g. an open Claude Code window idle between
      // prompts) — without this, gcOrphanBuffers/gcWatcherCursors would treat
      // an idle-but-still-open session as orphaned and delete its buffer file
      // before it's ever persisted.
      for (const id of liveSessionRegistry.getTodaySessionIds({ includeSynthetic: true })) {
        live.add(id);
      }
    }
    localStore.gcOrphanBuffers(live);
    const envHours = parseInt(process.env.NR_AI_WATCHER_DISCOVERY_HOURS ?? '', 10);
    const discoveryHours =
      Number.isFinite(envHours) && envHours > 0 ? envHours : WATCHER_DISCOVERY_HOURS_DEFAULT;
    localStore.gcWatcherCursors(live, discoveryHours);
  } catch (err) {
    log.warn('GC pass failed', { error: String(err) });
  }
}

/**
 * Run the maintenance GC pass immediately, then every 5 minutes. Called
 * unconditionally in every mode (cloud/local/both) — decoupled from whether
 * the `--local` dashboard wins its port bind.
 */
export function startMaintenanceGc(deps: MaintenanceGcDeps): NodeJS.Timeout {
  runMaintenanceGcPass(deps);
  const interval = setInterval(() => runMaintenanceGcPass(deps), 5 * 60 * 1000);
  interval.unref?.();
  return interval;
}

/**
 * Side-effects wired up once the dashboard HTTP server has bound the port.
 * Runs on the initial-bind success path and on the re-poll takeover path so
 * a headless MCP that later seizes the dashboard performs the same setup
 * (orphan GC, openOnStart warning) as one that bound on first try.
 *
 * Maintenance GC now runs independently of dashboard-bind status (see
 * `startMaintenanceGc()`), so this only handles the PID file and the
 * openOnStart warning.
 */
export interface DashboardPostBindDeps {
  readonly localStore: LocalStore;
  readonly openOnStart: boolean;
  /** True for `--local` mode — writes the local-dashboard PID file so `preflight update` can find and restart this process. Never true for `--stdio`. */
  readonly isLocalMode: boolean;
}

export function setupDashboardPostBind(
  addr: { address: string; port: number },
  deps: DashboardPostBindDeps,
): void {
  const log = createLogger('mcp-cli');
  log.info(`Dashboard ready at http://${addr.address}:${addr.port}`);

  if (deps.isLocalMode) {
    deps.localStore.writeLocalDashboardPid(process.argv.slice(1), process.cwd());
  }

  // openOnStart is declared in config but auto-open isn't implemented
  // in v1 — log a warning so a user who set it doesn't assume the feature
  // works silently.
  if (deps.openOnStart) {
    log.warn(
      'dashboard.openOnStart is not implemented in v1; the dashboard URL is logged above. ' +
        'Open it manually in your browser.',
    );
  }
}

/**
 * Schedule periodic re-bind attempts after a headless start (EADDRINUSE skip).
 *
 * The first MCP to launch wins port 7777 and serves the dashboard; the rest
 * run headless. If the owner exits while the headless MCPs are still alive,
 * the port is freed and nobody picks it up — the dashboard goes dead. This
 * re-poll closes that gap: every
 * `intervalMs` (default 30s) the headless MCP retries `start()`, and the
 * first one to succeed promotes itself to dashboard owner and runs the
 * post-bind setup (GC interval, etc.).
 *
 * The interval is unref'd so a process whose only remaining handle is this
 * timer can still exit cleanly when stdin closes (matters for stdio mode).
 */
export interface DashboardRepollOptions {
  readonly dashboardServer: DashboardServer;
  readonly host: string;
  readonly port: number;
  readonly intervalMs?: number;
  readonly postBind: (addr: { address: string; port: number }) => void;
  readonly logger?: {
    info: (msg: string, meta?: Record<string, unknown>) => void;
    warn: (msg: string, meta?: Record<string, unknown>) => void;
  };
}

export function startDashboardRepoll(opts: DashboardRepollOptions): NodeJS.Timeout {
  const ms = opts.intervalMs ?? getDashboardRepollIntervalMs();
  const log = opts.logger ?? createLogger('mcp-cli');
  let inFlight = false;
  const interval = setInterval(() => {
    if (inFlight) return;
    inFlight = true;
    void (async () => {
      try {
        const addr = await opts.dashboardServer.start();
        clearInterval(interval);
        log.info(
          `Dashboard ownership taken over at http://${addr.address}:${addr.port}; previous owner exited.`,
        );
        opts.postBind({ address: addr.address, port: addr.port });
      } catch (err) {
        const decision = classifyDashboardStartError(err, opts.host, opts.port);
        if (decision.kind === 'rethrow') {
          // Non-EADDRINUSE failure (e.g. permissions) — stop polling. We
          // can't recover by retrying and we don't want to spam the log.
          clearInterval(interval);
          log.warn('Dashboard re-poll stopped after unexpected error', {
            error: String(decision.error),
          });
        }
        // EADDRINUSE: port still owned — keep polling silently.
      } finally {
        inFlight = false;
      }
    })();
  }, ms);
  interval.unref?.();
  return interval;
}

/**
 * Subcommand names handled by `dispatchSubcommand` below. When `argv[2]` is one
 * of these, we route to a dedicated handler and bypass the flag-driven main()
 * path entirely. This lets users who installed via `npm install -g` invoke
 * `preflight deploy-dashboards [...]` and similar without cloning the
 * repo to run a `scripts/*.ts` file.
 */
const SUBCOMMAND_NAMES = [
  'deploy-dashboards',
  'deploy-alerts',
  'server',
  'install',
  'uninstall',
  'setup',
  'validate',
  'update',
  'schedule',
  'doctor',
  'local',
  'usage-reports',
  'cost-audit',
] as const;
type SubcommandName = (typeof SUBCOMMAND_NAMES)[number];

// Install-CLI subcommands — a subset of SUBCOMMAND_NAMES routed to runInstallCli.
// Derived from SUBCOMMAND_NAMES to ensure a single source of truth: deploy-*
// and server commands are excluded and handled by the commander path in dispatchSubcommand.
const INSTALL_CLI_SUBCOMMANDS = SUBCOMMAND_NAMES.filter(
  (s) =>
    s !== 'deploy-dashboards' &&
    s !== 'deploy-alerts' &&
    s !== 'server' &&
    s !== 'usage-reports' &&
    s !== 'cost-audit',
) as readonly string[];

function isSubcommand(value: string | undefined): value is SubcommandName {
  return typeof value === 'string' && (SUBCOMMAND_NAMES as readonly string[]).includes(value);
}

/**
 * If argv[2] is a known subcommand, run it and return its exit code.
 * Otherwise return null so main() can continue with its flag-based dispatch.
 */
export async function dispatchSubcommand(argv: string[]): Promise<number | null> {
  const sub = argv[2];
  if (!isSubcommand(sub)) return null;

  if (sub === 'usage-reports') {
    const { runUsageReportsCli } = await import('./usage-reports/cli.js');
    return runUsageReportsCli(argv.slice(3));
  }

  if (sub === 'cost-audit') {
    const { runCostAuditCli } = await import('./metrics/cost-audit-cli.js');
    return runCostAuditCli(argv.slice(3));
  }

  // CLI subcommands (install/setup/etc.) delegate entirely to the install CLI.
  if (INSTALL_CLI_SUBCOMMANDS.includes(sub)) {
    const { runInstallCli } = await import('./install/cli.js');
    try {
      await runInstallCli(argv.slice(2));
    } catch {
      // Error message already printed by the action handler before throwing.
      return 1;
    }
    return typeof process.exitCode === 'number' ? process.exitCode : 0;
  }

  const program = new Command();
  program.name('preflight').version(VERSION);

  const subargs = ['node', 'preflight', ...argv.slice(2)];

  if (sub === 'deploy-dashboards') {
    program
      .command('deploy-dashboards')
      .description('Deploy AI Coding Assistant dashboards to a New Relic account')
      .option('--all', 'deploy all dashboard JSON files')
      .option('--update', 'update existing dashboards in-place (matched by name)')
      .option('--teardown', 'delete deployed dashboards (matched by name)')
      .option('--print', 'print dashboard JSON with accountIds filled in (no API key required)')
      .addOption(new Option('--staging', 'target the New Relic staging API').hideHelp())
      .option('--eu', 'target the New Relic EU API')
      .option('--jp', 'target the New Relic Japan API')
      .option(
        '--developer <name>',
        'inject developer name into the dashboard "developer" variable default',
      )
      .argument(
        '[file]',
        'specific dashboard JSON file (defaults to ai-coding-assistant-overview.json)',
      )
      .action(async (file: string | undefined, opts: Record<string, unknown>) => {
        const { runDeployDashboards } = await import('./deploy/deploy-dashboards.js');
        const code = await runDeployDashboards({
          all: opts.all === true,
          update: opts.update === true,
          teardown: opts.teardown === true,
          print: opts.print === true,
          staging: opts.staging === true,
          eu: opts.eu === true,
          jp: opts.jp === true,
          developer: typeof opts.developer === 'string' ? opts.developer : null,
          file: file ?? null,
        });
        process.exitCode = code;
      });
  } else if (sub === 'server') {
    program
      .command('server')
      .description(
        'Start Preflight in homelab server mode — receives events forwarded from remote clients, accumulates them to disk, and serves a Basic-Auth-protected dashboard (see docs/homelab.md)',
      )
      .option(
        '--port <port>',
        'Port to bind to (default: 7777 or NEW_RELIC_AI_HOMELAB_SERVER_PORT)',
      )
      .option(
        '--token <token>',
        'Bearer token for /ingest auth (default: NEW_RELIC_AI_HOMELAB_TOKEN)',
      )
      .option(
        '--bind <address>',
        'Bind address (default: 0.0.0.0 or NEW_RELIC_AI_HOMELAB_BIND_ADDRESS)',
      )
      .option('--config <path>', 'Path to config file')
      .action(async (opts: { port?: string; token?: string; bind?: string; config?: string }) => {
        if (opts.port) process.env.NEW_RELIC_AI_HOMELAB_SERVER_PORT = opts.port;
        if (opts.token) process.env.NEW_RELIC_AI_HOMELAB_TOKEN = opts.token;
        if (opts.bind) process.env.NEW_RELIC_AI_HOMELAB_BIND_ADDRESS = opts.bind;
        // server mode never needs cloud credentials — force local so loadMcpConfig
        // doesn't require licenseKey/accountId.
        process.env.NR_AI_MODE = 'local';

        const config = loadConfigOrDie({ config: opts.config });

        const token = config.homelabToken;
        if (!token) {
          process.stderr.write(
            '[preflight] error: homelab server requires a token. Set --token or NEW_RELIC_AI_HOMELAB_TOKEN.\n',
          );
          process.exit(1);
        }

        const accumulator = new HomelabAccumulator({ storagePath: config.storagePath });
        accumulator.start();

        // Resolve symlinks (e.g. npm link) before dirname so staticDir points
        // to the actual dist/ directory, not the symlink's parent — same
        // resolution local mode uses below for its own DashboardServer.
        const { dirname, resolve: resolvePath } = await import('node:path');
        const entryScript = realpathSync(process.argv[1] ?? process.cwd());
        const staticDir = resolvePath(dirname(entryScript), 'web');
        const sessionStore = new SessionStore({ storagePath: config.storagePath });

        const bus = new LiveEventBus();
        const dashboardServer = new DashboardServer({
          port: config.homelabServer.port,
          host: config.homelabServer.bindAddress,
          bus,
          serverMode: true,
          staticDir,
          api: { sessionStore },
          // Browser-facing routes (dashboard HTML, /api/*, /sse) authenticate
          // with the same shared token via HTTP Basic Auth, so the browser's
          // native login prompt sends it automatically on every request,
          // including static assets and SSE which can't carry custom headers.
          // /api/health and /ingest are exempt (see DashboardServer docs) —
          // /ingest keeps its own independent Bearer check below.
          isAuthorized: (authHeader) => checkBasicAuthToken(authHeader, token),
          ingestHandler: (authHeader, body) => {
            const expected = `Bearer ${token}`;
            const isAuthed =
              authHeader !== undefined &&
              authHeader.length === expected.length &&
              timingSafeEqual(Buffer.from(authHeader), Buffer.from(expected));
            if (!isAuthed) return 401;
            const result = accumulator.handleIngest(body);
            return result === 'ok' ? 204 : 400;
          },
        });

        await dashboardServer.start();
        logger.info('Homelab server ready', {
          port: config.homelabServer.port,
          bind: config.homelabServer.bindAddress,
        });

        // Keep the action (and therefore program.parseAsync) alive until a
        // signal fires — without this, the action returns immediately and
        // dispatchSubcommand exits the process.
        await new Promise<void>((resolve) => {
          let shutting = false;
          const shutdown = async (): Promise<void> => {
            if (shutting) return;
            shutting = true;
            accumulator.stop();
            await dashboardServer.stop();
            resolve();
          };
          process.on('SIGTERM', () => {
            void shutdown();
          });
          process.on('SIGINT', () => {
            void shutdown();
          });
        });
      });
  } else {
    program
      .command('deploy-alerts')
      .description('Deploy AI Coding Assistant alert conditions to a New Relic account')
      .option('--dry-run', 'print the policy + conditions that would be created and exit')
      .option('--teardown', 'delete the alert policy and all its conditions')
      .option('--update', 'sync conditions on an existing policy in place (matched by name)')
      .addOption(new Option('--staging', 'target the New Relic staging API').hideHelp())
      .option('--eu', 'target the New Relic EU API')
      .option('--jp', 'target the New Relic Japan API')
      .option('--developer <name>', 'deploy a personal alert policy scoped to <name>')
      .action(async (opts: Record<string, unknown>) => {
        const { runDeployAlerts } = await import('./deploy/deploy-alerts.js');
        const code = await runDeployAlerts({
          dryRun: opts.dryRun === true,
          teardown: opts.teardown === true,
          update: opts.update === true,
          staging: opts.staging === true,
          eu: opts.eu === true,
          jp: opts.jp === true,
          developer: typeof opts.developer === 'string' ? opts.developer : null,
        });
        process.exitCode = code;
      });
  }

  await program.parseAsync(subargs);
  const code = process.exitCode;
  return typeof code === 'number' ? code : 0;
}

export function parseArgs(argv: string[]): CliOptions {
  const program = new Command();
  program
    .name('preflight')
    .description('New Relic MCP server for observing AI coding assistants')
    .version(VERSION)
    .option('-p, --port <number>', 'HTTP port for proxy mode', '9847')
    .option('-c, --config <path>', 'path to config file')
    .option('-l, --log-level <level>', 'log level (debug|info|warn|error, default: info)')
    .option('--stdio', 'use stdio transport (for Claude Code MCP connection)')
    .option('--local', 'start dashboard and event processor without MCP stdio transport')
    .option(
      '--validate',
      'validate config file and exit (combine with --config to check a specific file)',
    );

  program.parse(argv);
  const opts = program.opts();

  const parsed = parseInt(opts.port, 10);
  if (!Number.isFinite(parsed) || parsed <= 0 || parsed > 65535) {
    throw new Error(
      `Invalid port "${opts.port as string}": must be an integer between 1 and 65535`,
    );
  }

  const stdio = opts.stdio ?? false;
  const local = opts.local ?? false;
  const validate = opts.validate ?? false;
  if (stdio && local) {
    throw new Error('--stdio and --local are mutually exclusive. Use one or the other.');
  }
  if (validate && (stdio || local)) {
    throw new Error('--validate is mutually exclusive with --stdio and --local.');
  }

  return {
    port: parsed,
    config: opts.config ?? null,
    logLevel: parseLogLevel(opts.logLevel),
    stdio,
    local,
    validate,
  };
}

function hookRecordedReports(): HookRecordedReportOptions | undefined {
  const adapter = createDefaultRegistry().getActive();
  const hook = adapter.capabilities.tokenReportHook;
  if (!hook) return undefined;
  const options = { hook, homeDir: homedir(), projectDir: process.cwd() };
  // Ambient detection alone also matches hosts launched from Cursor's terminal, which inherit CURSOR_TRACE_ID.
  const explicit = canonicalPlatformName(
    process.env.MCP_CLIENT ?? process.env.NEW_RELIC_AI_PLATFORM,
  );
  return explicit === adapter.platformName || hooksDetected(options) ? options : undefined;
}

async function main(): Promise<void> {
  const nodeVersionError = checkNodeVersion();
  if (nodeVersionError) {
    process.stderr.write(`${nodeVersionError}\n`);
    process.exit(1);
  }

  // Subcommand dispatch (e.g. `preflight deploy-dashboards --all`)
  // happens before flag parsing — they don't share the option schema with the
  // server modes (--stdio / --local / --validate / proxy), and they exit
  // independently rather than booting the full pipeline.
  const subcommandExit = await dispatchSubcommand(process.argv);
  if (subcommandExit !== null) {
    process.exit(subcommandExit);
  }

  migrateStoragePath();

  const options = parseArgs(process.argv);

  // The shared logger reads NEW_RELIC_AI_LOG_LEVEL on its first emit, so point it at the resolved
  // level before anything logs. Child processes inherit the variable, so they see the same level.
  const logLevel = resolveStartupLogLevel(options.logLevel, options.config);
  process.env.NEW_RELIC_AI_LOG_LEVEL = logLevel;

  logger.info('Starting preflight', {
    version: VERSION,
    stdio: options.stdio,
    port: options.port,
    logLevel,
  });

  if (options.validate) {
    const configPath = options.config ?? resolve(DEFAULT_STORAGE_PATH, 'config.json');
    process.stdout.write(`Validating config: ${configPath}\n\n`);
    try {
      const cfg = loadMcpConfig(options);
      process.stdout.write(`  mode:       ${cfg.mode}\n`);
      process.stdout.write(`  developer:  ${cfg.developer}\n`);
      if (cfg.accountId) process.stdout.write(`  accountId:  ${cfg.accountId}\n`);
      if (cfg.licenseKey) process.stdout.write(`  licenseKey: ${maskCredential(cfg.licenseKey)}\n`);
      if (cfg.nrApiKey) process.stdout.write(`  nrApiKey:   ${maskCredential(cfg.nrApiKey)}\n`);
      process.stdout.write(`  region:     ${cfg.collectorHost ?? 'us'}\n`);
      for (const tier of summarizeTiers(cfg.tiers, cfg.collectorHost)) {
        if (tier.region !== undefined) {
          process.stdout.write(`  tier ${tier.name}: region ${tier.region}\n`);
        }
      }
      process.stdout.write(`  storage:    ${cfg.storagePath}\n`);
      process.stdout.write(`  dashboard:  http://${cfg.dashboard.host}:${cfg.dashboard.port}\n`);
      process.stdout.write(`\nConfig is valid.\n`);
      process.exit(0);
    } catch (err) {
      process.stdout.write(`  error: ${err instanceof Error ? err.message : String(err)}\n`);
      process.stdout.write(`\nConfig validation failed.\n`);
      process.exit(1);
    }
  }

  // Declare resource holders before any async work so the shutdown handler
  // safely cleans up whatever was initialized before a signal arrives.
  let mcpServer: import('./server.js').NrMcpServer | undefined;
  let eventProcessor: HookEventProcessor | undefined;
  let nrIngest: NrIngestManager | undefined;
  let proxyManager: ProxyManager | undefined;
  let sessionStore: SessionStore | undefined;
  let weeklySummaryGenerator: WeeklySummaryGenerator | undefined;
  let persistSession: ((opts?: { periodic?: boolean }) => void) | undefined;
  let flushSkillRuns: (() => void) | undefined;
  let config: import('./config.js').McpServerConfig | undefined;
  let sessionTracker: SessionTracker | undefined;
  let taskDetector: TaskDetector | undefined;
  let emitCompletedTasks: (() => void) | undefined;
  let sessionSpan: SessionSpan | undefined;
  let taskSpanTracker: TaskSpanTracker | undefined;
  let dashboardServer: DashboardServer | undefined;
  let liveSessionRegistry: LiveSessionRegistry | undefined;
  let alertEvaluationInterval: NodeJS.Timeout | undefined;
  let alertRulesWatcher: import('node:fs').FSWatcher | undefined;
  let alertRulesWatchTimer: NodeJS.Timeout | undefined;
  let localStoreForShutdown: LocalStore | undefined;
  // Maintenance GC (orphan buffers/breadcrumbs/dead instances) and the
  // retention sweep (sessions/ + weekly_summaries/) both run in every mode,
  // independent of dashboard-bind status. Cleared in the shutdown handler.
  let maintenanceGcInterval: NodeJS.Timeout | undefined;
  let retentionInterval: NodeJS.Timeout | undefined;
  let stopModelRecommendationPublisher: (() => void) | undefined;
  // Periodic re-fetch of ahead/behind-main counts so the Git Efficiency
  // dashboard's "behind main" KPI doesn't stay frozen at its startup value
  // for the life of a long-running `--local` daemon. Cleared in the
  // shutdown handler.
  let branchDivergenceInterval: NodeJS.Timeout | undefined;
  // Periodic local session-JSON flush so a non-clean exit (crash/SIGKILL)
  // loses at most one interval of session data — persistSession otherwise runs
  // only on clean shutdown. Cleared in the shutdown handler. Synthetic /
  // provisional ids (pending-/local-/proxy-) are skipped inside persistSession.
  let sessionPersistInterval: NodeJS.Timeout | undefined;
  // When this MCP starts headless (EADDRINUSE skip), this interval retries
  // dashboardServer.start() periodically so we can take over if the current
  // owner exits. Cleared in the shutdown handler.
  let dashboardRepollInterval: NodeJS.Timeout | undefined;
  // Watcher instances are declared here so the shutdown handler can stop them
  // regardless of which mode (stdio vs. local) is active.
  let activeSubagentWatcher: SubagentWatcher | null = null;
  let activeWorkflowWatcher: WorkflowWatcher | null = null;
  let activeParentTranscriptWatcher: ParentTranscriptWatcher | null = null;
  let activeCopilotUsageWatcher: CopilotUsageWatcher | null = null;
  let activeCopilotAppUsageWatcher: CopilotAppUsageWatcher | null = null;
  let activeCopilotSessionUsageWatcher: CopilotSessionUsageWatcher | null = null;
  // Aborts the async resolveSessionId polling loop when shutdown fires so
  // the breadcrumb poll does not outlive the process.
  let sessionResolutionAbort: AbortController | undefined;
  // Aborts the background watchPpidBreadcrumb() correction watch (armed
  // only when the initial resolution came from the cwd or an ancestor's
  // breadcrumb — see startPpidCorrectionWatch) when shutdown fires.
  let ppidCorrectionAbort: AbortController | undefined;
  // That watch's listener for tool calls drained under the adopted guess, set
  // while it runs (see subscribeToStaleIdActivity in session-resolver.ts).
  let staleIdActivity: { readonly staleId: string; readonly onActivity: () => void } | null = null;

  // True whenever the live sessionTraceId came from the collision-prone cwd
  // fallback and hasn't yet been ppid-confirmed. While true, the periodic
  // session-JSON checkpoint below is suppressed so a stale identity never
  // gets written to disk as an orphaned, zero-activity session file. Cleared
  // either by a real ppid confirmation/correction or by the cap timer in
  // armPendingConfirmation below.
  let pendingConfirmation = false;
  // The id an ancestor's breadcrumb gave this engine, until its own hooks'
  // breadcrumb confirms or corrects it. That id may be another host's session,
  // so a save under it carries this engine's usage but asserts nothing about
  // the session: not its platform, name, repo or completion. The sharing
  // engine that really owns the session keeps writing those.
  let unconfirmedAncestorId: string | undefined;
  let pendingConfirmationCapTimer: NodeJS.Timeout | undefined;

  const clearPendingConfirmation = (): void => {
    pendingConfirmation = false;
    if (pendingConfirmationCapTimer) {
      clearTimeout(pendingConfirmationCapTimer);
      pendingConfirmationCapTimer = undefined;
    }
  };

  const armPendingConfirmation = (onCapElapsed: () => void): void => {
    pendingConfirmation = true;
    pendingConfirmationCapTimer = setTimeout(() => {
      logger.warn(
        'Session id confirmation cap elapsed with no PPID correction; resuming periodic checkpointing',
      );
      clearPendingConfirmation();
      onCapElapsed();
    }, getPendingConfirmationCapMs());
    pendingConfirmationCapTimer.unref?.();
  };

  let homelabForwarder: HomelabForwarder | null = null;
  let usageReports: UsageReportsService | undefined;

  let shuttingDown = false;
  const shutdown = async () => {
    if (shuttingDown) return;
    shuttingDown = true;
    // Abort any in-progress session resolution so its polling loop exits
    // cleanly rather than continuing after process.exit() is called.
    sessionResolutionAbort?.abort();
    ppidCorrectionAbort?.abort();
    logger.info('Shutting down...');
    try {
      eventProcessor?.stop();
      try {
        taskDetector?.dispose();
        emitCompletedTasks?.();
      } catch (err) {
        logger.warn('Sending the last tasks at shutdown failed', { error: String(err) });
      }
      flushSkillRuns?.();
      persistSession?.();
      usageReports?.stop();
      if (
        config?.otlp?.transport !== 'nr-events-api' &&
        sessionTracker &&
        taskDetector &&
        sessionSpan
      ) {
        taskSpanTracker?.closeAll();
        const stats = sessionTracker.getMetrics();
        const taskMetrics = taskDetector.getMetrics();
        sessionSpan.end(stats.toolCallCount, taskMetrics.totalTasksCompleted);
      }
      if (alertEvaluationInterval) clearInterval(alertEvaluationInterval);
      if (maintenanceGcInterval) clearInterval(maintenanceGcInterval);
      if (retentionInterval) clearInterval(retentionInterval);
      stopModelRecommendationPublisher?.();
      if (branchDivergenceInterval) clearInterval(branchDivergenceInterval);
      if (dashboardRepollInterval) clearInterval(dashboardRepollInterval);
      if (sessionPersistInterval) clearInterval(sessionPersistInterval);
      if (pendingConfirmationCapTimer) clearTimeout(pendingConfirmationCapTimer);
      // Remove this MCP's heartbeat so the next dashboard-owner GC pass
      // doesn't have to mtime-archive our buffer file.
      localStoreForShutdown?.removeHeartbeat();
      localStoreForShutdown?.removePendingMarker();
      // If this was a --local process that won the dashboard port, remove
      // its PID file so `preflight update` doesn't try to restart a process
      // that's already exiting cleanly. No-op for --stdio and for --local
      // instances that never won the port (removeLocalDashboardPid() itself
      // also guards on pid ownership as a second layer of safety).
      if (options.local) localStoreForShutdown?.removeLocalDashboardPid();
      if (options.local) localStoreForShutdown?.unregisterLocalInstance();
      if (alertRulesWatchTimer) clearTimeout(alertRulesWatchTimer);
      if (alertRulesWatcher) {
        try {
          alertRulesWatcher.close();
        } catch {
          // ignore close errors during shutdown
        }
        alertRulesWatcher = undefined;
      }
      activeSubagentWatcher?.stop();
      activeWorkflowWatcher?.stop();
      activeParentTranscriptWatcher?.stop();
      activeCopilotUsageWatcher?.stop();
      activeCopilotAppUsageWatcher?.stop();
      activeCopilotSessionUsageWatcher?.stop();
      // Use allSettled so a failure in one stop() doesn't prevent the others.
      const stopResults = await Promise.allSettled([
        dashboardServer ? dashboardServer.stop() : Promise.resolve(),
        nrIngest ? nrIngest.stop() : Promise.resolve(),
        mcpServer ? mcpServer.close() : Promise.resolve(),
        proxyManager ? proxyManager.stop() : Promise.resolve(),
        homelabForwarder ? homelabForwarder.stop() : Promise.resolve(),
      ]);
      for (const r of stopResults) {
        if (r.status === 'rejected') {
          logger.warn('Error stopping service during shutdown', { error: String(r.reason) });
        }
      }
    } catch (err) {
      logger.error('Error during shutdown cleanup', { error: String(err) });
    } finally {
      process.exit(0);
    }
  };

  const handleSignal = () => {
    shutdown().catch((err) => {
      process.stderr.write(`Shutdown error: ${String(err)}\n`);
      process.exit(1);
    });
  };
  process.on('SIGINT', handleSignal);
  process.on('SIGTERM', handleSignal);

  if (options.stdio || options.local) {
    let sessionTraceId: string;
    // Sends the install's audit record at install time: a pending session that
    // never resolves never builds a live ingest manager to send it later.
    const buildHeadlessInstaller = () =>
      createHeadlessInstaller({
        allowHeadlessInstall: config!.allowHeadlessInstall,
        getAuditTrail: () => mcpServer?.auditTrailManager,
        onAuditRecord: (record) => {
          sendAuditRecord(record, {
            config: config!,
            liveIngest: nrIngest,
            sessionTraceId,
          }).catch((err) => {
            logger.warn('Failed to send the hook install audit event', { error: String(err) });
          });
        },
      });
    // True when the synchronous resolution chain below succeeded ONLY via
    // the cwd fallback — the collision-prone source (shared by every
    // session that ever ran in this directory), unlike the ppid breadcrumb
    // (precise, keyed to this MCP's own parent process). Set inside the
    // `options.stdio` branch below; read much later, after the eager
    // synchronous setup completes, to decide whether to arm a background
    // correction watch (see `startPpidCorrectionWatch` below).
    let resolvedViaCwdOnly = false;
    const activePlatform = createDefaultRegistry().getActive();
    const breadcrumbWriters = sessionBreadcrumbWriters(activePlatform);
    // --local only: set when the config asked for cloud export but this
    // process fell back to local mode for want of credentials, so every
    // ownerless session it drains is kept locally and never sent to New
    // Relic. Surfaced as a per-session warning and on GET /api/health (#479).
    let unforwardedSessionMonitor: UnforwardedSessionMonitor | undefined;
    if (options.stdio) {
      // Connect stdio FIRST so the MCP handshake can complete immediately.
      // Tools are registered after initialization; tool calls before that
      // will return MethodNotFound (which the SDK handles gracefully).
      mcpServer = createServer();
      await mcpServer.connectStdio();

      // Register stdin shutdown handlers immediately after connecting so that
      // shutdown() is called even if stdin closes during the session-ID
      // resolution window (before the handlers were previously registered).
      process.stdin.once('end', () => {
        logger.info('stdin closed, shutting down');
        void shutdown();
      });
      process.stdin.on('error', (err) => {
        logger.warn('stdin error, shutting down', { error: String(err) });
        void shutdown();
      });

      config = loadConfigOrDie(options);

      if (!config.enabled) {
        logger.info('Server disabled via config — exiting');
        await mcpServer.close();
        process.exit(0);
      }

      initModelPricing(config);

      const breadcrumbs = sessionBreadcrumbs(config.storagePath, breadcrumbWriters);
      const fromJobDir = breadcrumbs.jobDir(process.env.CLAUDE_JOB_DIR ?? null);
      const fromPpid = fromJobDir ? null : breadcrumbs.ppid(process.ppid);
      const fromCwd = fromJobDir || fromPpid ? null : breadcrumbs.cwd(process.cwd());
      const synchronouslyResolved = fromJobDir ?? fromPpid ?? fromCwd;
      resolvedViaCwdOnly = !!fromCwd && !fromJobDir && !fromPpid;
      if (synchronouslyResolved) {
        sessionTraceId = synchronouslyResolved;
        logger.info('Session ID resolved synchronously', { sessionTraceId });
      } else {
        // Use a provisional ID so the shared section (including dashboard) can
        // start immediately. The real session ID is resolved asynchronously in
        // the tail section below after all shared infrastructure is ready.
        sessionTraceId = `pending-${Date.now()}`;
        logger.info(
          'Session ID not yet available; using provisional ID, dashboard will start early',
        );
      }

      // Create the span objects in Phase A so shutdown always has a valid
      // sessionSpan reference. For the provisional case (pending-{ts}), defer
      // start() to Phase B when the real session ID is known — starting here
      // would emit a ghost span with a placeholder ID to the OTLP backend.
      // SessionSpan.end() guards on started=false, so an unstarted provisional
      // span is a safe no-op on shutdown.
      if (config.otlp.transport !== 'nr-events-api') {
        initMcpTracer();
        sessionSpan = new SessionSpan(
          sessionTraceId,
          config.developer,
          activePlatform.platformName,
        );
        taskSpanTracker = new TaskSpanTracker();
        if (!sessionTraceId.startsWith('pending-')) {
          sessionSpan.start();
        }
      }
    } else {
      // --local: try normal config resolution first, so a config file that
      // already sets mode: 'cloud'/'both' with real credentials still gets
      // cloud ingest from --local — previously this branch unconditionally
      // forced mode: 'local', which silently dropped any activity --local
      // drained on behalf of an unowned session (e.g. a Copilot chat with no
      // dedicated owning --stdio engine): captured and shown in the local
      // dashboard, but never forwarded to New Relic even when the user had
      // configured real credentials. Only fall back to forcing local mode
      // when credentials are genuinely absent, preserving the original
      // intent of letting --local run without requiring cloud credentials.
      try {
        config = loadConfigOrDie(options);
      } catch (err) {
        const gap = detectCloudForwardingGap(err);
        if (!gap) throw err;
        process.env.NR_AI_MODE = 'local';
        config = loadConfigOrDie(options, { ignoreTiers: true });
        unforwardedSessionMonitor = new UnforwardedSessionMonitor({ gap });
        const problem =
          gap.reason === 'secret-helper-failed'
            ? `could not read ${gap.missingField} from its helper command`
            : `has no ${gap.missingField}`;
        logger.warn(
          `Cloud export is configured (mode='${gap.requestedMode}') but this --local process ${problem}; sessions it drains will not reach New Relic`,
          {
            reason: gap.reason,
            requestedMode: gap.requestedMode,
            hint: unforwardedSessionsHint(gap.reason),
          },
        );
      }

      if (!config.enabled) {
        logger.info('Server disabled via config — exiting');
        process.exit(0);
      }

      initModelPricing(config);

      // --local has no owning Claude Code session — derive a deterministic
      // identifier so the rest of the codebase can rely on a non-empty
      // sessionTraceId without fabricating a UUID.
      sessionTraceId = `local-${Date.now()}`;
    }

    usageReports = new UsageReportsService({
      config,
      adapterName: () => eventProcessor?.activePlatform ?? detectAdapterName(),
      hooksInstalled: () => areHooksInstalledAtAnyScope(),
    });
    setActiveUsageReports(usageReports);
    usageReports.start();
    if (mcpServer) usageReports.askWhenClientIsReady(mcpServer.server);

    // Per-session buffer scoping: in --stdio mode the LocalStore is bound to
    // this MCP's resolved session_id so drainBuffer() reads only this session's
    // buffer, plus this process's own leftover drain claims of other buffers. In --local mode (or the provisional window before session ID
    // resolution) we use an unscoped store that drains all session buffers.
    const isProvisional = options.stdio && sessionTraceId.startsWith('pending-');
    const localStore =
      options.stdio && !isProvisional
        ? new LocalStore(config.storagePath, sessionTraceId)
        : new LocalStore(config.storagePath);
    localStore.setOwnIdPending(isProvisional);
    localStore.initialize();
    if (isProvisional) localStore.writePendingMarker();

    // Register every --local process in the instance registry, regardless
    // of whether it goes on to win the dashboard port bind — this is what
    // lets `preflight local`/`preflight doctor` see processes that lose the
    // EADDRINUSE race and would otherwise run headless with no visibility.
    if (options.local) {
      localStore.registerLocalInstance(process.argv.slice(1), process.cwd());
    }

    // Every MCP writes its heartbeat once it has bound a session_id so the
    // dashboard owner's GC pass can tell which buffer files still have a live
    // owner. Removed in the shutdown handler below. Skipped during the
    // provisional window — the real heartbeat is written after resolution.
    // An unconfirmed guess (cwd or ancestor) leaves a live engine's heartbeat
    // for the guessed session in place, since a correction must not leave that
    // engine without one.
    const writeHeartbeat = (store: LocalStore, keepLiveOwner: boolean): void => {
      const sessionId = store.getSessionId();
      if (keepLiveOwner && sessionId && hasLiveOwningEngine(config!.storagePath, sessionId)) return;
      store.writeHeartbeat(process.pid, process.argv.slice(1), process.cwd(), {
        value: config!.companionMode,
        source: config!.companionModeSource,
      });
    };
    if (options.stdio && !isProvisional) writeHeartbeat(localStore, resolvedViaCwdOnly);
    localStoreForShutdown = localStore;

    // Migrate any pre-existing events from the legacy shared `buffer.jsonl` into
    // per-session files. Idempotent and a no-op on fresh installs.
    try {
      localStore.migrateLegacyBuffer();
    } catch (err) {
      logger.warn('Legacy buffer migration failed (continuing)', { error: String(err) });
    }

    retentionInterval =
      startRetentionSweep({
        storagePath: config.storagePath,
        retainSessionsDays: config.retainSessionsDays,
      }) ?? undefined;

    sessionTracker = new SessionTracker(sessionTraceId, DEFAULT_MAX_PENDING);
    // Combine the two independent correction factors here so CostTracker only
    // ever deals with one number (see its constructor doc comment) — the raw
    // config fields (costRateMultiplier, dataResidencyPremium) stay unmerged
    // in config.ts since they're set/documented independently.
    const rateMultiplier =
      (config.costRateMultiplier ?? 1) * (config.dataResidencyPremium ? 1.1 : 1);
    const costTracker = new CostTracker(sessionTracker, { rateMultiplier });
    taskDetector = new TaskDetector({ costTracker, onClose: () => emitCompletedTasks?.() });
    const antiPatternDetector = new AntiPatternDetector();
    const efficiencyScorer = new EfficiencyScorer({ costTracker });
    const feedbackCollector = new FeedbackCollector();

    const contextWindowTracker = new ContextWindowTracker();
    const latencyTracker = new LatencyTracker();
    const taskCompletionTracker = new TaskCompletionTracker();
    const modelUsageTracker = new ModelUsageTracker();
    const retryDetector = new RetryDetector();
    const contextCompositionTracker = new ContextCompositionTracker();
    const contextTracker = new ContextTrackerRegistry();
    // LatencyDecompositionTracker requires a true LLM-API-vs-tool-execution split.
    // Neither mode observes this: stdio hooks only see Claude Code's own tool
    // calls, and proxy mode's visible "upstream" latency is MCP-server latency
    // (see ApiFailureTracker's comment below), not model-API latency. There is
    // no turn-boundary hook (UserPromptSubmit/Stop) wired either, so even a
    // coarse tool-execution-vs-everything-else split isn't currently derivable.
    // Kept dormant; would need new hook wiring or an LLM-facing proxy to fix for real.
    const latencyDecompositionTracker: LatencyDecompositionTracker | undefined = undefined;
    const decisionTracker = new DecisionTracker({ recordContent: config.recordContent });
    const transcriptMessageTracker = new TranscriptMessageTracker();
    const instructionDriftTracker = new InstructionDriftTracker({
      instructionFilePaths: activePlatform.capabilities.instructionFilePaths,
    });
    const toolSelectionScorer = new ToolSelectionScorer();
    const qualityProxyTracker = new QualityProxyTracker();
    // Fed via Claude Code's StopFailure hook (see the onApiFailure callback on
    // eventProcessor below) through recordFailure(). recordRequest() still has
    // no caller — request-level latency/throughput stays unobservable — and
    // recordFailure()'s tokensInFlight/recoveryMs/retryCount/totalRequests
    // inputs stay at their "unknown" defaults for the same reason. See
    // api-failure-tracker.ts's API_FAILURE_PARTIAL_DATA_NOTE for the full story.
    const apiFailureTracker = new ApiFailureTracker();
    // Fed via Claude Code's SessionStart hook (see the onSessionStart
    // callback on eventProcessor below), only for source: 'resume'/'fork'
    // events that carry the resume-cost fields — a plain startup/clear/
    // compact SessionStart has nothing to report and never calls recordResume().
    const sessionResumeTracker = new SessionResumeTracker();
    liveSessionRegistry = new LiveSessionRegistry();
    // Unconditional in every mode — decoupled from whether the `--local`
    // dashboard wins its port bind (see startMaintenanceGc()'s doc comment).
    maintenanceGcInterval = startMaintenanceGc({ localStore, liveSessionRegistry });

    // Resolve the authoritative, human-readable session name for a real session
    // id and push it into both trackers, so their streaming cwd-basename
    // fallback only fills in when no better name exists (authoritative wins).
    // Reads Claude Code's own name sources — the background-job state file and
    // the transcript's last ai-title (see resolveSessionName's precedence).
    // Best-effort and cheap; any failure just leaves the streaming fallback in
    // place. A no-op for synthetic ids (local-/proxy-/pending-*), which own no
    // single transcript. Called both here (eager synchronous resolution) and
    // from adoptRealSessionId (pending -> real transition and PPID correction),
    // so the name is refreshed against whichever id ends up being authoritative.
    const applyAuthoritativeSessionName = (sessionId: string): void => {
      if (isSyntheticSessionId(sessionId)) return;
      try {
        const cwd = process.cwd();
        // `intent` (the first user prompt) from the job state is SENSITIVE
        // content, so readJobState only populates it when recordContent is
        // enabled (config.recordContent is already force-disabled under
        // highSecurity upstream — never bypass). resolveSessionName still uses
        // only name/nameSource, which are display labels; the intent is
        // surfaced separately as session_intent below.
        const jobState = breadcrumbWriters.includes(CLAUDE_CODE_PLATFORM_NAME)
          ? readJobState(process.env.CLAUDE_JOB_DIR ?? null, {
              recordContent: config?.recordContent ?? false,
            })
          : null;
        const transcriptTitle = readTranscriptTitle({ sessionId });
        const resolved = resolveSessionName({ jobState, transcriptTitle, cwd });
        if (!resolved) return;
        // Redact ONCE, before the name reaches either tracker, so it stays
        // redacted in in-memory tracker state and every downstream sink is
        // covered: the MCP tool responses, the persisted summaries, AND the
        // dashboard HTTP reads (which read the tracker/registry name directly
        // and do NOT redact on their own). The `ai-title` source is already
        // redacted at readTranscriptTitle; the `user`/`auto` job-state names
        // and the cwd basename are raw until here — redacting all of them
        // makes the existing tool/persist redaction idempotent and harmless.
        const safeName = redactSensitive(resolved.name);
        // Both trackers enforce the no-downgrade invariant internally
        // (shouldReplaceSessionName), so re-resolving on the persist/shutdown
        // path can only upgrade or refresh the name — never demote a better
        // one. `changed` reflects whether SessionTracker actually (re)named,
        // so the periodic re-resolve stays quiet unless something moved.
        const changed = sessionTracker?.setAuthoritativeName(safeName, resolved.source) ?? false;
        liveSessionRegistry?.setAuthoritativeName(sessionId, safeName, resolved.source);
        // Phase 3: surface the originating intent (first prompt) as
        // session_intent. jobState.intent is already null unless recordContent
        // is enabled (gated in readJobState); redact before it reaches the
        // tracker so every downstream sink (tool response, persisted summary)
        // stays redacted. When content recording is off, this is a no-op and
        // session_intent stays null everywhere.
        if (jobState?.intent) {
          sessionTracker?.setSessionIntent(redactSensitive(jobState.intent));
        }
        if (changed) {
          logger.info('Resolved authoritative session name', {
            source: resolved.source,
            name: safeName,
          });
        }
      } catch (err) {
        logger.debug('Authoritative session name resolution failed (continuing)', {
          error: String(err),
        });
      }
    };

    // Eager synchronous stdio path: when the id was resolved up front (job dir
    // / ppid / cwd breadcrumb), name it now. Provisional (pending-*) and
    // --local ids are synthetic, so this is a no-op for them — the provisional
    // window is named later via adoptRealSessionId once its real id resolves.
    if (options.stdio) applyAuthoritativeSessionName(sessionTraceId);
    const turnCostAttributor = new TurnCostAttributor({
      rateMultiplier,
      // --local saves each drained session from the attributor, which keeps only the latest few.
      ...(!options.stdio && {
        onSessionEvicted: (id, metrics) => localSessionAggregator.carryAttribution(id, metrics),
      }),
    });
    const skillRunEmitterOptions = {
      stdio: options.stdio === true,
      getOwnSessionId: () => sessionTraceId,
      getSink: () => capturedNrIngest,
    };
    const resolveSkillIdentity = createSkillIdentityResolver({
      isHighSecurity: () => skillIdentityBlocked(config),
    });
    const emitSkillRunSummary = createSkillRunSummaryEmitter(skillRunEmitterOptions);
    const skillRunLedger = new SkillRunLedger(
      createWorkUnitEmitter(skillRunEmitterOptions),
      (run, outcome) => {
        emitSkillRunSummary(run, outcome);
        // Any drained session's runs, saved with that session's own file.
        localSessionAggregator.recordSkillRun(run, outcome);
      },
    );
    flushSkillRuns = () => skillRunLedger.flush();
    const emitSkillRunOpened = createSkillRunEmitter(skillRunEmitterOptions);
    const skillActivationTracker = new SkillActivationTracker({
      onRunOpened: (stamp, ctx) => {
        emitSkillRunOpened(stamp, ctx);
        skillRunLedger.recordRunOpened(
          stamp,
          ctx,
          resolveSkillIdentity(stamp.name, ctx.cwd, ctx.platform),
        );
      },
      onRunIdleClosed: (stamp, timestamp) => skillRunLedger.recordRunClosed(stamp.runId, timestamp),
    });
    const skillOutcomeReporter: SkillOutcomeReporter = {
      openRun: () => {
        const open = skillActivationTracker.openRun(sessionTraceId);
        return open ? { runId: open.runId, skillName: open.name } : null;
      },
      record: (runId, reported) =>
        skillRunLedger.recordReportedOutcome(runId, reported, sessionTraceId),
      recordNotes: createSkillNotesRecorder(
        () => config,
        () => capturedNrIngest,
      ),
    };
    const turnTracker = new TurnTracker();
    const gitEfficiencyTracker = new GitEfficiencyTracker();
    // One identity resolver for the whole process: the live reporter, startup
    // replay below and the dashboard all look up the same repos.
    const gitWorkspaceIdentityResolver = new WorktreeIdentityResolver();
    const gitWorkspaceReporter = new GitWorkspaceReporter({
      identityResolver: gitWorkspaceIdentityResolver,
    });
    // Day-boundary reset bookkeeping for gitEfficiencyTracker: the
    // tracker has a reset() method but, unlike costTracker/modelUsageTracker/
    // contextCompositionTracker/turnCostAttributor (reset at session
    // boundaries just below), nothing ever called it for a day boundary. In
    // a --local dashboard daemon that survives one midnight, "Today's
    // activity across all sessions" would otherwise silently become an
    // unbounded all-time counter. `capturedRepoContext`/
    // `capturedBranchDivergence` are re-hydrated after each reset (see
    // onRecord below) so resetting the day's activity counters doesn't also
    // forget which repo/branch this process is watching — that identity is
    // read from disk once at startup, not part of "today's activity".
    let gitEfficiencyDayKey = localDateKey();
    let capturedRepoContext: RepoContext | null = null;
    let capturedBranchDivergence: { ahead: number; behind: number } | null = null;
    const workflowRunTracker = new WorkflowRunTracker();
    // Always constructed (cheap, stateless until a client calls one of its
    // report_* tools) so nr_observe_report_tool_call/_session_start/_session_end
    // are available on every --stdio connection, matching docs/ADAPTERS.md's
    // generic-mcp setup instructions.
    const genericMcpAdapter = new GenericMcpAdapter();

    // Read-only filesystem reader for `/api/workflows` routes.
    // Constructed eagerly (not just inside the dashboard block) so when only
    // the stdio MCP is running, the cost tracker still gets per-run lookups
    // when the watcher's reconciliation pass needs them.
    const workflowStoreInstance = new WorkflowStore({
      getCostForRun: (runId) => costTracker.getCostForWorkflowRun(runId),
      // Lets the "Workflow spend" KPI flag its total as partial (a partial
      // mitigation) instead of silently treating "this process never
      // observed the run's cost" the same as "confirmed $0".
      hasCostForRun: (runId) => costTracker.hasCostForWorkflowRun(runId),
    });

    // Per-session subagent timeline reader — backs the "agent fan-out"
    // swimlane chart (GET /api/sessions/:sessionId/subagents). On-demand,
    // bounded, and mtime-cached; reads the same subagent JSONL transcripts the
    // watcher tails, but only for the one session the dashboard asks about.
    const subagentTimelineInstance = new SubagentTimelineStore({});

    const toolCallBuffer: import('./storage/types.js').ToolCallRecord[] = [];
    const toolCallBufferAccessor = {
      getRecords: () => toolCallBuffer as readonly import('./storage/types.js').ToolCallRecord[],
    };

    sessionStore = new SessionStore({ storagePath: config.storagePath });
    const currentSessionId = sessionTracker.getMetrics().sessionId;
    let currentRepoName: string | null = null;

    // An unscoped process (--local, or a provisional --stdio window) drains
    // every unowned buffer. The tracker counts only its own session, and
    // persistSession() skips a synthetic id, so without this rollup the
    // sessions it observes are never written to disk at all. See
    // local-session-aggregator.ts for why that hits Copilot but not Claude Code.
    // It prices its estimates at the configured model: in --local the
    // tracker's model is whichever session last reported, not this one.
    const localSessionAggregator = new LocalSessionAggregator({
      instructionFilePaths: activePlatform.capabilities.instructionFilePaths,
      estimator: sessionByteEstimator(sessionStore, costTracker, config.model),
      pendingSkillRuns: (sessionId) => skillRunLedger.pendingRunsOf(sessionId),
    });
    const usageSinks = { costTracker, modelUsageTracker, localSessionAggregator };
    const markOwnTaskBoundary = (timestamp: number): void =>
      localSessionAggregator.markTaskBoundary(
        sessionTracker?.getMetrics().sessionId ?? null,
        timestamp,
      );
    const repoNameResolver = new RepoNameResolver();

    const budgetTracker = new BudgetTracker({
      sessionBudgetUsd: config.sessionBudgetUsd,
      dailyBudgetUsd: config.dailyBudgetUsd,
      weeklyBudgetUsd: config.weeklyBudgetUsd,
    });

    // Recover a resumed session's pre-restart cost/token totals — see
    // CostTracker.seedFromPersisted()'s doc comment for the bug this fixes.
    // Also seeds ModelUsageTracker and BudgetTracker, which have the identical
    // in-memory-only, resets-on-restart problem for their own metrics — without
    // this, their numbers would stay inconsistent with (short of) CostTracker's
    // now-correct session total after a restart.
    // Guarded per-id (not a single fired-once flag) because adoptRealSessionId
    // below can call this again for a *different* id after a pending->real
    // transition or a PPID correction.
    const rehydratedTrackerSessionIds = new Set<string>();
    const ownUnbookedCosts = new Map<string, UnbookedSeedCost>();
    const firstSaveBaselines = new FirstSaveBaselines();
    const savedSessionIds = new Set<string>();
    const sessionsInEngineShare = new Set<string>();
    // The rollup saved at adoption holds the tasks and quality signals the engine's trackers
    // replayed, so its share leaves them out. The fold counts each replayed call once.
    const rolledUpAtAdoption = new Map<
      string,
      { readonly qualityProxy: QualityProxyRawCounts; readonly taskCount: number }
    >();
    const rememberFirstSave = (
      sessionId: string,
      previous: FullSessionSummary | null,
      from: 'ownTrackers' | 'rollup',
    ): void => {
      savedSessionIds.add(sessionId);
      // Only a --stdio engine ever adopts a real session id and seeds it.
      if (options.stdio && !rehydratedTrackerSessionIds.has(sessionId)) {
        firstSaveBaselines.recordSave({ sessionId, previous, ownSession: from === 'ownTrackers' });
      }
    };
    const engineWriter = sessionStore.writer('engine');
    const aggregatorWriter = sessionStore.writer('aggregator');
    const saveOwnContribution = (contribution: WriterContribution): SaveResult => {
      const { sessionId } = contribution.summary;
      const firstSave = !savedSessionIds.has(sessionId);
      const previous = firstSave ? sessionStore!.loadSession(sessionId) : null;
      const result = engineWriter.save(contribution);
      if (result.kind === 'saved') {
        sessionsInEngineShare.add(sessionId);
        if (firstSave) rememberFirstSave(sessionId, previous, 'ownTrackers');
      }
      return result;
    };
    const rehydrateTrackersIfResumed = (sessionId: string): void => {
      if (isSyntheticSessionId(sessionId)) return;
      if (rehydratedTrackerSessionIds.has(sessionId)) return;
      rehydratedTrackerSessionIds.add(sessionId);
      try {
        const { cost, toolCalls } = firstSaveBaselines.take(sessionId, () =>
          sessionStore!.loadSession(sessionId),
        );
        if (cost) {
          costTracker.seedFromPersisted(cost.costTracker);
          ownUnbookedCosts.set(sessionId, cost.unbooked);
          budgetTracker.seedFiredThresholdsFromSessionTotal(cost.estimatedCostUsd ?? 0);
          modelUsageTracker.seedFromPersisted(cost.modelBreakdown);
        }
        if (toolCalls) {
          sessionTracker!.seedFromPersisted(toolCalls.sessionTracker);
          qualityProxyTracker.seedFromPersisted(toolCalls.qualityProxy);
          taskDetector!.seedFromPersisted(toolCalls.taskDetector);
          if (toolCalls.efficiency) efficiencyScorer.seedFromPersisted(toolCalls.efficiency);
        }
        if (cost || toolCalls) {
          logger.info('Rehydrated trackers from a prior checkpoint for this session', {
            sessionId,
            estimatedCostUsd: cost?.estimatedCostUsd ?? null,
          });
        }
      } catch (err) {
        logger.warn('Failed to rehydrate trackers from a prior checkpoint', {
          sessionId,
          error: String(err),
        });
      }
    };
    if (!isProvisional && !resolvedViaCwdOnly) rehydrateTrackersIfResumed(currentSessionId);

    // Each command is isolated so a slow/missing git or remote doesn't block
    // the others. Uses spawnSync (no shell) to avoid injection; stderr is
    // suppressed via stdio rather than shell redirection. Timeout 2s per call.
    const { spawnSync } = await import('node:child_process');
    const GIT_OPTS = {
      encoding: 'utf-8' as const,
      timeout: 2000,
      stdio: ['ignore', 'pipe', 'ignore'] as ['ignore', 'pipe', 'ignore'],
    };
    const BRANCH_DIVERGENCE_REFRESH_MS = 5 * 60 * 1000;

    // Repo context for the dashboard header — hydrated BEFORE the
    // today-sessions replay loop below so GitEfficiencyTracker.
    // replayTimeline() can filter each session's timeline against this
    // process's own repoContext.repoName instead of blending in another
    // repo's commits/conflicts/force-pushes.
    const remoteResult = spawnSync('git', ['remote', 'get-url', 'origin'], GIT_OPTS);
    const branchResult = spawnSync('git', ['branch', '--show-current'], GIT_OPTS);
    const remoteName = 'origin';
    let defaultBranch = 'main';
    if (remoteResult.status === 0 && branchResult.status === 0) {
      const branch = branchResult.stdout.trim();
      const repoName = repoNameFromRemote(remoteResult.stdout);
      currentRepoName = repoName;

      const symbolicRefResult = spawnSync(
        'git',
        ['symbolic-ref', '--short', `refs/remotes/${remoteName}/HEAD`],
        GIT_OPTS,
      );
      if (symbolicRefResult.status === 0) {
        defaultBranch = parseDefaultBranchFromSymbolicRef(symbolicRefResult.stdout, remoteName);
      }

      capturedRepoContext = {
        repoName,
        branch: branch || null,
        remoteName,
        defaultBranch,
      };
      gitEfficiencyTracker.hydrateRepoContext(capturedRepoContext);
    }

    // Hydrate git efficiency tracker with today's prior sessions so the
    // dashboard shows all-day git activity, not just the current session.
    // Each session's own repoName is passed through so a session
    // worked on in a different repo earlier today doesn't get counted
    // against whichever repo this process's header currently names.
    const todaySessions = sessionStore.loadSessionsOverlappingToday();
    for (const session of todaySessions) {
      if (session.sessionId === currentSessionId) continue;
      if (session.timeline && session.timeline.length > 0) {
        gitEfficiencyTracker.replayTimeline(session.timeline, session.repoName);
      }

      const replayed = replaySessionToActivityRecords(session, gitWorkspaceIdentityResolver);
      if (replayed.records.length === 0) continue;
      gitWorkspaceReporter.ingestRecords(replayed.records, replayed.identities);
    }

    // Hydrate instruction-drift tracker with the last 7 days of prior
    // sessions so cross-session prompt-variant correlation has real data
    // from the moment this session starts (mirrors computeHistoricalCosts'
    // weekAgo window below). Sessions persisted before this field existed
    // have instructionPromptHash === null and are naturally excluded.
    const weekAgoForDrift = new Date(Date.now() - 7 * 24 * 60 * 60 * 1000);
    instructionDriftTracker.loadRecords(loadDriftRecords(sessionStore, weekAgoForDrift));

    // Also hydrate from git log — commit commands often aren't captured by
    // tool hooks (Claude Code commits internally), so we read the actual
    // repo history to get an accurate commit count for today.
    // spawnSync with ENOENT doesn't throw — it returns { status: null, error: Error }.
    // The status === 0 guard handles unavailable-git without a try/catch.
    //
    // Repos are collected from an explicit NR_AI_GIT_REPOS list plus every repo
    // root seen in observed session cwds, rather than relying on this process's
    // own cwd. A dashboard started in one repo would otherwise report that
    // repo's history no matter which repos are actually being worked in — and,
    // with no --author filter, count other contributors' commits as the user's.
    const gitAuthorEmail = resolveAuthorEmail(process.cwd());
    const configuredRepoRoots = (process.env.NR_AI_GIT_REPOS ?? '')
      .split(/[,:]/)
      .map((entry) => entry.trim())
      .filter(Boolean);

    const collectRepoRoots = (): string[] => {
      const roots = new Set<string>();
      const selfRoot = repoNameResolver.root(process.cwd());
      if (selfRoot) roots.add(selfRoot);
      for (const dir of configuredRepoRoots) {
        const root = repoNameResolver.root(dir);
        if (root) roots.add(root);
      }
      for (const cwd of localSessionAggregator.cwds()) {
        const root = repoNameResolver.root(cwd);
        if (root) roots.add(root);
      }
      return [...roots];
    };

    const hydrateGitCommits = (): void => {
      // Recomputed per call so a long-lived dashboard rolls over at midnight
      // instead of reporting "today" relative to the day it was started.
      const todayStartMs = new Date().setHours(0, 0, 0, 0);
      // The Git tab's tree shows 30 days of history — the shared git-log
      // collection needs to reach that far even though the per-session
      // GitEfficiencyTracker below only ever wants today's commits.
      const hydrationSince = new Date(Date.now() - 30 * 24 * 60 * 60 * 1000)
        .toISOString()
        .slice(0, 10);
      const commits = collectCommitsAcrossRepos(collectRepoRoots(), hydrationSince, gitAuthorEmail);
      gitWorkspaceReporter.hydrateGitLog(commits);
      const todaysCommits = commits.filter((c) => c.timestamp >= todayStartMs);
      if (todaysCommits.length > 0) gitEfficiencyTracker.hydrateGitLog(todaysCommits);
    };

    hydrateGitCommits();
    const gitHydrationInterval = setInterval(hydrateGitCommits, 5 * 60_000);
    gitHydrationInterval.unref();

    // Branch divergence from the real default branch — how far ahead/behind
    // are we? The dashboard polls this every 5s, implying a live number, but
    // without this re-hydration it would otherwise be computed once here at
    // startup and then frozen for the life of the process. Re-running it on
    // an interval (rather than only at startup) keeps it reasonably current
    // in a long-running `--local` daemon.
    const remoteDefaultBranch = `${remoteName}/${defaultBranch}`;
    const refreshBranchDivergence = (): void => {
      const aheadResult = spawnSync(
        'git',
        ['rev-list', '--count', `${remoteDefaultBranch}..HEAD`],
        GIT_OPTS,
      );
      const behindResult = spawnSync(
        'git',
        ['rev-list', '--count', `HEAD..${remoteDefaultBranch}`],
        GIT_OPTS,
      );
      if (aheadResult.status === 0 && behindResult.status === 0) {
        const ahead = parseInt(aheadResult.stdout.trim(), 10);
        const behind = parseInt(behindResult.stdout.trim(), 10);
        if (!Number.isNaN(ahead) && !Number.isNaN(behind)) {
          capturedBranchDivergence = { ahead, behind };
          gitEfficiencyTracker.hydrateBranchDivergence(ahead, behind);
        }
      }
    };
    refreshBranchDivergence();
    branchDivergenceInterval = setInterval(refreshBranchDivergence, BRANCH_DIVERGENCE_REFRESH_MS);
    branchDivergenceInterval.unref?.();

    // Cached prior-cost baseline. Refreshed lazily so:
    //   - sessions persisted by other MCPs during this session land in totals
    //   - day rollover invalidates immediately (a long-running session past
    //     midnight previously kept yesterday-as-today bookkeeping forever
    //     because the baseline was computed once at startup)
    //   - cross-midnight prior sessions contribute only their today-portion
    //     (todayPortionOfSessionCost pro-rates by timeline overlap)
    //
    // Cache TTL is 30 s so the disk scan over ~/.newrelic-preflight/sessions/ runs
    // at most twice a minute even when cost-updates fire on every token event.
    const PRIOR_COST_CACHE_TTL_MS = 30_000;
    // Capture a non-null reference so the refresh closures don't have to
    // re-narrow `sessionStore: SessionStore | undefined` on every call.
    const sessionStoreForCostBaseline = sessionStore;
    const priorCostCache = {
      priorDailyCostUsd: 0,
      priorWeeklyCostUsd: 0,
      // Date key used to invalidate on day rollover even mid-TTL.
      lastDayKey: localDateKey(),
      lastRefreshMs: 0,
    };
    // The cost a --local process's CostTracker holds for each session it has
    // seen: the saved file it seeded from on first sight, plus every turn it
    // priced since. The baseline counts only what each file adds beyond this.
    const localHeldCosts = new Map<string, HeldSessionCost>();
    // Excludes the session this process owns now once its saved cost is seeded
    // into CostTracker, which for a --stdio engine happens when it adopts or
    // confirms the id, not at startup. An unconfirmed cwd guess is not seeded
    // yet, so its file stays in, as it stood before this process's own cost
    // reached it. A seeded session is held too, so the week takes off the
    // seeded cost that falls before the window.
    const refreshPriorCostBaseline = (): void => {
      const now = Date.now();
      const ownIsSeeded =
        isSyntheticSessionId(sessionTraceId) || rehydratedTrackerSessionIds.has(sessionTraceId);
      const ownFile = firstSaveBaselines.costSeedFile(sessionTraceId);
      const ownUnbooked = ownUnbookedCosts.get(sessionTraceId);
      const baseline = computeHistoricalCosts(
        sessionStoreForCostBaseline,
        ownIsSeeded ? sessionTraceId : null,
        now,
        !ownIsSeeded && ownFile !== undefined
          ? { sessionId: sessionTraceId, summary: ownFile }
          : undefined,
        ownUnbooked
          ? new Map([
              [sessionTraceId, heldOwnSessionCost(ownUnbooked, costTracker.getMetrics(), now)],
            ])
          : localHeldCosts,
      );
      priorCostCache.priorDailyCostUsd = baseline.priorDailyCostUsd;
      priorCostCache.priorWeeklyCostUsd = baseline.priorWeeklyCostUsd;
      priorCostCache.lastDayKey = localDateKey(now);
      priorCostCache.lastRefreshMs = now;
    };
    // A --local process reads only the transcript lines after its saved cursor,
    // so a session resumed from an earlier process starts at zero here without
    // its file's total. Runs once per session before its first turn is priced.
    const seedLocalTrackersFromFile = (sessionId: string | null | undefined): void => {
      if (options.stdio || !sessionId || isSyntheticSessionId(sessionId)) return;
      if (localHeldCosts.has(sessionId)) return;
      const persisted = sessionStoreForCostBaseline.loadSession(sessionId);
      if (!persisted) {
        localHeldCosts.set(sessionId, heldSessionCostOf(null, Date.now()));
        return;
      }
      const seed = settledCostTrackerSeed(persisted);
      costTracker.seedFromPersisted(seed);
      modelUsageTracker.seedFromPersisted(persisted.modelBreakdown);
      localHeldCosts.set(sessionId, heldSessionCostOf(persisted, Date.now(), seed));
      refreshPriorCostBaseline();
    };
    const holdLocalCost = (sessionId: string | null | undefined, usd: number, ms: number): void => {
      const held = sessionId ? localHeldCosts.get(sessionId) : undefined;
      if (held) addHeldCost(held, usd, ms);
    };
    const refreshPriorCostBaselineIfStale = (): void => {
      const now = Date.now();
      const dayChanged = priorCostCache.lastDayKey !== localDateKey(now);
      const expired = now - priorCostCache.lastRefreshMs > PRIOR_COST_CACHE_TTL_MS;
      if (dayChanged || expired) refreshPriorCostBaseline();
    };
    // Rereads the baseline first. A cached one still counts a session this process
    // has since seeded, counting it twice, and misses sessions other engines saved since.
    const seedBudgetPeriods = (): void => {
      refreshPriorCostBaseline();
      budgetTracker.seedPeriodSpend(
        priorCostCache.priorDailyCostUsd + costTracker.getCostForDay(localDateKey()),
        priorCostCache.priorWeeklyCostUsd + (costTracker.getMetrics().sessionTotalCostUsd ?? 0),
      );
    };
    seedBudgetPeriods();
    weeklySummaryGenerator = new WeeklySummaryGenerator({
      storagePath: config.storagePath,
      sessionStore,
      retainSessionsDays: config.retainSessionsDays,
    });

    const trendAnalyzer = new TrendAnalyzer({ sessionStore });
    stopModelRecommendationPublisher = startModelRecommendationPublisher(
      trendAnalyzer,
      config.storagePath,
    );
    const collaborationProfiler = new CollaborationProfiler({ sessionStore });
    const activeInstructionFilePaths = activePlatform.capabilities.instructionFilePaths;
    const claudeMdTracker = new ClaudeMdTracker({
      sessionStore,
      instructionFilePaths: activeInstructionFilePaths,
      costTracker,
    });
    const costPerOutcomeAnalyzer = new CostPerOutcomeAnalyzer();
    const personalCoach = new PersonalCoach(weeklySummaryGenerator, config.developer);
    const promptFeedbackEngine = new PromptFeedbackEngine({
      sessionStore,
      collaborationProfiler,
      claudeMdTracker,
    });
    const recommendationEngine = new RecommendationEngine({
      trendAnalyzer,
      collaborationProfiler,
      claudeMdTracker,
      promptFeedbackEngine,
      costPerOutcomeAnalyzer,
      taskDetector,
      modelUsageTracker,
    });

    const sessionStartMs = Date.now();

    const liveBus = new LiveEventBus();

    // Sets the budget and the live cost tile from one set of totals. Another
    // session's cost counts through its saved file, never through CostTracker,
    // so a saved report counts once. A pending --stdio engine owns no session
    // yet, so its session budget follows the conversation it just saved a
    // report for. A --local process keeps its own session total.
    const publishCost = (savedSessionId?: string): void => {
      const ownTotalUsd = costTracker.getMetrics().sessionTotalCostUsd;
      const followed =
        savedSessionId !== undefined && sessionTraceId.startsWith('pending-')
          ? sessionStoreForCostBaseline.loadSession(savedSessionId)
          : null;
      if (savedSessionId === undefined) {
        if (ownTotalUsd === null) return;
        refreshPriorCostBaselineIfStale();
      } else refreshPriorCostBaseline();
      const todayKey = localDateKey();
      const ownTodayUsd = costTracker.getCostForDay(todayKey);
      const todayTotalUsd = priorCostCache.priorDailyCostUsd + ownTodayUsd;
      const weeklyTotalUsd = priorCostCache.priorWeeklyCostUsd + (ownTotalUsd ?? 0);
      const sessionTotalUsd = followed ? (followed.estimatedCostUsd ?? 0) : (ownTotalUsd ?? 0);
      budgetTracker.updateCost(sessionTotalUsd, todayTotalUsd, weeklyTotalUsd);
      // The followed conversation is already in the prior daily total, so a
      // forecast built from it would count it twice.
      const forecastEndOfDayUsd = followed
        ? null
        : buildCostForecastFromInputs({
            sessionSpentUsd: sessionTotalUsd,
            sessionStartMs: costTracker.getSessionStartMs(sessionStartMs),
            dailySpentUsd: ownTodayUsd,
            dailyFirstActivityMs: costTracker.getFirstActivityMsForDay(todayKey),
          }).forecastEndOfDayUsd;
      liveBus.emit('cost-update', {
        sessionId: followed ? followed.sessionId : sessionTraceId,
        sessionTotalUsd,
        todayTotalUsd,
        forecastEodUsd:
          forecastEndOfDayUsd !== null
            ? priorCostCache.priorDailyCostUsd + forecastEndOfDayUsd
            : null,
      });
    };

    // Construct AuditTrailManager once and share it across NrIngestManager and the
    // DashboardServer. In local mode there is no NrIngestManager, but the dashboard
    // and McpServer still need an audit log.
    const auditTrail = new AuditTrailManager({
      developer: config.developer,
      sessionId: sessionTraceId,
      localStore,
    });

    // options.local always gets a dashboard, regardless of what config.mode
    // resolves to — the try/catch above only forces mode: 'local' when cloud
    // credentials are absent, so `--local` combined with an explicit
    // `mode: 'cloud'` config (real credentials present) would otherwise skip
    // the dashboard the user explicitly asked for by passing --local.
    const dashboardEnabled = options.local || config.mode === 'local' || config.mode === 'both';
    let alertEngine: LocalAlertEngine | undefined;
    let alertSnapshotCollector: AlertSnapshotCollector | undefined;
    let alertLog: AlertLog | undefined;
    if (dashboardEnabled) {
      const { dirname, resolve: resolvePath, join: joinPath } = await import('node:path');
      // Resolve symlinks (e.g. npm link) before dirname so staticDir points
      // to the actual dist/ directory, not the symlink's parent.
      const entryScript = realpathSync(process.argv[1] ?? process.cwd());
      const here = dirname(entryScript);
      const staticDir = resolvePath(here, 'web');

      // Local alerts: construct engine + log + snapshot collector only when
      // alerts are enabled (default true outside cloud-only mode). Rules are
      // loaded from disk (config.alerts.rulesPath); fs.watch reloads them
      // when the file changes.
      if (config.alerts.enabled) {
        const osNotifier = new OsNotifier();
        alertEngine = new LocalAlertEngine({
          osNotifier,
          osNotificationsEnabled: config.alerts.osNotifications,
        });
        alertLog = new AlertLog({
          path: joinPath(config.storagePath, 'alerts', 'log.jsonl'),
        });
        // Adapter for EfficiencyScorer: collector wants a numeric score or
        // null. Internally use getSessionAverage() rather than adding a new
        // public method on the scorer.
        const efficiencyAdapter = {
          getCurrentScore: (): number | null => efficiencyScorer.getSessionAverage()?.score ?? null,
        };
        alertSnapshotCollector = new AlertSnapshotCollector({
          costTracker,
          // BudgetTracker carries the cumulative daily/weekly totals that
          // feed cost.window alert rules with `today`/`week` periods. Without
          // this dep those rules silently match against 0 forever.
          budgetTracker,
          efficiencyScorer: efficiencyAdapter,
          antiPatternDetector,
          latencyTracker,
        });
        const capturedAlertLog = alertLog;
        alertEngine.setOnAlert((event) => {
          liveBus.emit('alert', event);
          void capturedAlertLog.append(event);
        });

        // Initial rule load and fs.watch wiring. rulesPath is always a
        // resolved string after config load (validateRulesPath falls back
        // to the default when user input is invalid), so no null guard
        // is needed here.
        const rulesPath = config.alerts.rulesPath;
        loadAlertRulesFromDisk(alertEngine, rulesPath);
        try {
          const fs = await import('node:fs');
          // fs.watch on macOS fires twice (write + rename) for many editors;
          // debounce via a 200 ms timer. The watch handle is closed during
          // shutdown.
          alertRulesWatcher = fs.watch(rulesPath, { persistent: false }, () => {
            try {
              if (alertRulesWatchTimer) clearTimeout(alertRulesWatchTimer);
              alertRulesWatchTimer = setTimeout(() => {
                if (alertEngine) {
                  loadAlertRulesFromDisk(alertEngine, rulesPath);
                }
              }, 200);
              alertRulesWatchTimer.unref?.();
            } catch (err) {
              logger.warn('Alert rules watch handler errored', { error: String(err) });
            }
          });
          alertRulesWatcher.on('error', (err) => {
            logger.warn('Alert rules watcher errored', { error: String(err) });
          });
        } catch (err) {
          logger.warn('Could not start fs.watch on alert rules file', {
            rulesPath,
            error: String(err),
          });
        }

        // Periodic evaluation. The interval is unref'd so the Node event
        // loop can exit cleanly during shutdown / when stdin closes.
        const evaluationIntervalMs = config.alerts.evaluationIntervalSeconds * 1000;
        const capturedEngine = alertEngine;
        const capturedCollector = alertSnapshotCollector;
        alertEvaluationInterval = setInterval(() => {
          try {
            const nowTs = Date.now();
            const windows = capturedEngine.getRequiredWindows();
            const snapshot = capturedCollector.snapshot(nowTs, windows);
            capturedEngine.evaluate(snapshot, nowTs);
          } catch (err) {
            logger.warn('Alert evaluation tick failed', { error: String(err) });
          }
        }, evaluationIntervalMs);
        // Don't keep the process alive solely on this interval.
        alertEvaluationInterval.unref?.();
      }

      // Platform is env-derived and fixed for this process's lifetime —
      // resolve it once here rather than inside observabilityHealth's
      // getSnapshot() closure below, which fires on every dashboard poll
      // (10-30s) and would otherwise re-run full platform detection (and
      // its info-level log line) on every single request.
      const activePlatformName = activePlatform.platformName;

      dashboardServer = new DashboardServer({
        port: config.dashboard.port,
        host: config.dashboard.host,
        bus: liveBus,
        staticDir,
        api: {
          identityResolver: gitWorkspaceIdentityResolver,
          sessionTracker,
          auditTrailManager: auditTrail,
          artifactIndex: config.experimentalArtifacts ? createArtifactIndex(auditTrail) : undefined,
          sessionStore,
          costTracker,
          costForecast: () => {
            const todayKey = localDateKey();
            return buildCostForecastFromInputs({
              sessionSpentUsd: costTracker.getMetrics().sessionTotalCostUsd ?? 0,
              sessionStartMs: costTracker.getSessionStartMs(sessionStartMs),
              dailySpentUsd: costTracker.getCostForDay(todayKey),
              dailyFirstActivityMs: costTracker.getFirstActivityMsForDay(todayKey),
            });
          },
          antiPatternDetector,
          retryDetector,
          apiFailureTracker,
          instructionDriftTracker,
          decisionTracker,
          turnCostAttributor,
          weeklySummaryGenerator,
          budgetTracker,
          latencyTracker,
          taskCompletionTracker,
          personalCoach,
          trendAnalyzer,
          recommendationEngine,
          claudeMdTracker,
          collaborationProfiler,
          alertLog,
          alertEngine,
          alertRulesPath: config.alerts.rulesPath,
          taskDetector,
          efficiencyScorer,
          qualityProxyTracker,
          toolSelectionScorer,
          modelUsageTracker,
          modelUsageTrackerHoldsOnlyOwnSession: options.stdio === true,
          toolCallBuffer: toolCallBufferAccessor,
          liveSessionRegistry,
          gitEfficiencyTracker,
          gitWorkspaceReporter,
          contextTracker,
          contextCompositionTracker,
          contextEfficiencyTracker: contextWindowTracker,
          config,
          configFilePath: options.config ?? resolve(DEFAULT_STORAGE_PATH, 'config.json'),
          // eventProcessor isn't assigned until after this object is built —
          // resolve lazily so the diagnostics route sees the real platform
          // once eventProcessor exists, not undefined forever.
          getActivePlatform: () => eventProcessor?.activePlatform,
          // The dashboard owner reads every per-session buffer file in
          // read-only mode for the Today aggregate endpoint.
          // peekAllBuffers() returns HookEvent[] — widen at the boundary
          // so the dashboard tree stays decoupled from storage internals.
          localStore: {
            peekAllBuffers: () =>
              localStore.peekAllBuffers() as unknown as ReadonlyArray<{
                readonly [key: string]: unknown;
              }>,
          },
          // Workflow store reads on-disk wf_*.json rollups so
          // the /api/workflows endpoints work even when the watcher is
          // disabled — dashboard surfaces are functional from day one.
          workflowStore: workflowStoreInstance,
          // Agent fan-out swimlane data for one session (on-demand, bounded,
          // mtime-cached). Wrapped so the dashboard tree only sees the single
          // method it needs.
          subagentTimeline: {
            getSubagentsForSession: (id: string) =>
              subagentTimelineInstance.getSubagentsForSession(id),
            getAgentCalls: (s: string, a: string) => subagentTimelineInstance.getAgentCalls(s, a),
            // Live-run fallback so GET /api/workflows/:runId serves a still-
            // running workflow (no rollup on disk yet) instead of 404ing.
            getRunLive: (runId: string) => subagentTimelineInstance.getRunLive(runId),
          },
          // Wire the observability-health snapshot so GET
          // /api/observability-health returns live watcher state instead of
          // always 503-ing, and /api/cost's `reconciliationDeltaPct` resolves
          // to a real value instead of always null. Read lazily at request time
          // via the `activeSubagentWatcher` binding (this `api` object is built
          // before the watcher is constructed, but getSnapshot only fires on an
          // HTTP request — long after startWatchers() has run).
          //
          // The SubagentWatcher does not expose a public health accessor today,
          // so we report the honest minimum: whether the watcher is active. When
          // it is disabled (binding null) we return a zeroed "disabled" snapshot
          // rather than throw, so the endpoint degrades gracefully. The 1h cost
          // self-check delta is not surfaced through a readable accessor yet, so
          // costSelfCheckDeltaPct is null (honest) — it leaves the dashboard's
          // reconciliation banner hidden until that plumbing lands.
          observabilityHealth: {
            getSnapshot: (): ObservabilityHealthSnapshot => {
              // Read live counters off the SubagentWatcher when it's running.
              // A null binding => watcher disabled (env flag off) => a zeroed
              // "disabled" snapshot. costSelfCheckDeltaPct stays null until
              // the 1h self-check is wired.
              const stats = activeSubagentWatcher?.getHealthStats();
              const watcherActive = activeSubagentWatcher !== null;
              const watcherDisabledReason: ObservabilityHealthSnapshot['watcherDisabledReason'] =
                watcherActive ? null : 'env_var';
              return {
                watcherActive,
                filesWatched: stats?.filesWatched ?? 0,
                parseErrors: stats?.parseErrors ?? 0,
                watcherDisabledByLock: stats?.watcherDisabledByLock ?? false,
                costSelfCheckDeltaPct: null,
                watcherDisabledReason,
                copilotDebugLoggingDisabled:
                  activeCopilotUsageWatcher?.getHealth().debugLoggingLikelyDisabled ?? false,
                copilotSdkExtensionMissing: isCopilotSdkExtensionMissing(activePlatformName),
                platformDetectionFellBack: isPlatformDetectionFellBack(
                  eventProcessor?.activePlatform ?? activePlatformName,
                ),
              };
            },
          },
        },
        alertEngine,
        alertLog,
        ...(unforwardedSessionMonitor
          ? {
              unforwardedSessions: () => unforwardedSessionMonitor!.getSnapshot(),
            }
          : {}),
      });
      let addr: { address: string; port: number } | undefined;
      try {
        addr = await dashboardServer.start();
      } catch (err) {
        // Multi-instance launch: when several `preflight --stdio`
        // processes start at once (e.g. one per Claude Code session) only
        // the first can bind the dashboard port; the rest receive
        // EADDRINUSE. Treat that case as a graceful no-op so the MCP
        // session still serves stdio + tool handlers; other errors
        // propagate untouched.
        const decision = classifyDashboardStartError(
          err,
          config.dashboard.host,
          config.dashboard.port,
        );
        if (decision.kind === 'rethrow') {
          throw decision.error;
        }
        // In --local mode (e.g. a launchd daemon) EADDRINUSE means the port is
        // owned by a --stdio MCP instance. Instead of exiting fatally, poll
        // until the port is free and take over — same as the --stdio repoll
        // path. This lets the daemon coexist with active Claude Code sessions
        // and seamlessly reclaim the dashboard when sessions end.
        logger.info(decision.message);
        addr = undefined;
      }

      // Capture deps for the post-bind helper. Both the initial-bind path
      // and the re-poll takeover path call this; keeping the closure small
      // ensures the two paths produce identical side effects (PID file,
      // openOnStart warning, etc.). Maintenance GC is unconditional and
      // already running by this point — not part of this helper.
      const postBindDeps: DashboardPostBindDeps = {
        localStore,
        openOnStart: config.dashboard.openOnStart,
        isLocalMode: options.local,
      };
      const runPostBind = (boundAddr: { address: string; port: number }): void =>
        setupDashboardPostBind(boundAddr, postBindDeps);

      if (addr) {
        runPostBind(addr);
      } else {
        // This MCP is headless. Schedule periodic re-bind attempts so it can
        // take over if the current dashboard owner exits. The interval is
        // unref'd and cleared by the shutdown handler.
        dashboardRepollInterval = startDashboardRepoll({
          dashboardServer,
          host: config.dashboard.host,
          port: config.dashboard.port,
          postBind: runPostBind,
          logger,
        });
        // In --local mode the dashboard IS the process — the HTTP listener is
        // the only thing that keeps the event loop alive. When EADDRINUSE fires
        // the listener is never bound, so the repoll interval must be ref'd or
        // Node exits immediately before it ever fires. In --stdio mode stdin
        // acts as the keepalive, so leaving the interval unref'd is correct.
        if (options.local) {
          dashboardRepollInterval.ref?.();
        }
      }
    }

    let capturedNrIngest: NrIngestManager | undefined;
    // Set once the first tool record arrives while cloud ingest is expected but
    // not yet wired up (still-provisional session, or the async resolver hasn't
    // finished). Without this, a session that never leaves the provisional
    // window sends metrics normally (a separate path) while every AiToolCall/
    // AiMcpToolCall/etc. event is silently dropped — see issue #320.
    let warnedMissingIngest = false;
    if (config.mode !== 'local' && !isProvisional) {
      nrIngest = new NrIngestManager({
        ...nrIngestOptionsFromConfig(config),
        sessionTracker,
        localStore,
        auditTrail,
        costTracker,
        efficiencyScorer,
        feedbackCollector,
        apiFailureTracker,
        retryDetector,
        gitEfficiencyTracker,
        turnCostAttributor,
        sessionTraceId,
      });
      capturedNrIngest = nrIngest;
    }

    // Start homelab forwarder if configured. Construction validates
    // homelabServerUrl (scheme + cloud-metadata-endpoint check) and can
    // throw — caught here so a bad/malicious URL only disables forwarding,
    // matching the "forwarding failures are non-fatal" contract in
    // docs/homelab.md, rather than crashing MCP startup.
    if (config.homelabServerUrl && config.homelabToken) {
      try {
        homelabForwarder = new HomelabForwarder({
          serverUrl: config.homelabServerUrl,
          token: config.homelabToken,
          developer: config.developer,
          ownSessionId: () => sessionTraceId,
        });
        homelabForwarder.start();
      } catch (err) {
        homelabForwarder = null;
        logger.error('Homelab forwarder failed to start — continuing without it', {
          error: String(err),
        });
      }
    }

    const capturedAlertEngine = alertEngine;
    const capturedAlertSnapshotCollector = alertSnapshotCollector;
    // BudgetTracker invokes this from inside updateCost(), so an uncaught
    // throw would skip its remaining periods and abort the caller's record
    // handling. Guard it like the periodic evaluation tick, with the NR ingest
    // and the local alert engine guarded separately so neither skips the other.
    budgetTracker.setOnThreshold((event) => {
      logger.warn('Budget threshold reached', {
        period: event.period,
        pct: event.thresholdPct,
        spentUsd: event.spentUsd.toFixed(4),
        budgetUsd: event.budgetUsd.toFixed(2),
      });
      try {
        capturedNrIngest?.ingestBudgetWarning(event);
      } catch (err) {
        logger.warn('Budget warning ingest failed', { error: String(err) });
      }
      try {
        // Route into the local alert engine so budget rules can fire.
        capturedAlertEngine?.evaluateBudgetThreshold(event, Date.now());
      } catch (err) {
        logger.warn('Budget threshold alert evaluation failed', { error: String(err) });
      }
    });
    // Attributes hook records to the subagent that made them where the hook
    // envelope left agent_id/agent_type out (agentId via a toolUseId join
    // against SubagentWatcher's transcript tail, agentType via the
    // transcript's meta sidecar, the envelope, or the parent's own Agent tool
    // call) and gives onSubagentTurn the type for cost breakdown. Size-capped
    // with idle expiry so a long-running --local daemon doesn't keep one entry
    // per subagent call forever.
    const subagentAttribution = new SubagentAttributionIndex();
    const capturedTaskDetector = taskDetector;
    const capturedConfig = config;
    const heldTaskSends = new HeldTaskSends();
    const antiPatternContext = (task: AiCodingTask) => {
      const firstRecord = task.toolCalls[0];
      // sessionTraceId is the resolved Claude Code session_id and is
      // shared across the whole MCP, so we use it directly rather than
      // peeking at the first record's sessionId (which may be null).
      return {
        sessionId: sessionTraceId,
        platform: typeof firstRecord?.platform === 'string' ? firstRecord.platform : undefined,
        taskId: task.taskId,
      };
    };
    const sendHeldTasksOwnedBy = (sessionId: string, ingest: NrIngestManager): void => {
      const { owned, dropped } = heldTaskSends.takeOwnedBy(sessionId);
      if (dropped > 0) {
        logger.debug('Dropped held tasks not wholly from the adopted session', { dropped });
      }
      for (const { task, patterns } of owned) {
        ingest.ingestCodingTask(task);
        const context = antiPatternContext(task);
        for (const pattern of patterns) ingest.ingestAntiPattern(pattern, context);
      }
    };
    emitCompletedTasks = () => {
      const cloudIngestNotWiredYet = !capturedNrIngest && capturedConfig.mode !== 'local';
      for (const task of capturedTaskDetector.drainNewlyCompletedTasks()) {
        capturedNrIngest?.ingestCodingTask(task);
        taskCompletionTracker.recordTask(task);
        // Close the task span — this handles both signal-driven and idle-timer-driven closures
        if (capturedConfig.otlp.transport !== 'nr-events-api' && taskSpanTracker) {
          taskSpanTracker.closeTask(task.taskId, task.toolCallCount);
        }
        const context = antiPatternContext(task);
        const enrichedToolCalls = task.toolCalls.map((r) => subagentAttribution.backfill(r));
        const { patterns } = antiPatternDetector.analyze(enrichedToolCalls);
        efficiencyScorer.computeScore(task, patterns);
        for (const pattern of patterns) {
          capturedNrIngest?.ingestAntiPattern(pattern, context);
          liveBus.emit('anti-pattern', {
            // Tag with the originating session so the Today view can render
            // a "Session: <name>" pill on each alert row.
            sessionId: sessionTraceId,
            type: pattern.type,
            target: pattern.file ?? pattern.command ?? 'unknown',
            count:
              pattern.iterations ??
              pattern.readCount ??
              pattern.repeatCount ??
              pattern.editCount ??
              pattern.agentCount ??
              1,
          });
          // Mirror each detected pattern into the alert collector's
          // rolling buffer so antipattern.count rules have data.
          capturedAlertSnapshotCollector?.recordAntiPattern({
            type: pattern.type,
            ts: Date.now(),
          });
        }
        if (cloudIngestNotWiredYet) heldTaskSends.hold({ task, patterns });
      }
    };

    const isForThisEngine = (sessionId: string | null | undefined): boolean =>
      isForThisProcess({
        stdio: options.stdio === true,
        sessionId: sessionId ?? null,
        ownSessionId: sessionTraceId,
      });
    // A pending engine treats every named session as foreign, though one is its
    // own. What the process-wide trackers would take from each session waits
    // here in arrival order, and adoption replays the adopted session's steps,
    // so its calls, token reports and prompt and Stop boundaries reach those
    // trackers in the order they happened.
    const heldUntilAdoption = new Map<string, Array<() => void>>();
    const holdForAdoption = (sessionId: string | null | undefined, step: () => void): void => {
      if (!sessionId || !sessionTraceId.startsWith('pending-')) return;
      const steps = heldUntilAdoption.get(sessionId) ?? [];
      if (steps.length >= MAX_HELD_STEPS_PER_SESSION) steps.shift();
      steps.push(step);
      heldUntilAdoption.set(sessionId, steps);
    };
    const runOrHold = (sessionId: string | null | undefined, step: () => void): void => {
      if (isForThisEngine(sessionId)) step();
      else holdForAdoption(sessionId, step);
    };

    const recordForEverySession = (incomingRecord: ToolCallRecord): ToolCallRecord => {
      // Attributed before any consumer (notably auditTrail below) sees the
      // record, so audit/security events carry agentId and agentType.
      // The watcher's on-demand read is synchronous, which is what keeps it
      // ahead of auditTrail.
      const attributed = subagentAttribution.attributeAtIntake(
        incomingRecord,
        activeSubagentWatcher,
      );
      // A subagent's first record usually beats the watcher's poll to its
      // transcript. Reading it now lets the sidecar pin the subagent to the
      // run its spawning call started in (onTurnRead below).
      if (
        attributed.agentId !== undefined &&
        !skillActivationTracker.hasAgent(attributed.sessionId, attributed.agentId)
      ) {
        activeSubagentWatcher?.readLiveTails(attributed.sessionId ?? undefined);
      }
      const activeSkill = skillActivationTracker.recordToolCall(attributed);
      const rawRecord = activeSkill ? { ...attributed, activeSkill } : attributed;
      if (staleIdActivity && rawRecord.sessionId === staleIdActivity.staleId) {
        staleIdActivity.onActivity();
      }
      sessionTracker!.recordToolCall(rawRecord);
      localSessionAggregator.recordToolCall(rawRecord);
      if (rawRecord.sessionId) {
        liveSessionRegistry!.touch(rawRecord.sessionId, rawRecord.cwd as string | undefined);
      }
      // Fallback type source: the parent's Agent call, for subagents whose
      // transcript has no meta sidecar (see onSubagentTurn). Its PostToolUse
      // normally fires only after a foreground subagent returns.
      subagentAttribution.recordAgentToolCall(rawRecord);
      contextTracker.recordToolCall(rawRecord);
      // SSE consumers filter by sessionId for the per-session live tail.
      // Records without a sessionId are legacy buffer entries that surfaced
      // during the migrateLegacyBuffer() window on first boot — skip the
      // live emit rather than fabricate a session by falling back to the
      // MCP's resolved sessionTraceId, which would re-introduce the
      // fictional-session-ID bug the session-ID resolver removed.
      if (rawRecord.sessionId) {
        liveBus.emit('tool-call', {
          id: rawRecord.id,
          sessionId: rawRecord.sessionId,
          tool: rawRecord.toolName,
          durationMs: rawRecord.durationMs ?? 0,
          costUsd: 0,
          ts: rawRecord.timestamp,
        });
      }
      return rawRecord;
    };
    // An amend reaches each consumer the way its call did. recordForEverySession's
    // consumers take it now, and onRecord's take it through runOrHold.
    const amendForEverySession = (record: ToolCallRecord): void => {
      sessionTracker?.amendToolCall(record);
      localSessionAggregator.amendToolCall(record);
      subagentAttribution.recordAgentToolCall(record);
    };
    const amendAdmittedCall = (record: ToolCallRecord): void => {
      taskDetector?.amendToolCall(record);
      qualityProxyTracker.amendToolCall(record);
      retryDetector.amendToolCall(record);
      turnTracker.amendToolCall(record);
      decisionTracker.amendToolCall(record);
      capturedAlertSnapshotCollector?.amendToolCall(record);
      gitEfficiencyTracker.amendToolCall(record);
      gitWorkspaceReporter.amendToolCall(record);
      const index = toolCallBuffer.findIndex((r) => r.id === record.id);
      if (index >= 0) {
        const amended = amendRecord(toolCallBuffer[index]!, record);
        skillRunLedger.recordAmend(toolCallBuffer[index]!, amended);
        toolCallBuffer[index] = amended;
      }
      homelabForwarder?.enqueue(record);
    };
    eventProcessor = new HookEventProcessor({
      store: localStore,
      platformAdapter: activePlatform,
      // --local mode and the provisional --stdio window own no specific Claude
      // Code session; drain every per-session buffer so the dashboard sees all
      // live sessions' events. After real session ID resolution the processor
      // is hot-swapped to the scoped store via replaceStore().
      drainAllSessions: !options.stdio || isProvisional,
      onPreToolUse: (event) => {
        // Only the main agent's records read a start entry.
        if (event.toolUseId && !event.agentId)
          skillActivationTracker.recordToolStart(event.sessionId, event.toolUseId, event.timestamp);
      },
      onRecordAmend: (record) => {
        amendForEverySession(record);
        runOrHold(record.sessionId, () => amendAdmittedCall(record));
      },
      admitRecord: (incomingRecord) => {
        const rawRecord = recordForEverySession(incomingRecord);
        if (isForThisEngine(rawRecord.sessionId)) return rawRecord;
        holdForAdoption(rawRecord.sessionId, () => eventProcessor!.replayRecord(rawRecord));
        return null;
      },
      onRecord: (rawRecord) => {
        if (!config || !taskDetector) {
          logger.warn('onRecord called before full initialization; skipping');
          return;
        }

        // Capture active task ID before recordToolCall may close the current task
        const taskIdBeforeRecord =
          config.otlp.transport !== 'nr-events-api' ? taskDetector.getActiveTaskId() : null;

        taskDetector.recordToolCall(rawRecord);
        // Agent records reach the tracker through onWorkflowAgent, which also
        // covers the late-post amend path that skips onRecord.
        if (rawRecord.toolName !== 'Agent') workflowRunTracker.recordToolCall(rawRecord);

        if (config.otlp.transport !== 'nr-events-api' && taskSpanTracker && sessionSpan) {
          // Emit tool call span — parent is the active task span (or session span if no task)
          const activeTaskId = taskDetector.getActiveTaskId();
          const parentCtx = taskIdBeforeRecord
            ? taskSpanTracker.getContext(taskIdBeforeRecord, sessionSpan.getContext())
            : sessionSpan.getContext();
          emitToolCallSpan(rawRecord, parentCtx, activeTaskId ?? undefined);

          // Open a task span if a new task was started by this record
          if (activeTaskId !== null && activeTaskId !== taskIdBeforeRecord) {
            taskSpanTracker.openTask(activeTaskId, rawRecord.toolName, sessionSpan.getContext());
          }
        }

        contextWindowTracker.recordToolCall(rawRecord);
        latencyTracker.recordToolCall(rawRecord);
        const thrashingAlert = retryDetector.recordToolCall(rawRecord);
        if (thrashingAlert) {
          capturedNrIngest?.ingestRetryAlert(thrashingAlert, {
            platform: typeof rawRecord.platform === 'string' ? rawRecord.platform : undefined,
          });
          liveBus.emit('retry-alert', {
            // alert.sessionId (not sessionTraceId) — see RetryDetector's
            // session-grouping comment: in --local mode this process's own
            // RetryDetector drains every session's buffer, so only the
            // alert's own sessionId can be trusted to name the offending one.
            sessionId: thrashingAlert.sessionId ?? undefined,
            toolName: thrashingAlert.toolName,
            occurrences: thrashingAlert.occurrences,
            tokensWasted: thrashingAlert.tokensWastedEstimate,
            ts: thrashingAlert.timestamp,
          });
        }
        qualityProxyTracker.recordToolCall(rawRecord);
        const turnId = turnTracker.recordToolCall(rawRecord);
        const turnNumber = turnTracker.getCurrentTurnNumber();
        turnCostAttributor.recordToolCall(rawRecord, turnId);
        skillRunLedger.recordToolCall(rawRecord, thrashingAlert !== null);
        decisionTracker.recordToolCall(rawRecord);
        transcriptMessageTracker.observeTranscriptPath(
          rawRecord.transcriptPath as string | undefined,
        );
        instructionDriftTracker.recordToolCall(rawRecord);
        // Day-boundary reset — checked on every record rather than on
        // a timer so it fires promptly on the next real tool call after
        // midnight without needing a separate interval. reset() clears
        // repoContext/branch-divergence too, so both are re-hydrated
        // immediately from what was captured at startup — this endpoint's
        // "today's activity" counters reset, not the tracker's identity of
        // which repo/branch it's watching.
        const gitDayKey = localDateKey();
        if (gitDayKey !== gitEfficiencyDayKey) {
          gitEfficiencyDayKey = gitDayKey;
          gitEfficiencyTracker.reset(sessionTraceId);
          if (capturedRepoContext) gitEfficiencyTracker.hydrateRepoContext(capturedRepoContext);
          if (capturedBranchDivergence) {
            gitEfficiencyTracker.hydrateBranchDivergence(
              capturedBranchDivergence.ahead,
              capturedBranchDivergence.behind,
            );
          }
          // Re-run the git-log hydration (mirrors the startup hydration
          // above) scoped to the new local day. Without this, commits
          // Claude Code makes internally (not captured by tool hooks — see
          // the comment on the startup hydration) would only be visible via
          // hook-observed `git commit` calls made *after* this reset, so
          // "commits today" would under-report on day 2+ of a long-lived
          // `--local` daemon. Uses local midnight (not UTC) since that's the
          // boundary `localDateKey()` just crossed.
          const newDayMidnight = new Date();
          newDayMidnight.setHours(0, 0, 0, 0);
          const dayBoundaryLogResult = spawnSync(
            'git',
            ['log', `--since=${newDayMidnight.toISOString()}`, '--format=%H %ct'],
            GIT_OPTS,
          );
          if (dayBoundaryLogResult.status === 0 && dayBoundaryLogResult.stdout !== null) {
            const dayBoundaryCommits = dayBoundaryLogResult.stdout
              .trim()
              .split('\n')
              .filter(Boolean)
              .map((line) => {
                const [hash, epochStr] = line.split(' ');
                return { hash: hash ?? '', timestamp: parseInt(epochStr ?? '0', 10) * 1000 };
              });
            gitEfficiencyTracker.hydrateGitLog(dayBoundaryCommits);
          }
        }
        gitEfficiencyTracker.recordToolCall(rawRecord);
        gitWorkspaceReporter.recordToolCall(rawRecord);

        const record: ToolCallRecord = { ...rawRecord, turn_id: turnId, turn_number: turnNumber };

        toolCallBuffer.push(record);

        // Record audit trail unconditionally so the local dashboard's Audit view
        // populates regardless of mode. NrIngestManager (when present) reuses the
        // returned AuditRecord rather than recording a second time.
        const auditRecord = auditTrail.recordToolCall(record);
        if (!capturedNrIngest && config.mode !== 'local' && !warnedMissingIngest) {
          warnedMissingIngest = true;
          logger.warn(
            'Tool record arrived with cloud ingest not yet initialized — AiToolCall/AiMcpToolCall events are being dropped until session ID resolution completes',
          );
        }
        capturedNrIngest?.ingestToolCall(record, auditRecord);
        // Only set on --local, whose unscoped drain skips every per-session
        // buffer with a live owning engine. Records from the legacy shared
        // buffer.jsonl are drained regardless and usually carry no sessionId,
        // so the monitor counts them as untracked.
        unforwardedSessionMonitor?.recordToolCall(record.sessionId);

        // Push into the alert collector's rolling tool-call buffer so
        // tool.failure rules have data to evaluate against.
        capturedAlertSnapshotCollector?.recordToolCall({
          id: record.id,
          toolName: record.toolName,
          success: record.success,
          ts: record.timestamp,
        });

        // Fallback cost estimation from tool payload byte sizes.
        // Only fires when no exact token report has been received yet for this session,
        // to avoid double-counting with explicit nr_observe_report_tokens calls — and
        // only for this process's own session, since costTracker's total is persisted
        // as that session's cost (see shouldApplyCostEstimate, #877).
        const estimateBytes = (record.inputSizeBytes ?? 0) + (record.outputSizeBytes ?? 0);
        if (
          shouldApplyCostEstimate({
            estimateBytes,
            reportCount: costTracker.getMetrics().reportCount,
            estimatesRetracted: costTracker.hasRetractedEstimates(),
            recordSessionId: record.sessionId,
            ownSessionId: sessionTraceId,
          })
        ) {
          // Prefer a model already learned from real token events over the config
          // default (which is just a guess). Falls back to config.model on cold start.
          const estimateModel = costTracker.getMetrics().model ?? config.model;
          costTracker.recordEstimatedTokens(
            record.inputSizeBytes ?? 0,
            record.outputSizeBytes ?? 0,
            estimateModel,
            record.timestamp,
          );
        }

        publishCost();

        emitCompletedTasks?.();
        homelabForwarder?.enqueue(record);
      },
      onTokenEvent: (tokenEvent) => {
        if (!costTracker || !config) return;
        // A --stdio engine's CostTracker total is persisted as its own
        // session's cost and its AiTurnCost events carry its own session id, so
        // another session's tokens (drained while the id is still provisional)
        // are priced for that session's rollup only. --local owns no single
        // session and keeps folding everything.
        const isOwnEvent = isForThisEngine(tokenEvent.sessionId);
        const replyRun = skillActivationTracker.runAt(tokenEvent.sessionId, tokenEvent.timestamp);
        runOrHold(tokenEvent.sessionId, () => {
          const closedTurn = turnCostAttributor.recordTokenEvent(tokenEvent, replyRun);
          skillRunLedger.recordClosedTurn(closedTurn);
          if (isOwnEvent) capturedNrIngest?.ingestTurnCost(closedTurn);
        });
        seedLocalTrackersFromFile(tokenEvent.sessionId);
        recordTokenEventUsage({ ...usageSinks, onRecorded: holdLocalCost }, tokenEvent, isOwnEvent);
        // A token-only session never reaches touch(), but the live trackers
        // now hold its usage, so its persisted copy must be skipped.
        if (isOwnEvent && tokenEvent.sessionId) liveSessionRegistry?.hold(tokenEvent.sessionId);
        contextCompositionTracker.recordTokenEvent(tokenEvent);

        const ctxSnapshot = contextTracker.recordTurn(tokenEvent);
        if (ctxSnapshot && tokenEvent.sessionId) {
          const sid = tokenEvent.sessionId;
          const ctxMetrics = contextTracker.getMetrics(sid);
          const ctxTopTools = ctxMetrics.toolContributions.slice(0, 5);
          liveBus.emit('context-update', {
            sessionId: sid,
            turnNumber: ctxSnapshot.turnNumber,
            totalTokens: ctxSnapshot.inputTokens,
            fillPercent: ctxSnapshot.fillPercent,
            // Carry the model-aware cap so the client renders "X / Y"
            // from a single source of truth — see ContextUpdateEvent
            // doc-comment for the rationale.
            contextWindow: ctxMetrics.contextWindow,
            breakdown: ctxSnapshot.breakdown,
            growth: {
              startTokens: ctxMetrics.growth.startTokens,
              currentTokens: ctxMetrics.growth.currentTokens,
              delta: ctxMetrics.growth.deltaTokens,
            },
            topTools: ctxTopTools.map((t) => ({
              tool: t.tool,
              estimatedTokens: t.estimatedTokens,
            })),
          });
          if (isOwnEvent) capturedNrIngest?.ingestContextSnapshot(ctxSnapshot, ctxTopTools, sid);
        }

        publishCost();
      },
      onSelfReport: (report) => {
        const usage = {
          inputTokens: report.inputTokens,
          outputTokens: report.outputTokens,
          thinkingTokens: report.thinkingTokens,
          cacheReadTokens: report.cacheReadTokens,
          cacheCreationTokens: report.cacheCreationTokens,
          totalTokens: report.inputTokens + report.outputTokens + report.thinkingTokens,
        };
        // A retry of a report repeats its report_id and counts, so the key
        // dedupes it across restarts, as a transcript's message id does.
        const usageId = `self-report:${reportKey(report)}`;
        if (report.sessionId === sessionTraceId) {
          const { breakdown, recorded } = costTracker.recordUsage(usage, report.model, {
            timestampMs: report.timestamp,
            usageId,
          });
          if (recorded) modelUsageTracker.recordUsage(report.model, usage, breakdown.totalUsd);
          publishCost();
          return;
        }
        localSessionAggregator.recordTokenUsage(report.sessionId, {
          ...usage,
          usageId,
          timestamp: report.timestamp,
          costUsd: costTracker.priceUsage(usage, report.model).totalUsd,
          model: report.model,
          ...(report.platform !== undefined && { platform: report.platform }),
          selfReported: true,
        });
        // Save now rather than at the next checkpoint, so the budget, Model
        // Usage and the live tile read the report from the conversation's file.
        saveRollups(
          readRollups((id) => id === report.sessionId),
          'running',
        );
        publishCost(report.sessionId);
      },
      // Feed each Agent-tool ToolCallRecord into the workflow tracker
      // so AiWorkflowRun events ship for `run_source='agent_tool'`.
      onWorkflowAgent: (incomingRecord) => {
        // onRecord's intake read already populated the index for this record,
        // so a plain backfill gives the tracker the same agentId.
        workflowRunTracker.recordToolCall(subagentAttribution.backfill(incomingRecord));
        // Drain immediately — recordToolCall already pushes the completed run
        // into the drainable queue, so each Agent call yields exactly one
        // AiWorkflowRun event with no harvest-tick latency.
        for (const run of workflowRunTracker.drainCompleted()) {
          capturedNrIngest?.ingestWorkflowRun(run);
        }
      },
      // Subagent JSONL transcripts are the only place per-agent
      // tokens (cache_read 91.5% of total!) are visible. Route through the
      // CostTracker with the entry's `timestamp_ms` as the `ctx.timestampMs`
      // override so cross-midnight runs bucket correctly, AND emit one
      // `AiSubagentTurn` event per turn for NR-side queryability.
      onSubagentTurn: (turn) => {
        if (!costTracker || !config) return;
        // The watcher's onTurnRead already joined this turn when it read it;
        // repeating it here covers turns an earlier process's watcher left in
        // the buffer.
        subagentAttribution.recordSubagentTurn(turn);
        const agentType = subagentAttribution.agentTypeFor(turn.agentId);
        seedLocalTrackersFromFile(turn.parentSessionId);
        const isOwnTurn = isForThisProcess({
          stdio: options.stdio === true,
          sessionId: turn.parentSessionId || null,
          ownSessionId: sessionTraceId,
        });
        const breakdown = recordSubagentTurnUsage(
          { ...usageSinks, onRecorded: holdLocalCost },
          turn,
          agentType,
          isOwnTurn,
        );
        if (turn.parentSessionId) liveSessionRegistry?.hold(turn.parentSessionId);
        // Pricing miss → usd:null on the wire; we recompute here so
        // the breakdown view distinguishes "0 because pricing absent" from
        // "0 because the turn truly had zero cost".
        const usd = breakdown.totalUsd > 0 ? breakdown.totalUsd : null;
        capturedNrIngest?.ingestSubagentTurn({
          workflow_run_id: turn.workflowRunId,
          agent_id: turn.agentId,
          ...(agentType ? { agent_type: agentType } : {}),
          parent_session_id: turn.parentSessionId,
          message_id: turn.messageId,
          turn_uuid: turn.turnUuid,
          timestamp_ms: turn.timestampMs,
          model: turn.model,
          input_tokens: turn.inputTokens,
          output_tokens: turn.outputTokens,
          cache_creation_tokens: turn.cacheCreationTokens,
          cache_read_tokens: turn.cacheReadTokens,
          reasoning_tokens: turn.reasoningTokens,
          usd,
          stop_reason: turn.stopReason,
          schema_fingerprint: turn.schemaFingerprint,
        });
      },
      onObservabilityHealth: (health) => {
        capturedNrIngest?.ingestObservabilityHealth({
          timestamp: health.timestamp,
          watcher: health.watcher,
          files_watched: health.filesWatched,
          lines_read: health.linesRead,
          bytes_read: health.bytesRead,
          parse_errors: health.parseErrors,
          schema_drifts: health.schemaDrifts,
          last_error: health.lastError,
          ...(health.event ? { event: health.event } : {}),
          ...(health.dimension ? { dimension: health.dimension } : {}),
          ...(health.fingerprint ? { fingerprint: health.fingerprint } : {}),
          ...(health.workflowRunId ? { workflow_run_id: health.workflowRunId } : {}),
          ...(typeof health.costSelfCheckDeltaPct === 'number'
            ? { cost_self_check_delta_pct: health.costSelfCheckDeltaPct }
            : {}),
        });
      },
      onApiFailure: (frame) => {
        if (!config) return;
        const errorType = mapClaudeCodeErrorType(frame.rawErrorType);
        // Prefer a model already learned from real token events over the
        // config default, mirroring the estimateModel fallback above.
        const model = costTracker.getMetrics().model ?? config.model ?? 'unknown';
        const turnNumber = turnTracker.getCurrentTurnNumber();
        // totalTurnsInSession is left unspecified: there is no reliable
        // "total turns for this session" figure available at failure time
        // (the session may still be ongoing), and recordFailure() already
        // defaults it sensibly for sessionPhase bucketing.
        const duringToolExecution = eventProcessor !== undefined && eventProcessor.pendingCount > 0;
        apiFailureTracker.recordFailure({
          errorType,
          model,
          turnNumber,
          // Unobservable from StopFailure; see api-failure-tracker.ts's note constant.
          tokensInFlight: 0,
          // Known, not a placeholder: StopFailure only fires after Claude
          // Code's own retries are exhausted with no successful recovery.
          recoverySucceeded: false,
          duringToolExecution,
        });
      },
      onSessionStart: (frame) => {
        // Only 'resume'/'fork' SessionStart events with the resume-cost
        // fields present are actionable — a plain startup/clear/compact
        // start (or a resume with no prior response, per the docs) has
        // nothing to report.
        if (
          typeof frame.secondsSinceLastResponse !== 'number' ||
          typeof frame.contextTokens !== 'number' ||
          typeof frame.promptCacheLikelyExpired !== 'boolean' ||
          typeof frame.estimatedCacheWriteUsd !== 'number'
        ) {
          return;
        }
        sessionResumeTracker.recordResume({
          secondsSinceLastResponse: frame.secondsSinceLastResponse,
          contextTokens: frame.contextTokens,
          promptCacheLikelyExpired: frame.promptCacheLikelyExpired,
          estimatedCacheWriteUsd: frame.estimatedCacheWriteUsd,
          timestampMs: frame.timestamp,
        });
      },
      onInstructionsLoaded: (frame) => {
        instructionDriftTracker.recordInstructionsLoaded(frame.filePath, frame.loadReason);
        localSessionAggregator.recordInstructionsLoaded(frame);
      },
      onModelSwitch: (frame) => {
        modelUsageTracker.recordModelSwitch({
          fromModel: frame.fromModel,
          toModel: frame.toModel,
          source: frame.source,
          requestedModel: frame.requestedModel,
          timestampMs: frame.timestamp,
        });
      },
      onUserPromptSubmit: (frame) => {
        skillRunLedger.recordPrompt(frame.sessionId, frame.timestamp);
        const slashRun = skillActivationTracker.recordPrompt(
          frame.sessionId,
          frame.slashCommand ?? null,
          frame.timestamp,
          frame.cwd,
          frame.platform,
        );
        runOrHold(frame.sessionId, () => {
          if (slashRun) turnCostAttributor.recordSkillRun(frame.sessionId, slashRun);
          taskDetector!.startTaskIfNone(frame.timestamp);
        });
        localSessionAggregator.startTask(frame.sessionId, frame.timestamp);
      },
      onStop: (frame) => {
        skillRunLedger.recordStop(frame.sessionId, frame.timestamp);
        runOrHold(frame.sessionId, () => {
          turnTracker.finalizeTurnAt(frame.timestamp);
          taskDetector!.markBoundary(frame.timestamp);
        });
        localSessionAggregator.markTaskBoundary(frame.sessionId, frame.timestamp);
      },
    });

    const observedRollups = (
      savesSession: (sessionId: string) => boolean = () => true,
    ): Array<Record<string, unknown>> => {
      if (!config) return [];
      return localSessionAggregator.toSummaries({
        developer: config.developer ?? 'unknown',
        platform: eventProcessor?.activePlatform,
        outcome: 'in progress',
        toolSelectionScorer,
        backfillRecord: (record) => subagentAttribution.backfill(record),
        repoResolver: repoNameResolver,
        savesSession: (id) => !sessionsInEngineShare.has(id) && savesSession(id),
        // An engine's attributor takes only the turns runOrHold admits, which its own share saves.
        ...(!options.stdio && { turnAttributionOf: (id) => turnCostAttributor.getMetrics(id) }),
      });
    };

    const saveRollup = (
      rollup: ReturnType<typeof observedRollups>[number],
      when: 'exit' | 'running',
    ): SaveResult['kind'] => {
      const sessionId = String(rollup.sessionId);
      try {
        const outcome: Partial<FullSessionSummary> =
          when === 'exit' && !hasLiveOwningEngine(config!.storagePath, sessionId)
            ? { outcome: 'completed', observerCompletedAt: Date.now() }
            : { outcome: 'in progress' };
        const firstSave = !savedSessionIds.has(sessionId);
        const previous = firstSave ? sessionStore!.loadSession(sessionId) : null;
        const { kind } = aggregatorWriter.save({
          summary: { ...rollup, ...outcome } as unknown as FullSessionSummary,
          retracted: false,
        });
        if (kind !== 'saved') return kind;
        const driftRecord = sessionSummaryToDriftRecord(rollup as unknown as FullSessionSummary);
        if (driftRecord)
          instructionDriftTracker.recordSessionOutcome(driftRecord, driftRecord.promptHash);
        if (firstSave) rememberFirstSave(sessionId, previous, 'rollup');
        localSessionAggregator.markSaved(sessionId);
        return 'saved';
      } catch (err) {
        logger.warn('Failed to save observed session', { sessionId, error: String(err) });
        return 'failed';
      }
    };
    const saveRollups = (rollups: ReturnType<typeof observedRollups>, when: 'exit' | 'running') =>
      rollups.filter((rollup) => saveRollup(rollup, when) === 'saved').length;

    const saveObservedSessions = (
      when: 'exit' | 'running',
      savesSession?: (sessionId: string) => boolean,
    ): number => saveRollups(observedRollups(savesSession), when);

    const readRollups = (
      savesSession: (sessionId: string) => boolean,
    ): ReturnType<typeof observedRollups> => {
      try {
        return observedRollups(savesSession);
      } catch (err) {
        logger.warn('Failed to read observed rollups', { error: String(err) });
        return [];
      }
    };
    // Taken as the engine adopts the session: every later turn it drains for
    // its own session also reaches CostTracker, which seeds from what this saves.
    const rolledUpWhilePending = (sessionId: string): ReturnType<typeof observedRollups> =>
      readRollups((id) => id === sessionId);
    let cwdGuessRolledUpWhilePending: ReturnType<typeof observedRollups> = [];
    // Saves what the engine rolled up for its cwd guess before adopting it, once.
    // A rollup whose save fails stays held, and the next session save retries it.
    const flushCwdGuessRollup = (): ReturnType<typeof observedRollups> => {
      const held = cwdGuessRolledUpWhilePending;
      cwdGuessRolledUpWhilePending = held.filter(
        (rollup) => saveRollup(rollup, 'running') === 'failed',
      );
      return held;
    };
    const seedCwdGuess = (guessId: string): void => {
      flushCwdGuessRollup();
      rehydrateTrackersIfResumed(guessId);
    };
    // Past the confirmation cap the engine saves its cwd guess's file as its own
    // session, so its cost trackers take what it rolled up for the guess before
    // adopting it. Never the file's other cost, which may be another session's.
    const seedCwdGuessFromRollup = (guessId: string): void => {
      try {
        seedSavedRollups(
          flushCwdGuessRollup().map((rollup) =>
            deserializeFullSessionSummary(rollup as unknown as SerializedFullSessionSummary),
          ),
          costTracker,
          modelUsageTracker,
        );
        firstSaveBaselines.countRollupCost(guessId);
        refreshPriorCostBaseline();
        publishCost();
      } catch (err) {
        logger.warn('Failed to take the rollup held for a cwd guess', { error: String(err) });
      }
    };

    persistSession = (opts?: { periodic?: boolean }) => {
      if (!sessionStore || !sessionTracker || !taskDetector || !config) return;
      try {
        if (pendingConfirmation) seedCwdGuess(sessionTraceId);
        else flushCwdGuessRollup();
        transcriptMessageTracker.refresh();
        // Phase 2 freshness: re-read Claude Code's own name sources (job-state
        // title + transcript ai-title) right before building the summary, so a
        // title refined after the first exchange — or a name a human assigns
        // mid-session — wins over the first-prompt guess in the persisted/
        // shutdown snapshot. Runs on both the periodic checkpoint and the
        // terminal save (both flow through here). setAuthoritativeName enforces
        // the no-downgrade invariant, so this can only upgrade or refresh —
        // never demote a user name to auto/cwd. A no-op for synthetic ids.
        applyAuthoritativeSessionName(sessionTraceId);
        const team = activeParentTranscriptWatcher?.teamOf(sessionTraceId);
        const assertsIdentity = unconfirmedAncestorId !== sessionTraceId;
        const sources: BuildSessionSummarySources = {
          sessionTracker,
          costTracker,
          turnCostAttributor,
          taskDetector,
          antiPatternDetector,
          efficiencyScorer,
          toolSelectionScorer,
          modelUsageTracker,
          qualityProxyTracker,
          transcriptMessageTracker,
          developer: config.developer ?? 'unknown',
          repoName: assertsIdentity ? currentRepoName : null,
          // A periodic checkpoint is a live, in-progress session — persisting it
          // as 'completed' makes the dashboard render a still-running session as
          // done. Only the terminal (shutdown) save marks it completed, and
          // never for a session this engine has not confirmed is its own.
          outcome: opts?.periodic || !assertsIdentity ? 'in progress' : 'completed',
          platform: assertsIdentity ? eventProcessor?.activePlatform : undefined,
          instructionPromptHash: instructionDriftTracker.promptHash,
          teamName: team?.teamName,
          teammateName: team?.teammateName,
          skillRuns: localSessionAggregator.skillRunsOf(sessionTraceId),
          openSkillRuns: localSessionAggregator.openSkillRunsOf(sessionTraceId),
          backfillRecord: (record) => subagentAttribution.backfill(record),
        };
        const builtSummary = buildSessionSummary(sources);
        // The rollup counts only this session's own tasks; the detector above sees every drained session's.
        const summary = {
          ...builtSummary,
          taskCount:
            localSessionAggregator.taskCountOf(builtSummary.sessionId) ?? builtSummary.taskCount,
        };
        // Skip persisting the synthetic session JSON written by --local /
        // proxy modes and the provisional pending-<ts> id. These IDs are
        // MCP-internal bookkeeping; they don't correspond to a real Claude
        // Code session and produce confusing rows in the dashboard history.
        // On the periodic path this is a silent no-op (no log spam while the
        // real session id is still being resolved).
        const isSyntheticId = isSyntheticSessionId(summary.sessionId);
        if (isSyntheticId) {
          // This process owns no real session of its own, but it has been
          // draining other sessions' buffers destructively — so if it returns
          // here without writing them, those events are simply lost. Persist
          // each real session it observed instead.
          const persistedSessions = saveObservedSessions(opts?.periodic ? 'running' : 'exit');
          if (!opts?.periodic) {
            logger.info('Persisted observed sessions on behalf of synthetic owner', {
              sessionId: summary.sessionId,
              persistedSessions,
            });
          }
          return;
        }
        const driftRecord = sessionSummaryToDriftRecord(summary);
        if (driftRecord) instructionDriftTracker.recordSessionOutcome(driftRecord);
        saveRollups(
          readRollups((id) => id !== summary.sessionId && localSessionAggregator.isUnsaved(id)),
          'running',
        );
        const builtOwn = buildContribution(sources);
        const own = assertsIdentity
          ? builtOwn
          : {
              ...builtOwn,
              summary: { ...builtOwn.summary, sessionName: null, sessionNameSource: null },
            };
        // A usage-less share of a session this engine hasn't confirmed would
        // only restamp its end time, outranking the owner's earlier outcome.
        if (!assertsIdentity && !hasRecordedUsage(builtOwn.summary)) return;
        const rolledUp = rolledUpAtAdoption.get(summary.sessionId);
        const saved = saveOwnContribution({
          ...own,
          summary: {
            ...own.summary,
            taskCount:
              (localSessionAggregator.taskCountOf(summary.sessionId) ?? own.summary.taskCount) -
              (rolledUp?.taskCount ?? 0),
            qualityProxy: rolledUp
              ? subtractQualityProxyRawCounts(own.summary.qualityProxy, rolledUp.qualityProxy)
              : own.summary.qualityProxy,
          },
        });
        if (saved.kind === 'saved') {
          if (saved.retracted) costTracker.markRetracted();
          eventProcessor?.persistCountedIdsOfSavedSessions([summary.sessionId]);
        }
        // checkAndGenerateLastWeek() is idempotent (existsSync check before
        // any real work), so calling it on every periodic checkpoint too is
        // cheap — and necessary: it otherwise only ran on the clean-shutdown
        // path, so a SIGKILL (common in containers under memory pressure)
        // after a periodic write meant the weekly summary never ran for that
        // week at all.
        weeklySummaryGenerator?.checkAndGenerateLastWeek();
        if (opts?.periodic) {
          // Lightweight checkpoint: log at debug so the cadence stays quiet.
          logger.debug('Session checkpointed', { sessionId: summary.sessionId });
        } else {
          logger.info('Session saved', { sessionId: summary.sessionId });
        }
      } catch (err) {
        logger.warn('Failed to save session', { error: String(err) });
      }
    };

    const liftObserverCompleted = (sessionId: string): void => {
      try {
        if (sessionStore?.loadSession(sessionId)?.observerCompletedAt === undefined) return;
      } catch (err) {
        logger.warn('Failed to lift an observer-completed session', { error: String(err) });
        return;
      }
      persistSession?.({ periodic: true });
    };
    if (!isProvisional && !resolvedViaCwdOnly) liftObserverCompleted(currentSessionId);
    eventProcessor.start();

    // Checkpoint the in-progress session to local JSON every 30s so a non-clean
    // exit (crash / SIGKILL) loses at most ~30s of data instead of the whole
    // session. persistSession() no-ops for synthetic / provisional ids, so this
    // is safe to arm immediately. unref'd so it never keeps the process alive.
    const SESSION_PERSIST_INTERVAL_MS = getSessionPersistIntervalMs();
    sessionPersistInterval = setInterval(() => {
      // Engines of one session share its heartbeat, so each takes it once the engine it names exits.
      if (localStoreForShutdown) writeHeartbeat(localStoreForShutdown, true);
      // Skip while the live session id is an unconfirmed cwd-fallback guess —
      // see armPendingConfirmation's own comment. Persisting here would write
      // a real, non-synthetic checkpoint file under an identity that might
      // be corrected away moments later, orphaning the file on disk.
      if (pendingConfirmation) return;
      try {
        persistSession?.({ periodic: true });
      } catch (err) {
        logger.warn('Periodic session persist failed', { error: String(err) });
      }
    }, SESSION_PERSIST_INTERVAL_MS);
    sessionPersistInterval.unref?.();

    const isStdioWatcher = options.stdio === true;
    // The SubagentWatcher is the ONLY thing that feeds per-agent (subagent)
    // token cost into the CostTracker (via onSubagentTurn → subagentCostUsd).
    // With it off, a session's persisted/headline cost silently excludes ALL
    // subagent spend — which is the majority of agentic cost — so the dashboard
    // shows a per-session total far below the subagent breakdown rendered right
    // below it. It is therefore default-ON; set NR_AI_ENABLE_SUBAGENT_WATCHER=0
    // to opt out. In `--stdio` mode it is scoped to the parent session
    // (parentSessionId filter), so it only ever attributes that session's own
    // subagents — parent tokens (onTokenEvent, parent transcript) and subagent
    // tokens (onSubagentTurn, subagent transcripts) are disjoint, so there is no
    // double count. Unfiltered (`--local`), the heartbeat exclusion
    // (subagent-watcher.ts's discoverFiles) is what keeps it from racing a live
    // `--stdio` session's own scoped watcher over the same cursor files — see
    // that module's doc comment. The WorkflowWatcher stays engine-only: it has
    // no heartbeat exclusion, so running it unfiltered would reintroduce that
    // exact race for workflow transcripts.
    const subagentWatcherEnabled = process.env['NR_AI_ENABLE_SUBAGENT_WATCHER'] !== '0';
    const workflowWatcherEnabled = process.env['NR_AI_ENABLE_WORKFLOW_WATCHER'] === '1';
    // Unlike WorkflowWatcher, ParentTranscriptWatcher is not gated
    // by --stdio-vs-`--local` at all — see startWatchers() below for why. Do
    // not "fix" this to match WorkflowWatcher; that would reintroduce the exact
    // regression this divergence avoids.
    const parentTranscriptWatcherEnabled =
      process.env['NR_AI_ENABLE_PARENT_TRANSCRIPT_WATCHER'] !== '0';
    // CopilotUsageWatcher is the Copilot analog of ParentTranscriptWatcher
    // (token-exact cost from VS Code's Copilot debug logs) and follows the
    // same always-run rationale: it feeds the primary cost signal, so it is
    // gated only by its own opt-out. It no-ops cheaply when no VS Code
    // workspaceStorage dirs exist.
    const copilotUsageWatcherEnabled = process.env['NR_AI_ENABLE_COPILOT_USAGE_WATCHER'] !== '0';
    // CopilotAppUsageWatcher is the GitHub Copilot desktop app's analog of
    // CopilotUsageWatcher: token-exact cost, but read from the app's own
    // data.db SQLite store instead of a debug-log tail (the app has no
    // extensions/ mechanism to produce one — see copilot-app-adapter.ts).
    // Same always-run rationale as the other two: it feeds the primary cost
    // signal for that platform, so it is gated only by its own opt-out, and
    // it no-ops cheaply (a single existsSync) when data.db is absent.
    const copilotAppUsageWatcherEnabled =
      process.env['NR_AI_ENABLE_COPILOT_APP_USAGE_WATCHER'] !== '0';
    // CopilotSessionUsageWatcher tails the Copilot CLI's per-session event log: terminal and
    // VS Code agent-host sessions, which write no debug log. A call the SDK extension also sees counts once.
    const copilotSessionUsageWatcherEnabled =
      process.env['NR_AI_ENABLE_COPILOT_SESSION_USAGE_WATCHER'] !== '0';

    // One claimant per process, shared by every watcher that bills turns.
    const billedTurnLedger = new BilledTurnLedger({
      storagePath: config!.storagePath,
      retainDays: config!.retainSessionsDays,
    });

    // Construct + start the watchers for a given session id. In `--stdio` mode
    // the watchers filter discovered transcript dirs by `parentSessionId`; in
    // `--local` mode they run unfiltered (parentSessionId: undefined). Shared by
    // the initial startup call below and the async re-point call in the
    // provisional-session path so both produce identical wiring — see
    // repointWatchersToRealSession below.
    const startWatchers = (watcherSessionId: string): void => {
      // ParentTranscriptWatcher feeds parent-session token/cost tracking —
      // the primary cost signal, not a secondary one like subagent/workflow
      // cost. The old per-hook transcript scanner it replaces ran
      // unconditionally in every mode with zero coupling to --stdio-vs-`--local`;
      // gating this behind isStdioWatcher the same way WorkflowWatcher is
      // gated would mean a standalone `--local` deployment (no --stdio
      // sibling) goes from "buggy but nonzero" parent-cost tracking to
      // "exactly zero" by default — a real regression. So it always runs,
      // gated only by its own opt-out flag. Race-safety for "--stdio and
      // --local both alive for the same session" comes for free from the
      // same getActiveSessionIdsFromHeartbeats() exclusion SubagentWatcher's
      // unscoped discovery already uses.
      if (parentTranscriptWatcherEnabled) {
        activeParentTranscriptWatcher = new ParentTranscriptWatcher({
          storagePath: config!.storagePath,
          parentSessionId: isStdioWatcher ? watcherSessionId : undefined,
          localStore,
          ledger: billedTurnLedger,
        });
        activeParentTranscriptWatcher.start();
        logger.info('ParentTranscriptWatcher started', {
          parentSessionId: isStdioWatcher ? watcherSessionId : null,
        });
      }
      if (copilotUsageWatcherEnabled) {
        activeCopilotUsageWatcher = new CopilotUsageWatcher({
          storagePath: config!.storagePath,
          parentSessionId: isStdioWatcher ? watcherSessionId : undefined,
          localStore,
          ledger: billedTurnLedger,
        });
        activeCopilotUsageWatcher.start();
        logger.info('CopilotUsageWatcher started', {
          parentSessionId: isStdioWatcher ? watcherSessionId : null,
        });
      }
      if (copilotAppUsageWatcherEnabled) {
        activeCopilotAppUsageWatcher = new CopilotAppUsageWatcher({
          storagePath: config!.storagePath,
          parentSessionId: isStdioWatcher ? watcherSessionId : undefined,
          localStore,
        });
        activeCopilotAppUsageWatcher.start();
        logger.info('CopilotAppUsageWatcher started', {
          parentSessionId: isStdioWatcher ? watcherSessionId : null,
        });
      }
      if (copilotSessionUsageWatcherEnabled) {
        activeCopilotSessionUsageWatcher = new CopilotSessionUsageWatcher({
          storagePath: config!.storagePath,
          parentSessionId: isStdioWatcher ? watcherSessionId : undefined,
          localStore,
          ledger: billedTurnLedger,
        });
        activeCopilotSessionUsageWatcher.start();
        logger.info('CopilotSessionUsageWatcher started', {
          parentSessionId: isStdioWatcher ? watcherSessionId : null,
        });
      }
      if (subagentWatcherEnabled) {
        // Base options are mode-independent. The scoped extras are a single
        // ternary branch, not two independent fields, because the options
        // type makes `costSelfCheck` without `parentSessionId` a compile
        // error: the self-check compares this process's whole-tracker
        // subagent total against a re-parse of ONE session, and those are
        // the same population only while the watcher is filtered to that
        // session.
        const subagentWatcherBase = {
          storagePath: config!.storagePath,
          // Only meaningful when unfiltered (--local) — lets discoverFiles()
          // skip sessions that already have a live --stdio owner tailing them.
          localStore,
          ledger: billedTurnLedger,
          onTurnRead: (turn: SubagentTokenEvent) => {
            subagentAttribution.recordSubagentTurn(turn);
            if (turn.spawnToolUseId !== undefined) {
              skillActivationTracker.pinSubagent(turn.sessionId, turn.agentId, turn.spawnToolUseId);
            }
          },
        };
        activeSubagentWatcher = new SubagentWatcher(
          isStdioWatcher
            ? {
                ...subagentWatcherBase,
                parentSessionId: watcherSessionId,
                // Runtime cost-self-check: a drift > 5% surfaces as an
                // `AiObservabilityHealth { event: 'cost_self_check' }` event.
                // We compare like-with-like from two INDEPENDENT code paths
                // so a regression in either is caught:
                //   - trackedUsd: subagent cost the live CostTracker
                //     accumulated from the onSubagentTurn feed (the
                //     headline/persisted path), and
                //   - groundTruthUsd: an independent re-parse of the same
                //     session's subagent transcripts via SubagentTimelineStore
                //     (the trace path).
                // Both dedup streaming-duplicate lines by message.id, so a
                // healthy system reads ~0%; any divergence (e.g. one path
                // regressing on dedup or pricing) shows up as a real, non-zero
                // delta. Only meaningful in --stdio mode, where the watcher is
                // scoped to this one session.
                costSelfCheck: () => {
                  const trackedUsd = costTracker.getSubagentMetrics().subagentUsd;
                  let groundTruthUsd = trackedUsd;
                  try {
                    const tl = subagentTimelineInstance.getSubagentsForSession(watcherSessionId);
                    groundTruthUsd = tl.agents.reduce((sum, a) => sum + (a.usd ?? 0), 0);
                  } catch {
                    // On any re-parse error fall back to trackedUsd → 0% delta
                    // (no false alarm); the error is already surfaced via
                    // watcher health.
                    groundTruthUsd = trackedUsd;
                  }
                  return { trackedUsd, groundTruthUsd };
                },
              }
            : subagentWatcherBase,
        );
        activeSubagentWatcher.start();
        logger.info('SubagentWatcher started', {
          parentSessionId: isStdioWatcher ? watcherSessionId : null,
        });
      }
      // Engine-only: unlike SubagentWatcher, WorkflowWatcher has no heartbeat
      // exclusion, so running it unfiltered in --local would reintroduce the
      // same race for workflow transcripts.
      if (isStdioWatcher && workflowWatcherEnabled) {
        activeWorkflowWatcher = new WorkflowWatcher({
          storagePath: config!.storagePath,
          parentSessionId: watcherSessionId,
          getCostForRun: (runId) => costTracker.getCostForWorkflowRun(runId),
          getSubagentTokenSumForRun: (runId) => costTracker.getTokensForWorkflowRun(runId),
        });
        activeWorkflowWatcher.setOnRun((run) => {
          capturedNrIngest?.ingestScriptWorkflowRun(run);
        });
        activeWorkflowWatcher.setOnHealth((health) => {
          capturedNrIngest?.ingestObservabilityHealth(health);
        });
        activeWorkflowWatcher.start();
        logger.info('WorkflowWatcher started', { parentSessionId: watcherSessionId });
      }
    };

    // Re-point the watchers from a provisional `pending-<ts>` session id to the
    // resolved real session id. Neither SubagentWatcher nor WorkflowWatcher
    // exposes a parentSessionId setter (the filter is `private readonly`), so we
    // stop the provisionally-scoped instance and reconstruct it scoped to the
    // real id — mirroring the eventProcessor.replaceStore() hot-swap. Only the
    // watchers that were actually started get rebuilt.
    const repointWatchersToRealSession = (realSessionId: string): void => {
      if (activeParentTranscriptWatcher) {
        activeParentTranscriptWatcher.stop();
        activeParentTranscriptWatcher = null;
      }
      if (activeCopilotUsageWatcher) {
        activeCopilotUsageWatcher.stop();
        activeCopilotUsageWatcher = null;
      }
      if (activeCopilotAppUsageWatcher) {
        activeCopilotAppUsageWatcher.stop();
        activeCopilotAppUsageWatcher = null;
      }
      if (activeCopilotSessionUsageWatcher) {
        activeCopilotSessionUsageWatcher.stop();
        activeCopilotSessionUsageWatcher = null;
      }
      if (activeSubagentWatcher) {
        activeSubagentWatcher.stop();
        activeSubagentWatcher = null;
      }
      if (activeWorkflowWatcher) {
        activeWorkflowWatcher.stop();
        activeWorkflowWatcher = null;
      }
      startWatchers(realSessionId);
    };

    // Adopts `realId` as the live session id: swaps LocalStore, hot-swaps
    // the event processor's store, replaces the session span/task-span-
    // tracker, (re)constructs NrIngestManager, repoints the watchers, and
    // re-registers the full tool set. Used both for the initial pending ->
    // real transition and for a later correction (see
    // startPpidCorrectionWatch below) — safe to call more than once.
    const adoptRealSessionId = async (
      realId: string,
      opts?: { isCorrection?: boolean; source?: SessionIdSource },
    ): Promise<void> => {
      const staleId = sessionTraceId;
      const viaCwdOnly = opts?.source === 'cwd';
      if (opts?.isCorrection) {
        eventProcessor!.halt();
        localStoreForShutdown?.removeHeartbeat();
        if (sessionsInEngineShare.has(staleId)) {
          persistSession?.({ periodic: hasLiveOwningEngine(config!.storagePath, staleId) });
        }
        // A real correction means the previously-adopted id was wrong, and
        // anything these trackers accumulated or were seeded with under that
        // wrong id (ParentTranscriptWatcher backfill from an unrelated old
        // transcript, an ancestor adoption's checkpoint) belongs to nobody.
        // SessionTracker is cleared below through adoptSessionId(realId, ...,
        // isCorrection), which drops the wrong guess's counts and timeline.
        costTracker.reset(realId);
        modelUsageTracker.reset(realId);
        contextCompositionTracker.reset(realId);
        turnCostAttributor.reset(realId);
        taskDetector!.reset(realId);
        qualityProxyTracker.reset(realId);
        efficiencyScorer.reset(realId);
        budgetTracker.resetSession();
      }
      // Replace the current LocalStore with one scoped to the real id.
      const realLocalStore = new LocalStore(config!.storagePath, realId);
      realLocalStore.initialize();
      writeHeartbeat(realLocalStore, viaCwdOnly || opts?.source === 'ppid-ancestor');
      localStoreForShutdown = realLocalStore;
      try {
        realLocalStore.migrateLegacyBuffer();
      } catch (err) {
        logger.warn('Legacy buffer migration failed (continuing)', { error: String(err) });
      }

      for (const step of heldUntilAdoption.get(realId) ?? []) step();
      heldUntilAdoption.delete(realId);
      sessionTraceId = realId;
      localStore.setOwnIdPending(false);
      eventProcessor!.replaceStore(realLocalStore, false);
      localStore.removePendingMarker();

      sessionTracker!.adoptSessionId(
        realId,
        localSessionAggregator.recordsOf(realId),
        opts?.isCorrection,
      );
      // Now that the real id (and thus its transcript path) is known, resolve
      // and apply the authoritative name. On a correction this re-resolves
      // against the corrected id's own transcript, replacing any name derived
      // for the previously-adopted (wrong) id.
      applyAuthoritativeSessionName(realId);
      rolledUpAtAdoption.set(realId, {
        qualityProxy: localSessionAggregator.qualityOf(realId),
        taskCount: localSessionAggregator.taskCountOf(realId) ?? 0,
      });
      cwdGuessRolledUpWhilePending = viaCwdOnly ? rolledUpWhilePending(realId) : [];
      if (!viaCwdOnly) saveRollups(rolledUpWhilePending(realId), 'running');
      // Session thresholds fired so far belong to a conversation the engine
      // followed while pending, or to a wrong guess. The rehydrate below seeds
      // them again from the adopted session's saved total.
      budgetTracker.resetSession();
      // viaCwdOnly means this id came from the collision-prone cwd fallback
      // and hasn't been confirmed by the PPID breadcrumb yet — mirrors the
      // resolvedViaCwdOnly gate on the synchronous resolution path's own
      // eager-seed call. Seeding here would import a DIFFERENT session's
      // real cost/token total on an unconfirmed guess; the caller arms
      // startPpidCorrectionWatch right after this returns, whose
      // confirmation branch (ppidId === staleId) calls
      // rehydrateTrackersIfResumed itself once the guess is confirmed.
      if (!viaCwdOnly) {
        rehydrateTrackersIfResumed(realId);
        liftObserverCompleted(realId);
      }
      seedBudgetPeriods();

      try {
        saveObservedSessions('running', (id) =>
          opts?.isCorrection ? id === staleId : id !== realId,
        );
      } catch (err) {
        logger.warn('Failed to save observed sessions on adoption', { error: String(err) });
      }

      // Replace the span with a real-ID span. End the previous one first
      // (end() is a no-op if never started).
      if (config!.otlp.transport !== 'nr-events-api') {
        sessionSpan?.end(0, 0);
        taskSpanTracker?.closeAll();
        sessionSpan = new SessionSpan(realId, config!.developer, activePlatform.platformName);
        taskSpanTracker = new TaskSpanTracker();
        sessionSpan.start();
      }

      // Stop whatever NrIngestManager is already live before replacing it —
      // load-bearing on a second (correction) call; a no-op the first time,
      // since nrIngest is still undefined then.
      if (nrIngest) {
        await nrIngest.stop().catch((err) => {
          logger.warn('Failed to stop previous NrIngestManager during session id correction', {
            error: String(err),
          });
        });
      }

      if (config!.mode !== 'local') {
        nrIngest = new NrIngestManager({
          ...nrIngestOptionsFromConfig(config!),
          sessionTracker: sessionTracker!,
          localStore: realLocalStore,
          auditTrail,
          costTracker,
          efficiencyScorer,
          feedbackCollector,
          apiFailureTracker,
          retryDetector,
          gitEfficiencyTracker,
          turnCostAttributor,
          sessionTraceId: realId,
        });
        capturedNrIngest = nrIngest;
        nrIngest.start();
        sendHeldTasksOwnedBy(realId, nrIngest);
      }

      // Re-point the subagent/workflow watchers to the real session id. See
      // repointWatchersToRealSession's own comment above for why this is
      // necessary; a no-op if no watcher actually started.
      repointWatchersToRealSession(realId);

      // (Re-)register the full tool set — the second (correction) call
      // replaces the closures registered by the first, so every tool
      // handler observes the corrected sessionTraceId/nrIngestManager going
      // forward.
      const configFilePath = options.config ?? resolve(DEFAULT_STORAGE_PATH, 'config.json');
      const configSummary: ConfigSummary = {
        mode: config!.mode,
        developer: config!.developer,
        accountId: config!.accountId ?? null,
        licenseKeyMasked: config!.licenseKey ? maskCredential(config!.licenseKey) : null,
        nrApiKeyMasked: config!.nrApiKey ? maskCredential(config!.nrApiKey) : null,
        secretSources: config!.secretSources,
        region: config!.collectorHost ?? 'us',
        storagePath: config!.storagePath,
        dashboardUrl: `http://${config!.dashboard.host}:${config!.dashboard.port}`,
        configFilePath,
        companionMode: config!.companionMode,
        allowHeadlessInstall: config!.allowHeadlessInstall,
        companionModeSource: config!.companionModeSource,
        tiers: summarizeTiers(config!.tiers, config!.collectorHost),
        primaryTier: primaryTierName(config!.tiers),
      };
      registerTools(mcpServer!.server, {
        usageReports,
        headlessInstaller: buildHeadlessInstaller(),
        hookRecordedReports: hookRecordedReports(),
        sessionTracker: sessionTracker!,
        costTracker,
        budgetTracker,
        taskDetector: taskDetector!,
        antiPatternDetector,
        efficiencyScorer,
        feedbackCollector,
        skillOutcomeReporter,
        onTaskBoundary: markOwnTaskBoundary,
        sessionStore,
        weeklySummaryGenerator,
        trendAnalyzer,
        collaborationProfiler,
        claudeMdTracker,
        costPerOutcomeAnalyzer,
        recommendationEngine,
        contextWindowTracker,
        contextTracker,
        latencyTracker,
        taskCompletionTracker,
        modelUsageTracker,
        retryDetector,
        contextCompositionTracker,
        latencyDecompositionTracker,
        decisionTracker,
        instructionDriftTracker,
        toolSelectionScorer,
        toolCallBuffer: toolCallBufferAccessor,
        qualityProxyTracker,
        apiFailureTracker,
        sessionResumeTracker,
        turnCostAttributor,
        turnTracker,
        gitEfficiencyTracker,
        gitWorkspaceReporter,
        genericMcpAdapter,
        nrIngestManager: nrIngest,
        sessionTraceId: realId,
        sessionStartMs,
        accountId: config!.accountId,
        teamId: config!.teamId,
        projectId: config!.projectId,
        developer: config!.developer,
        nrApiKey: config!.nrApiKey,
        collectorHost: config!.collectorHost,
        configFilePath,
        digestWebhookUrlOverride: digestWebhookUrlOverride(config!),
        configSummary,
      });

      // The client cached tools/list during the pending window, when only the
      // health/install/config tools existed. Tell it to re-list now that the
      // full set is registered, or it keeps the pending three for the whole
      // connection.
      void mcpServer!.notifyToolListChanged();
    };

    // Arms a background watch for the ppid breadcrumb after an initial
    // resolution came from a breadcrumb other sessions can share: the cwd
    // fallback (see resolvedViaCwdOnly) or an ancestor's. If/when the ppid
    // breadcrumb later reports a DIFFERENT, more precise session id, corrects
    // the adoption via the same adoptRealSessionId() used for the pending ->
    // real transition. Only a cwd guess holds back checkpoints meanwhile: an
    // ancestor adoption was already seeded and checkpointed.
    // Whether an ancestor adoption still needs our own hooks' breadcrumb to
    // confirm it. An ancestor one level above our ppid is the host that ran
    // `npx`, whose own hooks wrote it, but only behind an `npm exec` wrapper:
    // otherwise it is whatever launched us, which other sessions may share.
    // A failed lookup counts as confirmed: that is what an adoption was
    // before it needed confirming.
    const ancestorNeedsConfirmation = (depth: number | undefined): boolean => {
      if (depth !== 1) return true;
      const lookup = readParentAndCommand(process.ppid);
      return lookup !== null && !isNpmExecWrapper(lookup.command);
    };
    const startPpidCorrectionWatch = (
      staleId: string,
      source: 'cwd' | 'ppid-ancestor',
      readsParentLevel = true,
    ): void => {
      if (source === 'cwd') armPendingConfirmation(() => seedCwdGuessFromRollup(staleId));
      ppidCorrectionAbort = new AbortController();
      // Guards against both watches below firing: in practice only one ever
      // can (see the win32 branch's own comment), but a shared flag makes
      // that a documented invariant rather than an accident of timing.
      let corrected = false;
      let activityListener: typeof staleIdActivity = null;
      void watchPpidBreadcrumb({
        writers: breadcrumbWriters,
        storagePath: config!.storagePath,
        signal: ppidCorrectionAbort.signal,
        ...(readsParentLevel
          ? {
              includeParentOfPpid: true as const,
              staleId,
              onParentLevelConfirmed: () => {
                if (unconfirmedAncestorId === staleId) unconfirmedAncestorId = undefined;
              },
              subscribeToStaleIdActivity: (onActivity: () => void) => {
                activityListener = { staleId, onActivity };
                staleIdActivity = activityListener;
              },
            }
          : { includeParentOfPpid: false as const }),
      })
        .then(async (ppidId) => {
          if (ppidCorrectionAbort?.signal.aborted || corrected) return;
          if (ppidId === staleId) {
            // The guess turned out to be correct, as confirmed by our own
            // ppid's breadcrumb: the watch never resolves to staleId from an
            // ancestor, whose breadcrumb may be a co-located session's. No
            // reason to keep suppressing checkpoints. A cwd guess was NOT
            // seeded eagerly (see the resolvedViaCwdOnly gate on
            // rehydrateTrackersIfResumed's first call site) because it wasn't
            // confirmed yet, so seed it now. An ancestor adoption already was,
            // and rehydrateTrackersIfResumed seeds each id once.
            seedCwdGuess(staleId);
            refreshPriorCostBaseline();
            if (localStoreForShutdown) writeHeartbeat(localStoreForShutdown, false);
            clearPendingConfirmation();
            unconfirmedAncestorId = undefined;
            return;
          }
          corrected = true;
          logger.info('Correcting the adopted session id from PPID breadcrumb', {
            source,
            staleId,
            correctedId: ppidId,
          });
          await adoptRealSessionId(ppidId, { isCorrection: true });
          clearPendingConfirmation();
          unconfirmedAncestorId = undefined;
        })
        .catch((err) => {
          if (!ppidCorrectionAbort?.signal.aborted) {
            logger.warn('PPID correction watch failed', { error: String(err) });
            unconfirmedAncestorId = undefined;
          }
          clearPendingConfirmation();
        })
        .finally(() => {
          if (staleIdActivity === activityListener) staleIdActivity = null;
        });

      // On native Windows the ppid breadcrumb above never matches (see #686
      // and watchCwdBreadcrumbForCorrection's own doc comment), so the watch
      // just started is a permanent no-op there. Also watch the cwd
      // breadcrumb directly, sharing the same abort controller so shutdown
      // cancels both.
      if (process.platform === 'win32') {
        void watchCwdBreadcrumbForCorrection({
          staleId,
          writers: breadcrumbWriters,
          storagePath: config!.storagePath,
          signal: ppidCorrectionAbort.signal,
        })
          .then(async (cwdId) => {
            if (ppidCorrectionAbort?.signal.aborted || corrected) return;
            corrected = true;
            await adoptRealSessionId(cwdId, { isCorrection: true });
            clearPendingConfirmation();
          })
          .catch((err) => {
            if (!ppidCorrectionAbort?.signal.aborted) {
              logger.warn('Windows cwd correction watch failed', { error: String(err) });
            }
          });
      }
    };

    startWatchers(sessionTraceId);

    if (options.stdio) {
      // Wire audit trail into resource handlers (was undefined at createServer() time).
      // Same instance is shared with the DashboardServer and NrIngestManager so all
      // three see the same audit log.
      mcpServer!.auditTrailManager = auditTrail;

      if (isProvisional) {
        // Dashboard is already live. Register pending tools so the MCP can
        // respond to health/config requests while the real session ID resolves.
        const pendingConfigFilePath =
          options.config ?? resolve(DEFAULT_STORAGE_PATH, 'config.json');
        let unstampedHook = false;
        registerPendingTools(mcpServer!.server, {
          usageReports,
          unstampedHookEngine: () => (unstampedHook ? activePlatform.platformName : undefined),
          sessionStartMs: Date.now(),
          developer: config.developer,
          configSummary: {
            mode: config.mode,
            developer: config.developer,
            accountId: config.accountId ?? null,
            licenseKeyMasked: config.licenseKey ? maskCredential(config.licenseKey) : null,
            nrApiKeyMasked: config.nrApiKey ? maskCredential(config.nrApiKey) : null,
            secretSources: config.secretSources,
            region: config.collectorHost ?? 'us',
            storagePath: config.storagePath,
            dashboardUrl: `http://${config.dashboard.host}:${config.dashboard.port}`,
            configFilePath: pendingConfigFilePath,
            companionMode: config.companionMode,
            allowHeadlessInstall: config.allowHeadlessInstall,
            companionModeSource: config.companionModeSource,
            tiers: summarizeTiers(config.tiers, config.collectorHost),
            primaryTier: primaryTierName(config.tiers),
          },
          // A Claude Code session with no hooks never resolves, so this is
          // where the opt-in install has to work. Other stdio clients have no
          // Claude Code hooks to install or report missing.
          ...(activePlatform instanceof ClaudeCodeAdapter && {
            hooksInstalledFn: () => areHooksInstalledAtAnyScope(),
            headlessInstaller: buildHeadlessInstaller(),
          }),
          hookRecordedReports: hookRecordedReports(),
        });
        sessionResolutionAbort = new AbortController();
        let resolution: { source: SessionIdSource; depth?: number } | undefined;
        void (async () => {
          try {
            const realId = await resolveSessionId({
              storagePath: config!.storagePath,
              signal: sessionResolutionAbort!.signal,
              writers: breadcrumbWriters,
              onResolutionSource: (info) => {
                resolution = info;
              },
              onUnstampedHook: () => {
                unstampedHook = true;
              },
            });

            // Guard against a shutdown that fired while we were awaiting —
            // the signal is aborted but no exception was thrown (e.g. the
            // resolver returned successfully just before abort was set).
            if (sessionResolutionAbort?.signal.aborted) {
              logger.info('Session ID resolution aborted by shutdown (post-await guard)');
              return;
            }

            // Adopt the real session ID. This is not a correction, so the
            // tracker keeps the counts it has. Skip the
            // eager cost/token seed for a cwd-resolved id (see viaCwdOnly's
            // doc comment there) — startPpidCorrectionWatch below seeds it
            // once confirmed, exactly like the synchronous resolution path.
            // Set before adopting: adoption itself saves (liftObserverCompleted).
            if (
              resolution?.source === 'ppid-ancestor' &&
              ancestorNeedsConfirmation(resolution.depth)
            ) {
              unconfirmedAncestorId = realId;
            }
            await adoptRealSessionId(realId, { source: resolution?.source });

            logger.info('Session ID resolved, full initialization complete', {
              sessionTraceId: realId,
            });

            // The ppid breadcrumb is precise; the cwd and ancestor ones are
            // not, so they arm the correction watch. An ancestor hit one level
            // above our ppid is the slot the watch's parent level reads, so a
            // later change there is the host switching sessions.
            if (resolution?.source === 'cwd' || resolution?.source === 'ppid-ancestor') {
              startPpidCorrectionWatch(realId, resolution.source, resolution.depth !== 1);
            }
          } catch (err) {
            // Use the signal's own aborted flag rather than matching the error
            // message string — robust against future changes to the throw site.
            if (sessionResolutionAbort?.signal.aborted) {
              logger.info('Session ID resolution aborted by shutdown');
              return;
            }
            logger.error('Session ID resolution failed; shutting down', { error: String(err) });
            await shutdown();
          }
        })();
      } else {
        // Session ID resolved synchronously — proceed as normal.
        const configFilePath = options.config ?? resolve(DEFAULT_STORAGE_PATH, 'config.json');
        const configSummary: ConfigSummary = {
          mode: config.mode,
          developer: config.developer,
          accountId: config.accountId ?? null,
          licenseKeyMasked: config.licenseKey ? maskCredential(config.licenseKey) : null,
          nrApiKeyMasked: config.nrApiKey ? maskCredential(config.nrApiKey) : null,
          secretSources: config.secretSources,
          region: config.collectorHost ?? 'us',
          storagePath: config.storagePath,
          dashboardUrl: `http://${config.dashboard.host}:${config.dashboard.port}`,
          configFilePath,
          companionMode: config.companionMode,
          allowHeadlessInstall: config.allowHeadlessInstall,
          companionModeSource: config.companionModeSource,
          tiers: summarizeTiers(config.tiers, config.collectorHost),
          primaryTier: primaryTierName(config.tiers),
        };
        registerTools(mcpServer!.server, {
          usageReports,
          headlessInstaller: buildHeadlessInstaller(),
          hookRecordedReports: hookRecordedReports(),
          sessionTracker,
          costTracker,
          budgetTracker,
          taskDetector,
          antiPatternDetector,
          efficiencyScorer,
          feedbackCollector,
          skillOutcomeReporter,
          onTaskBoundary: markOwnTaskBoundary,
          sessionStore,
          weeklySummaryGenerator,
          trendAnalyzer,
          collaborationProfiler,
          claudeMdTracker,
          costPerOutcomeAnalyzer,
          recommendationEngine,
          contextWindowTracker,
          contextTracker,
          latencyTracker,
          taskCompletionTracker,
          modelUsageTracker,
          retryDetector,
          contextCompositionTracker,
          latencyDecompositionTracker,
          decisionTracker,
          instructionDriftTracker,
          toolSelectionScorer,
          toolCallBuffer: toolCallBufferAccessor,
          qualityProxyTracker,
          apiFailureTracker,
          sessionResumeTracker,
          turnCostAttributor,
          turnTracker,
          gitEfficiencyTracker,
          gitWorkspaceReporter,
          genericMcpAdapter,
          nrIngestManager: nrIngest,
          sessionTraceId,
          sessionStartMs,
          accountId: config.accountId,
          teamId: config.teamId,
          projectId: config.projectId,
          developer: config.developer,
          nrApiKey: config.nrApiKey,
          collectorHost: config.collectorHost,
          configFilePath,
          digestWebhookUrlOverride: digestWebhookUrlOverride(config),
          configSummary,
        });

        // Harmless if the client hasn't listed yet, and necessary if it listed
        // in the window between connectStdio() and this call.
        void mcpServer!.notifyToolListChanged();

        nrIngest?.start();
        logger.info('Server running on stdio transport');
        // stdin 'end' and 'error' handlers are registered immediately after
        // connectStdio() above so shutdown fires even during session-ID resolution.

        // resolvedViaCwdOnly means the eager setup above adopted a session
        // id from the collision-prone cwd fallback (see its declaration).
        // Arm the same background correction watch used on the pending
        // path — this eager path otherwise has no correction mechanism at
        // all once initialization completes.
        if (resolvedViaCwdOnly) {
          startPpidCorrectionWatch(sessionTraceId, 'cwd');
        }
      }
    } else {
      // nrIngest is only constructed above when config.mode !== 'local' (see
      // the try/catch at this branch's start) — i.e. only when real
      // credentials are configured. Starting it here is what actually lets
      // --local forward the unowned sessions it drains (see the comment on
      // that try/catch): constructing NrIngestManager alone queues events
      // in memory but never sends them until .start() runs its harvest loop.
      nrIngest?.start();
      logger.info('Server running in local dashboard mode (Ctrl+C to stop)');
      // DashboardServer HTTP listener keeps the process alive.
      // SIGINT/SIGTERM are handled by the global shutdown handler registered above.
    }
  } else {
    // Proxy mode: start HTTP proxy server that forwards to upstream MCP servers
    const config = loadConfigOrDie(options);

    if (!config.enabled) {
      logger.info('Server disabled via config — exiting');
      process.exit(0);
    }

    if (config.proxyUpstreams.length === 0) {
      logger.error(
        'No proxy upstreams configured. Either use --stdio for direct MCP mode ' +
          'or configure proxyUpstreams in the config file.',
      );
      process.exit(1);
    }

    // Proxy mode has no Claude Code session to resolve; use a deterministic
    // identifier instead of randomUUID so we don't fabricate something that
    // looks like a real session id.
    const sessionTraceId = `proxy-${Date.now()}`;

    // Mirror the --stdio/--local gate above: mode: 'local' means no cloud
    // egress by design, so no NrIngestManager is constructed and the proxy
    // callbacks stay local-log-only. For 'cloud'/'both', loadConfigOrDie()
    // has already guaranteed licenseKey is set (config.ts's
    // load-time validation), so this mirrors that guard rather than
    // re-deriving it.
    if (config.mode !== 'local') {
      const configOptions = nrIngestOptionsFromConfig(config);
      // Unscoped LocalStore (mirrors --local mode) — proxy mode multiplexes
      // many concurrent clients, so there's no single session id to scope a
      // buffer file to. Passing it into NrIngestManager gives AuditTrailManager
      // a disk backing so the security audit log is actually persisted for
      // proxied traffic instead of silently living in memory only.
      const proxyLocalStore = new LocalStore(config.storagePath);
      proxyLocalStore.initialize();

      // Proxy mode never constructs a HookEventProcessor, so nothing ever
      // calls recordFailure() on this instance (StopFailure is a Claude
      // Code-side hook, not something proxied traffic can surface) — passed
      // in anyway so NrIngestManager's emitMetrics() call is uniform across
      // modes, legitimately reporting zero failures rather than being asked
      // to handle a missing tracker.
      const apiFailureTracker = new ApiFailureTracker();

      nrIngest = new NrIngestManager({
        ...configOptions,
        sessionTracker: new SessionTracker(sessionTraceId),
        localStore: proxyLocalStore,
        apiFailureTracker,
        sessionTraceId,
        // Proxy mode has no single coherent session — sessionTracker above is
        // never fed per-client activity, so the ai.session.* gauges would
        // otherwise report one process-wide fake session (e.g. a week-long
        // proxy process reporting duration_ms≈604800000 with file-activity
        // counts stuck at 0). Real per-client attribution instead flows
        // through ProxyToolCallRecord.sessionId (see ProxyManager.resolveSessionId).
        trackSessionGauges: false,
      });
      nrIngest.start();
    }

    const { onToolCall, onRequest } = buildProxyTelemetryCallbacks(nrIngest);

    proxyManager = new ProxyManager({
      port: config.port,
      onToolCall,
      onRequest,
      otlpReceiverEnabled: config.otlp.receiverEnabled,
      otlpReceiverPort: config.otlp.receiverPort,
      otlpReceiverBindAddress: config.otlp.receiverBindAddress,
      otlpForwardEndpoint: config.otlp.forwardEndpoint,
      otlpForwardHeaders: config.otlp.forwardHeaders,
      otlpEnrichmentAttributes: {
        'ai.session.id': sessionTraceId,
        'ai.developer': config.developer,
        ...(config.projectId && { 'ai.project_id': config.projectId }),
        ...(config.teamId && { 'ai.team_id': config.teamId }),
      },
    });

    for (const upstream of config.proxyUpstreams) {
      proxyManager.registerUpstream(upstream);
    }

    try {
      await proxyManager.start();
    } catch (err) {
      logger.error('Failed to start proxy server', { error: String(err) });
      await proxyManager.stop().catch(() => {});
      throw err;
    }
    logger.info('Proxy server running', {
      port: config.port,
      upstreams: proxyManager.getUpstreamNames(),
    });
  }
}

/**
 * Read the rules file from disk, validate it via `parseLocalAlertRules`,
 * and call `engine.loadRules()` with the valid subset. Invalid entries are
 * logged and skipped — one bad rule does not disable the engine. Failures
 * to read or parse the file (e.g. it doesn't exist on first boot, or is
 * mid-write during a watch reload) are non-fatal: the engine simply keeps
 * its previous rule set in that case.
 */
function loadAlertRulesFromDisk(engine: LocalAlertEngine, rulesPath: string): void {
  try {
    let raw: string;
    try {
      raw = readFileSync(rulesPath, 'utf-8');
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') {
        logger.info('Alert rules file not found; engine running with no rules', { rulesPath });
        engine.loadRules([]);
        return;
      }
      throw err;
    }
    let json: unknown;
    try {
      json = JSON.parse(raw);
    } catch (err) {
      logger.warn('Alert rules file has invalid JSON; keeping previous rules', {
        rulesPath,
        error: String(err),
      });
      return;
    }
    const { valid, invalid } = parseLocalAlertRules(json);
    if (invalid.length > 0) {
      logger.warn('Some alert rules failed validation', {
        invalidCount: invalid.length,
        validCount: valid.length,
      });
    }
    engine.loadRules(valid);
    logger.info('Alert rules loaded', { rulesPath, count: valid.length });
  } catch (err) {
    logger.warn('Failed to load alert rules from disk', {
      rulesPath,
      error: String(err),
    });
  }
}

// Only run main() when executed directly (not when imported for testing).
// Resolve symlinks so this also matches when invoked via the `preflight` bin link.
const resolvedArgv1 = (() => {
  try {
    return realpathSync(process.argv[1]);
  } catch {
    return process.argv[1];
  }
})();
if (resolvedArgv1 && /index\.[jt]s$/.test(resolvedArgv1)) {
  main().catch((err: unknown) => {
    logger.error('Fatal error', { error: String(err) });
    process.exit(1);
  });
}
