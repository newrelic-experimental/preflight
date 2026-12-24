/**
 * Where a token report's cost goes once the hook pipeline has read it: the
 * process's CostTracker and model breakdown, and the per-session rollup that
 * an unscoped process persists. src/index.ts wires the event processor to
 * these, and the usage-ledger property test drives the same functions, so the
 * test exercises the wiring rather than a copy of it.
 */

import type { CostBreakdown, TokenUsage } from '../core/index.js';

import type { SubagentTurnEvent } from '../hooks/event-processor.js';
import type { TokenEvent } from '../storage/types.js';
import type { CostTracker } from './cost-tracker.js';
import type { LocalSessionAggregator } from './local-session-aggregator.js';
import type { ModelUsageTracker } from './model-usage-tracker.js';
import { tokenUsageFromSubagentTurn, tokenUsageFromTokenEvent } from './token-usage.js';

export interface UsageSinks {
  readonly costTracker: CostTracker;
  readonly modelUsageTracker: Pick<ModelUsageTracker, 'recordUsage'>;
  readonly localSessionAggregator: Pick<LocalSessionAggregator, 'recordTokenUsage'>;
  /** Told the session, cost and time of each usage CostTracker counted as new. */
  readonly onRecorded?: (sessionId: string | undefined, usd: number, timestampMs: number) => void;
}

/**
 * Records a parent-transcript (or Copilot) token report. `isOwnEvent` is false
 * for another session's report drained by a --stdio engine: that one is only
 * priced, for its own session's rollup (see `isTokenEventForThisProcess`).
 */
export function recordTokenEventUsage(
  sinks: UsageSinks,
  event: TokenEvent,
  isOwnEvent: boolean,
): CostBreakdown {
  const usage = tokenUsageFromTokenEvent(event);
  const price = (u: TokenUsage): CostBreakdown => sinks.costTracker.priceUsage(u, event.model);
  let breakdown: CostBreakdown;
  let wholePrice: CostBreakdown;
  if (!isOwnEvent) {
    breakdown = wholePrice = price(usage);
  } else {
    const result = sinks.costTracker.recordUsage(usage, event.model, {
      timestampMs: event.timestamp,
      replacesEstimates: true,
      ...(event.usageId !== undefined && { usageId: event.usageId }),
      ...(event.responseMs !== undefined && { responseMs: event.responseMs }),
    });
    breakdown = result.breakdown;
    wholePrice = result.usage === usage ? breakdown : price(usage);
    // A call already in the ledger (a redelivered buffer line after a
    // restart) is not a new request for the model breakdown either.
    if (result.recorded) {
      sinks.modelUsageTracker.recordUsage(event.model, result.usage, breakdown.totalUsd);
      sinks.onRecorded?.(event.sessionId, breakdown.totalUsd, event.timestamp);
    }
  }
  // The rollup is another copy of the session's ledger: it decides for itself
  // which part of a Copilot app range is new, and prices that part.
  sinks.localSessionAggregator.recordTokenUsage(event.sessionId, {
    timestamp: event.timestamp,
    costUsd: wholePrice.totalUsd,
    ...(event.usageId !== undefined && { usageId: event.usageId }),
    ...(event.platform !== undefined && { platform: event.platform }),
    model: event.model,
    inputTokens: event.inputTokens,
    outputTokens: event.outputTokens,
    cacheReadTokens: event.cacheReadTokens,
    cacheCreationTokens: event.cacheCreationTokens,
    cacheSavingsUsd: wholePrice.savingsFromCacheUsd,
    priceTail: (u) => {
      const b = price(u);
      return { costUsd: b.totalUsd, cacheSavingsUsd: b.savingsFromCacheUsd };
    },
  });
  return breakdown;
}

/**
 * Records a subagent transcript turn, keyed by its message id. `isOwnTurn` is
 * false for another session's turn, which is only priced, as in
 * `recordTokenEventUsage`.
 */
export function recordSubagentTurnUsage(
  sinks: UsageSinks,
  turn: SubagentTurnEvent,
  agentType: string | undefined,
  isOwnTurn = true,
): CostBreakdown {
  const usage = tokenUsageFromSubagentTurn(turn);
  const { breakdown, recorded } = isOwnTurn
    ? sinks.costTracker.recordUsage(usage, turn.model, {
        timestampMs: turn.timestampMs,
        workflowRunId: turn.workflowRunId,
        agentId: turn.agentId,
        ...(agentType !== undefined && { agentType }),
        usageId: turn.messageId,
      })
    : { breakdown: sinks.costTracker.priceUsage(usage, turn.model), recorded: false };
  // Subagent turns are real model requests and cost real money, so they
  // belong in the model breakdown too — recording them only in the cost
  // tracker left Model Usage blind to every subagent-only session.
  if (recorded) {
    sinks.modelUsageTracker.recordUsage(turn.model, usage, breakdown.totalUsd);
    sinks.onRecorded?.(turn.parentSessionId, breakdown.totalUsd, turn.timestampMs);
  }
  // The only line that makes an orphan session's subagent spend durable:
  // without it, an unscoped process's aggregator never learns about this
  // session's subagent cost and persistSession() has nothing to write.
  // `agentId` is the same discriminator CostTracker splits parent-vs-subagent
  // on, so the two trackers can't drift.
  sinks.localSessionAggregator.recordTokenUsage(turn.parentSessionId, {
    timestamp: turn.timestampMs,
    costUsd: breakdown.totalUsd,
    model: turn.model,
    inputTokens: turn.inputTokens,
    outputTokens: turn.outputTokens,
    cacheReadTokens: turn.cacheReadTokens,
    cacheCreationTokens: turn.cacheCreationTokens,
    thinkingTokens: turn.reasoningTokens,
    cacheSavingsUsd: breakdown.savingsFromCacheUsd,
    agentId: turn.agentId,
    ...(agentType !== undefined && { agentType }),
    ...(turn.workflowRunId && { workflowRunId: turn.workflowRunId }),
    usageId: turn.messageId,
  });
  return breakdown;
}
