import { describe, it, expect } from '@jest/globals';
import {
  combineSessionFiles,
  deserializeFullSessionSummary,
  mergeSummaries,
} from './session-store.js';
import type { FullSessionSummary } from './session-store.js';
import {
  captureLegacyIndex,
  foldWriterContributions,
  type WriterContribution,
} from './session-writers.js';

const START = Date.parse('2026-03-01T10:00:00Z');
const DAY = '2026-03-01';
const TOOLS = ['Read', 'Bash', 'Edit'] as const;
const RUNS = 200;
const EXACT_OUTPUT = 11;

function mulberry32(seed: number): () => number {
  let a = seed;
  return () => {
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const NO_LEDGER = {
  costUsd: 0,
  inputTokens: 0,
  outputTokens: 0,
  costByModel: {},
  costByDayUsd: {},
};

function file(fields: Record<string, unknown>): FullSessionSummary {
  return deserializeFullSessionSummary({
    sessionId: 'shared',
    startTime: START,
    endTime: START + 1000,
    ...fields,
  } as unknown as Parameters<typeof deserializeFullSessionSummary>[0]);
}

type Call = { toolUseId: string; toolName: string; timestamp: number };

interface Share {
  calls: Call[];
  exactUsd: number;
  ledgerUsd: number;
  exactInput: number;
  ledgerInput: number;
  ledgerCalls: number;
  userMessages: number;
  endTime: number;
}

function summaryOf(s: Share): FullSessionSummary {
  const toolBreakdown: Record<string, number> = {};
  for (const c of s.calls) toolBreakdown[c.toolName] = (toolBreakdown[c.toolName] ?? 0) + 1;
  const ledger = {
    costUsd: s.ledgerUsd,
    inputTokens: s.ledgerInput,
    outputTokens: s.ledgerCalls,
    costByModel: { m: s.ledgerUsd },
    costByDayUsd: { [DAY]: s.ledgerUsd },
    estimatedByModel: { m: { calls: s.ledgerCalls, tokens: s.ledgerInput, estimatedFrom: 'p' } },
  };
  return file({
    endTime: s.endTime,
    sessionName: `name-${s.endTime}`,
    toolCallCount: s.calls.length,
    toolBreakdown,
    bashCommandCount: s.calls.filter((c) => c.toolName === 'Bash').length,
    timeline: s.calls.map((c) => ({ ...c, durationMs: 1, success: true })),
    estimatedCostUsd: s.exactUsd + s.ledgerUsd,
    costByDayUsd: { [DAY]: s.exactUsd + s.ledgerUsd },
    tokensInput: s.exactInput + s.ledgerInput,
    tokensOutput: EXACT_OUTPUT + s.ledgerCalls,
    estimatedByModel: {
      m: { calls: s.ledgerCalls + 1, tokens: s.ledgerInput + 1, estimatedFrom: 'p' },
    },
    byteEstimates: ledger,
    exactTotals: {
      costUsd: s.exactUsd,
      inputTokens: s.exactInput,
      outputTokens: EXACT_OUTPUT,
      costByDayUsd: { [DAY]: s.exactUsd },
    },
    userMessages: s.userMessages,
  });
}

function randomShare(next: () => number, writer: number): Share {
  const int = (n: number) => Math.floor(next() * n);
  return {
    calls: Array.from({ length: int(6) }, (_, i) => ({
      toolUseId: `toolu_${writer}_${i}`,
      toolName: TOOLS[int(TOOLS.length)],
      timestamp: START + int(1000),
    })),
    exactUsd: int(1000) / 100,
    ledgerUsd: int(1000) / 100,
    exactInput: int(5000),
    ledgerInput: int(5000),
    ledgerCalls: 1 + int(3),
    userMessages: int(20),
    endTime: START + 1000 + int(4) * 1000,
  };
}

const own = (s: Share, retracted = false): WriterContribution => ({
  summary: summaryOf(s),
  retracted,
});

function randomShares(seed: number): Share[] {
  const next = mulberry32(seed);
  return Array.from({ length: 2 + Math.floor(next() * 3) }, (_, w) => randomShare(next, w));
}

const total = (shares: Share[], f: (s: Share) => number) => shares.reduce((n, s) => n + f(s), 0);
const fold = (cs: WriterContribution[]) =>
  foldWriterContributions(cs as [WriterContribution, ...WriterContribution[]]);

function permutations<T>(xs: readonly T[]): T[][] {
  if (xs.length <= 1) return [[...xs]];
  return xs.flatMap((x, i) =>
    permutations([...xs.slice(0, i), ...xs.slice(i + 1)]).map((rest) => [x, ...rest]),
  );
}

describe('foldWriterContributions', () => {
  it('adds writers whose calls are disjoint', () => {
    for (let seed = 1; seed <= RUNS; seed++) {
      const shares = randomShares(seed);
      const folded = fold(shares.map((s) => own(s)));
      const calls = shares.flatMap((s) => s.calls);
      const named = (name: string) => calls.filter((c) => c.toolName === name).length;
      expect(folded.toolCallCount).toBe(calls.length);
      for (const name of TOOLS) expect(folded.toolBreakdown[name] ?? 0).toBe(named(name));
      expect(folded.bashCommandCount).toBe(named('Bash'));
      const cost = total(shares, (s) => s.exactUsd + s.ledgerUsd);
      expect(folded.estimatedCostUsd).toBeCloseTo(cost, 9);
      expect(folded.costByDayUsd?.[DAY]).toBeCloseTo(cost, 9);
      expect(folded.byteEstimates?.costUsd).toBeCloseTo(
        total(shares, (s) => s.ledgerUsd),
        9,
      );
      expect(folded.tokensInput).toBe(total(shares, (s) => s.exactInput + s.ledgerInput));
      expect(folded.userMessages).toBe(Math.max(...shares.map((s) => s.userMessages)));
    }
  });

  it('counts a call two writers both drained once', () => {
    const call = { toolUseId: 'toolu_split', toolName: 'Bash', timestamp: START + 5 };
    const share = (endTime: number): Share => ({
      ...randomShare(mulberry32(endTime), 0),
      calls: [call],
      endTime,
    });
    const folded = fold([own(share(START + 1000)), own(share(START + 2000))]);
    expect(folded.toolCallCount).toBe(1);
    expect(folded.bashCommandCount).toBe(1);
    expect(folded.toolBreakdown).toEqual({ Bash: 1 });
    expect(folded.timeline).toHaveLength(1);
  });

  it('rates the calls of every writer once, a call two writers drained included', () => {
    const rated = (endTime: number, calls: [string, boolean][], rate = true) => ({
      summary: file({
        endTime,
        toolCallCount: calls.length,
        toolSuccessRate: rate ? calls.filter(([, ok]) => ok).length / calls.length : null,
        timeline: calls.map(([toolUseId, success], i) => ({
          toolUseId,
          success,
          toolName: 'Read',
          timestamp: START + i,
          durationMs: 1,
        })),
      }),
      retracted: false,
    });
    const engine = rated(START + 1000, [
      ['c1', true],
      ['c2', true],
      ['c3', false],
    ]);
    const pending = rated(START + 3000, [
      ['c1', true],
      ['c3', false],
      ['c4', true],
      ['c5', true],
    ]);
    const homelab = rated(
      START + 2000,
      [
        ['c1', true],
        ['c2', true],
        ['c3', true],
        ['c4', true],
      ],
      false,
    );

    expect(fold([engine, pending]).toolSuccessRate).toBe(4 / 5);
    expect(fold([engine, homelab, pending]).toolSuccessRate).toBe(4 / 5);
    expect(fold([homelab]).toolSuccessRate).toBeNull();
    const calls = Array.from({ length: 22 }, (_, i): [string, boolean] => [`d${i}`, i < 15]);
    const failed = rated(START + 4000, [
      ['f1', false],
      ['f2', false],
    ]);
    expect(fold([rated(START + 1000, calls), failed]).toolSuccessRate).toBe(15 / 24);
  });

  it("keeps one writer's copy of a shared call in the rate and the timeline: its outcome over a pre awaiting its post, else the newest", () => {
    const call = { toolUseId: 'toolu_split', toolName: 'Read', timestamp: START + 5 };
    type Copy = { durationMs: number | null; success: boolean; errorType?: string };
    const share = (endTime: number, copy: Copy) =>
      contribution({
        ...summaryOf({ ...randomShare(mulberry32(endTime), 0), calls: [call], endTime }),
        timeline: [{ ...call, ...copy }],
        toolSuccessRate: copy.success ? 1 : 0,
      });
    const seen: Copy = { durationMs: 40, success: true };
    const failed: Copy = { durationMs: 40, success: false, errorType: 'tool_error' };
    const timedOut: Copy = { durationMs: null, success: false, errorType: 'timeout' };
    const rejected: Copy = { durationMs: null, success: false, errorType: 'rejected' };
    const cases: [Copy, Copy, Copy][] = [
      [seen, timedOut, seen],
      [timedOut, seen, seen],
      [rejected, seen, seen],
      [failed, seen, seen],
      [seen, failed, failed],
    ];
    for (const [older, newer, kept] of cases) {
      const folded = fold([share(START + 1000, older), share(START + 2000, newer)]);
      expect(folded).toMatchObject({ toolCallCount: 1, toolSuccessRate: Number(kept.success) });
      expect(folded.timeline).toEqual([{ ...call, ...kept }]);
    }
  });

  it('counts two calls one writer made in one millisecond with one tool and no toolUseId', () => {
    const read = { toolName: 'Read', timestamp: START + 5, durationMs: 1, success: true };
    const parallel = file({ toolCallCount: 2, toolBreakdown: { Read: 2 }, timeline: [read, read] });
    const other = summaryOf({ ...randomShare(mulberry32(3), 1), calls: [], endTime: START + 2000 });
    expect(fold([contribution(parallel), contribution(other)]).toolCallCount).toBe(2);
  });

  it('counts each call by its toolUseId when writers share some of them', () => {
    for (let seed = 1; seed <= RUNS; seed++) {
      const shares = randomShares(seed);
      const disjoint = fold(shares.map((s) => own(s)));
      const next = mulberry32(seed + RUNS);
      const overlapping = shares.map((s, w) => {
        const earlier = shares.slice(0, w).flatMap((e) => e.calls);
        return { ...s, calls: [...s.calls, ...earlier.filter(() => next() < 0.5)] };
      });
      const folded = fold(overlapping.map((s) => own(s)));
      expect(folded.toolCallCount).toBe(disjoint.toolCallCount);
      expect(folded.toolBreakdown).toEqual(disjoint.toolBreakdown);
      expect(folded.bashCommandCount).toBe(disjoint.bashCommandCount);
    }
  });

  it('gives one answer in every input order', () => {
    for (let seed = 1; seed <= RUNS; seed++) {
      const shares = randomShares(seed).slice(0, 3);
      shares[1] = { ...shares[1], calls: [...shares[1].calls, ...shares[0].calls.slice(0, 1)] };
      const contributions = shares.map((s, w) => own(s, seed % 3 === 0 && w === 1));
      const [first, ...rest] = permutations(contributions).map(fold);
      for (const other of rest) expect(other).toEqual(first);
    }
  });

  it('takes labels from the newest writer', () => {
    const share = randomShare(mulberry32(7), 0);
    const named = (sessionName: string, endTime: number) => ({
      ...summaryOf({ ...share, endTime }),
      sessionName,
    });
    const folded = fold([
      { summary: named('newer', START + 9000), retracted: false },
      { summary: named('older', START + 2000), retracted: false },
    ]);
    expect(folded.sessionName).toBe('newer');
  });

  it('returns a single writer unchanged', () => {
    for (let seed = 1; seed <= RUNS; seed++) {
      const summary = summaryOf(randomShare(mulberry32(seed), 0));
      expect(foldWriterContributions([{ summary, retracted: false }])).toEqual(summary);
    }
  });

  it('drops every writer estimate once any writer retracts', () => {
    for (let seed = 1; seed <= RUNS; seed++) {
      const shares = randomShares(seed);
      const next = mulberry32(seed + 2 * RUNS);
      const flags = shares.map(() => next() < 0.3);
      const folded = fold(shares.map((s, w) => own(s, flags[w])));
      const ledgerUsd = flags.some(Boolean) ? 0 : total(shares, (s) => s.ledgerUsd);
      const ledgerInput = flags.some(Boolean) ? 0 : total(shares, (s) => s.ledgerInput);
      const ledgerCalls = flags.some(Boolean) ? 0 : total(shares, (s) => s.ledgerCalls);
      const cost = total(shares, (s) => s.exactUsd) + ledgerUsd;
      expect(folded.byteEstimates?.costUsd).toBeCloseTo(ledgerUsd, 9);
      expect(folded.estimatedCostUsd).toBeCloseTo(cost, 9);
      expect(folded.costByDayUsd?.[DAY]).toBeCloseTo(cost, 9);
      expect(folded.exactTotals?.costUsd).toBeCloseTo(
        total(shares, (s) => s.exactUsd),
        9,
      );
      expect(folded.tokensInput).toBe(total(shares, (s) => s.exactInput) + ledgerInput);
      expect(folded.tokensOutput).toBe(EXACT_OUTPUT * shares.length + ledgerCalls);
      expect(folded.estimatedByModel?.m.calls).toBe(shares.length + ledgerCalls);
    }
  });

  it('takes the estimated calls out with the estimates, per model and per day', () => {
    const unpriced = (calls: number) => ({ calls, tokens: 10 * calls });
    const estimated = (calls: number) => ({ ...unpriced(calls), estimatedFrom: 'p' });
    const byModelAndDay = (n: number) => ({
      unpricedByModel: { u: unpriced(n) },
      unpricedByDay: { [DAY]: { u: unpriced(n) } },
      estimatedByModel: { e: estimated(n) },
      estimatedByDay: { [DAY]: { e: estimated(n) } },
    });
    const estimating = file({
      estimatedCostUsd: 3,
      costByDayUsd: { [DAY]: 3 },
      ...byModelAndDay(3),
      byteEstimates: { ...NO_LEDGER, costUsd: 1, costByDayUsd: { [DAY]: 1 }, ...byModelAndDay(1) },
    });
    const retracting = file({ endTime: START + 9000, estimatedCostUsd: 1, costByDayUsd: {} });
    const folded = fold([
      { summary: estimating, retracted: false },
      { summary: retracting, retracted: true },
    ]);
    expect(folded).toMatchObject({ estimatedCostUsd: 3, ...byModelAndDay(2) });
  });

  it('drops a lone retracted writer estimates and keeps its absent fields absent', () => {
    const estimates = {
      ...NO_LEDGER,
      costUsd: 2,
      inputTokens: 3,
      outputTokens: 4,
      costByDayUsd: { [DAY]: 2 },
    };
    const fields = {
      estimatedCostUsd: 2,
      tokensInput: 8,
      tokensOutput: 9,
      byteEstimates: estimates,
    };
    const withDays = file({ ...fields, costByDayUsd: { [DAY]: 2 } });
    expect(fold([{ summary: withDays, retracted: true }])).toMatchObject({
      estimatedCostUsd: 0,
      costByDayUsd: { [DAY]: 0 },
      tokensInput: 5,
      tokensOutput: 5,
    });
    const folded = fold([{ summary: file(fields), retracted: true }]);
    expect(folded.costByDayUsd).toBeUndefined();
    expect(folded.unpricedByModel).toBeUndefined();
    expect(folded.unpricedByDay).toBeUndefined();
    expect(folded.estimatedByModel).toBeUndefined();
    expect(folded.estimatedByDay).toBeUndefined();
  });
});

describe('the outcome of writers folded together', () => {
  const writer = (outcome: string, end: number, completedAt?: number) =>
    contribution({
      ...summaryOf({ ...randomShare(mulberry32(end), 0), calls: [], endTime: START + end }),
      outcome,
      ...(completedAt !== undefined && { observerCompletedAt: START + completedAt }),
    });
  const outcomes = (writers: WriterContribution[]) =>
    permutations(writers).map((order) => {
      const { outcome, observerCompletedAt } = fold(order);
      return { outcome, observerCompletedAt };
    });
  const inEveryOrder = (orders: number, outcome: string, completedAt?: number) =>
    Array(orders).fill({
      outcome,
      observerCompletedAt: completedAt === undefined ? undefined : START + completedAt,
    });

  it("keeps an observer's completion over a writer in progress with no activity after it", () => {
    expect(outcomes([writer('completed', 1000, 3000), writer('in progress', 2000)])).toEqual(
      inEveryOrder(2, 'completed', 3000),
    );
  });

  it('goes back in progress once a writer shows activity after every completion', () => {
    const writers = [
      writer('completed', 1000, 3000),
      writer('completed', 2500),
      writer('in progress', 3500),
    ];
    expect(outcomes(writers)).toEqual(inEveryOrder(6, 'in progress'));
  });

  it("keeps an engine's completion until a writer shows activity after its end", () => {
    for (const end of [2000, 3000]) {
      expect(outcomes([writer('completed', 3000), writer('in progress', end)])).toEqual(
        inEveryOrder(2, 'completed'),
      );
    }
    expect(outcomes([writer('completed', 3000), writer('in progress', 3001)])).toEqual(
      inEveryOrder(2, 'in progress'),
    );
  });

  it('carries the time of the latest completion that stands', () => {
    const observer = writer('completed', 1000, 4000);
    const quiet = writer('in progress', 2000);
    expect(outcomes([writer('completed', 3000), observer, quiet])).toEqual(
      inEveryOrder(6, 'completed', 4000),
    );
    expect(outcomes([writer('completed', 5000), observer, quiet])).toEqual(
      inEveryOrder(6, 'completed'),
    );
  });
});

/** Dollar amounts are quarters, which binary floats add and subtract exactly. */
function richSummary(
  next: () => number,
  writer: string,
  endTime: number,
  shared: readonly Call[] = [],
): FullSessionSummary {
  const int = (n: number) => Math.floor(next() * n);
  const usd = () => int(40) / 4;
  const pick = <T>(xs: readonly T[]): T => xs[int(xs.length)];
  const share: Share = {
    calls: [
      ...Array.from({ length: 1 + int(5) }, (_, i) => ({
        toolUseId: `toolu_${writer}_${i}`,
        toolName: pick(TOOLS),
        timestamp: START + int(1000),
      })),
      ...shared,
    ].sort((x, y) => x.timestamp - y.timestamp),
    exactUsd: usd(),
    ledgerUsd: usd(),
    exactInput: int(5000),
    ledgerInput: int(5000),
    ledgerCalls: 1 + int(3),
    userMessages: int(20),
    endTime,
  };
  const unpriced = { u: { calls: 1 + int(3), tokens: int(100) } };
  const estimated = {
    calls: share.ledgerCalls + 1,
    tokens: share.ledgerInput + 1,
    estimatedFrom: 'p',
  };
  const subagentUsd = usd();
  const testRuns = int(5);
  return file({
    ...summaryOf(share),
    durationMs: endTime - START,
    sessionName: `name-${writer}`,
    skillBreakdown: { s: int(4) },
    linesAdded: int(50),
    linesRemoved: int(50),
    testRunCount: testRuns,
    testPassCount: int(testRuns + 1),
    buildRunCount: int(5),
    buildPassCount: int(5),
    subagentCostUsd: subagentUsd,
    subagentCostByDayUsd: { [DAY]: subagentUsd },
    unpricedByModel: unpriced,
    unpricedByDay: { [DAY]: unpriced },
    estimatedByDay: { [DAY]: { m: estimated } },
    tokensThinking: int(100),
    tokensCacheRead: int(100),
    tokensCacheCreation: int(100),
    selfReportCount: int(3),
    cacheSavingsUsd: usd(),
    antiPatterns: [{ type: 'loop', file: `f${int(3)}`, iterations: 2 }],
    taskCount: 1 + int(4),
    taskSuccessRate: int(5) / 4,
    toolSuccessRate: int(5) / 4,
    contextCompressions: int(3),
    agentSpawns: int(3),
    costByWorkflowRunId: { [pick(['run', 'other'])]: { [DAY]: usd() } },
    modelBreakdown: {
      [pick(['m', 'n'])]: {
        requestCount: int(9),
        totalInputTokens: int(900),
        totalOutputTokens: int(900),
        totalCostUsd: usd(),
        totalCacheReadTokens: int(900),
        totalCacheCreationTokens: int(900),
        totalThinkingTokens: int(900),
      },
    },
    qualityProxy: {
      totalSignals: int(9),
      diffApplyCleanCount: int(9),
      diffFailCount: int(9),
      testPassCount: int(9),
      testFailCount: int(9),
      backtrackCount: int(9),
      selfCorrectionCount: int(9),
    },
    attribution: {
      buckets: {
        tool: {
          [pick(TOOLS)]: {
            costUsd: usd(),
            tokens: 40,
            count: int(5),
            durationMs: int(500),
            breakdown: {
              inputTokens: 10,
              outputTokens: 10,
              cacheReadTokens: 10,
              cacheCreationTokens: 10,
            },
            breakdownUsd: { inputUsd: 1, outputUsd: 1, cacheReadUsd: 1, cacheCreationUsd: 1 },
          },
        },
      },
      highContextCostUsd: usd(),
      apiDurationMs: int(1000),
    },
  });
}

const contribution = (summary: FullSessionSummary): WriterContribution => ({
  summary,
  retracted: false,
});

/** With `shareCalls`, later writers also hold calls an earlier writer drained, as two engines can. */
function randomWriters(next: () => number, shareCalls = false): WriterContribution[] {
  const writers: WriterContribution[] = [];
  for (let w = 0, n = 1 + Math.floor(next() * 3); w < n; w++) {
    const earlier = writers
      .flatMap((c) => c.summary.timeline ?? [])
      .filter(() => shareCalls && next() < 0.3)
      .map((e) => ({ toolUseId: e.toolUseId ?? '', toolName: e.toolName, timestamp: e.timestamp }));
    writers.push(contribution(richSummary(next, `w${w}`, START + 1000 * (w + 1), earlier)));
  }
  return writers;
}

function expectSameSession(actual: FullSessionSummary, expected: FullSessionSummary): void {
  const rates = (s: FullSessionSummary) => [s.taskSuccessRate ?? -1, s.toolSuccessRate ?? -1];
  const withoutRates = (s: FullSessionSummary) => ({
    ...s,
    taskSuccessRate: null,
    toolSuccessRate: null,
  });
  expect(withoutRates(actual)).toEqual(withoutRates(expected));
  rates(actual).forEach((rate, i) => expect(rate).toBeCloseTo(rates(expected)[i], 9));
}

/** Every file's capture, combined as the loaders combine captures. */
function captureOf(files: FullSessionSummary[], writers: WriterContribution[]): WriterContribution {
  const parts = captureLegacyIndex(
    files.map((summary) => ({ summary, isProjection: false })),
    writers,
  );
  return {
    summary: combineSessionFiles(parts.map((p) => p.summary)),
    retracted: parts.some((p) => p.retracted),
  };
}

describe('captureLegacyIndex', () => {
  it('gives back an index that holds the writer files and an older build on top', () => {
    for (let seed = 1; seed <= RUNS; seed++) {
      const next = mulberry32(seed);
      const writers = randomWriters(next);
      const older = contribution(richSummary(next, 'older', START + 9000));
      const index = fold([...writers, older]);
      const capture = captureOf([index], writers);
      expect(capture.retracted).toBe(false);
      expectSameSession(fold([...writers, capture]), index);
      const totals = (s: FullSessionSummary) => [
        s.toolCallCount,
        s.estimatedCostUsd,
        s.costByDayUsd,
        s.tokensInput,
        s.tokensOutput,
        s.exactTotals,
        s.byteEstimates,
      ];
      expect(totals(capture.summary)).toEqual(totals(older.summary));
    }
  });

  it('takes out a call two writers both drained once', () => {
    for (let seed = 1; seed <= RUNS; seed++) {
      const next = mulberry32(seed + 4 * RUNS);
      const writers = randomWriters(next, true);
      const older = contribution(richSummary(next, 'older', START + 9000));
      const index = fold([...writers, older]);
      const capture = captureOf([index], writers);
      const counts = (s: FullSessionSummary) => [
        s.toolCallCount,
        s.bashCommandCount,
        s.tokensInput,
      ];
      expect(counts(capture.summary)).toEqual(counts(older.summary));
      expect(counts(fold([...writers, capture]))).toEqual(counts(index));
    }
  });

  it('is zero when the writer files already hold everything in the index', () => {
    for (let seed = 1; seed <= RUNS; seed++) {
      const next = mulberry32(seed + RUNS);
      const writers = randomWriters(next);
      const stale = fold(writers.slice(0, 1 + Math.floor(next() * writers.length)));
      const { summary, retracted } = captureOf([stale], writers);
      expect(retracted).toBe(false);
      expect(summary).toMatchObject({
        toolCallCount: 0,
        estimatedCostUsd: 0,
        tokensInput: 0,
        tokensOutput: 0,
        subagentCostUsd: 0,
        timeline: [],
        antiPatterns: [],
        unpricedByModel: {},
        estimatedByModel: {},
      });
      expect(summary.byteEstimates?.costUsd).toBe(0);
      expectSameSession(fold([...writers, contribution(summary)]), fold(writers));
    }
  });

  it('equals the legacy total when no writer files exist', () => {
    for (let seed = 1; seed <= RUNS; seed++) {
      const next = mulberry32(seed + 2 * RUNS);
      const files = Array.from({ length: 1 + Math.floor(next() * 3) }, (_, i) =>
        richSummary(next, `legacy${i}`, START + 1000 * (i + 1)),
      );
      const capture = captureOf(files, []);
      const sum = (f: (s: FullSessionSummary) => number) => files.reduce((n, s) => n + f(s), 0);
      expect(capture.retracted).toBe(false);
      expect(capture.summary).toMatchObject({
        toolCallCount: sum((s) => s.toolCallCount),
        estimatedCostUsd: sum((s) => s.estimatedCostUsd ?? 0),
        tokensInput: sum((s) => s.tokensInput),
        byteEstimates: { costUsd: sum((s) => s.byteEstimates?.costUsd ?? 0) },
      });
      expect(capture.summary.timeline).toHaveLength(sum((s) => s.timeline?.length ?? 0));
    }
  });

  it('captures a split legacy session once, a stale copy included', () => {
    const next = mulberry32(5);
    const a = richSummary(next, 'a', START + 1000);
    const b = richSummary(next, 'b', START + 2000);
    const staleA = {
      ...a,
      toolCallCount: 1,
      timeline: a.timeline?.slice(0, 1),
      endTime: START + 500,
    };
    const { summary } = captureOf([staleA, b, a], []);
    expect(summary.toolCallCount).toBe(a.toolCallCount + b.toolCallCount);
    expect(summary.estimatedCostUsd).toBe((a.estimatedCostUsd ?? 0) + (b.estimatedCostUsd ?? 0));
    expect(summary.tokensInput).toBe(a.tokensInput + b.tokensInput);
  });

  it('never counts the pre-upgrade history twice across successive captures', () => {
    for (let seed = 1; seed <= RUNS; seed++) {
      const next = mulberry32(seed + 3 * RUNS);
      const preUpgrade = contribution(richSummary(next, 'pre', START + 500));
      const [a, b] = [1, 2].map((w) => contribution(richSummary(next, `w${w}`, START + w * 1000)));
      const older = contribution(richSummary(next, 'older', START + 9000));
      const preUpgradeCapture = captureOf([preUpgrade.summary], []);
      const projectionOfA = fold([a, preUpgradeCapture]);
      const olderBuildIndex = mergeSummaries(
        projectionOfA,
        fold([contribution(projectionOfA), older]),
      );
      const rewriteCapture = captureOf([olderBuildIndex], [a]);
      const captures = mergeSummaries(preUpgradeCapture.summary, rewriteCapture.summary);
      const loaded = fold([a, b, contribution(captures)]);
      const truth = fold([preUpgrade, a, older, b]);
      expect(loaded.toolCallCount).toBe(truth.toolCallCount);
      expect(loaded.toolBreakdown).toEqual(truth.toolBreakdown);
      expect(loaded.estimatedCostUsd).toBe(truth.estimatedCostUsd);
      expect(loaded.byteEstimates).toEqual(truth.byteEstimates);
      expect(loaded.tokensInput).toBe(truth.tokensInput);
      expect(loaded.modelBreakdown).toEqual(truth.modelBreakdown);
    }
  });

  it('takes rates and score means out by weight, clamped to [0, 1]', () => {
    const scored = (score: number, samples: number, toolSuccessRate: number, calls: number) =>
      file({
        toolCallCount: calls,
        toolSuccessRate,
        taskCount: samples,
        taskSuccessRate: toolSuccessRate,
        efficiencyScore: score,
        efficiencyScoreSampleCount: samples,
        efficiencyScoreComponents: {
          speed: score,
          correctness: score / 2,
          autonomy: score / 4,
          firstAttemptQuality: 1 - score,
        },
      });
    const writer = scored(0.5, 1, 0.5, 4);
    const { summary } = captureOf([scored(0.875, 5, 0.75, 8)], [contribution(writer)]);
    expect(summary).toMatchObject({
      efficiencyScore: 0.96875,
      efficiencyScoreSampleCount: 4,
      efficiencyScoreComponents: {
        speed: 0.96875,
        correctness: 0.484375,
        autonomy: 0.2421875,
        firstAttemptQuality: 0.03125,
      },
      toolSuccessRate: 1,
      taskSuccessRate: 0.8125,
    });
    const high = captureOf([scored(0.875, 2, 0.75, 8)], [contribution(scored(0.25, 1, 0.25, 4))]);
    expect(high.summary).toMatchObject({ efficiencyScore: 1, toolSuccessRate: 1 });
    const unsampled = (s: FullSessionSummary) => ({ ...s, efficiencyScoreSampleCount: undefined });
    const kept = captureOf([unsampled(scored(0.75, 1, 0.75, 8))], [contribution(writer)]);
    expect(kept.summary.efficiencyScore).toBe(0.75);
    const sampled = scored(0.7, 3, 0.75, 8);
    const off = captureOf([sampled], [contribution(unsampled(scored(0.5, 1, 0.5, 4)))]);
    expect(off.summary).toMatchObject({
      efficiencyScore: 0.7,
      efficiencyScoreSampleCount: 3,
      efficiencyScoreComponents: sampled.efficiencyScoreComponents,
    });
    expect(fold([contribution(writer), contribution(summary)])).toMatchObject({
      efficiencyScore: 0.875,
      toolSuccessRate: 0.75,
    });
    const low = captureOf([scored(0.25, 3, 0.25, 8)], [contribution(scored(1, 1, 1, 4))]);
    expect(low.summary).toMatchObject({
      efficiencyScore: 0,
      toolSuccessRate: 0,
      taskSuccessRate: 0,
    });
    const unrated = captureOf([scored(0.875, 5, 0.75, 8)], [contribution(file({}))]);
    expect(unrated.summary).toMatchObject({ toolSuccessRate: 0.75, taskSuccessRate: 0.75 });
    const uncounted = (score: number) =>
      file({
        efficiencyScore: score,
        efficiencyScoreComponents: {
          speed: score,
          correctness: score,
          autonomy: score,
          firstAttemptQuality: score,
        },
      });
    const old = captureOf([uncounted(0.625)], [contribution(uncounted(0.5))]);
    expect(old.summary.efficiencyScore).toBe(0.625);
    const tested = (runs: number, passes: number) =>
      file({ testRunCount: runs, testPassCount: passes, taskCount: 2, taskSuccessRate: 0.5 });
    const counted = captureOf([tested(10, 7)], [contribution(tested(4, 1))]);
    expect(counted.summary.taskSuccessRate).toBe(1);
    const third = captureOf([tested(10, 7)], [contribution(tested(3, 1))]);
    expect(third.summary.taskSuccessRate).toBe(0.857);
    const above = captureOf([tested(3, 2)], [contribution(tested(2, 0))]);
    expect(above.summary.taskSuccessRate).toBe(1);
    const none = captureOf([scored(0.5, 1, 0.5, 4)], [contribution(writer)]);
    expect(none.summary).toMatchObject({
      efficiencyScore: null,
      efficiencyScoreSampleCount: 0,
      efficiencyScoreComponents: null,
      toolSuccessRate: null,
      taskSuccessRate: null,
    });
  });

  it('takes a writer estimates out as exact cost from an index saved before the ledger', () => {
    const writer = richSummary(mulberry32(9), 'w', START + 1000);
    const total = (writer.estimatedCostUsd ?? 0) + 5;
    const legacy = file({
      estimatedCostUsd: total,
      costByDayUsd: { [DAY]: total },
      tokensInput: writer.tokensInput + 7,
    });
    const { summary } = captureOf([legacy], [contribution(writer)]);
    expect(summary).toMatchObject({
      estimatedCostUsd: 5,
      costByDayUsd: { [DAY]: 5 },
      tokensInput: 7,
    });
    expect(fold([contribution(writer), contribution(summary)]).estimatedCostUsd).toBe(total);
  });

  it('reads a split index file saved before the ledger against the kept ledger', () => {
    const next = mulberry32(13);
    const writer = contribution(richSummary(next, 'w', START + 1000));
    const older = contribution(richSummary(next, 'older', START + 2000));
    const index = fold([writer, older]);
    const preLedgerCopy = file({
      endTime: START + 9000,
      estimatedCostUsd: index.estimatedCostUsd,
      costByDayUsd: index.costByDayUsd,
      tokensInput: index.tokensInput,
    });
    const capture = captureOf([index, preLedgerCopy], [writer]);
    const loaded = fold([writer, capture]);
    expect(loaded.estimatedCostUsd).toBe(index.estimatedCostUsd);
    expect(loaded.costByDayUsd).toEqual(index.costByDayUsd);
    expect(loaded.tokensInput).toBe(index.tokensInput);
    expect(loaded.byteEstimates).toEqual(index.byteEstimates);
  });

  it('carries a retraction an older build saved as an all-zero ledger', () => {
    const writer = file({
      estimatedCostUsd: 5,
      byteEstimates: { ...NO_LEDGER, costUsd: 3 },
      exactTotals: { costUsd: 2, inputTokens: 0, outputTokens: 0, costByDayUsd: {} },
    });
    const replayed = file({
      estimatedCostUsd: 6,
      byteEstimates: NO_LEDGER,
      exactTotals: { costUsd: 6, inputTokens: 0, outputTokens: 0, costByDayUsd: {} },
    });
    const capture = captureOf([replayed], [contribution(writer)]);
    expect(capture.retracted).toBe(true);
    expect(fold([contribution(writer), capture]).estimatedCostUsd).toBe(6);
    const estimating = captureOf([writer], []);
    expect(estimating.retracted).toBe(false);
    for (const tokens of [{ inputTokens: 4 }, { outputTokens: 4 }]) {
      const unpriced = file({ byteEstimates: { ...NO_LEDGER, ...tokens } });
      expect(captureOf([unpriced], []).retracted).toBe(false);
    }
  });

  it('keeps an index without cost or day buckets without them', () => {
    const writer = richSummary(mulberry32(11), 'w', START + 1000);
    const { summary } = captureOf([file({ toolCallCount: 9 })], [contribution(writer)]);
    expect(summary.estimatedCostUsd).toBeNull();
    expect(summary.costByDayUsd).toBeUndefined();
    expect(summary.toolCallCount).toBe(9 - writer.toolCallCount);
  });

  it('drops an attribution split the writer cannot take out', () => {
    const bucket = (tokens: number, split: boolean) => ({
      costUsd: tokens,
      tokens,
      count: 1,
      durationMs: 1,
      ...(split
        ? {
            breakdown: {
              inputTokens: tokens,
              outputTokens: 0,
              cacheReadTokens: 0,
              cacheCreationTokens: 0,
            },
            breakdownUsd: { inputUsd: tokens, outputUsd: 0, cacheReadUsd: 0, cacheCreationUsd: 0 },
          }
        : {}),
    });
    const attributed = (b: ReturnType<typeof bucket>) =>
      file({
        attribution: { buckets: { tool: { Read: b } }, highContextCostUsd: 0, apiDurationMs: null },
      });
    const without = (y: ReturnType<typeof bucket>) =>
      captureOf([attributed(bucket(8, true))], [contribution(attributed(y))]).summary;
    const read = (s: FullSessionSummary) => s.attribution?.buckets.tool?.Read;
    expect(read(without(bucket(3, false)))).toEqual({
      ...bucket(5, false),
      count: 0,
      durationMs: 0,
    });
    const split = without(bucket(3, true));
    expect(read(split)).toEqual({ ...bucket(5, true), count: 0, durationMs: 0 });
    expect(split.attribution?.apiDurationMs).toBeNull();
    const { breakdown, breakdownUsd } = bucket(8, true);
    const free = read(without({ ...bucket(0, false), costUsd: 2 }));
    expect([free?.breakdown, free?.breakdownUsd]).toEqual([breakdown, undefined]);
    const unpriced = read(without({ ...bucket(3, false), costUsd: 0 }));
    expect([unpriced?.breakdown, unpriced?.breakdownUsd]).toEqual([undefined, breakdownUsd]);
  });

  it('carries a retraction from any file of a split index', () => {
    const part = (toolUseId: string, exactUsd: number, ledgerUsd: number) =>
      file({
        toolCallCount: 1,
        toolBreakdown: { Read: 1 },
        timeline: [{ toolUseId, toolName: 'Read', timestamp: START, durationMs: 1, success: true }],
        estimatedCostUsd: exactUsd + ledgerUsd,
        byteEstimates: { ...NO_LEDGER, costUsd: ledgerUsd },
        exactTotals: { costUsd: exactUsd, inputTokens: 0, outputTokens: 0, costByDayUsd: {} },
      });
    const [a, b] = [part('toolu_a', 6, 0), part('toolu_b', 2, 3)];
    expect(fold([{ summary: a, retracted: true }, contribution(b)]).estimatedCostUsd).toBe(8);
    for (const files of permutations([a, b])) {
      const capture = captureOf(files, []);
      expect(capture.retracted).toBe(true);
      expect(fold([capture]).estimatedCostUsd).toBe(8);
    }
  });

  it('counts the calls an older build timeline names beyond its merged counts', () => {
    const bash = (...ids: string[]) =>
      file({
        toolCallCount: 2,
        toolBreakdown: { Bash: 2 },
        bashCommandCount: 2,
        timeline: ids.map((toolUseId, i) => ({
          toolUseId,
          toolName: 'Bash',
          timestamp: START + i,
        })),
      });
    expect(captureOf([bash('w0', 'o0')], [contribution(bash('w0', 'w1'))]).summary).toMatchObject({
      toolCallCount: 1,
      toolBreakdown: { Bash: 1 },
      bashCommandCount: 1,
    });
  });

  it('takes out the calls a writer holds without a toolUseId', () => {
    const read = (t: number) => ({ toolName: 'Read', timestamp: t, durationMs: 1, success: true });
    const legacy = (timeline: Record<string, unknown>[]) =>
      file({ toolCallCount: timeline.length, toolBreakdown: { Read: timeline.length }, timeline });
    const writer = contribution(legacy([read(START + 1), read(START + 2)]));
    expect(captureOf([writer.summary], [writer]).summary).toMatchObject({
      toolCallCount: 0,
      timeline: [],
    });
    const recorded = { ...read(START + 1), toolUseId: 'toolu_1' };
    const index = legacy([recorded, read(START + 2), read(START + 3)]);
    expect(captureOf([index], [writer]).summary).toMatchObject({
      toolCallCount: 1,
      timeline: [read(START + 3)],
    });
  });
});
