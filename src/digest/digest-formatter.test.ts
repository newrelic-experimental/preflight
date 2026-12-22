import { describe, it, expect } from '@jest/globals';
import type { WeeklySummary } from '../storage/weekly-summary.js';
import { digestPlainText, formatSlackDigest } from './digest-formatter.js';

function makeWeeklySummary(overrides: Partial<WeeklySummary> = {}): WeeklySummary {
  return {
    week: '2026-W18',
    generatedAt: Date.now(),
    developers: [],
    sessionCount: 0,
    totalCostUsd: 0,
    avgCostPerSession: 0,
    avgEfficiencyScore: null,
    totalToolCalls: 0,
    toolBreakdown: {},
    totalTasksCompleted: 0,
    taskSuccessRate: null,
    antiPatternCounts: {},
    perDeveloper: {},
    perPlatform: {},
    ...overrides,
  };
}

describe('formatSlackDigest', () => {
  it('produces a blocks array', () => {
    const payload = formatSlackDigest(
      makeWeeklySummary({ totalCostUsd: 1.23, avgEfficiencyScore: 72, sessionCount: 5 }),
    );
    expect(Array.isArray(payload.blocks)).toBe(true);
  });

  it('includes total cost in a field', () => {
    const payload = formatSlackDigest(makeWeeklySummary({ totalCostUsd: 2.5, sessionCount: 3 }));
    const text = JSON.stringify(payload);
    expect(text).toContain('2.5000');
  });

  it('displays efficiency score scaled to 0–100 (raw score is [0,1])', () => {
    const payload = formatSlackDigest(makeWeeklySummary({ avgEfficiencyScore: 0.8 }));
    const text = JSON.stringify(payload);
    expect(text).toContain('80.0/100');
    expect(text).not.toContain('0.8/100');
  });

  it('handles null efficiency score gracefully', () => {
    const payload = formatSlackDigest(makeWeeklySummary({ avgEfficiencyScore: null }));
    expect(JSON.stringify(payload)).not.toContain('undefined');
  });

  it('picks the most frequent anti-pattern', () => {
    const payload = formatSlackDigest(
      makeWeeklySummary({ antiPatternCounts: { thrashing: 5, re_read: 2 } }),
    );
    expect(JSON.stringify(payload)).toContain('thrashing');
  });

  it('falls back to "none" for the top anti-pattern when antiPatternCounts is empty', () => {
    const payload = formatSlackDigest(makeWeeklySummary({ antiPatternCounts: {} }));
    expect(JSON.stringify(payload)).toContain('`none`');
  });

  it('sanitizes backticks and newlines in the top anti-pattern label before embedding it in a Slack code span', () => {
    const payload = formatSlackDigest(
      makeWeeklySummary({ antiPatternCounts: { 'evil`pattern\ninjected': 5 } }),
    );
    const text = JSON.stringify(payload);
    expect(text).not.toContain('evil`pattern');
    expect(text).toContain('evil_pattern_injected');
  });

  it('omits the per-platform breakdown when only one platform is present', () => {
    const payload = formatSlackDigest(
      makeWeeklySummary({
        perPlatform: {
          'claude-code': {
            sessionCount: 5,
            totalCostUsd: 1,
            avgEfficiencyScore: 0.8,
            totalToolCalls: 10,
            toolBreakdown: {},
            totalTasksCompleted: 2,
            taskSuccessRate: 1,
            antiPatternCounts: {},
            visibilityLevel: 'full-hooks',
          },
        },
      }),
    );
    const text = JSON.stringify(payload);
    expect(text).not.toContain('claude-code');
  });

  it('adds a per-platform breakdown section when more than one platform is present', () => {
    const payload = formatSlackDigest(
      makeWeeklySummary({
        perPlatform: {
          'claude-code': {
            sessionCount: 5,
            totalCostUsd: 1,
            avgEfficiencyScore: 0.8,
            totalToolCalls: 10,
            toolBreakdown: {},
            totalTasksCompleted: 2,
            taskSuccessRate: 1,
            antiPatternCounts: {},
            visibilityLevel: 'full-hooks',
          },
          cursor: {
            sessionCount: 3,
            totalCostUsd: 0.5,
            avgEfficiencyScore: 0.6,
            totalToolCalls: 6,
            toolBreakdown: {},
            totalTasksCompleted: 1,
            taskSuccessRate: 1,
            antiPatternCounts: {},
            visibilityLevel: 'full-hooks',
          },
        },
      }),
    );
    const text = JSON.stringify(payload);
    expect(text).toContain('claude-code');
    expect(text).toContain('cursor');
  });

  it('adds a visibility caveat when the compared platforms span more than one visibility level', () => {
    const payload = formatSlackDigest(
      makeWeeklySummary({
        perPlatform: {
          'claude-code': {
            sessionCount: 5,
            totalCostUsd: 1,
            avgEfficiencyScore: 0.8,
            totalToolCalls: 10,
            toolBreakdown: {},
            totalTasksCompleted: 2,
            taskSuccessRate: 1,
            antiPatternCounts: {},
            visibilityLevel: 'full-hooks',
          },
          zed: {
            sessionCount: 2,
            totalCostUsd: 0.2,
            avgEfficiencyScore: 0.9,
            totalToolCalls: 3,
            toolBreakdown: {},
            totalTasksCompleted: 1,
            taskSuccessRate: 1,
            antiPatternCounts: {},
            visibilityLevel: 'mcp-tools-only',
          },
        },
      }),
    );
    const text = JSON.stringify(payload);
    expect(text.toLowerCase()).toContain('instrumentation');
  });

  it('omits the visibility caveat when all compared platforms share one visibility level', () => {
    const payload = formatSlackDigest(
      makeWeeklySummary({
        perPlatform: {
          'claude-code': {
            sessionCount: 5,
            totalCostUsd: 1,
            avgEfficiencyScore: 0.8,
            totalToolCalls: 10,
            toolBreakdown: {},
            totalTasksCompleted: 2,
            taskSuccessRate: 1,
            antiPatternCounts: {},
            visibilityLevel: 'full-hooks',
          },
          cursor: {
            sessionCount: 3,
            totalCostUsd: 0.5,
            avgEfficiencyScore: 0.6,
            totalToolCalls: 6,
            toolBreakdown: {},
            totalTasksCompleted: 1,
            taskSuccessRate: 1,
            antiPatternCounts: {},
            visibilityLevel: 'full-hooks',
          },
        },
      }),
    );
    const text = JSON.stringify(payload).toLowerCase();
    expect(text).not.toContain('instrumentation');
  });
});

describe('formatSlackDigest support tiers', () => {
  const stats = {
    sessionCount: 2,
    totalCostUsd: 1,
    avgEfficiencyScore: 0.8,
    totalToolCalls: 4,
    toolBreakdown: {},
    totalTasksCompleted: 1,
    taskSuccessRate: 1,
    antiPatternCounts: {},
    visibilityLevel: 'full-hooks' as const,
  };

  it('labels each platform with its tier, including a deprecated one', () => {
    const text = JSON.stringify(
      formatSlackDigest(
        makeWeeklySummary({
          perPlatform: { 'claude-code': stats, 'amazon-q': stats, cursor: stats },
        }),
      ),
    );
    expect(text).toContain('*claude-code (supported):*');
    expect(text).toContain('*amazon-q (deprecated):*');
    expect(text).toContain('*cursor (community):*');
  });

  it('labels an unrecognized platform name unknown without throwing', () => {
    const text = JSON.stringify(
      formatSlackDigest(
        makeWeeklySummary({ perPlatform: { 'claude-code': stats, 'some-future-harness': stats } }),
      ),
    );
    expect(text).toContain('*some-future-harness (unknown):*');
  });

  it('adds a support tier caveat only when the tiers differ', () => {
    const same = JSON.stringify(
      formatSlackDigest(makeWeeklySummary({ perPlatform: { 'claude-code': stats, kiro: stats } })),
    ).toLowerCase();
    expect(same).not.toContain('support tiers');

    const mixed = JSON.stringify(
      formatSlackDigest(
        makeWeeklySummary({ perPlatform: { 'claude-code': stats, 'amazon-q': stats } }),
      ),
    ).toLowerCase();
    expect(mixed).toContain('support tiers');
  });
});

describe('digestPlainText', () => {
  it('renders each stat as a plain "Label: value" line with no mrkdwn markers', () => {
    const text = digestPlainText(
      formatSlackDigest(
        makeWeeklySummary({ totalCostUsd: 2.5, avgEfficiencyScore: 0.8, sessionCount: 3 }),
      ),
    );
    expect(text).toContain('Total Cost: $2.5000');
    expect(text).toContain('Avg Efficiency: 80.0/100');
    expect(text).toContain('Sessions: 3');
    expect(text).not.toMatch(/[*`]/);
  });

  it('keeps the header first and the footer context last', () => {
    const lines = digestPlainText(formatSlackDigest(makeWeeklySummary())).split('\n');
    expect(lines[0]).toBe('🤖 Weekly AI Coding Summary');
    expect(lines.at(-1)).toBe('Generated by Preflight');
  });

  it('separates the stats from the footer with a --- line', () => {
    const lines = digestPlainText(formatSlackDigest(makeWeeklySummary())).split('\n');
    expect(lines.at(-2)).toBe('---');
  });
});
