/**
 * MCP tool definitions and handlers for cross-session analytics and digest delivery.
 *
 * Tools: nr_observe_get_session_history, nr_observe_get_weekly_summary,
 *   nr_observe_get_trends, nr_observe_get_collaboration_profile,
 *   nr_observe_get_claudemd_impact, nr_observe_get_cost_per_outcome,
 *   nr_observe_get_recommendations, nr_observe_get_platform_comparison,
 *   nr_observe_get_team_summary, nr_observe_get_agent_team_cost,
 *   nr_observe_subscribe_digest,
 *   nr_observe_unsubscribe_digest, nr_observe_send_digest,
 *   nr_observe_get_digest_preview, nr_observe_get_personal_insights
 *
 * Tool defs and handlers are exported for integration into the main
 * registerTools() in session-stats.ts.
 */

import { readFileSync, writeFileSync } from 'node:fs';

import { SecretCommandSchema } from '../config.js';
import { validateSsrfUrl } from '../security/index.js';
import { stagingHost } from '../core/transport/http-client.js';
import type { LoadSessionsOptions, SessionStore } from '../storage/session-store.js';
import { digestPlainText, formatSlackDigest } from '../digest/digest-formatter.js';
import { sendSlackDigest } from '../digest/digest-sender.js';
import type { WeeklySummaryGenerator, WeeklySummary } from '../storage/weekly-summary.js';
import { getIsoWeekId } from '../storage/weekly-summary.js';
import type { TrendAnalyzer } from '../metrics/trend-analyzer.js';
import type { CollaborationProfiler } from '../metrics/collaboration-profile.js';
import type { ClaudeMdTracker } from '../metrics/claudemd-tracker.js';
import { summarizeAgentTeams } from '../metrics/agent-team-cost.js';
import { attributeSessionCosts } from '../metrics/cost-per-outcome.js';
import { inWindowCost, loadSessionsActiveSince } from '../storage/session-window.js';
import type { CostPerOutcomeAnalyzer } from '../metrics/cost-per-outcome.js';
import type { TaskDetector } from '../metrics/task-detector.js';
import type { RecommendationEngine } from '../metrics/recommendation-engine.js';
import { PersonalCoach } from '../metrics/personal-coach.js';
import {
  getPlatformSupportTierMap,
  getPlatformVisibilityMap,
  lookupSupportTier,
} from '../platforms/platform-registry.js';
import {
  requireTracker,
  requireAvailable,
  buildToolSet,
  type RegisteredToolSet,
} from './tool-registry.js';

export function getNerdgraphUrl(collectorHost: string | null): string {
  if (collectorHost === 'staging') return `https://${stagingHost('api')}/graphql`;
  if (collectorHost === 'eu') return 'https://api.eu.newrelic.com/graphql';
  if (collectorHost === 'jp') return 'https://api.jp.newrelic.com/graphql';
  return 'https://api.newrelic.com/graphql';
}

// ---------------------------------------------------------------------------
// Tool definitions
// ---------------------------------------------------------------------------

export const SESSION_HISTORY_TOOL = {
  name: 'nr_observe_get_session_history',
  description:
    'Get a list of past sessions with summary metrics (efficiency, cost, tool calls, outcome).',
  inputSchema: {
    type: 'object' as const,
    properties: {
      since: {
        type: 'string',
        description: 'ISO date string to filter sessions from (e.g., "2026-04-01")',
      },
      developer: {
        type: 'string',
        description: 'Filter by developer name',
      },
      limit: {
        type: 'number',
        description: 'Maximum number of sessions to return (default: 20)',
      },
    },
  },
  annotations: { readOnlyHint: true },
};

export const AGENT_TEAM_COST_TOOL = {
  name: 'nr_observe_get_agent_team_cost',
  description:
    'Get what each Claude Code agent team run cost: the lead session plus every split-pane teammate session, with a per-session breakdown. Only teams with at least one recorded teammate session appear.',
  inputSchema: {
    type: 'object' as const,
    properties: {
      since: {
        type: 'string',
        description: 'ISO date string to filter sessions from (e.g., "2026-04-01")',
      },
      limit: {
        type: 'number',
        description: 'Maximum number of teams to return, highest cost first (default: 20)',
      },
    },
  },
  annotations: { readOnlyHint: true },
};

export const WEEKLY_SUMMARY_TOOL = {
  name: 'nr_observe_get_weekly_summary',
  description:
    'Get a weekly summary report with per-developer breakdown, cost, efficiency, and anti-pattern counts.',
  inputSchema: {
    type: 'object' as const,
    properties: {
      week: {
        type: 'string',
        description: 'ISO week (e.g., "2026-W16") or "latest" for the most recent summary',
      },
    },
  },
  annotations: { readOnlyHint: true },
};

export const TRENDS_TOOL = {
  name: 'nr_observe_get_trends',
  description:
    'Get trend data for a metric over time: weekly efficiency, cost, task success rate, or tool call counts.',
  inputSchema: {
    type: 'object' as const,
    properties: {
      metric: {
        type: 'string',
        description:
          'Metric to trend: "efficiency", "cost", "task_success", or "tool_calls" (default: "efficiency")',
      },
      developer: {
        type: 'string',
        description: 'Filter by developer name',
      },
      weeks: {
        type: 'number',
        description: 'Number of weeks to include (default: 8)',
      },
    },
  },
  annotations: { readOnlyHint: true },
};

export const COLLABORATION_PROFILE_TOOL = {
  name: 'nr_observe_get_collaboration_profile',
  description:
    "Get a developer's collaboration profile: specificity, autonomy, correction rate, task complexity, and classification. Self-coaching only; not for evaluating individuals.",
  inputSchema: {
    type: 'object' as const,
    properties: {
      developer: {
        type: 'string',
        description: 'Developer name (default: current developer)',
      },
    },
  },
  annotations: { readOnlyHint: true },
};

export const CLAUDEMD_IMPACT_TOOL = {
  name: 'nr_observe_get_claudemd_impact',
  description:
    "Get the impact report for the most recent change to the project's instruction file " +
    "(CLAUDE.md, or the active platform's equivalent — e.g. .cursorrules on Cursor): " +
    'before/after comparison with deltas and verdict.',
  inputSchema: {
    type: 'object' as const,
    properties: {},
  },
  annotations: { readOnlyHint: true },
};

export const COST_PER_OUTCOME_TOOL = {
  name: 'nr_observe_get_cost_per_outcome',
  description:
    'Get cost breakdown by outcome type (bug fix, feature, refactor, etc.) with waste ratio and ROI estimate. When session history is available, each saved session counts as one task, and the current session is included as of its last 30s checkpoint.',
  inputSchema: {
    type: 'object' as const,
    properties: {
      since: {
        type: 'string',
        description:
          'ISO date string to filter from (e.g., "2026-04-01"). Sessions active at or after this time are included, each counted from that time on.',
      },
    },
  },
  annotations: { readOnlyHint: true },
};

export const RECOMMENDATIONS_TOOL = {
  name: 'nr_observe_get_recommendations',
  description:
    'Get personalized optimization recommendations covering cost, efficiency, prompt engineering, CLAUDE.md impact, and model selection.',
  inputSchema: {
    type: 'object' as const,
    properties: {
      developer: {
        type: 'string',
        description: 'Developer name (default: current developer)',
      },
      topN: {
        type: 'number',
        description: 'Maximum number of recommendations to return',
      },
    },
  },
  annotations: { readOnlyHint: true },
};

export const MODEL_RECOMMENDATION_TOOL = {
  name: 'nr_observe_get_model_recommendation',
  description:
    'Get a data-driven model recommendation ranked by historical efficiency score, cost, and task success rate across past sessions, both overall and broken down by task outcome type (bug_fix, feature, refactor, investigation, configuration, documentation, failed_attempt).',
  inputSchema: {
    type: 'object' as const,
    properties: {
      developer: {
        type: 'string',
        description: 'Developer name to scope the ranking to (default: aggregate across all)',
      },
      since: {
        type: 'string',
        description:
          'ISO date string. Sessions active at or after this time are included, each counted whole, so average cost can include spend from before it.',
      },
    },
  },
  annotations: { readOnlyHint: true },
};

export const PLATFORM_COMPARISON_TOOL = {
  name: 'nr_observe_get_platform_comparison',
  description:
    'Compare AI coding assistant platforms side-by-side on a given metric: efficiency, cost, task_success, tool_calls, or error_rate. ' +
    'Each platform bucket is tagged with visibility_level (full-hooks, self-reported, or mcp-tools-only) — platforms differ in how much built-in tool activity Preflight can observe — and with support_tier (supported, community, deprecated, or unknown for a platform name Preflight does not recognize). A caveat is included when compared platforms span more than one visibility level or more than one support tier.',
  inputSchema: {
    type: 'object' as const,
    properties: {
      metric: {
        type: 'string',
        description:
          'Metric to compare: "efficiency", "cost", "task_success", "tool_calls", or "error_rate" (default: "efficiency")',
      },
      weeks: {
        type: 'number',
        description: 'Number of weeks to include (default: 4)',
      },
    },
  },
  annotations: { readOnlyHint: true },
};

export const TEAM_SUMMARY_TOOL = {
  name: 'nr_observe_get_team_summary',
  description:
    'Get aggregated AI coding cost and efficiency metrics for all developers in the configured team, queried via New Relic NRQL. Requires teamId to be set in config.',
  inputSchema: {
    type: 'object' as const,
    properties: {
      since: {
        type: 'string',
        description: 'Time window (e.g. "7 days ago", "1 day ago"). Default: "7 days ago".',
      },
    },
  },
  annotations: { readOnlyHint: true },
};

export const SUBSCRIBE_DIGEST_TOOL = {
  name: 'nr_observe_subscribe_digest',
  description:
    'Register a Slack webhook URL to receive weekly AI coding cost and efficiency summaries.',
  inputSchema: {
    type: 'object' as const,
    properties: {
      webhookUrl: {
        type: 'string',
        description: 'Slack incoming webhook URL (https://hooks.slack.com/...)',
      },
    },
    required: ['webhookUrl'],
  },
  annotations: { readOnlyHint: false },
};

export const UNSUBSCRIBE_DIGEST_TOOL = {
  name: 'nr_observe_unsubscribe_digest',
  description: 'Remove the registered Slack webhook for weekly digests.',
  inputSchema: { type: 'object' as const, properties: {} },
  annotations: { readOnlyHint: false },
};

export const SEND_DIGEST_TOOL = {
  name: 'nr_observe_send_digest',
  description:
    'Generate the current weekly AI coding summary and POST it to the configured Slack webhook immediately.',
  inputSchema: { type: 'object' as const, properties: {} },
  annotations: { readOnlyHint: false },
};

export const GET_DIGEST_PREVIEW_TOOL = {
  name: 'nr_observe_get_digest_preview',
  description:
    'Return the current weekly AI coding summary as the Slack digest would deliver it: Block Kit blocks plus plain text. Nothing is sent, and no webhook is needed. nr_observe_send_digest builds a fresh digest when it runs, so its content can differ if sessions were saved since.',
  inputSchema: { type: 'object' as const, properties: {} },
  annotations: { readOnlyHint: true },
};

export const PERSONAL_INSIGHTS_TOOL = {
  name: 'nr_observe_get_personal_insights',
  description:
    "Returns a narrative coaching report comparing this week's personal AI coding metrics against your historical baseline. " +
    'Includes highlights, regressions, streaks, and a top recommendation. ' +
    'Requires at least 2 weeks of session history. ' +
    'Returns status: "insufficient_data" with a message when history is too sparse. ' +
    'Self-coaching only; not for evaluating individuals.',
  inputSchema: {
    type: 'object' as const,
    properties: {},
    required: [],
  },
  annotations: { readOnlyHint: true },
};

// ---------------------------------------------------------------------------
// Utilities
// ---------------------------------------------------------------------------

export function toFiniteNumber(x: unknown, fallback = 0): number {
  const n = Number(x);
  return Number.isFinite(n) ? n : fallback;
}

// ---------------------------------------------------------------------------
// Handlers
// ---------------------------------------------------------------------------

/**
 * A numeric tool argument, or `fallback` when the caller sent anything that is not a finite number.
 * A numeric string such as "50" still counts, as it did before the guard.
 */
function finiteOr(value: unknown, fallback: number): number {
  const n = typeof value === 'string' && value.trim() !== '' ? Number(value) : value;
  return typeof n === 'number' && Number.isFinite(n) ? n : fallback;
}

export function handleGetSessionHistory(
  sessionStore: SessionStore,
  args: { since?: string; developer?: string; limit?: number },
) {
  const since = args.since ? new Date(args.since) : undefined;
  if (since && isNaN(since.getTime())) {
    return {
      content: [{ type: 'text' as const, text: JSON.stringify({ error: 'Invalid since date' }) }],
      isError: true,
    };
  }
  const developer = typeof args.developer === 'string' ? args.developer.slice(0, 256) : undefined;
  // A session resumed after `since` is listed whole, though its file carries its start date.
  const load = (o: LoadSessionsOptions) => sessionStore.loadAllSessions({ ...o, developer });
  const sessions = loadSessionsActiveSince(load, since).map((w) => w.session);

  const limit = Math.max(1, Math.min(Math.floor(finiteOr(args.limit, 20)), 500));
  const limited = sessions.slice(-limit);

  const result = limited.map((s) => ({
    session_id: s.sessionId,
    // Already redacted at persist time (session-store buildFullSessionSummary).
    session_name: s.sessionName ?? null,
    session_name_source: s.sessionNameSource ?? null,
    // Intent already redacted at persist time; null unless recordContent was on.
    session_intent: s.sessionIntent ?? null,
    developer: s.developer,
    start_time: new Date(s.startTime).toISOString(),
    duration_ms: s.durationMs,
    tool_calls: s.toolCallCount,
    efficiency_score: s.efficiencyScore,
    estimated_cost_usd: s.estimatedCostUsd,
    task_count: s.taskCount,
    outcome: s.outcome,
    model: s.model,
    skills: Object.keys(s.skillBreakdown ?? {}).sort(),
  }));

  return {
    content: [
      {
        type: 'text' as const,
        text: JSON.stringify({ sessions: result, count: result.length }, null, 2),
      },
    ],
  };
}

export function handleGetAgentTeamCost(
  sessionStore: SessionStore,
  args: { since?: string; limit?: number },
) {
  const since = args.since ? new Date(args.since) : undefined;
  if (since && isNaN(since.getTime())) {
    return {
      content: [{ type: 'text' as const, text: JSON.stringify({ error: 'Invalid since date' }) }],
      isError: true,
    };
  }
  // A session resumed after `since` counts only its cost and calls from `since` on.
  const sessions = loadSessionsActiveSince((o) => sessionStore.loadAllSessions(o), since).map(
    ({ session, share }) => ({
      ...session,
      estimatedCostUsd: session.estimatedCostUsd === null ? null : share.costUsd,
      // A share is an estimate, and can be a fraction, when the timeline misses calls.
      toolCallCount: Math.round(share.toolCalls),
    }),
  );
  const teams = summarizeAgentTeams(sessions);
  const limit = Math.max(1, Math.min(Math.floor(finiteOr(args.limit, 20)), 500));
  const limited = teams.slice(0, limit).map((t) => ({
    team_name: t.teamName,
    lead_session_id: t.leadSessionId,
    teammate_count: t.teammateCount,
    total_cost_usd: t.totalCostUsd,
    unpriced_sessions: t.unpricedSessions,
    total_tool_calls: t.totalToolCalls,
    members: t.members.map((m) => ({
      session_id: m.sessionId,
      role: m.role,
      teammate_name: m.teammateName,
      estimated_cost_usd: m.estimatedCostUsd,
      tool_calls: m.toolCalls,
      duration_ms: m.durationMs,
    })),
  }));
  return {
    content: [
      {
        type: 'text' as const,
        text: JSON.stringify({ teams: limited, count: limited.length }, null, 2),
      },
    ],
  };
}

/**
 * Adds each platform's current support tier to a saved week's per-platform
 * stats. The tier is read now, not stored, so a week saved before an adapter's
 * tier changed still shows today's tier.
 */
function withSupportTiers(summary: WeeklySummary) {
  // Weeks saved before perPlatform existed have none.
  if (summary.perPlatform === undefined) return summary;
  const tierMap = getPlatformSupportTierMap();
  const perPlatform = Object.fromEntries(
    Object.entries(summary.perPlatform).map(([platform, stats]) => [
      platform,
      { ...stats, supportTier: lookupSupportTier(tierMap, platform) },
    ]),
  );
  return { ...summary, perPlatform };
}

export function handleGetWeeklySummary(
  weeklySummaryGenerator: WeeklySummaryGenerator,
  args: { week?: string },
) {
  if (!args.week || args.week === 'latest') {
    const latest = weeklySummaryGenerator.getLatest();
    if (!latest) {
      // Generate current week
      const currentWeek = getIsoWeekId(new Date());
      const generated = weeklySummaryGenerator.generate(currentWeek);
      return {
        content: [
          {
            type: 'text' as const,
            text: JSON.stringify(withSupportTiers(generated), null, 2),
          },
        ],
      };
    }
    return {
      content: [
        {
          type: 'text' as const,
          text: JSON.stringify(withSupportTiers(latest), null, 2),
        },
      ],
    };
  }

  // validate week format before it reaches file-path construction
  if (!/^\d{4}-W\d{2}$/.test(args.week)) {
    return {
      content: [
        {
          type: 'text' as const,
          text: JSON.stringify({
            error: 'Invalid week format. Use YYYY-Wnn (e.g. "2026-W16") or "latest".',
          }),
        },
      ],
      isError: true,
    };
  }

  let summary: WeeklySummary;
  try {
    summary = weeklySummaryGenerator.getWeek(args.week);
  } catch (err) {
    return {
      content: [
        {
          type: 'text' as const,
          text: JSON.stringify({
            error: err instanceof Error ? err.message : 'Invalid week',
          }),
        },
      ],
      isError: true,
    };
  }
  return {
    content: [
      {
        type: 'text' as const,
        text: JSON.stringify(withSupportTiers(summary), null, 2),
      },
    ],
  };
}

export function handleGetTrends(
  trendAnalyzer: TrendAnalyzer,
  args: { metric?: string; developer?: string; weeks?: number },
) {
  const weeks = Math.max(1, finiteOr(args.weeks, 8));
  const since = new Date(Date.now() - weeks * 7 * 86_400_000);

  const developer = typeof args.developer === 'string' ? args.developer.slice(0, 256) : undefined;
  const trends = trendAnalyzer.computeTrends({
    since,
    developer,
  });

  const metric = args.metric ?? 'efficiency';
  let data;
  switch (metric) {
    case 'cost':
      data = trends.weeklyCostTrend;
      break;
    case 'task_success':
      data = trends.weeklyTaskSuccessTrend;
      break;
    case 'tool_calls':
      data = trends.weeklyToolCallTrend;
      break;
    case 'efficiency':
    default:
      data = trends.weeklyEfficiencyTrend;
      break;
  }

  return {
    content: [
      {
        type: 'text' as const,
        text: JSON.stringify(
          {
            metric,
            weeks,
            data_points: data,
            weekly_cache_hit_rate_trend: trends.weeklyCacheHitRateTrend,
          },
          null,
          2,
        ),
      },
    ],
  };
}

/**
 * An explicit `developer` argument wins. Without one, the tool's documented
 * "current developer" is the configured one, not the literal 'unknown' (no
 * session is ever stored under that name, so every default call came back empty).
 */
function resolveDeveloper(requested: unknown, defaultDeveloper: string | undefined): string {
  const fallback = defaultDeveloper?.trim() || 'unknown';
  if (typeof requested !== 'string') return fallback;
  return requested.trim().slice(0, 256) || fallback;
}

export function handleGetCollaborationProfile(
  collaborationProfiler: CollaborationProfiler,
  args: { developer?: string },
  defaultDeveloper?: string,
) {
  const developer = resolveDeveloper(args.developer, defaultDeveloper);
  const profile = collaborationProfiler.computeProfile(developer);
  const comparison = collaborationProfiler.compareToTeam(developer);

  return {
    content: [
      {
        type: 'text' as const,
        text: JSON.stringify(
          {
            developer: profile.developer,
            classification: profile.classification,
            dimensions: profile.dimensions,
            session_count: profile.sessionCount,
            team_comparison: comparison.deltas,
          },
          null,
          2,
        ),
      },
    ],
  };
}

export function handleGetClaudeMdImpact(claudeMdTracker: ClaudeMdTracker) {
  const changes = claudeMdTracker.getChanges();

  if (changes.length === 0) {
    return {
      content: [
        {
          type: 'text' as const,
          text: JSON.stringify(
            {
              message: 'No instruction-file changes detected',
              tracked_paths: claudeMdTracker.getTrackedPaths(),
            },
            null,
            2,
          ),
        },
      ],
    };
  }

  const latestChange = changes[changes.length - 1]!;
  const impact = claudeMdTracker.computeImpact(latestChange.timestamp);

  return {
    content: [
      {
        type: 'text' as const,
        text: JSON.stringify(
          {
            change: {
              file: latestChange.filePath,
              type: latestChange.changeType,
              timestamp: new Date(latestChange.timestamp).toISOString(),
            },
            before: impact.beforeMetrics,
            after: impact.afterMetrics,
            deltas: impact.deltas,
            context_tokens: impact.contextTokensForClaudeMd,
            verdict: impact.verdict,
          },
          null,
          2,
        ),
      },
    ],
  };
}

export function handleGetCostPerOutcome(
  costPerOutcomeAnalyzer: CostPerOutcomeAnalyzer,
  taskDetector: TaskDetector,
  args: { since?: string },
  sessionStore?: SessionStore,
) {
  if (sessionStore) {
    // Live task state belongs to this process alone, so a fresh MCP server
    // reported almost nothing. Persisted sessions include this process
    // (checkpointed every 30s) and every earlier one.
    let since: Date | undefined;
    if (args.since) {
      since = new Date(args.since);
      if (isNaN(since.getTime())) {
        return {
          content: [
            {
              type: 'text' as const,
              text: JSON.stringify({ error: `Invalid since date: "${args.since}"` }),
            },
          ],
          isError: true,
        };
      }
    }
    const attribution = attributeSessionCosts(
      loadSessionsActiveSince((o) => sessionStore.loadAllSessions(o), since).map(inWindowCost),
    );
    const roi = costPerOutcomeAnalyzer.estimateROI(attribution, 75); // default $75/hr
    return {
      content: [
        {
          type: 'text' as const,
          text: JSON.stringify(
            {
              outcome_distribution: attribution.outcomeDistribution,
              waste_ratio: attribution.wasteRatio,
              total_cost: attribution.totalCost,
              total_tasks: attribution.totalTasks,
              roi_estimate: roi,
            },
            null,
            2,
          ),
        },
      ],
    };
  }

  let tasks = taskDetector.getCompletedTasks();

  const current = taskDetector.getCurrentTask();
  if (current) {
    tasks = [...tasks, current];
  }

  if (args.since) {
    const sinceMs = new Date(args.since).getTime();
    if (isNaN(sinceMs)) {
      return {
        content: [
          {
            type: 'text' as const,
            text: JSON.stringify({ error: `Invalid since date: "${args.since}"` }),
          },
        ],
        isError: true,
      };
    }
    tasks = tasks.filter((t) => t.startTime >= sinceMs);
  }

  const attribution = costPerOutcomeAnalyzer.attributeCosts(tasks);
  const roi = costPerOutcomeAnalyzer.estimateROI(attribution, 75); // default $75/hr

  return {
    content: [
      {
        type: 'text' as const,
        text: JSON.stringify(
          {
            outcome_distribution: attribution.outcomeDistribution,
            waste_ratio: attribution.wasteRatio,
            total_cost: attribution.totalCost,
            total_tasks: attribution.totalTasks,
            roi_estimate: roi,
          },
          null,
          2,
        ),
      },
    ],
  };
}

export function handleGetRecommendations(
  recommendationEngine: RecommendationEngine,
  args: { developer?: string; topN?: number },
  defaultDeveloper?: string,
) {
  const developer = resolveDeveloper(args.developer, defaultDeveloper);
  const recs = recommendationEngine.generateAllRecommendations(developer, {
    topN: args.topN,
  });

  return {
    content: [
      {
        type: 'text' as const,
        text: JSON.stringify({ recommendations: recs, count: recs.length }, null, 2),
      },
    ],
  };
}

export function handleGetModelRecommendation(
  trendAnalyzer: TrendAnalyzer,
  args: { developer?: string; since?: string },
) {
  let since: Date | undefined;
  if (args.since) {
    const sinceMs = new Date(args.since).getTime();
    if (isNaN(sinceMs)) {
      return {
        content: [
          {
            type: 'text' as const,
            text: JSON.stringify({ error: `Invalid since date: "${args.since}"` }),
          },
        ],
        isError: true,
      };
    }
    since = new Date(sinceMs);
  }

  const report = trendAnalyzer.rankModelsByOutcome({ developer: args.developer, since });

  return {
    content: [{ type: 'text' as const, text: JSON.stringify(report, null, 2) }],
  };
}

export function handleGetPlatformComparison(
  sessionStore: SessionStore,
  args: { metric?: string; weeks?: number },
) {
  const weeks = finiteOr(args.weeks, 4);
  const since = new Date(Date.now() - weeks * 7 * 86_400_000);
  const metric = args.metric ?? 'efficiency';

  // Cost and calls count only their part since `since`; scores stay per session.
  const sessions = loadSessionsActiveSince((o) => sessionStore.loadAllSessions(o), since);

  // Group sessions by platform (uses 'claude-code' as default)
  const byPlatform = new Map<string, typeof sessions>();
  for (const w of sessions) {
    const platform = w.session.platform ?? 'claude-code';
    const list = byPlatform.get(platform) ?? [];
    list.push(w);
    byPlatform.set(platform, list);
  }

  const visibilityMap = getPlatformVisibilityMap();
  const tierMap = getPlatformSupportTierMap();
  const comparison: Record<
    string,
    { session_count: number; average: number; visibility_level: string; support_tier: string }
  > = {};

  for (const [platform, platformSessions] of byPlatform) {
    const count = platformSessions.length;
    if (count === 0) continue;

    let value: number;
    switch (metric) {
      case 'cost': {
        const total = platformSessions.reduce((sum, w) => sum + w.share.costUsd, 0);
        value = Math.round((total / count) * 100) / 100;
        break;
      }
      case 'task_success': {
        const total = platformSessions.reduce(
          (sum, w) => sum + (w.session.taskSuccessRate ?? 0),
          0,
        );
        value = Math.round((total / count) * 100) / 100;
        break;
      }
      case 'tool_calls': {
        const total = platformSessions.reduce((sum, w) => sum + w.share.toolCalls, 0);
        value = Math.round(total / count);
        break;
      }
      case 'error_rate': {
        let weightedErrors = 0;
        let totalTc = 0;
        for (const { session: s, share } of platformSessions) {
          const tc = share.toolCalls;
          const errorRate = 1 - (s.toolSuccessRate ?? 1);
          weightedErrors += tc * errorRate;
          totalTc += tc;
        }
        value = totalTc > 0 ? Math.round((weightedErrors / totalTc) * 100) / 100 : 0;
        break;
      }
      case 'efficiency':
      default: {
        const total = platformSessions.reduce(
          (sum, w) => sum + (w.session.efficiencyScore ?? 0),
          0,
        );
        value = Math.round((total / count) * 100) / 100;
        break;
      }
    }

    comparison[platform] = {
      session_count: count,
      average: value,
      visibility_level: visibilityMap.get(platform) ?? 'mcp-tools-only',
      support_tier: lookupSupportTier(tierMap, platform),
    };
  }

  const distinctVisibilityLevels = new Set(
    Object.values(comparison).map((entry) => entry.visibility_level),
  );
  const distinctSupportTiers = new Set(
    Object.values(comparison).map((entry) => entry.support_tier),
  );
  const caveats: string[] = [];
  if (distinctVisibilityLevels.size > 1) {
    caveats.push(
      'These platforms have different instrumentation coverage (see visibility_level per platform) — differences in the metric above may reflect what each platform lets Preflight observe, not actual developer behavior.',
    );
  }
  if (distinctSupportTiers.size > 1) {
    caveats.push(
      'These platforms have different support tiers (see support_tier per platform) — a community, deprecated or unknown platform may be fixed more slowly, or not at all, so read its numbers with that in mind.',
    );
  }
  const caveat = caveats.length > 0 ? caveats.join(' ') : undefined;

  return {
    content: [
      {
        type: 'text' as const,
        text: JSON.stringify(
          { metric, weeks, platforms: comparison, ...(caveat !== undefined && { caveat }) },
          null,
          2,
        ),
      },
    ],
  };
}

export async function handleGetTeamSummary(options: {
  teamId: string | null;
  accountId: string;
  nrApiKey: string | null;
  collectorHost?: string | null;
  since?: string;
}): Promise<{ content: Array<{ type: 'text'; text: string }>; isError?: boolean }> {
  if (!options.teamId) {
    return {
      content: [
        {
          type: 'text',
          text: JSON.stringify({
            error: 'teamId is not configured. Set NEW_RELIC_AI_TEAM_ID or teamId in config.',
          }),
        },
      ],
      isError: true,
    };
  }

  if (!options.nrApiKey) {
    return {
      content: [
        {
          type: 'text',
          text: JSON.stringify({
            error: 'NEW_RELIC_API_KEY (User key) is required for team summary queries.',
          }),
        },
      ],
      isError: true,
    };
  }

  // Validate `since` against a strict allowlist: "<N> <unit>(s) ago"
  const rawSince = options.since ?? '7 days ago';
  if (!/^\d+\s+(?:minute|hour|day|week)s?\s+ago$/i.test(rawSince)) {
    return {
      content: [
        {
          type: 'text',
          text: JSON.stringify({
            error:
              'Invalid since value. Use a relative time like "7 days ago", "24 hours ago", or "1 week ago".',
          }),
        },
      ],
      isError: true,
    };
  }
  const since = rawSince;

  if (!/^[a-zA-Z0-9_-]+$/.test(options.teamId)) {
    return {
      content: [
        {
          type: 'text',
          text: JSON.stringify({
            error: 'Invalid teamId format. Allowed characters: a-z, A-Z, 0-9, underscore, hyphen.',
          }),
        },
      ],
      isError: true,
    };
  }
  const safeTeamId = options.teamId;

  if (!options.accountId.trim()) {
    return {
      content: [
        {
          type: 'text',
          text: JSON.stringify({ error: 'nr_observe_get_team_summary needs accountId' }),
        },
      ],
      isError: true,
    };
  }

  const accountId = Number(options.accountId);
  if (!Number.isFinite(accountId) || accountId <= 0) {
    return {
      content: [
        {
          type: 'text',
          text: JSON.stringify({
            error: `Invalid accountId: "${options.accountId}" is not a valid number`,
          }),
        },
      ],
      isError: true,
    };
  }

  const nerdgraphQuery = `query($accountId: Int!, $nrql: Nrql!) {
    actor { account(id: $accountId) { nrql(query: $nrql) { results } } }
  }`;

  const nerdgraphUrl = getNerdgraphUrl(options.collectorHost ?? null);

  /**
   * The one row shape all three per-developer NerdGraph queries below return
   * (`SELECT ... FACET developer`). This is unvalidated third-party API JSON
   * with no runtime shape check beyond envelope-level `Array.isArray` — every
   * field stays `unknown` on purpose, and every per-field read downstream
   * keeps its existing `String(...)`/`toFiniteNumber(...)` coercion unchanged.
   * Only the three fields actually read by this function's three queries are
   * named; unused fields on a given query's actual result are simply absent
   * at runtime, which `unknown` already tolerates.
   */
  interface NrqlDeveloperRow {
    readonly developer?: unknown;
    readonly totalCost?: unknown;
    readonly avgScore?: unknown;
    readonly antiPatterns?: unknown;
  }

  async function runNrql<T = Record<string, unknown>>(nrql: string): Promise<T[]> {
    validateSsrfUrl('handleGetTeamSummary', new URL(nerdgraphUrl));
    const resp = await fetch(nerdgraphUrl, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'API-Key': options.nrApiKey! },
      body: JSON.stringify({ query: nerdgraphQuery, variables: { accountId, nrql } }),
    });
    if (!resp.ok) {
      throw new Error(`NerdGraph request failed: HTTP ${resp.status} ${resp.statusText}`);
    }
    const json = (await resp.json()) as {
      data?: { actor: { account: { nrql: { results: T[] } } } };
      errors?: Array<{ message?: string }>;
    };
    if (json.errors && Array.isArray(json.errors) && json.errors.length > 0) {
      const msg = json.errors.map((e) => String(e.message ?? e)).join('; ');
      throw new Error(`NerdGraph errors: ${msg}`);
    }
    if (!json.data?.actor?.account?.nrql?.results) {
      throw new Error('NerdGraph query returned no data (unexpected response structure)');
    }
    return json.data.actor.account.nrql.results;
  }

  let costRows: NrqlDeveloperRow[];
  let effRows: NrqlDeveloperRow[];
  let antiPatternRows: NrqlDeveloperRow[];
  try {
    [costRows, effRows, antiPatternRows] = await Promise.all([
      runNrql<NrqlDeveloperRow>(
        `SELECT sum(ai.estimated_cost_usd) AS totalCost
         FROM AiCodingTask WHERE team_id = '${safeTeamId}'
         SINCE ${since} FACET developer LIMIT 50`,
      ),
      runNrql<NrqlDeveloperRow>(
        `SELECT average(ai.efficiency.score) AS avgScore
         FROM Metric WHERE team_id = '${safeTeamId}'
         SINCE ${since} FACET developer LIMIT 50`,
      ),
      runNrql<NrqlDeveloperRow>(
        `SELECT count(*) AS antiPatterns
         FROM AiAntiPattern WHERE team_id = '${safeTeamId}'
         SINCE ${since} FACET developer LIMIT 50`,
      ),
    ]);
  } catch (err) {
    return {
      content: [
        {
          type: 'text',
          text: JSON.stringify({
            error: `Failed to query New Relic: ${err instanceof Error ? err.message : String(err)}`,
          }),
        },
      ],
      isError: true,
    };
  }

  // Use Object.create(null) to prevent prototype-pollution if a developer name
  // is "__proto__", "constructor", or "toString".
  const byDev = Object.create(null) as Record<
    string,
    { costUsd: number; efficiencyScore: number | null; antiPatterns: number }
  >;
  for (const row of costRows) {
    const dev = ((row.developer && String(row.developer).trim()) || 'unknown') as string;
    if (!byDev[dev]) byDev[dev] = { costUsd: 0, efficiencyScore: null, antiPatterns: 0 };
    byDev[dev].costUsd = toFiniteNumber(row.totalCost);
  }
  for (const row of effRows) {
    const dev = ((row.developer && String(row.developer).trim()) || 'unknown') as string;
    if (!byDev[dev]) byDev[dev] = { costUsd: 0, efficiencyScore: null, antiPatterns: 0 };
    const score = toFiniteNumber(row.avgScore, Number.NaN);
    byDev[dev].efficiencyScore = Number.isFinite(score) ? score : null;
  }
  for (const row of antiPatternRows) {
    const dev = ((row.developer && String(row.developer).trim()) || 'unknown') as string;
    if (!byDev[dev]) byDev[dev] = { costUsd: 0, efficiencyScore: null, antiPatterns: 0 };
    byDev[dev].antiPatterns = toFiniteNumber(row.antiPatterns);
  }

  const result = {
    teamId: options.teamId,
    since,
    developers: Object.entries(byDev).map(([developer, stats]) => ({ developer, ...stats })),
    totals: {
      costUsd: Object.values(byDev).reduce((s, d) => s + d.costUsd, 0),
      developerCount: Object.keys(byDev).length,
    },
  };

  return { content: [{ type: 'text', text: JSON.stringify(result) }] };
}

/** Whether the raw config file sets a `digestWebhookUrlCommand` the loader would accept. */
export function isDigestWebhookCommandConfigured(raw: Record<string, unknown>): boolean {
  return SecretCommandSchema.safeParse(raw.digestWebhookUrlCommand).success;
}

/** Why a webhook URL saved to the config file would never be used, or null when it would be. */
export function digestWebhookUrlShadowedBy(raw: Record<string, unknown>): string | null {
  if (process.env.NEW_RELIC_AI_DIGEST_WEBHOOK_URL?.trim()) {
    return 'NEW_RELIC_AI_DIGEST_WEBHOOK_URL is set and outranks digestWebhookUrl, so a webhook saved here would never be used. Unset it to subscribe a URL.';
  }
  if (isDigestWebhookCommandConfigured(raw)) {
    return 'digestWebhookUrlCommand is configured and outranks digestWebhookUrl, so a webhook saved here would never be used. Remove digestWebhookUrlCommand from the config file to subscribe a URL.';
  }
  return null;
}

export function handleSubscribeDigest(
  webhookUrl: string,
  configFilePath: string,
): { content: Array<{ type: 'text'; text: string }>; isError?: boolean } {
  if (!webhookUrl.startsWith('https://hooks.slack.com/')) {
    return {
      content: [
        {
          type: 'text',
          text: JSON.stringify({
            error: 'webhookUrl must be a Slack incoming webhook URL (https://hooks.slack.com/...)',
          }),
        },
      ],
      isError: true,
    };
  }
  try {
    let existing: Record<string, unknown> = {};
    try {
      existing = JSON.parse(readFileSync(configFilePath, 'utf-8')) as Record<string, unknown>;
    } catch {
      /* no existing config */
    }
    const shadowedBy = digestWebhookUrlShadowedBy(existing);
    if (shadowedBy) {
      return {
        content: [{ type: 'text', text: JSON.stringify({ error: shadowedBy }) }],
        isError: true,
      };
    }
    existing.digestWebhookUrl = webhookUrl;
    writeFileSync(configFilePath, JSON.stringify(existing, null, 2), { mode: 0o600 });
    return {
      content: [
        {
          type: 'text',
          text: JSON.stringify({
            ok: true,
            message:
              "Webhook registered. Delivery is manual — call nr_observe_send_digest to send this week's digest.",
          }),
        },
      ],
    };
  } catch (err) {
    return {
      content: [{ type: 'text', text: JSON.stringify({ error: String(err) }) }],
      isError: true,
    };
  }
}

export function handleUnsubscribeDigest(configFilePath: string): {
  content: Array<{ type: 'text'; text: string }>;
  isError?: boolean;
} {
  try {
    let existing: Record<string, unknown> = {};
    try {
      existing = JSON.parse(readFileSync(configFilePath, 'utf-8')) as Record<string, unknown>;
    } catch {
      /* no existing config */
    }
    delete existing.digestWebhookUrl;
    writeFileSync(configFilePath, JSON.stringify(existing, null, 2), { mode: 0o600 });
    return {
      content: [{ type: 'text', text: JSON.stringify({ ok: true, message: 'Webhook removed.' }) }],
    };
  } catch (err) {
    return {
      content: [{ type: 'text', text: JSON.stringify({ error: String(err) }) }],
      isError: true,
    };
  }
}

function buildCurrentDigest(weeklySummaryGenerator: WeeklySummaryGenerator, persist = true) {
  const week = getIsoWeekId(new Date());
  const payload = formatSlackDigest(weeklySummaryGenerator.generate(week, { persist }));
  return { week, payload };
}

export function handleGetDigestPreview(weeklySummaryGenerator: WeeklySummaryGenerator): {
  content: Array<{ type: 'text'; text: string }>;
} {
  const { week, payload } = buildCurrentDigest(weeklySummaryGenerator, false);
  return {
    content: [
      {
        type: 'text',
        text: JSON.stringify({ week, blocks: payload.blocks, text: digestPlainText(payload) }),
      },
    ],
  };
}

export async function handleSendDigest(
  weeklySummaryGenerator: WeeklySummaryGenerator,
  configFilePath: string,
  webhookUrlOverride?: string,
): Promise<{ content: Array<{ type: 'text'; text: string }> }> {
  // An env var or digestWebhookUrlCommand outranks the file's
  // digestWebhookUrl, so the startup-resolved value wins when one supplied it.
  // Otherwise read the file at call time (not in-memory config, which won't
  // reflect updates made via nr_observe_subscribe_digest without a server restart).
  let webhookUrl = webhookUrlOverride;
  let commandConfigured = false;
  if (webhookUrl === undefined) {
    try {
      const raw = JSON.parse(readFileSync(configFilePath, 'utf-8')) as Record<string, unknown>;
      // A configured command outranks the file, so a plaintext URL left
      // beside it is never a fallback when the command fails.
      commandConfigured = isDigestWebhookCommandConfigured(raw);
      if (typeof raw.digestWebhookUrl === 'string' && !commandConfigured) {
        webhookUrl = raw.digestWebhookUrl;
      }
    } catch {
      /* config file may not exist yet */
    }
  }

  if (!webhookUrl) {
    return {
      content: [
        {
          type: 'text',
          text: JSON.stringify({
            error: commandConfigured
              ? "digestWebhookUrlCommand is configured, so the file's digestWebhookUrl is not used, and no URL from the command is loaded. If the command was added after Preflight started, restart Preflight; otherwise run the command yourself to see why it failed."
              : 'No webhook URL configured. Call nr_observe_subscribe_digest first.',
          }),
        },
      ],
    };
  }

  const { week: currentWeek, payload } = buildCurrentDigest(weeklySummaryGenerator);

  try {
    await sendSlackDigest(webhookUrl, payload);
    return {
      content: [
        {
          type: 'text',
          text: JSON.stringify({
            ok: true,
            week: currentWeek,
            message: 'Digest sent successfully.',
          }),
        },
      ],
    };
  } catch (err) {
    return {
      content: [
        {
          type: 'text',
          text: JSON.stringify({
            error: `Failed to send digest: ${err instanceof Error ? err.message : String(err)}`,
          }),
        },
      ],
    };
  }
}

export function handleGetPersonalInsights(
  summaryGenerator: WeeklySummaryGenerator,
  developer: string,
): { content: Array<{ type: 'text'; text: string }> } {
  const coach = new PersonalCoach(summaryGenerator, developer);
  const result = coach.generate();
  return {
    content: [{ type: 'text' as const, text: JSON.stringify(result, null, 2) }],
  };
}

// ---------------------------------------------------------------------------
// Registration
// ---------------------------------------------------------------------------

export interface CrossSessionToolsDeps {
  sessionStore?: SessionStore;
  weeklySummaryGenerator?: WeeklySummaryGenerator;
  trendAnalyzer?: TrendAnalyzer;
  collaborationProfiler?: CollaborationProfiler;
  claudeMdTracker?: ClaudeMdTracker;
  costPerOutcomeAnalyzer?: CostPerOutcomeAnalyzer;
  taskDetector?: TaskDetector;
  recommendationEngine?: RecommendationEngine;
  teamId?: string | null;
  nrApiKey?: string | null;
  accountId?: string;
  collectorHost?: string | null;
  configFilePath?: string;
  /** See handleSendDigest's `webhookUrlOverride`. */
  digestWebhookUrlOverride?: string;
  developer?: string;
}

export function registerCrossSessionTools(deps: CrossSessionToolsDeps): RegisteredToolSet {
  return buildToolSet([
    {
      definition: SESSION_HISTORY_TOOL,
      available: !!deps.sessionStore,
      handle: (args) => {
        const check = requireTracker(deps.sessionStore, 'SessionStore');
        if (!check.ok) return check.result;
        return handleGetSessionHistory(check.value, {
          since: args?.since as string | undefined,
          developer: args?.developer as string | undefined,
          limit: args?.limit as number | undefined,
        });
      },
    },
    {
      definition: AGENT_TEAM_COST_TOOL,
      available: !!deps.sessionStore,
      handle: (args) => {
        const check = requireTracker(deps.sessionStore, 'SessionStore');
        if (!check.ok) return check.result;
        return handleGetAgentTeamCost(check.value, {
          since: args?.since as string | undefined,
          limit: args?.limit as number | undefined,
        });
      },
    },
    {
      definition: PLATFORM_COMPARISON_TOOL,
      available: !!deps.sessionStore,
      handle: (args) => {
        const check = requireTracker(deps.sessionStore, 'SessionStore');
        if (!check.ok) return check.result;
        return handleGetPlatformComparison(check.value, {
          metric: args?.metric as string | undefined,
          weeks: args?.weeks as number | undefined,
        });
      },
    },
    {
      definition: WEEKLY_SUMMARY_TOOL,
      available: !!deps.weeklySummaryGenerator,
      handle: (args) => {
        const check = requireTracker(deps.weeklySummaryGenerator, 'WeeklySummaryGenerator');
        if (!check.ok) return check.result;
        return handleGetWeeklySummary(check.value, { week: args?.week as string | undefined });
      },
    },
    {
      definition: TRENDS_TOOL,
      available: !!deps.trendAnalyzer,
      handle: (args) => {
        const check = requireTracker(deps.trendAnalyzer, 'TrendAnalyzer');
        if (!check.ok) return check.result;
        return handleGetTrends(check.value, {
          metric: args?.metric as string | undefined,
          developer: args?.developer as string | undefined,
          weeks: args?.weeks as number | undefined,
        });
      },
    },
    {
      definition: COLLABORATION_PROFILE_TOOL,
      available: !!deps.collaborationProfiler,
      handle: (args) => {
        const check = requireTracker(deps.collaborationProfiler, 'CollaborationProfiler');
        if (!check.ok) return check.result;
        return handleGetCollaborationProfile(
          check.value,
          { developer: args?.developer as string | undefined },
          deps.developer,
        );
      },
    },
    {
      definition: CLAUDEMD_IMPACT_TOOL,
      available: !!deps.claudeMdTracker,
      handle: () => {
        const check = requireTracker(deps.claudeMdTracker, 'ClaudeMdTracker');
        if (!check.ok) return check.result;
        return handleGetClaudeMdImpact(check.value);
      },
    },
    {
      definition: COST_PER_OUTCOME_TOOL,
      available: !!deps.costPerOutcomeAnalyzer && !!deps.taskDetector,
      handle: (args) => {
        const missing = requireAvailable(
          !!deps.costPerOutcomeAnalyzer && !!deps.taskDetector,
          'CostPerOutcomeAnalyzer or TaskDetector not available',
        );
        if (missing) return missing;
        return handleGetCostPerOutcome(
          deps.costPerOutcomeAnalyzer!,
          deps.taskDetector!,
          { since: args?.since as string | undefined },
          deps.sessionStore,
        );
      },
    },
    {
      definition: RECOMMENDATIONS_TOOL,
      available: !!deps.recommendationEngine,
      handle: (args) => {
        const check = requireTracker(deps.recommendationEngine, 'RecommendationEngine');
        if (!check.ok) return check.result;
        return handleGetRecommendations(
          check.value,
          {
            developer: args?.developer as string | undefined,
            topN: args?.topN as number | undefined,
          },
          deps.developer,
        );
      },
    },
    {
      definition: MODEL_RECOMMENDATION_TOOL,
      available: !!deps.trendAnalyzer,
      handle: (args) => {
        const check = requireTracker(deps.trendAnalyzer, 'TrendAnalyzer');
        if (!check.ok) return check.result;
        return handleGetModelRecommendation(check.value, {
          developer: args?.developer as string | undefined,
          since: args?.since as string | undefined,
        });
      },
    },
    {
      definition: TEAM_SUMMARY_TOOL,
      available: !!deps.teamId && !!deps.nrApiKey,
      handle: (args) => {
        const missing = requireAvailable(
          !!deps.teamId && !!deps.nrApiKey,
          'teamId or nrApiKey not configured',
        );
        if (missing) return missing;
        return handleGetTeamSummary({
          teamId: deps.teamId!,
          accountId: deps.accountId ?? '',
          nrApiKey: deps.nrApiKey!,
          collectorHost: deps.collectorHost,
          since: args?.since as string | undefined,
        });
      },
    },
    {
      definition: SUBSCRIBE_DIGEST_TOOL,
      available: !!deps.configFilePath,
      handle: (args) => {
        const missing = requireAvailable(!!deps.configFilePath, 'configFilePath not available');
        if (missing) return missing;
        return handleSubscribeDigest(
          typeof args?.webhookUrl === 'string' ? args.webhookUrl : '',
          deps.configFilePath!,
        );
      },
    },
    {
      definition: UNSUBSCRIBE_DIGEST_TOOL,
      available: !!deps.configFilePath,
      handle: () => {
        const missing = requireAvailable(!!deps.configFilePath, 'configFilePath not available');
        if (missing) return missing;
        return handleUnsubscribeDigest(deps.configFilePath!);
      },
    },
    {
      definition: SEND_DIGEST_TOOL,
      available: !!deps.configFilePath && !!deps.weeklySummaryGenerator,
      handle: () => {
        const missing = requireAvailable(
          !!deps.configFilePath && !!deps.weeklySummaryGenerator,
          'configFilePath or WeeklySummaryGenerator not available',
        );
        if (missing) return missing;
        return handleSendDigest(
          deps.weeklySummaryGenerator!,
          deps.configFilePath!,
          deps.digestWebhookUrlOverride,
        );
      },
    },
    {
      definition: GET_DIGEST_PREVIEW_TOOL,
      available: !!deps.weeklySummaryGenerator,
      handle: () => {
        const missing = requireAvailable(
          !!deps.weeklySummaryGenerator,
          'WeeklySummaryGenerator not available',
        );
        if (missing) return missing;
        return handleGetDigestPreview(deps.weeklySummaryGenerator!);
      },
    },
    {
      definition: PERSONAL_INSIGHTS_TOOL,
      available: !!deps.weeklySummaryGenerator && !!deps.developer,
      handle: () => {
        const missing = requireAvailable(
          !!deps.weeklySummaryGenerator && !!deps.developer,
          'WeeklySummaryGenerator or developer not available',
        );
        if (missing) return missing;
        return handleGetPersonalInsights(deps.weeklySummaryGenerator!, deps.developer!);
      },
    },
  ]);
}
