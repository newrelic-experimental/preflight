import { describe, it, expect, jest } from '@jest/globals';

import type { TokenEvent } from '../storage/types.js';
import { CostTracker } from './cost-tracker.js';
import type { LocalSessionAggregator } from './local-session-aggregator.js';
import { recordTokenEventUsage } from './usage-recording.js';

function makeEvent(overrides: Partial<TokenEvent> = {}): TokenEvent {
  return {
    mode: 'token',
    timestamp: 1_800_000_000_000,
    inputTokens: 4,
    outputTokens: 105,
    cacheReadTokens: 0,
    cacheCreationTokens: 48_278,
    model: 'claude-opus-5-5',
    sessionId: '00000000-0000-4000-8000-000000000001',
    usageId: 'call-1',
    ...overrides,
  };
}

function recordWith(event: TokenEvent): Array<Record<string, unknown>> {
  const recordTokenUsage = jest.fn<LocalSessionAggregator['recordTokenUsage']>();
  recordTokenEventUsage(
    {
      costTracker: new CostTracker(),
      modelUsageTracker: { recordUsage: () => undefined },
      localSessionAggregator: { recordTokenUsage },
    },
    event,
    true,
  );
  return recordTokenUsage.mock.calls.map((c) => c[1] as unknown as Record<string, unknown>);
}

describe('recordTokenEventUsage', () => {
  it("gives the session rollup the report's platform", () => {
    const [usage] = recordWith(makeEvent({ platform: 'copilot' }));
    expect(usage?.platform).toBe('copilot');
  });

  it('leaves the platform out when the report names none', () => {
    const [usage] = recordWith(makeEvent());
    expect(usage).not.toHaveProperty('platform');
  });
});
