/**
 * Quality Proxy Tracking — since there's no ground-truth "was this good code"
 * signal, this infers quality from cheap proxy signals observable from tool
 * calls alone: clean diff applications, test pass/fail, backtracking (re-
 * reading a file whose edit just failed or broke a test), and self-correction
 * (re-editing the same file shortly after a test failure).
 *
 * Signals are bucketed by turn range so `degradationDetected` can flag a
 * session whose quality ratio drops significantly from its early buckets to
 * its late ones — a proxy for "this session went off the rails partway
 * through," without needing to understand the actual code changes.
 */

import type { MetricAggregator } from '../core/index.js';
import type { ToolCallRecord } from '../storage/types.js';

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

export type QualitySignal =
  | 'diff_applied_clean'
  | 'diff_failed'
  | 'test_pass'
  | 'test_fail'
  | 'backtrack'
  | 'self_correction';

export interface QualityEvent {
  readonly signal: QualitySignal;
  readonly turnNumber: number;
  readonly timestamp: number;
  readonly toolName: string;
}

export interface TurnQualityBucket {
  readonly turnRange: string;
  readonly totalSignals: number;
  readonly positiveSignals: number;
  readonly negativeSignals: number;
  readonly qualityRatio: number | null;
}

export interface QualityProxyMetrics {
  readonly totalSignals: number;
  readonly diffApplyRate: number | null;
  readonly testPassRate: number | null;
  readonly backtrackCount: number;
  readonly selfCorrectionCount: number;
  readonly qualityByTurnBucket: readonly TurnQualityBucket[];
  readonly degradationDetected: boolean;
  readonly events: readonly QualityEvent[];
}

export interface QualityProxyOptions {
  readonly bucketSize?: number;
  readonly maxEvents?: number;
  readonly degradationThreshold?: number;
}

export interface QualityProxyRawCounts {
  readonly totalSignals: number;
  readonly diffApplyCleanCount: number;
  readonly diffFailCount: number;
  readonly testPassCount: number;
  readonly testFailCount: number;
  readonly backtrackCount: number;
  readonly selfCorrectionCount: number;
}

export const ZERO_QUALITY_PROXY_COUNTS: QualityProxyRawCounts = {
  totalSignals: 0,
  diffApplyCleanCount: 0,
  diffFailCount: 0,
  testPassCount: 0,
  testFailCount: 0,
  backtrackCount: 0,
  selfCorrectionCount: 0,
};

export function subtractQualityProxyRawCounts(
  total: QualityProxyRawCounts,
  part: QualityProxyRawCounts,
): QualityProxyRawCounts {
  const less = (key: keyof QualityProxyRawCounts) => Math.max(0, total[key] - part[key]);
  return {
    totalSignals: less('totalSignals'),
    diffApplyCleanCount: less('diffApplyCleanCount'),
    diffFailCount: less('diffFailCount'),
    testPassCount: less('testPassCount'),
    testFailCount: less('testFailCount'),
    backtrackCount: less('backtrackCount'),
    selfCorrectionCount: less('selfCorrectionCount'),
  };
}

export interface QualityProxyRates {
  readonly totalSignals: number;
  readonly diffApplyRate: number | null;
  readonly testPassRate: number | null;
  readonly backtrackCount: number;
  readonly selfCorrectionCount: number;
}

// Sums raw counts across multiple sources (e.g. this process's own live
// counts plus every other today session's persisted snapshot, or a single
// persisted session's own snapshot), then derives diffApplyRate/testPassRate
// exactly once from the summed totals — never by averaging each source's own
// rate, which would misweight sources with different signal volumes. Pure
// and stateless, not a QualityProxyTracker instance method: unlike
// ModelUsageTracker.combineBreakdowns, one of this function's two real call
// sites (a persisted session's own detail view) has no live tracker involved
// at all — it just re-derives that one session's own rates from its stored
// counts.
export function combineQualityProxyRawCounts(
  countsList: ReadonlyArray<QualityProxyRawCounts>,
): QualityProxyRates {
  let diffApplied = 0;
  let diffFailed = 0;
  let testPass = 0;
  let testFail = 0;
  let backtrackCount = 0;
  let selfCorrectionCount = 0;
  let totalSignals = 0;

  for (const counts of countsList) {
    diffApplied += counts.diffApplyCleanCount;
    diffFailed += counts.diffFailCount;
    testPass += counts.testPassCount;
    testFail += counts.testFailCount;
    backtrackCount += counts.backtrackCount;
    selfCorrectionCount += counts.selfCorrectionCount;
    totalSignals += counts.totalSignals;
  }

  const totalDiffs = diffApplied + diffFailed;
  const totalTests = testPass + testFail;

  return {
    totalSignals,
    diffApplyRate: totalDiffs > 0 ? Math.round((diffApplied / totalDiffs) * 1000) / 1000 : null,
    testPassRate: totalTests > 0 ? Math.round((testPass / totalTests) * 1000) / 1000 : null,
    backtrackCount,
    selfCorrectionCount,
  };
}

// ---------------------------------------------------------------------------
// Defaults
// ---------------------------------------------------------------------------

const DEFAULT_BUCKET_SIZE = 10;
const DEFAULT_MAX_EVENTS = 500;
// A 30-point drop in quality ratio between the early and late thirds of a
// session is treated as a meaningful regression, not noise — smaller swings
// are common turn-to-turn and would make this trigger too often to be useful.
const DEFAULT_DEGRADATION_THRESHOLD = 0.3;

/** What a call's quality signals depend on, kept so an amend can re-derive them. */
interface QualityCall {
  readonly id: string;
  readonly toolName: string;
  readonly filePath: string | undefined;
  readonly success: boolean;
  readonly isTestCommand: boolean;
  readonly recordedAt: number;
}

// ---------------------------------------------------------------------------
// QualityProxyTracker
// ---------------------------------------------------------------------------

export class QualityProxyTracker {
  private readonly bucketSize: number;
  private readonly maxEvents: number;
  private readonly degradationThreshold: number;

  private turnCounter = 0;
  private readonly events: QualityEvent[] = [];
  /** The last `maxEvents` calls, the newest at turn `turnCounter`. */
  private readonly calls: QualityCall[] = [];
  private lastEditFile: string | null = null;
  private lastEditTurn = 0;
  private lastEditSuccess = false;

  // Additive seed from a previous process's last checkpoint for this same
  // session — see seedFromPersisted()'s doc comment for why. Kept separate
  // from `events` rather than pushed in as synthetic entries: `events` feeds
  // computeTurnBuckets()/detectDegradation(), which need real turn numbers a
  // persisted aggregate count can't provide (see FullSessionSummary.qualityProxy's
  // doc comment for the same caveat). Only the aggregate counts/rates below
  // are recoverable this way.
  private seededCounts: QualityProxyRawCounts = { ...ZERO_QUALITY_PROXY_COUNTS };

  constructor(options?: QualityProxyOptions) {
    this.bucketSize = options?.bucketSize ?? DEFAULT_BUCKET_SIZE;
    this.maxEvents = options?.maxEvents ?? DEFAULT_MAX_EVENTS;
    this.degradationThreshold = options?.degradationThreshold ?? DEFAULT_DEGRADATION_THRESHOLD;
  }

  recordToolCall(record: ToolCallRecord): void {
    this.turnCounter++;
    const call: QualityCall = {
      id: record.id,
      toolName: record.toolName,
      filePath: record.filePath as string | undefined,
      success: record.success ?? false,
      isTestCommand: record.isTestCommand === true,
      recordedAt: Date.now(),
    };
    this.calls.push(call);
    if (this.calls.length > this.maxEvents) this.calls.shift();
    this.signal(call, this.turnCounter);
  }

  /**
   * Takes a later outcome for a kept call and re-derives the signals from its
   * turn on, since a changed edit or test outcome also decides whether the
   * calls after it count as a backtrack or a self-correction. A call it does
   * not keep changes nothing, and a repeat re-derives the same signals.
   */
  amendToolCall(amend: ToolCallRecord): void {
    const index = this.calls.findIndex((call) => call.id === amend.id);
    const previous = this.calls[index];
    if (!previous) return;
    this.calls[index] = { ...previous, success: amend.success ?? false };

    const firstTurn = this.turnCounter - this.calls.length + 1;
    const turn = firstTurn + index;
    const kept = this.events.filter((e) => e.turnNumber < turn);
    this.events.splice(0, this.events.length, ...kept);
    // Signals look back at most 3 turns, so the edit state before `turn` comes
    // from those turns alone.
    this.lastEditFile = null;
    this.lastEditTurn = 0;
    this.lastEditSuccess = false;
    for (let i = Math.max(0, index - 3); i < index; i++)
      this.trackEdit(this.calls[i]!, firstTurn + i);
    for (let i = index; i < this.calls.length; i++) this.signal(this.calls[i]!, firstTurn + i);
  }

  private signal(record: QualityCall, turn: number): void {
    const at = record.recordedAt;
    // Detect self-correction BEFORE updating lastEditFile/lastEditTurn
    if ((record.toolName === 'Edit' || record.toolName === 'Write') && this.lastEditFile !== null) {
      const filePath = record.filePath;
      if (filePath === this.lastEditFile && turn - this.lastEditTurn <= 3) {
        const recentFailure = this.events.some(
          (e) =>
            e.signal === 'test_fail' && e.turnNumber > this.lastEditTurn && e.turnNumber < turn,
        );
        if (recentFailure) {
          this.addEvent('self_correction', turn, record.toolName, at);
        }
      }
    }

    // Detect backtrack: Read of a recently-edited file only when the edit failed
    // or a test failure prompted the re-read. A normal post-edit verification read
    // (edit succeeded, no test failure) is not a backtrack.
    if (record.toolName === 'Read' && this.lastEditFile !== null) {
      const filePath = record.filePath;
      if (filePath === this.lastEditFile && turn - this.lastEditTurn <= 2) {
        const recentTestFail = this.events.some(
          (e) =>
            e.signal === 'test_fail' && e.turnNumber > this.lastEditTurn && e.turnNumber < turn,
        );
        if (!this.lastEditSuccess || recentTestFail) {
          this.addEvent('backtrack', turn, record.toolName, at);
        }
      }
    }

    if (record.toolName === 'Edit' || record.toolName === 'Write') {
      if (record.success) {
        this.addEvent('diff_applied_clean', turn, record.toolName, at);
      } else {
        this.addEvent('diff_failed', turn, record.toolName, at);
      }
      this.trackEdit(record, turn);
    }

    if (record.toolName === 'Bash') {
      if (record.isTestCommand) {
        if (record.success) {
          this.addEvent('test_pass', turn, record.toolName, at);
        } else {
          this.addEvent('test_fail', turn, record.toolName, at);
        }
      }
    }
  }

  /**
   * Seeds cumulative raw signal counts from a previous process's last
   * checkpoint for this same session — mirrors
   * `ModelUsageTracker.seedFromPersisted()`, which has the identical
   * in-memory-only, resets-on-restart problem: a process restart mid-session
   * (sleep, closing a terminal, `claude --resume`, a crash) otherwise
   * silently discards every diff/test/backtrack/self-correction signal a
   * now-dead prior process already observed.
   *
   * Adds to current counts rather than overwriting, so callers must invoke
   * this at most once per (re)adopted session id, with totals this tracker
   * has not already counted — see `rehydrateTrackersIfResumed` in `index.ts`.
   */
  seedFromPersisted(counts: QualityProxyRawCounts): void {
    if (counts.totalSignals === 0) return;
    this.seededCounts = {
      totalSignals: this.seededCounts.totalSignals + counts.totalSignals,
      diffApplyCleanCount: this.seededCounts.diffApplyCleanCount + counts.diffApplyCleanCount,
      diffFailCount: this.seededCounts.diffFailCount + counts.diffFailCount,
      testPassCount: this.seededCounts.testPassCount + counts.testPassCount,
      testFailCount: this.seededCounts.testFailCount + counts.testFailCount,
      backtrackCount: this.seededCounts.backtrackCount + counts.backtrackCount,
      selfCorrectionCount: this.seededCounts.selfCorrectionCount + counts.selfCorrectionCount,
    };
  }

  // Raw per-session counts only — no derived rates. This is the shape
  // persisted onto FullSessionSummary.qualityProxy (session-store.ts) so a
  // session file never stores a stale derived rate; rates are always
  // recomputed at read time via getMetrics()/combineQualityProxyRawCounts().
  getRawCounts(): QualityProxyRawCounts {
    const own = this.getOwnRawCounts();
    const seeded = this.seededCounts;
    return {
      totalSignals: own.totalSignals + seeded.totalSignals,
      diffApplyCleanCount: own.diffApplyCleanCount + seeded.diffApplyCleanCount,
      diffFailCount: own.diffFailCount + seeded.diffFailCount,
      testPassCount: own.testPassCount + seeded.testPassCount,
      testFailCount: own.testFailCount + seeded.testFailCount,
      backtrackCount: own.backtrackCount + seeded.backtrackCount,
      selfCorrectionCount: own.selfCorrectionCount + seeded.selfCorrectionCount,
    };
  }

  /** `getRawCounts()` without any seed. */
  getOwnRawCounts(): QualityProxyRawCounts {
    return {
      totalSignals: this.events.length,
      diffApplyCleanCount: this.countBySignal('diff_applied_clean'),
      diffFailCount: this.countBySignal('diff_failed'),
      testPassCount: this.countBySignal('test_pass'),
      testFailCount: this.countBySignal('test_fail'),
      backtrackCount: this.countBySignal('backtrack'),
      selfCorrectionCount: this.countBySignal('self_correction'),
    };
  }

  getMetrics(): QualityProxyMetrics {
    const counts = this.getRawCounts();
    const totalDiffs = counts.diffApplyCleanCount + counts.diffFailCount;
    const totalTests = counts.testPassCount + counts.testFailCount;

    const buckets = this.computeTurnBuckets();
    const degradationDetected = this.detectDegradation(buckets);

    return {
      totalSignals: counts.totalSignals,
      diffApplyRate:
        totalDiffs > 0 ? Math.round((counts.diffApplyCleanCount / totalDiffs) * 1000) / 1000 : null,
      testPassRate:
        totalTests > 0 ? Math.round((counts.testPassCount / totalTests) * 1000) / 1000 : null,
      backtrackCount: counts.backtrackCount,
      selfCorrectionCount: counts.selfCorrectionCount,
      qualityByTurnBucket: buckets,
      degradationDetected,
      events: this.events,
    };
  }

  emitMetrics(aggregator: MetricAggregator): void {
    const metrics = this.getMetrics();
    if (metrics.diffApplyRate !== null) {
      aggregator.record('ai.quality.diff_apply_rate', metrics.diffApplyRate);
    }
    if (metrics.testPassRate !== null) {
      aggregator.record('ai.quality.test_pass_rate', metrics.testPassRate);
    }
    aggregator.record('ai.quality.backtrack_count', metrics.backtrackCount);
    aggregator.record('ai.quality.self_correction_count', metrics.selfCorrectionCount);
    if (metrics.degradationDetected) {
      aggregator.record('ai.quality.degradation_detected', 1);
    }
  }

  reset(_sessionId: string): void {
    this.turnCounter = 0;
    this.events.length = 0;
    this.calls.length = 0;
    this.lastEditFile = null;
    this.lastEditTurn = 0;
    this.lastEditSuccess = false;
    this.seededCounts = { ...ZERO_QUALITY_PROXY_COUNTS };
  }

  private trackEdit(call: QualityCall, turn: number): void {
    if (call.toolName !== 'Edit' && call.toolName !== 'Write') return;
    this.lastEditFile = call.filePath ?? null;
    this.lastEditTurn = turn;
    this.lastEditSuccess = call.success;
  }

  private addEvent(
    signal: QualitySignal,
    turnNumber: number,
    toolName: string,
    timestamp: number,
  ): void {
    this.events.push({ signal, turnNumber, timestamp, toolName });
    if (this.events.length > this.maxEvents) {
      this.events.shift();
    }
  }

  private countBySignal(signal: QualitySignal): number {
    return this.events.filter((e) => e.signal === signal).length;
  }

  private computeTurnBuckets(): TurnQualityBucket[] {
    if (this.events.length === 0) return [];

    const maxTurn = this.events.reduce((m, e) => Math.max(m, e.turnNumber), 0);
    const buckets: TurnQualityBucket[] = [];

    for (let start = 1; start <= maxTurn; start += this.bucketSize) {
      const end = start + this.bucketSize - 1;
      const inBucket = this.events.filter((e) => e.turnNumber >= start && e.turnNumber <= end);

      const positive = inBucket.filter(
        (e) => e.signal === 'diff_applied_clean' || e.signal === 'test_pass',
      ).length;
      const negative = inBucket.filter(
        (e) => e.signal === 'diff_failed' || e.signal === 'test_fail' || e.signal === 'backtrack',
      ).length;
      const total = positive + negative;

      buckets.push({
        turnRange: `${start}-${end}`,
        totalSignals: inBucket.length,
        positiveSignals: positive,
        negativeSignals: negative,
        qualityRatio: total > 0 ? Math.round((positive / total) * 1000) / 1000 : null,
      });
    }

    return buckets;
  }

  private detectDegradation(buckets: readonly TurnQualityBucket[]): boolean {
    if (buckets.length < 3) return false;

    // Compare first third vs last third of buckets
    const third = Math.floor(buckets.length / 3);
    const earlyBuckets = buckets.slice(0, third);
    const lateBuckets = buckets.slice(-third);

    const earlyRatio = this.averageQualityRatio(earlyBuckets);
    const lateRatio = this.averageQualityRatio(lateBuckets);

    if (earlyRatio === null || lateRatio === null) return false;

    const drop = earlyRatio - lateRatio;
    return drop >= this.degradationThreshold;
  }

  private averageQualityRatio(buckets: readonly TurnQualityBucket[]): number | null {
    const ratios = buckets.map((b) => b.qualityRatio).filter((r): r is number => r !== null);
    if (ratios.length === 0) return null;
    return ratios.reduce((a, b) => a + b, 0) / ratios.length;
  }
}
