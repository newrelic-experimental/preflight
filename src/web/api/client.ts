import type { ReportedSpendPeriod, ResolvedReportedSpend } from '../../lib/reported-spend.js';

// Distinct error class for 404 responses so callers can treat
// "feature unavailable" differently from a real server error. Used by the
// recent-alerts panel: in cloud mode the alert engine is not constructed,
// so /api/alerts/recent returns 404 — the UI must render an empty state,
// not a permanent red error banner.
export class NotFoundError extends Error {
  constructor(path: string) {
    super(`Not found: ${path}`);
    this.name = 'NotFoundError';
  }
}

// Distinct error class for 503 responses: the server has the route but not its
// backing feature wired (e.g. the experimental artifact index while it is off).
export class UnavailableError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'UnavailableError';
  }
}

async function getJson<T>(path: string, signal?: AbortSignal): Promise<T> {
  const res = await fetch(path, { signal });
  if (res.status === 404) throw new NotFoundError(path);
  if (res.status === 503) {
    throw new UnavailableError(`${res.status} ${res.statusText} for ${path}`);
  }
  if (!res.ok) throw new Error(`${res.status} ${res.statusText} for ${path}`);
  return (await res.json()) as T;
}

export interface HealthResponse {
  readonly ok: boolean;
  readonly uptime: number;
  readonly version: string;
  readonly latestVersion: string | null;
  readonly updateAvailable: boolean;
}

export const fetchHealth = (signal?: AbortSignal): Promise<HealthResponse> =>
  getJson<HealthResponse>('/api/health', signal);

export interface AntiPattern {
  readonly type: 'thrashing' | 're_reading' | 'stuck_loop' | 'blind_editing' | 'over_delegation';
  readonly file?: string;
  readonly command?: string;
  readonly bashCategory?: string;
  readonly iterations?: number;
  readonly readCount?: number;
  readonly repeatCount?: number;
  readonly editCount?: number;
  readonly agentCount?: number;
  readonly suggestion: string;
}

// Which source produced a session's display name, mirroring the server's
// SessionNameSource (src/hooks/session-resolver.ts). Declared locally so the
// web bundle never imports server code; keep the union in sync with the server.
export type SessionNameSource = 'user' | 'ai-title' | 'auto' | 'cwd';

// Real server type also has `sessionId`/`sessionName`/`liveSessions`/many more
// counters (see SessionTracker.getMetrics() + efficiencyScore/liveSessions
// added by the route). Declared fully so every current and future consumer
// gets full field access without re-casting.
export interface SessionCurrentResponse {
  readonly sessionId: string;
  readonly sessionName: string | null;
  // Lets the UI distinguish an authoritative user/ai-title/auto name from a
  // cwd-basename fallback (null when unnamed). Matches session_name_source in
  // the MCP tool response and the persisted summaries.
  readonly sessionNameSource: SessionNameSource | null;
  readonly sessionStartTime: number;
  readonly sessionDurationMs: number;
  readonly toolCallCount: number;
  readonly toolCallCountByTool: Record<string, number>;
  readonly toolDurationMsByTool: Record<
    string,
    { count: number; sum: number; min: number; max: number; p95: number }
  >;
  readonly toolSuccessRate: number | null;
  readonly toolSuccessRateByTool: Record<string, number>;
  readonly toolErrorCount: number;
  readonly toolErrorsByType: Record<string, number>;
  readonly uniqueFilesRead: number;
  readonly uniqueFilesWritten: number;
  readonly bashCommandsRun: number;
  readonly bashExitCodes: Record<string, number>;
  readonly bashCallsByCategory: Record<string, number>;
  readonly searchQueries: number;
  readonly toolCallTimeline: ReadonlyArray<{
    timestamp: number;
    toolName: string;
    durationMs: number | null;
    success: boolean;
  }>;
  readonly timelineTruncated: boolean;
  readonly timelineEntryCount: number;
  readonly efficiencyScore: number | null;
  readonly liveSessions: string[];
}

export interface LatencyPercentiles {
  readonly p50: number;
  readonly p95: number;
  readonly p99: number;
  readonly min: number;
  readonly max: number;
  readonly count: number;
}

export interface ReplayTimelineEntry {
  readonly timestamp: number;
  readonly toolName: string;
  readonly durationMs: number | null;
  readonly success: boolean;
  readonly filePath?: string;
  readonly command?: string;
  readonly isTestCommand?: boolean;
  readonly isBuildCommand?: boolean;
  readonly isLintCommand?: boolean;
  readonly errorType?: string;
  readonly agentId?: string;
  readonly skillName?: string;
  readonly agentType?: string;
}

export interface AntiPatternSegment {
  readonly type: string;
  readonly startIndex: number;
  readonly endIndex: number;
  readonly iterations: number;
  readonly target: string;
  readonly severity: 'warning' | 'critical';
  readonly agentId?: string;
  readonly agentScoped?: boolean;
}

export interface SessionReplayResponse {
  readonly sessionId: string;
  readonly timeline: ReplayTimelineEntry[];
  readonly segments: AntiPatternSegment[];
  readonly worstSegment: AntiPatternSegment | null;
}

// Mirrors src/metrics/session-status.ts's SessionStatus.
export type SessionStatus = 'needs_input' | 'ready_for_review' | 'working' | 'completed';

export interface TodayAggregateResponse {
  readonly toolCallCount: number;
  readonly totalCostUsd: number;
  readonly unpricedByModel?: Readonly<
    Record<string, { readonly calls: number; readonly tokens: number }>
  >;
  readonly estimatedByModel?: Readonly<
    Record<
      string,
      { readonly calls: number; readonly tokens: number; readonly estimatedFrom: string }
    >
  >;
  readonly antiPatternCount: number;
  readonly avgDurationMs: number;
  readonly sessionCount: number;
  readonly sparkline: {
    readonly startTimestamp: number;
    readonly bucketSizeMs: number;
    readonly points: readonly number[];
  };
  // Subagent spend rollup, served by the aggregate
  // endpoint. These are the source of truth for the "subagent spend" KPI:
  // the liveStore equivalents (useSubagentStats) are only populated by SSE
  // frames that aren't emitted server-side yet, so they stay 0.
  readonly subagentUsd?: number;
  readonly subagentTurnCount?: number;
  readonly workflowRunCount?: number;
  readonly avgEfficiencyScore?: number | null;
  readonly forecastEndOfDayUsd?: number | null;
  readonly latency?: {
    readonly overall: LatencyPercentiles | null;
    readonly byTool: Readonly<Record<string, LatencyPercentiles | null>>;
  };
  readonly cacheHealth?: {
    readonly status: 'no_cache_activity' | 'needs_attention' | 'can_improve' | 'excellent';
    readonly cacheHitRatePct: number | null;
    readonly totalCacheReadTokens: number;
    readonly totalCacheCreationTokens: number;
    readonly totalSavingsUsd: number;
  };
  readonly sessionStatus?: {
    readonly counts: Record<SessionStatus, number>;
    readonly sessionIds: Record<SessionStatus, readonly string[]>;
  };
}

// /api/sessions returns a heterogeneous mix of full persisted session
// summaries and small live-session stub objects (see the route handler at
// api-handler.ts:911) — only sessionId is guaranteed present on every item.
export interface SessionListEntry {
  readonly sessionId: string;
  readonly sessionName?: string | null;
  readonly startTime?: number;
  readonly endTime?: number;
  readonly durationMs?: number;
  readonly toolCallCount?: number;
  readonly estimatedCostUsd?: number | null;
  readonly antiPatterns?: Array<{
    readonly type: string;
    readonly file?: string;
    readonly command?: string;
    readonly iterations?: number;
    readonly readCount?: number;
    readonly repeatCount?: number;
    readonly editCount?: number;
    readonly agentCount?: number;
  }>;
  readonly model?: string | null;
  readonly modelBreakdown?: Readonly<Record<string, { readonly requestCount?: number }>>;
  readonly toolSuccessRate?: number | null;
  readonly efficiencyScore?: number | null;
  readonly tokensInput?: number;
  readonly tokensOutput?: number;
  readonly tokensCacheRead?: number;
  readonly tokensCacheCreation?: number;
  readonly tokensThinking?: number;
  /** Absent on live-session stub entries (see this interface's docstring) —
   *  only persisted full summaries carry it. Powers the Git Efficiency tab's
   *  "view sessions for this repo" deep link. */
  readonly repoName?: string | null;
}

export interface LiveSessionEntry {
  readonly sessionId: string;
  readonly sessionName: string | null;
  readonly startTime: number;
  readonly lastActivity: number;
}

export interface CostBreakdown {
  readonly inputUsd: number;
  readonly outputUsd: number;
  readonly thinkingUsd: number;
  readonly cacheReadUsd: number;
  readonly cacheCreationUsd: number;
  readonly totalUsd: number;
  readonly savingsFromCacheUsd: number;
}

export interface CostMetrics {
  readonly sessionTotalCostUsd: number | null;
  readonly costByModel: Record<string, number>;
  readonly costPerLineOfCode: number | null;
  readonly costPerFileModified: number | null;
  readonly costPerMillionTokens: number | null;
  readonly model: string | null;
  readonly totalInputTokens: number;
  readonly totalOutputTokens: number;
  readonly totalThinkingTokens: number;
  readonly totalCacheReadTokens: number;
  readonly totalCacheCreationTokens: number;
  readonly cacheHitRate: number | null;
  readonly totalCacheSavingsUsd: number;
  readonly reportCount: number;
  readonly estimationCount: number;
  readonly latestCostBreakdown: CostBreakdown | null;
}

export interface CostForecast {
  readonly elapsedMs: number;
  readonly spentUsd: number;
  readonly rateUsdPerMs: number;
  readonly forecastEndOfDayUsd: number | null;
  readonly forecastEndOfWeekUsd: number | null;
  readonly forecastSessionEndUsd: number | null;
  readonly confidenceNote: string;
  readonly heldReason?: string | null;
}

export interface CostResponse {
  readonly cost: CostMetrics;
  readonly forecast: CostForecast | null;
  readonly sessionTodayUsd: number | null;
}

export const fetchSessionCurrent = (signal?: AbortSignal): Promise<SessionCurrentResponse> =>
  getJson<SessionCurrentResponse>('/api/session/current', signal);
export const fetchSessionsList = (limit = 50, signal?: AbortSignal): Promise<SessionListEntry[]> =>
  getJson<SessionListEntry[]>(`/api/sessions?limit=${limit}`, signal);
export const fetchSessionsByIds = (
  ids: readonly string[],
  signal?: AbortSignal,
): Promise<SessionListEntry[]> =>
  getJson<SessionListEntry[]>(`/api/sessions?ids=${ids.map(encodeURIComponent).join(',')}`, signal);
// Cross-session aggregate KPIs for the Today view.
export const fetchTodayAggregate = (signal?: AbortSignal): Promise<TodayAggregateResponse> =>
  getJson<TodayAggregateResponse>('/api/sessions/today/aggregate', signal);
// Currently-live session list (for the Today selector to default to the
// most-recently-active session).
export const fetchLiveSessions = (signal?: AbortSignal): Promise<LiveSessionEntry[]> =>
  getJson<LiveSessionEntry[]>('/api/sessions/live', signal);
// /api/sessions/:id returns one of three shapes depending on session state:
// a persisted session record, a live session owned by this dashboard's own
// SessionTracker, or a live session tracked by LiveSessionRegistry but owned
// by a different concurrent server (see api-handler.ts's dynamic route
// matcher). All fields below are optional except sessionId, which is the
// only field guaranteed present across all three shapes.
export interface SessionDetail {
  readonly sessionId: string;
  readonly sessionName?: string | null;
  readonly toolCallCount?: number;
  readonly durationMs?: number;
  readonly estimatedCostUsd?: number | null;
  readonly model?: string | null;
  // Per-model request/token/cost counters for this session. Present when the
  // session used one or more models — when it used more than one (a
  // mid-session model switch, e.g. via /model), `model` above only reflects
  // whichever model was current at read time, so the UI should prefer this
  // for display when it has more than one key.
  readonly modelBreakdown?: Readonly<
    Record<
      string,
      {
        readonly requestCount: number;
        readonly totalInputTokens: number;
        readonly totalOutputTokens: number;
        readonly totalCostUsd: number;
        readonly totalCacheReadTokens: number;
        readonly totalCacheCreationTokens: number;
        readonly totalThinkingTokens: number;
      }
    >
  >;
  readonly outcome?: string;
  readonly toolBreakdown?: Record<string, number>;
  readonly filesRead?: string[];
  readonly filesModified?: string[];
  readonly antiPatterns?: Array<{
    readonly type: string;
    readonly file?: string;
    readonly command?: string;
    readonly iterations?: number;
    readonly readCount?: number;
    readonly repeatCount?: number;
    readonly editCount?: number;
    readonly agentCount?: number;
  }>;
  readonly timeline?: ReadonlyArray<ReplayTimelineEntry>;
  readonly linesAdded?: number;
  readonly linesRemoved?: number;
  readonly tokensInput?: number;
  readonly tokensOutput?: number;
  readonly tokensCacheRead?: number;
  readonly tokensCacheCreation?: number;
  // Mirrors SessionAttribution (src/storage/types.ts, not importable).
  readonly attribution?: {
    readonly buckets: Partial<
      Record<'tool' | 'skill' | 'subagent', Record<string, AttributionBucket>>
    >;
    readonly highContextCostUsd: number;
    readonly apiDurationMs: number | null;
  };
  readonly qualityProxy?: {
    readonly diffApplyRate: number | null;
    readonly testPassRate: number | null;
    readonly backtrackCount: number;
    readonly selfCorrectionCount: number;
  };
  readonly toolSelectionScore?: {
    readonly score: number;
    readonly redundantReadCount: number;
    readonly repeatedFailureCount: number;
    readonly unusedOutputCount: number;
  };
}

export const fetchSessionDetail = (id: string, signal?: AbortSignal): Promise<SessionDetail> =>
  getJson<SessionDetail>(`/api/sessions/${encodeURIComponent(id)}`, signal);
export const fetchCost = (signal?: AbortSignal): Promise<CostResponse> =>
  getJson<CostResponse>('/api/cost', signal);
export const fetchAntiPatterns = (signal?: AbortSignal): Promise<AntiPattern[]> =>
  getJson<AntiPattern[]>('/api/anti-patterns', signal);

export interface ComputeWasteResponse {
  readonly total_tokens_wasted: number;
  readonly retry_tokens_wasted: number;
  readonly anti_pattern_tokens_wasted: number;
  readonly breakdown: ReadonlyArray<{
    readonly type: string;
    readonly tokens_wasted: number;
    readonly instances: number;
  }>;
  // Attributes retry_tokens_wasted back to the session(s) that caused it —
  // anti-pattern waste has no per-session attribution yet, so this only ever
  // covers the retry portion. Sorted descending by tokens_wasted.
  readonly by_session: ReadonlyArray<{
    readonly session_id: string;
    readonly tokens_wasted: number;
    readonly alert_count: number;
  }>;
  readonly status: 'clean' | 'moderate' | 'needs_attention';
}

export const fetchComputeWaste = (signal?: AbortSignal): Promise<ComputeWasteResponse> =>
  getJson<ComputeWasteResponse>('/api/compute-waste', signal);

export interface DecisionBranchEntry {
  readonly turnNumber: number;
  readonly timestamp: number;
  readonly reasoning: string;
  readonly chosenAction: string;
  readonly toolName: string | null;
  readonly outcome: 'unknown' | 'success' | 'failure';
  readonly nextToolSuccess: boolean | null;
  readonly sessionSucceeded: boolean | null;
}

export interface DecisionTreeResponse {
  readonly totalBranches: number;
  readonly successRate: number | null;
  readonly failurePoints: readonly DecisionBranchEntry[];
  readonly longestFailureStreak: number;
  readonly firstFailureIndex: number | null;
  readonly note: string;
}

export interface TurnCostEntry {
  readonly turnId: string;
  readonly startTime: number;
  readonly endTime: number;
  readonly toolCalls: readonly string[];
  readonly toolNames: readonly string[];
  readonly inputTokens: number;
  readonly outputTokens: number;
  readonly cacheReadTokens: number;
  readonly model: string;
  readonly estimatedCostUsd: number;
  readonly costPerToolCall: number;
}

export interface TurnCostsResponse {
  readonly turns: readonly TurnCostEntry[];
  readonly costByToolType: Record<
    string,
    { totalCost: number; callCount: number; avgCost: number; tokens?: number }
  >;
  readonly costBySkill?: Record<
    string,
    {
      callCount: number;
      attributedCallCount: number;
      totalCost: number;
      avgCost: number;
      inputTokens: number;
      outputTokens: number;
      cacheReadTokens: number;
      totalDurationMs: number;
      readonly tokens?: number;
    }
  >;
  readonly totalAttributedCost: number;
  readonly attributionRate: number;
  // Set only by the windowed (?days=) GET /api/cost-per-tool path — how many
  // of the window's sessions actually carry attribution.buckets data, since
  // most historical sessions predate that field. Absent on the unwindowed
  // (today) response, which never had this concept.
  readonly attributedSessionCount?: number;
  readonly totalSessionCount?: number;
}

// sessionId scopes the result to one session's own decision-
// tree/turn-cost data instead of whichever session(s) this process-global
// tracker happened to have most recently accumulated (in `--local` mode,
// several concurrently-live sessions blended together). Omit to preserve
// the old unscoped behavior.
export const fetchDecisionTree = (
  sessionId?: string,
  signal?: AbortSignal,
): Promise<DecisionTreeResponse> =>
  getJson<DecisionTreeResponse>(
    sessionId
      ? `/api/decision-tree?sessionId=${encodeURIComponent(sessionId)}`
      : '/api/decision-tree',
    signal,
  );
export const fetchTurnCosts = (
  sessionId?: string,
  signal?: AbortSignal,
): Promise<TurnCostsResponse> =>
  getJson<TurnCostsResponse>(
    sessionId ? `/api/turn-costs?sessionId=${encodeURIComponent(sessionId)}` : '/api/turn-costs',
    signal,
  );

export interface QualityEvent {
  readonly signal:
    | 'diff_applied_clean'
    | 'diff_failed'
    | 'test_pass'
    | 'test_fail'
    | 'backtrack'
    | 'self_correction';
  readonly turnNumber: number;
  readonly timestamp: number;
  readonly toolName: string;
}

export interface TurnQualityBucket {
  readonly turnRange: string;
  readonly totalSignals: number;
  readonly positiveSignals: number;
  readonly negativeSignals: number;
  readonly qualityRatio: number | null;
}

export interface QualityProxyMetrics {
  readonly totalSignals: number;
  readonly diffApplyRate: number | null;
  readonly testPassRate: number | null;
  readonly backtrackCount: number;
  readonly selfCorrectionCount: number;
  readonly qualityByTurnBucket: readonly TurnQualityBucket[];
  readonly degradationDetected: boolean;
  readonly events: readonly QualityEvent[];
}

export interface ToolSelectionPenalty {
  readonly callId: string;
  readonly toolName: string;
  readonly reason: 'redundant_read' | 'repeated_failure' | 'unused_output';
  readonly penaltyScore: number;
  readonly detail: string;
}

export interface ToolSelectionMetrics {
  readonly score: number;
  readonly totalCalls: number;
  readonly penalizedCalls: number;
  readonly penalties: readonly ToolSelectionPenalty[];
  readonly worstOffenders: readonly ToolSelectionPenalty[];
  readonly redundantReadCount: number;
  readonly repeatedFailureCount: number;
  readonly unusedOutputCount: number;
}

// Mirrors AuditEntryDto in src/dashboard/routes/api-handler.ts (not importable —
// tsconfig.web.json excludes server source). sessionId is `string | null` at
// runtime (never `undefined`) — the real handler's toAuditEntry() always sets it,
// falling back to null when the underlying audit record has none. id is a stable
// per-call identifier (sourced from AuditRecord.id) — use it as the React key
// instead of deriving one from ts/tool/target, which collide when two distinct
// calls share a timestamp.
export interface AuditEntry {
  readonly id: string;
  readonly ts: number;
  readonly sessionId: string | null;
  readonly tool: string;
  readonly target: string;
  readonly classification: string;
  readonly severity?: string;
  readonly agentId?: string;
  readonly agentType?: string;
}

export const fetchAuditLog = (signal?: AbortSignal): Promise<AuditEntry[]> =>
  getJson<AuditEntry[]>('/api/audit', signal);

// Mirrors src/artifacts/artifact-index.ts (not importable — tsconfig.web.json
// excludes server source).
export interface ArtifactEntry {
  readonly path: string;
  readonly name: string;
  readonly relativePath: string;
  readonly worktreeLabel: string | null;
  readonly sessionIds: readonly string[];
  readonly firstWrittenAt: number;
  readonly lastWrittenAt: number;
  readonly writeCount: number;
  readonly sizeBytes: number;
}

export interface ArtifactGroup {
  readonly key: string;
  readonly kind: 'repo' | 'directory';
  readonly label: string;
  readonly lastWrittenAt: number;
  readonly artifacts: readonly ArtifactEntry[];
}

export interface ArtifactsResponse {
  readonly groups: readonly ArtifactGroup[];
}

export const fetchArtifacts = (signal?: AbortSignal): Promise<ArtifactsResponse> =>
  getJson<ArtifactsResponse>('/api/artifacts', signal);

export const artifactViewUrl = (path: string): string =>
  `/api/artifacts/view?path=${encodeURIComponent(path)}`;

// Mirrors WeeklySummary in src/storage/weekly-summary.ts (not importable —
// tsconfig.web.json excludes server source). Only the fields the History
// view actually reads: the real field is `week`, not `weekStart`, and
// `avgEfficiencyScore`, not `efficiencyScore` — neither phantom name exists
// on the real backend response.
export interface WeeklyRow {
  readonly week: string;
  readonly avgEfficiencyScore: number | null;
  readonly totalCostUsd: number;
  readonly antiPatternCounts: Record<string, number>;
}

export const fetchWeekly = (signal?: AbortSignal): Promise<WeeklyRow[]> =>
  getJson<WeeklyRow[]>('/api/weekly', signal);

// Mirrors BudgetStatus in src/metrics/budget-tracker.ts (not importable —
// tsconfig.web.json excludes server source). Alerts.tsx never reads
// `remainingUsd`, so it's omitted here to match the one real consumer exactly.
export interface BudgetPeriod {
  readonly budgetUsd: number | null;
  readonly spentUsd: number;
  readonly pctUsed: number | null;
  readonly exceeded: boolean;
}

export interface BudgetAlert {
  readonly period: string;
  readonly thresholdPct: number;
  readonly spentUsd: number;
  readonly budgetUsd: number;
  readonly timestamp: number;
}

export interface BudgetStatus {
  readonly session: BudgetPeriod;
  readonly daily: BudgetPeriod;
  readonly weekly: BudgetPeriod;
  readonly alerts: readonly BudgetAlert[];
}

export const fetchBudget = (signal?: AbortSignal): Promise<BudgetStatus> =>
  getJson<BudgetStatus>('/api/budget', signal);

// Mirrors CostAttribution in src/metrics/cost-per-outcome.ts (not importable).
export interface CostPerOutcomeResponse {
  readonly outcomeDistribution: Record<
    string,
    { readonly count: number; readonly totalCost: number; readonly avgCost: number }
  >;
  readonly wasteRatio: number;
  readonly totalCost: number;
  readonly totalTasks: number;
}

export const fetchCostPerOutcome = (
  days = 30,
  signal?: AbortSignal,
): Promise<CostPerOutcomeResponse> =>
  getJson<CostPerOutcomeResponse>(`/api/cost-per-outcome?days=${days}`, signal);

export interface AttributionBucket {
  readonly costUsd: number;
  readonly tokens: number;
  readonly count: number;
  readonly durationMs: number;
}

// Mirrors src/metrics/usage-insights.ts (not importable from the web bundle).
export type UsageInsightId =
  'high_context' | 'subagent_heavy' | 'long_sessions' | 'loops' | 'plugins';

// Mirrors src/storage/types.ts's TokenBreakdown.
export interface TokenBreakdown {
  readonly inputTokens: number;
  readonly outputTokens: number;
  readonly cacheReadTokens: number;
  readonly cacheCreationTokens: number;
}

// Mirrors src/storage/types.ts's UsdBreakdown.
export interface UsdBreakdown {
  readonly inputUsd: number;
  readonly outputUsd: number;
  readonly cacheReadUsd: number;
  readonly cacheCreationUsd: number;
}

export interface UsageShareRow {
  readonly key: string;
  readonly costUsd: number;
  readonly tokens: number;
  readonly count: number;
  readonly sharePct: number;
  readonly breakdown?: TokenBreakdown;
  readonly breakdownUsd?: UsdBreakdown;
}

export interface UsageInsight extends UsageShareRow {
  readonly id: UsageInsightId;
  readonly sessionCount: number;
  readonly headline: string;
  readonly advice: string;
}

export interface LoopRow {
  readonly sessionId: string;
  readonly sessionName: string | null;
  readonly runs: number;
  readonly tokens: number;
  readonly tokensPerRun: number;
  readonly costUsd: number;
  readonly lastRunMs: number;
}

// Mirrors WindowSessionRow (src/metrics/usage-insights.ts): one session's
// in-window share, with costs and tokens scaled to it.
export interface WindowSessionRow {
  readonly sessionId: string;
  readonly model: string | null;
  readonly estimatedCostUsd: number;
  readonly costByDayUsd: Record<string, number>;
  readonly efficiencyScore: number | null;
  readonly toolSuccessRate: number | null;
  readonly antiPatterns: ReadonlyArray<{ readonly type: string }>;
  readonly toolBreakdown: Record<string, number>;
  readonly tokensInput: number;
  readonly tokensOutput: number;
  readonly tokensThinking: number;
  readonly tokensCacheRead: number;
  readonly tokensCacheCreation: number;
}

export interface UsageInsightsReport {
  readonly windowDays: number;
  readonly sessionCount: number;
  readonly totalCostUsd: number;
  readonly totalTokens: number;
  readonly insights: readonly UsageInsight[];
  readonly skills: readonly UsageShareRow[];
  readonly subagents: readonly UsageShareRow[];
  readonly plugins: readonly UsageShareRow[];
  readonly loops: readonly LoopRow[];
  /** Distinct keys seen in the window before each table was capped to its top rows. */
  readonly skillsTotalCount: number;
  readonly subagentsTotalCount: number;
  readonly pluginsTotalCount: number;
  readonly loopsTotalCount: number;
  readonly attributionRatePct: number | null;
  readonly sessions: readonly WindowSessionRow[];
}

export const fetchUsageInsights = (
  window: number | 'today' = 7,
  signal?: AbortSignal,
): Promise<UsageInsightsReport> =>
  getJson<UsageInsightsReport>(
    window === 'today' ? '/api/usage-insights?window=today' : `/api/usage-insights?days=${window}`,
    signal,
  );

// Mirrors the subset of PersonalWeekMetrics (src/metrics/personal-coach.ts,
// not importable) actually rendered by CoachMetricsTable.
export interface PersonalWeekMetrics {
  readonly avgEfficiencyScore: number | null;
  readonly avgCostPerSession: number;
  readonly antiPatternRate: number;
  readonly sessionsCount: number;
}

// Mirrors the 'ok'/'insufficient_data' union returned by PersonalCoach.generate()
// in src/metrics/personal-coach.ts (not importable).
export interface PersonalCoachReport {
  readonly status: 'ok';
  readonly highlights: readonly string[];
  readonly regressions: readonly string[];
  readonly streaks: readonly string[];
  readonly topRecommendation: string;
  readonly thisWeek: PersonalWeekMetrics;
  readonly baseline: PersonalWeekMetrics;
  readonly weeksAnalyzed: number;
}

export interface PersonalCoachInsufficientData {
  readonly status: 'insufficient_data';
  readonly message: string;
}

export type PersonalCoachResult = PersonalCoachReport | PersonalCoachInsufficientData;

export const fetchPersonalCoach = (signal?: AbortSignal): Promise<PersonalCoachResult> =>
  getJson<PersonalCoachResult>('/api/personal-coach', signal);

// Mirrors Recommendation in src/metrics/recommendation-engine.ts (not importable).
export interface RecommendationItem {
  readonly id: string;
  readonly category: string;
  readonly priority: 'high' | 'medium' | 'low';
  readonly title: string;
  readonly detail: string;
  readonly evidence: string;
  readonly estimatedSavings?: string;
}

export interface RecommendationsApiResponse {
  readonly recommendations: readonly RecommendationItem[];
  readonly count: number;
}

export const fetchRecommendations = (signal?: AbortSignal): Promise<RecommendationsApiResponse> =>
  getJson<RecommendationsApiResponse>('/api/recommendations', signal);

// Mirrors the subset of AggregateMetrics (src/metrics/claudemd-tracker.ts, not
// importable) actually rendered by ClaudeMdImpactPanel.
export interface AggregateMetricsSubset {
  readonly avgEfficiencyScore: number | null;
  readonly avgCostUsd: number;
  readonly avgCorrectionRate: number;
  readonly sessionCount: number;
}

export interface MetricDelta {
  readonly value: number;
  readonly percentChange: number | null;
  readonly improved: boolean;
}

// Mirrors the shape built by GET /api/claudemd-impact in api-handler.ts.
export interface ClaudeMdImpactApiResponse {
  readonly message?: string;
  readonly change?: {
    readonly filePath: string;
    readonly changeType: 'created' | 'modified' | 'deleted';
    readonly timestamp: number;
    readonly linesAdded: number;
    readonly linesRemoved: number;
  };
  readonly before?: AggregateMetricsSubset;
  readonly after?: AggregateMetricsSubset;
  readonly deltas?: {
    readonly efficiencyScore: MetricDelta | null;
    readonly cost: MetricDelta;
    readonly correctionRate: MetricDelta;
  };
  readonly contextTokensForClaudeMd?: number | null;
  readonly verdict?: string;
}

export const fetchClaudeMdImpact = (signal?: AbortSignal): Promise<ClaudeMdImpactApiResponse> =>
  getJson<ClaudeMdImpactApiResponse>('/api/claudemd-impact', signal);

// Mirrors the shape built by GET /api/collaboration-profile in api-handler.ts.
export interface CollaborationProfileApiResponse {
  readonly classification: string;
  readonly dimensions: {
    readonly specificity: number;
    readonly autonomy: number;
    readonly correctionRate: number;
    readonly taskComplexity: number;
  };
  readonly sessionCount: number;
  readonly teamDeltas: {
    readonly specificity: number;
    readonly autonomy: number;
    readonly correctionRate: number;
    readonly taskComplexity: number;
  };
  // Number of distinct developers folded into the team baseline `teamDeltas`
  // was compared against. <= 1 means there's no other developer's data yet,
  // so "vs team" is really "vs yourself".
  readonly developerCount: number;
}

export const fetchCollaborationProfile = (
  signal?: AbortSignal,
): Promise<CollaborationProfileApiResponse> =>
  getJson<CollaborationProfileApiResponse>('/api/collaboration-profile', signal);

export const fetchRecentAlerts = (signal?: AbortSignal): Promise<AlertEvent[]> =>
  getJson<AlertEvent[]>('/api/alerts/recent', signal);

// Mirrors GET /api/alerts/rules (LocalAlertRuleStatus in
// src/alerts/local-alert-engine.ts). Optional fields exist only on the
// rule types that carry them.
export type LocalAlertRuleType =
  | 'cost.window'
  | 'efficiency.below'
  | 'antipattern.count'
  | 'latency.percentile'
  | 'budget.session'
  | 'budget.daily'
  | 'budget.weekly'
  | 'tool.failure';

export interface LocalAlertRuleView {
  readonly id: string;
  readonly name: string;
  readonly type: LocalAlertRuleType;
  readonly severity: 'info' | 'warning' | 'critical';
  readonly enabled: boolean;
  readonly firing?: boolean;
  readonly threshold: number;
  readonly operator: 'above' | 'below' | 'above_or_equals' | 'below_or_equals';
  readonly deduplicateSeconds: number;
  readonly channels: readonly ('banner' | 'os')[];
  readonly description?: string;
  readonly windowSeconds?: number;
  readonly costPeriod?: 'session' | 'today' | 'week';
  readonly patternType?: string;
  readonly percentile?: 50 | 95 | 99;
  readonly tool?: string;
}

export interface AlertRulesResponse {
  readonly rules: readonly LocalAlertRuleView[];
  // Absent when the server has no rules file path to edit.
  readonly file?: {
    readonly revision: string;
    readonly invalid: readonly string[];
    readonly unparseable: boolean;
  };
}

export const fetchAlertRules = (signal?: AbortSignal): Promise<AlertRulesResponse> =>
  getJson<AlertRulesResponse>('/api/alerts/rules', signal);

// A rejected save. `code` is the server's error slug (validation_failed,
// stale_revision, file_not_editable); `errors` holds field-level messages.
export class AlertRulesSaveError extends Error {
  constructor(
    readonly code: string,
    readonly errors: readonly string[],
  ) {
    super(code);
    this.name = 'AlertRulesSaveError';
  }
}

export const saveAlertRules = async (
  revision: string,
  rules: readonly LocalAlertRuleView[],
): Promise<{ readonly revision: string }> => {
  const res = await fetch('/api/alerts/rules', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ revision, rules }),
  });
  if (!res.ok) {
    const body = (await res.json().catch(() => ({}))) as { error?: string; errors?: string[] };
    throw new AlertRulesSaveError(body.error ?? String(res.status), body.errors ?? []);
  }
  return (await res.json()) as { revision: string };
};
export const fetchSessionReplay = (
  id: string,
  signal?: AbortSignal,
): Promise<SessionReplayResponse> =>
  getJson<SessionReplayResponse>(`/api/sessions/${encodeURIComponent(id)}/replay`, signal);
// Mirrors GET /api/sessions/:sessionId/subagents `agents[]`.
export interface AgentSpan {
  readonly agentId: string;
  readonly workflowRunId: string | null;
  readonly workflowName: string | null;
  readonly label: string;
  readonly model: string;
  readonly startMs: number;
  readonly endMs: number;
  readonly durationMs: number;
  readonly turnCount: number;
  readonly totalTokens: number;
  readonly usd: number | null;
}

export interface SessionSubagentsResponse {
  readonly window: { readonly startMs: number; readonly endMs: number };
  readonly agents: ReadonlyArray<AgentSpan>;
  readonly peak: { readonly count: number; readonly atMs: number | null };
}

// Subagent fan-out timeline for a session, sorted by startMs ASC. Consumed
// by the Sessions detail pane's AgentSwimlanes chart and by SessionTrace.
export const fetchSessionSubagents = (
  id: string,
  signal?: AbortSignal,
): Promise<SessionSubagentsResponse> =>
  getJson<SessionSubagentsResponse>(`/api/sessions/${encodeURIComponent(id)}/subagents`, signal);

// GET /api/sessions/:id/subagents/:agentId/calls → { calls: [...] }. No
// file/command detail in this wire shape (kept lean for the per-agent
// fetch); GanttTimeline tolerates the missing optional fields.
export interface AgentCall {
  readonly toolName: string;
  readonly timestamp: number;
  readonly durationMs: number | null;
  readonly success: boolean;
}

export interface AgentCallsResponse {
  readonly calls: ReadonlyArray<AgentCall>;
}

// ONE subagent's individual tool calls for the attributed session-trace
// view, sorted by timestamp ASC. Lazily fetched when a swimlane row expands.
export const fetchAgentCalls = (
  sessionId: string,
  agentId: string,
  signal?: AbortSignal,
): Promise<AgentCallsResponse> =>
  getJson<AgentCallsResponse>(
    `/api/sessions/${encodeURIComponent(sessionId)}/subagents/${encodeURIComponent(agentId)}/calls`,
    signal,
  );
export const fetchQualityProxy = (signal?: AbortSignal): Promise<QualityProxyMetrics> =>
  getJson<QualityProxyMetrics>('/api/quality-proxy', signal);
export const fetchToolSelectionScore = (signal?: AbortSignal): Promise<ToolSelectionMetrics> =>
  getJson<ToolSelectionMetrics>('/api/tool-selection-score', signal);
export interface GitSuggestion {
  readonly severity: 'info' | 'warning' | 'critical';
  readonly category: string;
  readonly message: string;
  readonly evidence: string;
}

export interface MergeConflictRecord {
  readonly timestamp: number;
  readonly resolution: 'resolved' | 'aborted' | 'pending';
  readonly resolutionTimeMs: number | null;
  readonly command: string;
  readonly files: readonly string[];
}

export interface GitEvent {
  readonly timestamp: number;
  readonly type: string;
  readonly command?: string;
  readonly success: boolean;
  readonly durationMs: number | null;
  readonly repo?: string | null;
  readonly subject?: string | null;
  readonly url?: string | null;
}

export interface BestPractice {
  readonly id: string;
  readonly label: string;
  /**
   * `'n/a'` (fully known, not applicable) is distinct from `'unknown'`
   * (genuinely insufficient data) — see `BestPractice`'s docstring in
   * `git-efficiency-tracker.ts` for the full explanation.
   */
  readonly status: 'pass' | 'fail' | 'warn' | 'unknown' | 'n/a';
  readonly detail: string;
}

export interface RiskIndicators {
  readonly syncedBeforeEditing: boolean | null;
  readonly timeSinceLastSyncMs: number | null;
  readonly commitsSinceLastSync: number;
  readonly pushRejections: number;
  readonly forceAfterReject: number;
  readonly hotFiles: readonly string[];
  readonly usesWorktrees: boolean;
  readonly usesForceWithLease: boolean;
  readonly avgCommitsBetweenSyncs: number | null;
  readonly commitsAheadOfMain: number | null;
  readonly commitsBehindMain: number | null;
  readonly sessionDurationMs: number | null;
  readonly quickConflictResolutions: number;
}

export interface PrEvent {
  readonly timestamp: number;
  readonly action: 'create' | 'merge' | 'close' | 'reopen' | 'view' | 'edit' | 'ready' | 'checks';
  readonly prNumber: string | null;
}

export interface PullRequestMetrics {
  readonly created: number;
  readonly merged: number;
  readonly checksViewed: number;
  readonly prsUpdated: number;
  readonly prActivity: readonly PrEvent[];
  readonly avgTimeToCreateMs: number | null;
}

export interface VelocityMetrics {
  readonly avgTimeBetweenCommitsMs: number | null;
  readonly commitBurstCount: number;
  readonly longestGapMs: number | null;
  readonly worktreeCount: number;
  readonly buildBeforePush: boolean | null;
  readonly testBeforePush: boolean | null;
}

export interface ConflictResolutionStrategy {
  readonly oursCount: number;
  readonly theirsCount: number;
  readonly manualMergeCount: number;
  readonly cherryPickCount: number;
  readonly totalResolutions: number;
}

// Mirrors WorktreeIdentity in src/metrics/git-workspace-identity.ts (not
// importable — tsconfig.web.json excludes server source).
export interface WorktreeIdentity {
  readonly repoKey: string;
  readonly worktreeKey: string;
  readonly repoName: string | null;
  readonly worktreeRoot: string | null;
  readonly worktreeLabel: string;
  readonly branch: string | null;
}

// Mirrors WorktreeLiveState in src/metrics/git-workspace-report.ts (not
// importable). Only ever non-null when scope.kind === 'worktree'.
export interface WorktreeLiveState {
  readonly branch: string | null;
  readonly defaultBranch: string | null;
  readonly ahead: number | null;
  readonly behind: number | null;
  readonly measuredAtMs: number;
}

// Mirrors WorkspaceMetrics in src/metrics/git-workspace-report.ts (not
// importable). Same fields GitEfficiencyData used to carry, minus
// `repoContext` (there's no single repo context at rollup scope — the header
// shows whichever scope is selected instead), plus `liveState` and the
// rollup-support fields below.
export interface WorkspaceMetrics {
  readonly totalGitCommands: number;
  readonly mergeConflicts: number;
  readonly rebaseConflicts: number;
  readonly abortedOperations: number;
  readonly forcePushes: number;
  readonly resetHards: number;
  readonly discardedChanges: number;
  readonly pullCount: number;
  readonly pushCount: number;
  readonly commitCount: number;
  readonly branchOperations: number;
  readonly conflictResolutionRate: number | null;
  readonly avgConflictResolutionMs: number | null;
  readonly staleBranchPulls: number;
  readonly gitCommandTimeline: readonly GitEvent[];
  readonly conflictHistory: readonly MergeConflictRecord[];
  readonly suggestions: readonly GitSuggestion[];
  readonly bestPractices: readonly BestPractice[];
  readonly preventionScore: number | null;
  readonly efficiencyScore: number | null;
  readonly riskIndicators: RiskIndicators;
  readonly velocityMetrics: VelocityMetrics;
  readonly conflictResolutionStrategy: ConflictResolutionStrategy;
  readonly prMetrics: PullRequestMetrics;
  readonly liveState: WorktreeLiveState | null;
  readonly commitTimestamps: readonly number[];
  readonly lastPushTimestamp: number | null;
  readonly editedFiles: readonly string[];
  readonly hasUsedBareForcePush: boolean;
  readonly bareForcePushCount: number;
  readonly hasForcePushedToDefaultBranch: boolean;
  readonly mergeEventCount: number;
  readonly rebaseEventCount: number;
  readonly lastActivityMs: number | null;
  readonly sessionIds: readonly string[];
}

// Mirrors ScopeRef in src/metrics/git-workspace-report.ts (not importable).
export interface ScopeRef {
  readonly kind: 'all' | 'repo' | 'worktree';
  readonly id?: string;
}

// Client-side convenience shape for building a scope query string, kept
// distinct from the wire-level `ScopeRef` so callers don't have to spell out
// `{ kind: 'repo', id }` at every call site.
export type ScopeRefInput = 'all' | { readonly repo: string } | { readonly worktree: string };

/** Formats a `ScopeRefInput` into the `scope` query param the server parses
 *  (`all` / `repo:<id>` / `worktree:<id>`). Does not encode — callers pass
 *  the result through `encodeURIComponent` when building the URL. */
export function formatScope(ref: ScopeRefInput): string {
  if (ref === 'all') return 'all';
  if ('repo' in ref) return `repo:${ref.repo}`;
  return `worktree:${ref.worktree}`;
}

// Mirrors WorkspaceRow in src/metrics/git-workspace-report.ts (not importable).
export interface WorkspaceRow {
  readonly identity: WorktreeIdentity;
  readonly metrics: WorkspaceMetrics;
}

// Mirrors GitWorkspaceReport in src/metrics/git-workspace-report.ts (not
// importable) — the response shape GET /api/git-efficiency now returns.
export interface GitWorkspaceReport {
  readonly scope: ScopeRef;
  readonly metrics: WorkspaceMetrics;
  readonly rows: readonly WorkspaceRow[];
  readonly worstBehind: {
    readonly identity: WorktreeIdentity;
    readonly behind: number;
  } | null;
  /** The exact `[since, until)` bounds the server resolved the requested
   *  `window` string into — lets the UI render the real date range instead
   *  of re-deriving "what 'week' means" itself. */
  readonly since: number;
  readonly until: number;
}

export const fetchGitEfficiency = (
  window: string = 'today',
  scope: string = 'all',
  signal?: AbortSignal,
): Promise<GitWorkspaceReport> =>
  getJson<GitWorkspaceReport>(
    `/api/git-efficiency?window=${encodeURIComponent(window)}&scope=${encodeURIComponent(scope)}`,
    signal,
  );

export interface ModelStats {
  readonly requestCount: number;
  readonly totalInputTokens: number;
  readonly totalOutputTokens: number;
  readonly totalCostUsd: number;
  readonly costPerMillionTokens: number | null;
  readonly avgOutputTokensPerRequest: number | null;
}

export interface TaskCompletionMetrics {
  readonly completedTasks: number;
  readonly avgTaskDurationMs: number | null;
  readonly avgToolCallsPerTask: number | null;
}

export interface ModelUsageMetrics {
  readonly byModel: Readonly<Record<string, ModelStats>>;
  readonly mostUsedModel: string | null;
  readonly totalModelsUsed: number;
}

export interface CacheHealthResponse {
  readonly status: 'no_cache_activity' | 'needs_attention' | 'can_improve' | 'excellent';
  readonly cache_hit_rate_pct: number | null;
  readonly total_cache_read_tokens: number;
  readonly total_cache_creation_tokens: number;
  readonly total_savings_usd: number;
  readonly week_over_week_delta_pts: number | null;
}

// Mirrors the shape AlertLog.readRecent actually returns — its
// AlertEventSchema (src/alerts/alert-log.ts) has no sessionId field, so the
// live server-side AlertEvent's optional sessionId never reaches this API.
export interface AlertEvent {
  readonly id: string;
  readonly state: 'firing' | 'cleared';
  readonly severity: 'info' | 'warning' | 'critical';
  readonly title: string;
  readonly description: string;
  readonly value: number;
  readonly threshold: number;
  readonly firedAt: number;
}

export interface ConcurrencyResponse {
  readonly current: number;
  readonly peak: number;
  readonly allTimePeak: number;
  readonly bucketSizeMs: number;
  readonly startTimestamp: number;
  readonly buckets: ReadonlyArray<{ readonly timestamp: number; readonly count: number }>;
}

export interface ActivityHeatmapTodayResponse {
  readonly buckets: number[];
  readonly bucketSizeMs: number;
  readonly startTimestamp: number;
  readonly maxCount: number;
}

export interface ActivityHeatmapHistoryResponse {
  readonly days: ReadonlyArray<{ readonly date: string; readonly count: number }>;
  readonly maxCount: number;
}

export const fetchConcurrency = (signal?: AbortSignal): Promise<ConcurrencyResponse> =>
  getJson<ConcurrencyResponse>('/api/concurrency', signal);
export interface ConcurrencyHistoryResponse {
  readonly dailyPeaks: ReadonlyArray<{ readonly date: string; readonly peak: number }>;
}

export const fetchConcurrencyHistory = (
  days = 30,
  signal?: AbortSignal,
): Promise<ConcurrencyHistoryResponse> =>
  getJson<ConcurrencyHistoryResponse>(`/api/concurrency?view=history&days=${days}`, signal);
export function fetchActivityHeatmap(
  view: 'today',
  weeks?: undefined,
  signal?: AbortSignal,
): Promise<ActivityHeatmapTodayResponse>;
export function fetchActivityHeatmap(
  view: 'history',
  weeks?: number,
  signal?: AbortSignal,
): Promise<ActivityHeatmapHistoryResponse>;
export function fetchActivityHeatmap(
  view: string,
  weeks?: number,
  signal?: AbortSignal,
): Promise<ActivityHeatmapTodayResponse | ActivityHeatmapHistoryResponse> {
  // The server has no way to know the viewing browser's timezone on its own —
  // send it explicitly so "today"/each day's boundary is drawn where the
  // browser is, not where the dashboard server process happens to run.
  const tz = Intl.DateTimeFormat().resolvedOptions().timeZone;
  return getJson<ActivityHeatmapTodayResponse | ActivityHeatmapHistoryResponse>(
    `/api/activity-heatmap?view=${encodeURIComponent(view)}${weeks ? `&weeks=${weeks}` : ''}&tz=${encodeURIComponent(tz)}`,
    signal,
  );
}
// Mirrors ContextTrackerMetrics in src/metrics/context-tracker.ts (not
// importable — tsconfig.web.json excludes server source). Includes `history`
// for full accuracy even though no current consumer reads it.
export interface ContextBreakdown {
  readonly system: number;
  readonly tools: number;
  readonly user: number;
  readonly assistant: number;
}

export interface ContextGrowthSummary {
  readonly startTokens: number;
  readonly currentTokens: number;
  readonly deltaTokens: number;
}

export interface ToolContextContribution {
  readonly tool: string;
  readonly totalBytes: number;
  readonly estimatedTokens: number;
  readonly percentOfToolOutput: number;
}

export interface ContextTurnSnapshot {
  readonly turnNumber: number;
  readonly timestamp: number;
  readonly inputTokens: number;
  readonly outputTokens: number;
  readonly cacheReadTokens: number;
  readonly cacheCreationTokens: number;
  readonly fillPercent: number;
  readonly breakdown: ContextBreakdown;
}

export interface ContextResponse {
  readonly turnCount: number;
  readonly growth: ContextGrowthSummary;
  readonly currentBreakdown: ContextBreakdown;
  readonly fillPercent: number;
  /**
   * Per-model context window cap (tokens). Resolved from the model in the
   * Anthropic usage metadata — claude-opus-4-7 → 1_000_000, claude-haiku-4-5 →
   * 200_000, etc. UI formats this as "X / Y" so a 250K Opus session reads as
   * "250K / 1M (25%)" instead of "250K (125%)".
   */
  readonly contextWindow: number;
  readonly toolContributions: readonly ToolContextContribution[];
  readonly history: readonly ContextTurnSnapshot[];
}

export const fetchContext = (sessionId?: string, signal?: AbortSignal): Promise<ContextResponse> =>
  getJson<ContextResponse>(
    sessionId ? `/api/context?sessionId=${encodeURIComponent(sessionId)}` : '/api/context',
    signal,
  );

export type ContextCategory =
  'system_prompt' | 'conversation_history' | 'tool_results' | 'injected_file_content' | 'other';

export interface ContextCompositionResponse {
  readonly currentFillPercent: number;
  readonly currentBreakdown: Record<ContextCategory, number>;
  readonly turnCount: number;
  readonly thresholdAlerts: ReadonlyArray<{
    readonly threshold: number;
    readonly fillPercent: number;
    readonly timestamp: number;
    readonly turnNumber: number;
    readonly dominantCategory: ContextCategory;
    readonly dominantPercent: number;
  }>;
  readonly dominanceAlerts: ReadonlyArray<{
    readonly category: ContextCategory;
    readonly percent: number;
    readonly timestamp: number;
    readonly turnNumber: number;
  }>;
  readonly history: ReadonlyArray<{
    readonly turnNumber: number;
    readonly timestamp: number;
    readonly totalTokens: number;
    readonly breakdown: Record<ContextCategory, number>;
    readonly fillPercent: number;
    readonly dominantCategory: ContextCategory | null;
  }>;
  readonly note: string;
}

export interface ContextEfficiencyResponse {
  readonly uniqueFilesRead: number;
  readonly totalReadOperations: number;
  readonly repeatedReadCount: number;
  readonly repeatedReadRatio: number | null;
  readonly topRepeatedFiles: ReadonlyArray<{ readonly file: string; readonly readCount: number }>;
}

export const fetchContextComposition = (
  signal?: AbortSignal,
): Promise<ContextCompositionResponse> =>
  getJson<ContextCompositionResponse>('/api/context-composition', signal);
export const fetchContextEfficiency = (signal?: AbortSignal): Promise<ContextEfficiencyResponse> =>
  getJson<ContextEfficiencyResponse>('/api/context-efficiency', signal);

export interface SettingsPatch {
  /** Recorded in usage-reports/consent.json, not config.json. */
  usageReports?: 'yes' | 'no' | 'dismissed';
  developer?: string;
  teamId?: string | null;
  sessionBudgetUsd?: number | null;
  dailyBudgetUsd?: number | null;
  weeklyBudgetUsd?: number | null;
  retainSessionsDays?: number | null;
  reportedSpend?: { periodKind: ReportedSpendPeriod; amountUsd: number | null };
  digestWebhookUrl?: string | null;
  alerts?: {
    personal?: {
      dailyCostUsd?: number;
      sessionCostUsd?: number;
      efficiencyScoreMin?: number;
      stuckLoopCountMax?: number;
      antiPatternCountMax?: number;
    };
  };
}

export const fetchTaskCompletion = (signal?: AbortSignal): Promise<TaskCompletionMetrics> =>
  getJson<TaskCompletionMetrics>('/api/task-completion', signal);
export const fetchModelUsage = (signal?: AbortSignal): Promise<ModelUsageMetrics> =>
  getJson<ModelUsageMetrics>('/api/model-usage', signal);
export const fetchCacheHealth = (signal?: AbortSignal): Promise<CacheHealthResponse> =>
  getJson<CacheHealthResponse>('/api/cache-health', signal);
// Same underlying tracker/shape as fetchTurnCosts (both read
// TurnCostAttributor.getMetrics()) — reuses TurnCostsResponse rather than
// duplicating an identical interface. sessionId scopes the same way; days
// requests the windowed, persisted-sessions-only variant (History's Tools
// table). The two are mutually exclusive server-side — sessionId wins if
// both are passed.
export const fetchCostPerTool = (
  sessionId?: string,
  days?: number,
  signal?: AbortSignal,
): Promise<TurnCostsResponse> =>
  getJson<TurnCostsResponse>(
    sessionId
      ? `/api/cost-per-tool?sessionId=${encodeURIComponent(sessionId)}`
      : days !== undefined
        ? `/api/cost-per-tool?days=${days}`
        : '/api/cost-per-tool',
    signal,
  );

// Mirrors src/dashboard/routes/skills-aggregate.ts (server source is not importable here).
export type SkillOutcome = 'succeeded' | 'partial' | 'failed' | 'unknown';
export type SkillOutcomeSource = 'reported' | 'inferred';
export type SkillOutcomeMix = Record<SkillOutcomeSource, Record<SkillOutcome, number>>;

interface SkillRunTotals {
  /** Finished runs; the cost, call and outcome totals are theirs alone. */
  readonly runs: number;
  /** Runs whose outcome is not known yet. */
  readonly openRuns: number;
  readonly costUsd: number;
  readonly costPerRunUsd: number | null;
  readonly toolCallCount: number;
  readonly errorCount: number;
  readonly outcomes: SkillOutcomeMix;
  readonly lastRunAt: number;
}

export interface SkillRow extends SkillRunTotals {
  readonly skillName: string;
  readonly sessionCount: number;
  readonly origin: 'plugin' | 'repo' | 'user' | null;
  readonly owner: string | null;
}

export interface SkillVersionRow extends SkillRunTotals {
  readonly hash: string | null;
}

export interface SkillRunRow {
  readonly runId: string;
  readonly sessionId: string;
  readonly skillName: string;
  readonly source: 'tool' | 'slash';
  readonly hash?: string;
  readonly startedAt: number;
  readonly endedAt: number;
  readonly toolCallCount: number;
  readonly errorCount: number;
  readonly costUsd: number;
  readonly inputTokens: number;
  readonly outputTokens: number;
  readonly outcome: SkillOutcome;
  readonly outcomeSource: SkillOutcomeSource;
  readonly inferredOutcome: SkillOutcome;
  readonly reason?: string;
}

/** A run whose outcome is not known yet, with its totals so far. */
export interface OpenSkillRunRow {
  readonly runId: string;
  readonly sessionId: string;
  readonly skillName: string;
  readonly source: 'tool' | 'slash';
  readonly hash?: string;
  readonly startedAt: number;
  readonly lastActivityAt: number;
  /** Its agent finished its turn or the run closed; only the outcome is to come. */
  readonly stopped?: true;
  readonly toolCallCount: number;
  readonly errorCount: number;
  readonly costUsd: number;
  readonly inputTokens: number;
  readonly outputTokens: number;
}

export interface SkillsAggregate {
  readonly windowDays: number;
  readonly sessionCount: number;
  readonly totalRuns: number;
  readonly openRuns: number;
  readonly skills: readonly SkillRow[];
}

export interface SkillDetail {
  readonly windowDays: number;
  readonly skill: SkillRow | null;
  readonly versions: readonly SkillVersionRow[];
  readonly runs: readonly SkillRunRow[];
  readonly openRuns: readonly OpenSkillRunRow[];
}

export const fetchSkills = (days: number, signal?: AbortSignal): Promise<SkillsAggregate> =>
  getJson<SkillsAggregate>(`/api/skills?days=${days}`, signal);
export const fetchSkillDetail = (
  name: string,
  days: number,
  signal?: AbortSignal,
): Promise<SkillDetail> =>
  getJson<SkillDetail>(`/api/skills?days=${days}&skill=${encodeURIComponent(name)}`, signal);

// Mirrors the real GET /api/settings handler response in
// src/dashboard/routes/api-handler.ts (not importable — tsconfig.web.json
// excludes server source). This is the full superset shape; Settings.tsx and
// Alerts.tsx each keep their own narrower local `SettingsData` interface
// covering only the fields they use — both are structurally assignable from
// this type without a cast, since neither declares a field this type lacks.
export interface SettingsResponse {
  readonly developer: string;
  readonly teamId: string | null;
  readonly accountId: string | null;
  readonly appName: string;
  readonly mode: string;
  readonly storagePath: string;
  readonly highSecurity: boolean;
  readonly experimentalArtifacts: boolean;
  readonly licenseKey: string | null;
  readonly tiers: readonly {
    readonly name: string;
    readonly type: 'nr' | 'local';
    readonly accountId?: string;
    readonly region?: string;
    readonly path?: string;
    readonly primary: boolean;
    readonly metrics: boolean;
    readonly eventTypes: readonly string[];
  }[];
  readonly primaryTier: string | null;
  readonly usageReports?: UsageReportsView | null;
  readonly sessionBudgetUsd: number | null;
  readonly dailyBudgetUsd: number | null;
  readonly weeklyBudgetUsd: number | null;
  readonly retainSessionsDays: number | null;
  readonly reportedSpend: readonly ResolvedReportedSpend[];
  readonly reportedSpendFile: string | null;
  readonly reportedSpendFileError: string | null;
  readonly digestWebhookUrl: string | null;
  readonly digestWebhookUrlSource: 'env' | 'command' | 'file' | 'unset';
  readonly alerts: {
    readonly personal: {
      readonly dailyCostUsd: number;
      readonly sessionCostUsd: number;
      readonly efficiencyScoreMin: number;
      readonly stuckLoopCountMax: number;
      readonly antiPatternCountMax: number;
    };
  };
}

export const fetchSettings = (signal?: AbortSignal): Promise<SettingsResponse> =>
  getJson<SettingsResponse>('/api/settings', signal);

// Mirrors usageReportsView in src/dashboard/routes/api-handler.ts.
export interface UsageReportsView {
  readonly state: 'on' | 'off' | 'unset';
  readonly description: string;
  readonly canAsk: boolean;
  /** What a report holds, one line each, from src/usage-reports/constants.ts. */
  readonly summary: readonly string[];
  readonly neverSent: string;
  /** PRIVACY.md's usage-reports section for the running version. */
  readonly privacyUrl: string;
  readonly showCommand: string;
}

// Mirrors UsageReportsPreview in src/usage-reports/preview.ts.
export type UsageReportEvent = Readonly<Record<string, unknown>>;
export interface UsageReportsPreview {
  readonly start: readonly UsageReportEvent[];
  readonly queued: readonly {
    readonly date: string;
    readonly today: boolean;
    readonly events: readonly UsageReportEvent[];
  }[];
  readonly sent: readonly { readonly sentAt: string; readonly event: UsageReportEvent }[];
  readonly sentTotal: number;
}

export const fetchUsageReportsPreview = (signal?: AbortSignal): Promise<UsageReportsPreview> =>
  getJson<UsageReportsPreview>('/api/usage-reports/preview', signal);

// Mirrors the real exported DiagnosticCheck in src/install/diagnostics.ts
// (not importable — tsconfig.web.json excludes server source).
export interface DiagnosticCheck {
  readonly check: string;
  readonly status: 'ok' | 'warn' | 'fail' | 'skip';
  readonly detail: string;
  readonly fix?: string;
}

export const fetchDiagnostics = (signal?: AbortSignal): Promise<DiagnosticCheck[]> =>
  getJson<DiagnosticCheck[]>('/api/diagnostics', signal);

export interface PatchSettingsResponse {
  readonly ok: boolean;
  readonly restartRequired: boolean;
}

export const patchSettings = (body: SettingsPatch): Promise<PatchSettingsResponse> =>
  fetch('/api/settings', {
    method: 'PATCH',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  }).then(async (r) => {
    if (!r.ok) throw new Error(`${r.status} ${r.statusText}`);
    return (await r.json()) as PatchSettingsResponse;
  });

export interface DigestSendResponse {
  readonly content: Array<{ readonly type: 'text'; readonly text: string }>;
}

export const postDigestSend = (): Promise<DigestSendResponse> =>
  fetch('/api/digest/send', { method: 'POST' }).then(async (r) => {
    if (!r.ok) throw new Error(`${r.status} ${r.statusText}`);
    return (await r.json()) as DigestSendResponse;
  });

export function digestSendStatus(result: DigestSendResponse): string {
  try {
    const parsed = JSON.parse(result.content[0]?.text ?? '') as { ok?: boolean; error?: string };
    return parsed.ok ? 'Digest sent.' : (parsed.error ?? 'Failed to send.');
  } catch {
    return 'Done.';
  }
}

export const fetchDigestPreview = (): Promise<DigestSendResponse> =>
  getJson<DigestSendResponse>('/api/digest/preview');

export interface ObservabilityHealthResponse {
  readonly watcherActive?: boolean;
  readonly watcherDisabledByLock?: boolean;
  readonly filesWatched?: number;
  readonly parseErrors?: number;
  // Absent on older server builds — treat as equivalent to 'env_var' (the
  // banner's original behavior) rather than hiding the message.
  readonly watcherDisabledReason?: 'env_var' | null;
}

export const fetchObservabilityHealth = (
  signal?: AbortSignal,
): Promise<ObservabilityHealthResponse> =>
  getJson<ObservabilityHealthResponse>('/api/observability-health', signal);
type WorkflowRunStatus = 'running' | 'completed' | 'failed' | 'cancelled' | 'unknown';

// Mirrors WorkflowRunDto serialized by both GET /api/workflows (list, one
// entry per run) and GET /api/workflows/:runId (detail, as the `run` field).
export interface WorkflowRunInfo {
  readonly runId: string;
  readonly parentSessionId: string;
  readonly taskId: string | null;
  readonly workflowName: string;
  readonly status: WorkflowRunStatus;
  readonly defaultModel: string;
  readonly startedAt?: number | null;
  readonly durationMs?: number | null;
  readonly agentCount?: number | null;
  readonly totalTokens?: number | null;
  readonly totalUsd?: number | null;
  /**
   * True when `totalUsd` is `null` because the cost was never observed by
   * any process (as opposed to a confirmed $0) — see
   * `WorkflowRunRow.cost_unknown`'s docstring (`workflow-store.ts`). Sum a
   * KPI over several runs' `totalUsd` and flag the sum as partial when any
   * contributing run has `costUnknown: true`.
   */
  readonly costUnknown?: boolean;
  readonly declaredPhases?: number | null;
  readonly observedPhases?: number | null;
  readonly declaredParallelWidths?: ReadonlyArray<number | 'dynamic'> | null;
  readonly tokenReconciliationDelta?: number | null;
  readonly incomplete?: boolean;
  readonly errorReason?: string | null;
  readonly runSource?: string | null;
  readonly scriptPath?: string | null;
  readonly workflowJsonPath?: string | null;
}

// Declared topology parsed from the workflow script (counts only — no
// per-phase timeline exists in the rollup).
export interface WorkflowTopology {
  readonly workflowName?: string | null;
  readonly declaredPhases?: number | null;
  readonly declaredPhaseCalls?: number | null;
  readonly declaredAgents?: number | null;
  readonly declaredParallelWidths?: ReadonlyArray<number | 'dynamic'> | null;
}

// Mirrors WorkflowAgentDto serialized by the /api/workflows/:runId route
// (src/dashboard/routes/api-handler.ts). The on-disk wf_*.json rollup only
// carries an aggregate `tokens` count and `toolCalls` per agent — there is NO
// input/output/cache token split and no per-agent usd.
export interface AgentRow {
  readonly agentId: string;
  readonly label: string;
  readonly phaseIndex: number;
  readonly phaseTitle: string;
  readonly model: string;
  readonly state: string;
  readonly attempt: number;
  readonly durationMs: number | null;
  readonly tokens: number;
  readonly toolCalls: number;
  readonly startedAt: number | null;
}

// Wire shape returned by the detail route: { run, agents, topology }.
export interface WorkflowRunDetailResponse {
  readonly run: WorkflowRunInfo;
  readonly agents: ReadonlyArray<AgentRow>;
  readonly topology: WorkflowTopology | null;
}

// Bare array (not { runs }) — feeds straight into Array.isArray() at call
// sites; a wrapper object would render an empty list.
export const fetchWorkflows = (signal?: AbortSignal): Promise<ReadonlyArray<WorkflowRunInfo>> =>
  getJson<ReadonlyArray<WorkflowRunInfo>>('/api/workflows', signal);
export const fetchWorkflowDetail = (
  runId: string,
  signal?: AbortSignal,
): Promise<WorkflowRunDetailResponse> =>
  getJson<WorkflowRunDetailResponse>(`/api/workflows/${encodeURIComponent(runId)}`, signal);

export interface DriftCorrelationEntry {
  readonly fromHash: string;
  readonly toHash: string;
  readonly successRateDelta: number | null;
  readonly tokensDelta: number;
  readonly thrashingDelta: number;
  readonly efficiencyDelta: number | null;
  readonly verdict: 'improved' | 'degraded' | 'neutral' | 'insufficient_data';
}

export interface PromptVariantStatsEntry {
  readonly promptHash: string;
  readonly sessionCount: number;
  readonly avgSuccessRate: number | null;
  readonly avgTokensPerSession: number;
  readonly avgThrashingIncidents: number;
  readonly avgEfficiency: number | null;
  readonly firstSeen: number;
  readonly lastSeen: number;
}

export interface InstructionDriftResponse {
  readonly currentPromptHash: string | null;
  readonly uniquePromptVariants: number;
  readonly variantStats: readonly PromptVariantStatsEntry[];
  readonly recentCorrelations: readonly DriftCorrelationEntry[];
  readonly currentVariantSessionCount: number;
}

export const fetchInstructionDrift = (signal?: AbortSignal): Promise<InstructionDriftResponse> =>
  getJson<InstructionDriftResponse>('/api/instruction-drift', signal);

// Mirrors ApiFailureTracker's own shapes (src/metrics/api-failure-tracker.ts)
// verbatim — this file has no import wired to server-side tracker types, so
// every response shape here is re-declared rather than imported, same as
// QualityProxyMetrics above.
export type ApiErrorType =
  | 'rate_limit'
  | 'timeout'
  | 'connection_error'
  | 'server_error'
  | 'context_length_exceeded'
  | 'authentication'
  | 'unknown';

export type SessionPhase = 'early' | 'middle' | 'late';

export interface ApiFailureEvent {
  readonly errorType: ApiErrorType;
  readonly model: string;
  readonly timestamp: number;
  readonly turnNumber: number;
  readonly tokensInFlight: number;
  readonly recoveryMs: number | null;
  readonly retryCount: number;
  readonly recoverySucceeded: boolean | null;
  readonly sessionPhase: SessionPhase;
  readonly duringToolExecution: boolean;
}

export interface ModelReliabilityScorecard {
  readonly model: string;
  readonly totalRequests: number;
  readonly failureCount: number;
  readonly failureRate: number | null;
  readonly throttleCount: number;
  readonly throttleFrequency: number | null;
  readonly meanRecoveryMs: number | null;
  readonly p95LatencyMs: number | null;
  readonly tokensLost: number;
  readonly estimatedCostLostUsd: number;
}

export interface ThrottleAlert {
  readonly model: string;
  readonly count: number;
  readonly windowMinutes: number;
  readonly timestamp: number;
}

export interface ApiFailureMetrics {
  readonly totalFailures: number;
  readonly byErrorType: Readonly<Record<ApiErrorType, number>>;
  readonly byModel: Readonly<Record<string, ModelReliabilityScorecard>>;
  readonly bySessionPhase: Readonly<Record<SessionPhase, number>>;
  readonly totalTokensLost: number;
  readonly totalEstimatedCostLostUsd: number;
  readonly meanTimeToRecoveryMs: number | null;
  readonly throttleAlerts: readonly ThrottleAlert[];
  readonly recentFailures: readonly ApiFailureEvent[];
  readonly dataAvailable: boolean;
  readonly note: string;
}

export const fetchApiFailures = (signal?: AbortSignal): Promise<ApiFailureMetrics> =>
  getJson<ApiFailureMetrics>('/api/api-failures', signal);

export const qk = {
  sessionCurrent: ['session', 'current'] as const,
  sessionsList: (limit: number) => ['sessions', 'list', limit] as const,
  sessionsByIds: (ids: readonly string[]) => ['sessions', 'byIds', ...[...ids].sort()] as const,
  sessionDetail: (id: string) => ['session', id] as const,
  cost: ['cost'] as const,
  antiPatterns: ['anti-patterns'] as const,
  computeWaste: ['compute-waste'] as const,
  audit: ['audit'] as const,
  weekly: ['weekly'] as const,
  digestPreview: ['digest-preview'] as const,
  budget: ['budget'] as const,
  costPerOutcome: (days: number) => ['cost-per-outcome', days] as const,
  usageInsights: (window: number | 'today') => ['usage-insights', window] as const,
  personalCoach: ['personal-coach'] as const,
  instructionDrift: ['instruction-drift'] as const,
  apiFailures: ['api-failures'] as const,
  recommendations: ['recommendations'] as const,
  claudeMdImpact: ['claudemd-impact'] as const,
  collaborationProfile: ['collaboration-profile'] as const,
  alertsRecent: ['alerts', 'recent'] as const,
  alertsRules: ['alerts', 'rules'] as const,
  sessionReplay: (id: string) => ['session', id, 'replay'] as const,
  sessionSubagents: (id: string) => ['session', id, 'subagents'] as const,
  agentCalls: (sessionId: string, agentId: string) =>
    ['session', sessionId, 'subagent', agentId, 'calls'] as const,
  qualityProxy: ['quality-proxy'] as const,
  toolSelectionScore: ['tool-selection-score'] as const,
  gitEfficiency: (window: string, scope: string) => ['git-efficiency', window, scope] as const,
  concurrency: ['concurrency'] as const,
  concurrencyHistory: (days: number) => ['concurrency', 'history', days] as const,
  activityHeatmap: (view: string) => ['activity-heatmap', view] as const,
  context: ['context'] as const,
  modelUsage: ['model-usage'] as const,
  taskCompletion: ['task-completion'] as const,
  cacheHealth: ['cache-health'] as const,
  costPerTool: (days?: number) => ['cost-per-tool', days] as const,
  skills: (days: number) => ['skills', days] as const,
  skillDetail: (name: string, days: number) => ['skills', days, name] as const,
  settings: ['settings'] as const,
  artifacts: ['artifacts'] as const,
  sessionsLive: ['sessions', 'live'] as const,
  sessionsTodayAggregate: ['sessions', 'today', 'aggregate'] as const,
  workflows: ['workflows'] as const,
  workflowDetail: (runId: string) => ['workflow', runId] as const,
  diagnostics: ['diagnostics'] as const,
  usageReportsPreview: ['usage-reports', 'preview'] as const,
};
