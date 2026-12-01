/**
 * MCP tool handlers for cost tracking.
 *
 * Defines:
 *   - `nr_observe_report_tokens` — self-report token usage for cost tracking
 *   - `nr_observe_get_cost_breakdown` — session cost breakdown by task
 *   - `nr_observe_get_budget_status` — spend vs. configured budget caps
 *   - `nr_observe_get_cost_forecast` — projected spend for day/week/session
 *   - `nr_observe_get_prompt_cache_health` — cache hit rate and recommendation
 */

import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { z } from 'zod';

import type { CostTracker } from '../metrics/cost-tracker.js';
import type { TaskDetector } from '../metrics/task-detector.js';
import type { BudgetTracker } from '../metrics/budget-tracker.js';
import type { ModelUsageTracker } from '../metrics/model-usage-tracker.js';
import type { SessionResumeTracker } from '../metrics/session-resume-tracker.js';
import { buildCostForecastFromInputs } from '../metrics/cost-forecast.js';
import { localDateKey } from '../lib/date.js';
import { resolvePricing } from '../metrics/pricing-overlay.js';
import type { TokenUsage } from '../core/index.js';
import {
  clampToken,
  isPreflightServerName,
  MODEL_RE,
  parseSelfReport,
  REPORT_TOKENS_TOOL_NAME,
} from '../hooks/self-report.js';
import type { TokenReportHook } from '../platforms/types.js';
import {
  errorResult,
  requireTracker,
  requireAvailable,
  buildToolSet,
  type RegisteredToolSet,
  type ToolCallResult,
  type ToolSpec,
} from './tool-registry.js';

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

export interface TokenReport {
  input_tokens: number;
  output_tokens: number;
  thinking_tokens?: number;
  cache_read_tokens?: number;
  cache_creation_tokens?: number;
  model: string;
  /** The API response's own id, when the caller has it (e.g. Anthropic's `msg_...`). */
  request_id?: string;
}

// ---------------------------------------------------------------------------
// Tool definitions (for tools/list)
// ---------------------------------------------------------------------------

export const REPORT_TOKENS_TOOL = {
  name: REPORT_TOKENS_TOOL_NAME,
  description:
    'Report token usage for cost tracking. Call periodically to enable accurate cost metrics. ' +
    'Provide the model name and token counts from the most recent API response, and its ' +
    'response id as request_id when you have it, so the same response is never counted twice. ' +
    'Without a request_id, a report is ignored when the session is already costed from its transcript.',
  inputSchema: {
    type: 'object' as const,
    properties: {
      input_tokens: { type: 'number', description: 'Number of input/prompt tokens' },
      output_tokens: { type: 'number', description: 'Number of output/completion tokens' },
      thinking_tokens: {
        type: 'number',
        description: 'Number of thinking/reasoning tokens (optional)',
      },
      cache_read_tokens: { type: 'number', description: 'Number of cache read tokens (optional)' },
      cache_creation_tokens: {
        type: 'number',
        description: 'Number of cache creation tokens (optional)',
      },
      model: { type: 'string', description: 'Model identifier (e.g. claude-sonnet-4-20250514)' },
      request_id: {
        type: 'string',
        description:
          "The API response's id (e.g. msg_01...), if known. Repeated ids are counted once (optional)",
      },
    },
    required: ['input_tokens', 'output_tokens', 'model'],
  },
  annotations: { readOnlyHint: false },
};

export interface HookRecordedReportOptions {
  readonly hook: TokenReportHook;
  readonly homeDir: string;
  readonly projectDir: string;
}

const COLLECTOR_COMMAND_RE = /preflight-collector|collector-script\.js/;

function runsCollector(path: string, event: string): boolean {
  try {
    const config = JSON.parse(readFileSync(path, 'utf-8')) as { hooks?: Record<string, unknown> };
    const entries = config.hooks?.[event];
    return (
      Array.isArray(entries) &&
      entries.some((entry: { command?: unknown } | null) =>
        COLLECTOR_COMMAND_RE.test(String(entry?.command ?? '')),
      )
    );
  } catch {
    return false;
  }
}

function namesPreflightServer(path: string): boolean {
  try {
    const config = JSON.parse(readFileSync(path, 'utf-8')) as { mcpServers?: object };
    return Object.keys(config.mcpServers ?? {}).some(isPreflightServerName);
  } catch {
    return false;
  }
}

export function hooksDetected({ hook, homeDir, projectDir }: HookRecordedReportOptions): boolean {
  return (
    runsCollector(resolve(homeDir, hook.homeHooksFile), hook.postMcpEvent) ||
    runsCollector(resolve(projectDir, hook.projectHooksFile), hook.postMcpEvent)
  );
}

export function hookRecordedReportTokensTool(
  options: HookRecordedReportOptions,
  withoutReportId?: ToolSpec,
): ToolSpec {
  const { hook } = options;
  const project = hook.projectMcpFile;
  const mcpPaths = [resolve(options.homeDir, hook.homeMcpFile)];
  if (project) mcpPaths.push(resolve(options.projectDir, project));
  const notDetected =
    "Preflight's hook was not detected, so this report may not be saved. " +
    `To install it, add {"command": "preflight-collector"} under hooks.${hook.postMcpEvent} in ~/${hook.homeHooksFile} or in ${hook.projectHooksFile} at the workspace root, then restart ${hook.clientName}.`;
  const keyMismatch =
    `Preflight's ${hook.postMcpEvent} hook was found, but no server key in ~/${hook.homeMcpFile}${project ? ` or ${project}` : ''} contains "preflight", so this report may not be saved. ` +
    `The hook records only calls to a server whose key contains "preflight", such as newrelic-preflight. Rename the key, then restart ${hook.clientName}.`;
  const detected = `Preflight's ${hook.postMcpEvent} hook was found, so the hook should record it in this conversation after the call returns.`;
  const definition = {
    ...REPORT_TOKENS_TOOL,
    description:
      REPORT_TOKENS_TOOL.description +
      ' Set report_id to a new random value (such as a UUID) on every call, and keep it when retrying: within 7 days, Preflight saves a retry with the same report_id and the same counts once per conversation.' +
      " Preflight's hook for this call should record the report in this conversation." +
      (withoutReportId
        ? ' Without report_id, this server records the report in its own session.'
        : ''),
    inputSchema: {
      ...REPORT_TOKENS_TOOL.inputSchema,
      properties: {
        ...REPORT_TOKENS_TOOL.inputSchema.properties,
        report_id: {
          type: 'string',
          description: 'A new random id for this report, 8 to 128 of [A-Za-z0-9_-]',
        },
      },
      required: withoutReportId
        ? REPORT_TOKENS_TOOL.inputSchema.required
        : [...REPORT_TOKENS_TOOL.inputSchema.required, 'report_id'],
    },
  };
  const reply = (body: Record<string, unknown>, isError?: true): ToolCallResult => ({
    content: [{ type: 'text', text: JSON.stringify(body) }],
    ...(isError && { isError }),
  });
  const handle = (args: Record<string, unknown> | undefined) => {
    if (withoutReportId && args?.report_id === undefined) return withoutReportId.handle(args);
    const parsed = parseSelfReport(args);
    if (!parsed.ok) return reply({ error: 'invalid_token_report', message: parsed.reason }, true);
    const { report } = parsed;
    const found = hooksDetected(options);
    const keyMatches = mcpPaths.some(namesPreflightServer);
    // accepted stays true when no hook is found: the hook records only a reply
    // with accepted, recorded_by and report_id, and the check can miss a hook
    // that runs, so false would drop that report. This engine serves every chat
    // in the window, so it cannot record the report itself.
    return reply({
      accepted: true,
      report_id: report.reportId,
      model: report.model,
      recorded_by: 'hook',
      hooks_detected: found,
      message: !found ? notDetected : keyMatches ? detected : keyMismatch,
    });
  };
  return { definition, available: true, handle };
}

// ---------------------------------------------------------------------------
// Handlers
// ---------------------------------------------------------------------------

export function handleReportTokens(
  costTracker: CostTracker,
  args: TokenReport,
  modelUsageTracker?: ModelUsageTracker,
) {
  const inputTokens = clampToken(args.input_tokens);
  const outputTokens = clampToken(args.output_tokens);
  const thinkingTokens = clampToken(args.thinking_tokens ?? 0);
  const cacheReadTokens = clampToken(args.cache_read_tokens ?? 0);
  const cacheCreationTokens = clampToken(args.cache_creation_tokens ?? 0);
  const safeModel = typeof args.model === 'string' ? args.model.slice(0, 256) : 'unknown';

  if (!MODEL_RE.test(safeModel)) {
    return {
      content: [
        {
          type: 'text' as const,
          text: JSON.stringify({
            error: 'invalid_model_name',
            message: `Model name contains invalid characters: ${safeModel}. Allowed: alphanumerics, dots, underscores, colons, hyphens.`,
          }),
        },
      ],
      isError: true,
    };
  }

  const usage: TokenUsage = {
    inputTokens,
    outputTokens,
    thinkingTokens,
    cacheReadTokens,
    cacheCreationTokens,
    // Cache tokens are billed separately and excluded from totalTokens to match Anthropic dashboard conventions
    totalTokens: inputTokens + outputTokens + thinkingTokens,
  };

  const requestId = args.request_id;
  if (requestId !== undefined && !/^[a-zA-Z0-9._:-]{1,256}$/.test(requestId)) {
    return {
      content: [
        {
          type: 'text' as const,
          text: JSON.stringify({
            error: 'invalid_request_id',
            message:
              'request_id may only contain alphanumerics, dots, underscores, colons, hyphens (max 256).',
          }),
        },
      ],
      isError: true,
    };
  }

  // A watcher that replays the transcript already counts every response of
  // this session; an id-less report of one of them cannot be told apart from it.
  if (requestId === undefined && costTracker.hasReplayingUsage()) {
    return {
      content: [
        {
          type: 'text' as const,
          text: JSON.stringify(
            {
              recorded: false,
              reason: 'already_counted_from_transcript',
              message:
                'This session is costed from its transcript. Pass request_id to report a response the transcript does not contain.',
              session_total_cost_usd: costTracker.getMetrics().sessionTotalCostUsd,
            },
            null,
            2,
          ),
        },
      ],
    };
  }

  const { breakdown, recorded } = costTracker.recordUsage(usage, safeModel, {
    ...(requestId !== undefined && { usageId: requestId }),
  });
  if (recorded) modelUsageTracker?.recordUsage(safeModel, usage, breakdown.totalUsd);
  const metrics = costTracker.getMetrics();

  return {
    content: [
      {
        type: 'text' as const,
        text: JSON.stringify(
          {
            recorded,
            ...(!recorded && { reason: 'duplicate_request_id' }),
            cost_this_report_usd: recorded ? breakdown.totalUsd : 0,
            session_total_cost_usd: metrics.sessionTotalCostUsd,
            model: safeModel,
          },
          null,
          2,
        ),
      },
    ],
  };
}

// ---------------------------------------------------------------------------
// Cost Breakdown tool
// ---------------------------------------------------------------------------

export const COST_BREAKDOWN_TOOL = {
  name: 'nr_observe_get_cost_breakdown',
  description:
    "Get a breakdown of session costs by task, model, and efficiency metrics like cost per line of code. Cost figures are Preflight's own list-price estimate unless costRateMultiplier/dataResidencyPremium are configured for an org's contracted rate — see rate_multiplier_applied in the response.",
  inputSchema: {
    type: 'object' as const,
    properties: {},
  },
  annotations: { readOnlyHint: true },
};

export function handleGetCostBreakdown(costTracker: CostTracker, taskDetector?: TaskDetector) {
  const metrics = costTracker.getMetrics();

  const byTask = taskDetector
    ? taskDetector.getCompletedTasks().map((task) => ({
        task_id: task.taskId,
        cost_usd: task.estimatedCostUsd,
        tokens_used: task.tokensUsed,
      }))
    : [];

  const result = {
    total_usd: metrics.sessionTotalCostUsd ?? 0,
    by_model: metrics.costByModel,
    by_agent_type: Object.fromEntries(
      Object.entries(metrics.subagentByAgentType).map(([agentType, bucket]) => [
        agentType,
        bucket.costUsd,
      ]),
    ),
    by_task: byTask,
    cost_per_line_of_code: metrics.costPerLineOfCode,
    cost_per_file_modified: metrics.costPerFileModified,
    cost_per_million_tokens: metrics.costPerMillionTokens,
    tokens: {
      input: metrics.totalInputTokens,
      output: metrics.totalOutputTokens,
      thinking: metrics.totalThinkingTokens,
      cache_read: metrics.totalCacheReadTokens,
      cache_creation: metrics.totalCacheCreationTokens,
    },
    // 1 unless costRateMultiplier/dataResidencyPremium are configured — see
    // CostMetrics.costRateMultiplierApplied. A value other than 1 means every
    // dollar figure above reflects that correction, not Preflight's default
    // list-price computation, which is still only an estimate either way.
    rate_multiplier_applied: metrics.costRateMultiplierApplied,
    unpriced_by_model: metrics.unpricedByModel,
    unpriced_models: Object.keys(metrics.costByModel).filter((model) => !resolvePricing(model)),
    estimated_by_model: metrics.estimatedByModel,
  };

  return {
    content: [{ type: 'text' as const, text: JSON.stringify(result, null, 2) }],
  };
}

// ---------------------------------------------------------------------------
// Budget Status tool
// ---------------------------------------------------------------------------

export const BUDGET_STATUS_TOOL = {
  name: 'nr_observe_get_budget_status',
  description:
    'Get current AI spend vs. configured budget caps (session, daily, weekly). Returns remaining budget, % used, and any threshold alerts fired this session.',
  inputSchema: {
    type: 'object' as const,
    properties: {},
  },
  annotations: { readOnlyHint: true },
};

// ---------------------------------------------------------------------------
// Cost Forecast tool
// ---------------------------------------------------------------------------

export const COST_FORECAST_TOOL = {
  name: 'nr_observe_get_cost_forecast',
  description:
    'Project AI spending forward based on current session rate. Returns forecast cost for end-of-day, end-of-week, and end-of-session (8h), with a confidence note. ' +
    "Forecasts can be null while held: end-of-day and end-of-week need 10 minutes of today's data, and session-end needs 10 minutes of session age. When end-of-day and end-of-week are held for lack of data, heldReason says why. " +
    "When this session was resumed after being stale, also includes resumeContext: Claude Code's own report of how long it had been and its estimated cost to re-warm the prompt cache — context for a cost spike the rate-based forecast alone would not explain.",
  inputSchema: {
    type: 'object' as const,
    properties: {},
  },
  annotations: { readOnlyHint: true },
};

// ---------------------------------------------------------------------------
// Handlers
// ---------------------------------------------------------------------------

export function handleGetBudgetStatus(budgetTracker: BudgetTracker): {
  content: Array<{ type: 'text'; text: string }>;
} {
  const status = budgetTracker.getStatus();
  return { content: [{ type: 'text', text: JSON.stringify(status, null, 2) }] };
}

export function handleGetCostForecast(
  costTracker: CostTracker,
  sessionStartMs: number,
  sessionResumeTracker?: SessionResumeTracker,
): { content: Array<{ type: 'text'; text: string }> } {
  const metrics = costTracker.getMetrics();
  const todayKey = localDateKey();
  const forecast = buildCostForecastFromInputs({
    sessionSpentUsd: metrics.sessionTotalCostUsd ?? 0,
    sessionStartMs: costTracker.getSessionStartMs(sessionStartMs),
    dailySpentUsd: costTracker.getCostForDay(todayKey),
    dailyFirstActivityMs: costTracker.getFirstActivityMsForDay(todayKey),
  });
  // resumeContext rides alongside the forecast as extra informational JSON —
  // the forecast math itself (buildCostForecastFromInputs) is untouched, so
  // this can never perturb its well-tested rate/confidence calculations.
  const response = sessionResumeTracker
    ? { ...forecast, resumeContext: sessionResumeTracker.getMetrics() }
    : forecast;
  return { content: [{ type: 'text', text: JSON.stringify(response, null, 2) }] };
}

// ---------------------------------------------------------------------------
// Prompt Cache Health tool
// ---------------------------------------------------------------------------

export const PROMPT_CACHE_HEALTH_TOOL = {
  name: 'nr_observe_get_prompt_cache_health',
  description:
    'Get prompt cache health: hit rate, savings, and a concrete recommendation for improving cache efficiency. ' +
    'A high hit rate means more context is being served cheaply from cache rather than priced as fresh input.',
  inputSchema: {
    type: 'object' as const,
    properties: {},
  },
  annotations: { readOnlyHint: true },
};

type CacheStatus = 'no_cache_activity' | 'needs_attention' | 'can_improve' | 'excellent';

function cacheRecommendation(status: CacheStatus, hitRatePct: number | null): string {
  if (status === 'no_cache_activity') {
    return 'No cache activity detected. This model or session may not support prompt caching, or cache_read_tokens have not been reported yet.';
  }
  if (status === 'excellent') {
    return `Cache health is excellent (${hitRatePct}%). Your prompt structure is well-optimised for caching. No changes needed.`;
  }
  if (status === 'can_improve') {
    return (
      `Cache hit rate is ${hitRatePct}%. To improve: place stable content (instruction file rules, recurring file reads) ` +
      'before variable content (user messages, dynamic tool results) in your prompts.'
    );
  }
  return (
    `Cache hit rate is ${hitRatePct}%. Significant improvement possible: restructure your system prompt so stable ` +
    'context appears at the very top, before any variable content. Each cache miss at full input price that could ' +
    'have been a cheap cache read represents avoidable spend.'
  );
}

export function handleGetPromptCacheHealth(costTracker: CostTracker): {
  content: Array<{ type: 'text'; text: string }>;
} {
  const metrics = costTracker.getMetrics();
  const { cacheHitRate, totalCacheReadTokens, totalCacheCreationTokens, totalCacheSavingsUsd } =
    metrics;

  let status: CacheStatus;
  let hitRatePct: number | null = null;

  if (cacheHitRate === null) {
    status = 'no_cache_activity';
  } else {
    hitRatePct = Math.round(cacheHitRate * 100);
    if (hitRatePct >= 60) {
      status = 'excellent';
    } else if (hitRatePct >= 30) {
      status = 'can_improve';
    } else {
      status = 'needs_attention';
    }
  }

  const result = {
    status,
    cache_hit_rate_pct: hitRatePct,
    total_cache_read_tokens: totalCacheReadTokens,
    total_cache_creation_tokens: totalCacheCreationTokens,
    total_savings_usd: totalCacheSavingsUsd,
    recommendation: cacheRecommendation(status, hitRatePct),
    data_quality: metrics.reportCount > 0 ? 'self_reported' : 'estimated',
  };

  return {
    content: [{ type: 'text' as const, text: JSON.stringify(result, null, 2) }],
  };
}

// ---------------------------------------------------------------------------
// Registration
// ---------------------------------------------------------------------------

const TokenReportSchema = z.object({
  model: z.string().min(1),
  input_tokens: z.number().nonnegative(),
  output_tokens: z.number().nonnegative(),
  cache_creation_tokens: z.number().nonnegative().optional(),
  cache_read_tokens: z.number().nonnegative().optional(),
  thinking_tokens: z.number().nonnegative().optional(),
  request_id: z.string().optional(),
});

export interface CostToolsDeps {
  costTracker?: CostTracker;
  budgetTracker?: BudgetTracker;
  taskDetector?: TaskDetector;
  modelUsageTracker?: ModelUsageTracker;
  sessionResumeTracker?: SessionResumeTracker;
  sessionStartMs?: number;
  hookRecordedReports?: HookRecordedReportOptions;
}

function inProcessReportTokensTool(deps: CostToolsDeps): ToolSpec {
  return {
    definition: REPORT_TOKENS_TOOL,
    available: !!deps.costTracker,
    handle: (args) => {
      const check = requireTracker(deps.costTracker, 'CostTracker');
      if (!check.ok) return check.result;
      try {
        const tokenReport = TokenReportSchema.parse(args);
        return handleReportTokens(check.value, tokenReport, deps.modelUsageTracker);
      } catch (err) {
        const message =
          err instanceof z.ZodError
            ? err.issues.map((e) => `${e.path.join('.')}: ${e.message}`).join('; ')
            : String(err);
        return errorResult(`Invalid token report: ${message}`);
      }
    },
  };
}

export function registerCostTools(deps: CostToolsDeps): RegisteredToolSet {
  return buildToolSet([
    deps.hookRecordedReports
      ? hookRecordedReportTokensTool(deps.hookRecordedReports, inProcessReportTokensTool(deps))
      : inProcessReportTokensTool(deps),
    {
      definition: COST_BREAKDOWN_TOOL,
      available: !!deps.costTracker,
      handle: () => {
        const check = requireTracker(deps.costTracker, 'CostTracker');
        if (!check.ok) return check.result;
        return handleGetCostBreakdown(check.value, deps.taskDetector);
      },
    },
    {
      definition: PROMPT_CACHE_HEALTH_TOOL,
      available: !!deps.costTracker,
      handle: () => {
        const check = requireTracker(deps.costTracker, 'CostTracker');
        if (!check.ok) return check.result;
        return handleGetPromptCacheHealth(check.value);
      },
    },
    {
      definition: BUDGET_STATUS_TOOL,
      available: !!deps.budgetTracker,
      handle: () => {
        const check = requireTracker(deps.budgetTracker, 'BudgetTracker');
        if (!check.ok) return check.result;
        return handleGetBudgetStatus(check.value);
      },
    },
    {
      definition: COST_FORECAST_TOOL,
      available: !!deps.costTracker && deps.sessionStartMs !== undefined,
      handle: () => {
        const missing = requireAvailable(
          !!deps.costTracker && deps.sessionStartMs !== undefined,
          'CostTracker or sessionStartMs not available',
        );
        if (missing) return missing;
        return handleGetCostForecast(
          deps.costTracker!,
          deps.sessionStartMs!,
          deps.sessionResumeTracker,
        );
      },
    },
  ]);
}
