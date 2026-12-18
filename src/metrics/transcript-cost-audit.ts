/**
 * Reprices a session from its transcripts, so a saved cost total can be checked
 * against what the transcripts say the session spent. Read-only: nothing here
 * writes a session file or a cursor.
 *
 * One API call is one message id, counted once whichever transcript line or
 * file repeats it, the first occurrence winning. That is the billed-turn
 * ledger's rule, the one that decides what a live session is billed. The usage
 * ledger instead keeps the copy with more tokens, so the two differ if a
 * message's usage ever grows between its lines. A parent transcript's sidechain
 * lines are the subagent turns inlined into it, so only the subagent files
 * supply those.
 */

import type { TokenUsage } from '../core/index.js';

import { parseAssistantTurnLine } from '../lib/subagent-transcript-parser.js';
import { localDateKey } from '../lib/date.js';
import { priceModelUsage } from './pricing-overlay.js';

export interface TranscriptSource {
  /** True for a subagent transcript, whose every line is a sidechain turn. */
  readonly subagent: boolean;
  /** The transcript's lines, opened only when the audit reaches it, so one file is open at a time. */
  readonly lines: () => Iterable<string> | AsyncIterable<string>;
}

export interface TranscriptAudit {
  /** Distinct API calls counted. */
  readonly turns: number;
  /** Lines naming a message id already counted. */
  readonly repeatedLines: number;
  /** Counted turns whose model has no price, so they add $0. */
  readonly unpricedTurns: number;
  readonly mainUsd: number;
  readonly subagentUsd: number;
  readonly byDayUsd: Readonly<Record<string, number>>;
}

function usageOf(f: {
  readonly inputTokens: number;
  readonly outputTokens: number;
  readonly reasoningTokens: number;
  readonly cacheReadTokens: number;
  readonly cacheCreationTokens: number;
  readonly cacheCreation1hTokens: number;
}): TokenUsage {
  return {
    inputTokens: f.inputTokens,
    outputTokens: f.outputTokens,
    thinkingTokens: f.reasoningTokens,
    cacheReadTokens: f.cacheReadTokens,
    cacheCreationTokens: f.cacheCreationTokens,
    ...(f.cacheCreation1hTokens > 0 && { cacheCreation1hTokens: f.cacheCreation1hTokens }),
    totalTokens: f.inputTokens + f.outputTokens,
  };
}

/** Parent sources first, so a turn in both a parent and a subagent file counts as the parent's. */
export async function auditTranscripts(
  sources: readonly TranscriptSource[],
): Promise<TranscriptAudit> {
  const seen = new Set<string>();
  const byDay = new Map<string, number>();
  let turns = 0;
  let repeatedLines = 0;
  let unpricedTurns = 0;
  let mainUsd = 0;
  let subagentUsd = 0;

  for (const source of sources) {
    for await (const line of source.lines()) {
      if (!line) continue;
      const { fields } = parseAssistantTurnLine(line);
      if (!fields || !fields.messageId || !fields.model || fields.model === '<synthetic>') continue;
      if (fields.isSidechain && !source.subagent) continue;
      if (seen.has(fields.messageId)) {
        repeatedLines += 1;
        continue;
      }
      seen.add(fields.messageId);
      turns += 1;
      const { breakdown, resolution } = priceModelUsage(fields.model, usageOf(fields));
      if (resolution.kind === 'unpriced') unpricedTurns += 1;
      if (source.subagent) subagentUsd += breakdown.totalUsd;
      else mainUsd += breakdown.totalUsd;
      const ts = fields.rawTimestamp ? Date.parse(fields.rawTimestamp) : NaN;
      const day = Number.isFinite(ts) ? localDateKey(ts) : 'undated';
      byDay.set(day, (byDay.get(day) ?? 0) + breakdown.totalUsd);
    }
  }
  return {
    turns,
    repeatedLines,
    unpricedTurns,
    mainUsd,
    subagentUsd,
    byDayUsd: Object.fromEntries([...byDay].sort(([a], [b]) => a.localeCompare(b))),
  };
}
