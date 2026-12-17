import { describe, it, expect } from '@jest/globals';

import { priceModelUsage } from './pricing-overlay.js';
import { auditTranscripts } from './transcript-cost-audit.js';

const MODEL = 'claude-sonnet-4-5';

function assistantLine(
  id: string,
  opts: { ts?: string; sidechain?: boolean; model?: string; output?: number } = {},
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
      },
      content: [{ type: 'text', text: 'x' }],
    },
  });
}

const onePrice = (output = 500): number =>
  priceModelUsage(MODEL, {
    inputTokens: 1000,
    outputTokens: output,
    thinkingTokens: 0,
    cacheReadTokens: 20000,
    cacheCreationTokens: 3000,
    totalTokens: 1000 + output,
  }).breakdown.totalUsd;

describe('auditTranscripts', () => {
  it('counts a message id once however many lines or files repeat it', () => {
    const parent = [assistantLine('msg_1'), assistantLine('msg_1'), assistantLine('msg_2')].join(
      '\n',
    );
    const replay = [assistantLine('msg_1'), assistantLine('msg_2')].join('\n');
    const audit = auditTranscripts([
      { text: parent, subagent: false },
      { text: replay, subagent: false },
    ]);
    expect(audit.turns).toBe(2);
    expect(audit.repeatedLines).toBe(3);
    expect(audit.mainUsd).toBeCloseTo(2 * onePrice(), 10);
  });

  it('keeps the first occurrence of an id, as the usage ledger does', () => {
    const text = [
      assistantLine('msg_1', { output: 500 }),
      assistantLine('msg_1', { output: 900 }),
    ].join('\n');
    expect(auditTranscripts([{ text, subagent: false }]).mainUsd).toBeCloseTo(onePrice(500), 10);
  });

  it('prices subagent files as subagent spend and skips sidechain lines inlined in the parent', () => {
    const parent = [assistantLine('msg_1'), assistantLine('msg_sub', { sidechain: true })].join(
      '\n',
    );
    const subagent = assistantLine('msg_sub', { sidechain: true });
    const audit = auditTranscripts([
      { text: parent, subagent: false },
      { text: subagent, subagent: true },
    ]);
    expect(audit.turns).toBe(2);
    expect(audit.mainUsd).toBeCloseTo(onePrice(), 10);
    expect(audit.subagentUsd).toBeCloseTo(onePrice(), 10);
  });

  it('ignores synthetic turns, turns without an id and lines that are not turns', () => {
    const text = [
      assistantLine('msg_1', { model: '<synthetic>' }),
      JSON.stringify({ type: 'assistant', message: { model: MODEL, usage: { input_tokens: 5 } } }),
      JSON.stringify({ type: 'user', message: { content: 'hi' } }),
      'not json',
      '',
    ].join('\n');
    expect(auditTranscripts([{ text, subagent: false }]).turns).toBe(0);
  });

  it('groups cost by the day of each turn and counts unpriced models as $0', () => {
    const text = [
      assistantLine('msg_1', { ts: '2026-10-06T12:00:00.000Z' }),
      assistantLine('msg_2', { ts: '2026-10-07T12:00:00.000Z' }),
      assistantLine('msg_3', { ts: '2026-10-07T13:00:00.000Z' }),
      assistantLine('msg_4', { model: 'no-such-model-xyz' }),
    ].join('\n');
    const audit = auditTranscripts([{ text, subagent: false }]);
    expect(audit.unpricedTurns).toBe(1);
    expect(Object.keys(audit.byDayUsd)).toHaveLength(2);
    expect(audit.mainUsd).toBeCloseTo(3 * onePrice(), 10);
  });
});
