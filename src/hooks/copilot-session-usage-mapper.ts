/**
 * Maps a Copilot CLI `session.usage_record` event (one per model call in a session's
 * `events.jsonl`) to a `mode: 'token'` buffer line. The call id is `usage.apiCallId`,
 * `usage.accounting.usageId`, or both with one value: the id the Copilot SDK extension
 * uses as `messageId`, so a call both paths see counts once. `inputTokens` includes
 * cache reads and writes, as the SDK's does. Shape checked against the recorded
 * sessions in test/fixtures/copilot-session-state.
 */

import type { BillableTurn } from './billed-turn-ledger.js';

export interface ParsedSessionUsage extends BillableTurn {
  readonly model: string;
  /** Includes cache reads and cache writes. */
  readonly inputTokens: number;
  readonly outputTokens: number;
  readonly cacheReadTokens: number;
  readonly cacheWriteTokens: number;
}

export interface SessionUsageLine {
  readonly mode: 'token';
  readonly tool: 'copilot-session-usage';
  readonly timestamp: number;
  readonly sessionId: string;
  readonly messageId: string;
  readonly model: string;
  readonly inputTokens: number;
  readonly outputTokens: number;
  readonly cacheReadTokens: number;
  readonly cacheCreationTokens: number;
}

function num(value: unknown): number {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : 0;
}

function text(value: unknown): string | null {
  return typeof value === 'string' && value.length > 0 ? value : null;
}

function record(value: unknown): Record<string, unknown> | null {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

/**
 * Reads one parsed `events.jsonl` event. Returns `null` for any other event
 * type, and for a usage record missing the two fields a usable line needs, the
 * model (priced downstream) and the call id, rather than emitting a line with
 * invented values. Never throws.
 */
export function parseSessionUsageRecord(event: unknown): ParsedSessionUsage | null {
  const envelope = record(event);
  if (envelope?.type !== 'session.usage_record') return null;
  const usage = record(record(envelope.data)?.usage);
  if (usage === null) return null;

  const model = text(usage.model);
  const messageId = text(usage.apiCallId) ?? text(record(usage.accounting)?.usageId);
  if (model === null || messageId === null) return null;

  const at = typeof envelope.timestamp === 'string' ? Date.parse(envelope.timestamp) : NaN;
  return {
    messageId,
    model,
    timestampMs: Number.isFinite(at) ? at : Date.now(),
    undated: !Number.isFinite(at),
    inputTokens: num(usage.inputTokens),
    outputTokens: num(usage.outputTokens),
    cacheReadTokens: num(usage.cacheReadTokens),
    cacheWriteTokens: num(usage.cacheWriteTokens),
  };
}

export function toSessionUsageLine(usage: ParsedSessionUsage, sessionId: string): SessionUsageLine {
  return {
    mode: 'token',
    tool: 'copilot-session-usage',
    timestamp: usage.timestampMs,
    sessionId,
    messageId: usage.messageId,
    model: usage.model,
    // CostTracker follows the Anthropic convention where input excludes cache
    // reads and writes, so emit only the uncached remainder or the cached
    // tokens are billed again at the full input rate.
    inputTokens: Math.max(0, usage.inputTokens - usage.cacheReadTokens - usage.cacheWriteTokens),
    outputTokens: usage.outputTokens,
    cacheReadTokens: usage.cacheReadTokens,
    cacheCreationTokens: usage.cacheWriteTokens,
  };
}
