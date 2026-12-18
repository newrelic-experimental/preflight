import { describe, it, expect } from '@jest/globals';

import type { TokenUsage } from '../core/index.js';

import { priceModelUsage } from './pricing-overlay.js';
import { auditTranscripts, type TranscriptSource } from './transcript-cost-audit.js';

const MODEL = 'claude-sonnet-4-5';

function assistantLine(
  id: string,
  opts: {
    ts?: string;
    sidechain?: boolean;
    model?: string;
    output?: number;
    cacheCreation1h?: number;
  } = {},
): string {
  return JSON.stringify({
    type: 'assistant',
    uuid: `u-${id}-${Math.random()}`,
    timestamp: opts.ts ?? '2026-10-06T12:00:00.000Z',
    ...(opts.sidechain && { isSidechain: true }),
    message: {
      id,
      model: opts.model ?? MODEL,
      usage: {
        input_tokens: 1000,
        output_tokens: opts.output ?? 500,
        cache_read_input_tokens: 20000,
        cache_creation_input_tokens: 3000,
        ...(opts.cacheCreation1h !== undefined && {
          cache_creation: {
            ephemeral_1h_input_tokens: opts.cacheCreation1h,
            ephemeral_5m_input_tokens: 3000 - opts.cacheCreation1h,
          },
        }),
      },
      content: [{ type: 'text', text: 'x' }],
    },
  });
}

const source = (lines: readonly string[], subagent = false): TranscriptSource => ({
  subagent,
  lines: () => lines,
});

const priceOf = (output = 500, cacheCreation1hTokens = 0): number => {
  const usage: TokenUsage = {
    inputTokens: 1000,
    outputTokens: output,
    thinkingTokens: 0,
    cacheReadTokens: 20000,
    cacheCreationTokens: 3000,
    ...(cacheCreation1hTokens > 0 && { cacheCreation1hTokens }),
    totalTokens: 1000 + output,
  };
  return priceModelUsage(MODEL, usage).breakdown.totalUsd;
};

describe('auditTranscripts', () => {
  it('counts a message id once however many lines or files repeat it', async () => {
    const audit = await auditTranscripts([
      source([assistantLine('msg_1'), assistantLine('msg_1'), assistantLine('msg_2')]),
      source([assistantLine('msg_1'), assistantLine('msg_2')]),
    ]);
    expect(audit.turns).toBe(2);
    expect(audit.repeatedLines).toBe(3);
    expect(audit.mainUsd).toBeCloseTo(2 * priceOf(), 10);
  });

  it("keeps the first line of an id, the billed-turn ledger's rule", async () => {
    const audit = await auditTranscripts([
      source([assistantLine('msg_1', { output: 500 }), assistantLine('msg_1', { output: 900 })]),
    ]);
    expect(audit.mainUsd).toBeCloseTo(priceOf(500), 10);
  });

  it('prices subagent files as subagent spend and skips sidechain lines inlined in the parent', async () => {
    const audit = await auditTranscripts([
      source([assistantLine('msg_1'), assistantLine('msg_sub', { sidechain: true })]),
      source([assistantLine('msg_sub', { sidechain: true })], true),
    ]);
    expect(audit.turns).toBe(2);
    expect(audit.mainUsd).toBeCloseTo(priceOf(), 10);
    expect(audit.subagentUsd).toBeCloseTo(priceOf(), 10);
  });

  it('ignores synthetic turns, turns without an id and lines that are not turns', async () => {
    const audit = await auditTranscripts([
      source([
        assistantLine('msg_1', { model: '<synthetic>' }),
        JSON.stringify({
          type: 'assistant',
          message: { model: MODEL, usage: { input_tokens: 5 } },
        }),
        JSON.stringify({ type: 'user', message: { content: 'hi' } }),
        'not json',
        '',
      ]),
    ]);
    expect(audit.turns).toBe(0);
  });

  it('groups cost by the day of each turn and counts unpriced models as $0', async () => {
    const audit = await auditTranscripts([
      source([
        assistantLine('msg_1', { ts: '2026-10-06T12:00:00.000Z' }),
        assistantLine('msg_2', { ts: '2026-10-07T12:00:00.000Z' }),
        assistantLine('msg_3', { ts: '2026-10-07T13:00:00.000Z' }),
        assistantLine('msg_4', { model: 'no-such-model-xyz' }),
      ]),
    ]);
    expect(audit.unpricedTurns).toBe(1);
    expect(Object.keys(audit.byDayUsd)).toHaveLength(2);
    expect(audit.mainUsd).toBeCloseTo(3 * priceOf(), 10);
  });

  it('prices the 1-hour share of cache writes at the 1-hour rate', async () => {
    const audit = await auditTranscripts([
      source([assistantLine('msg_1', { cacheCreation1h: 2000 })]),
    ]);
    expect(audit.mainUsd).toBeCloseTo(priceOf(500, 2000), 10);
    expect(audit.mainUsd).toBeGreaterThan(priceOf(500, 0));
  });

  it('reads an async source one line at a time', async () => {
    async function* lines(): AsyncGenerator<string> {
      yield assistantLine('msg_1');
      yield assistantLine('msg_2');
    }
    const audit = await auditTranscripts([{ subagent: false, lines }]);
    expect(audit.turns).toBe(2);
  });
});
