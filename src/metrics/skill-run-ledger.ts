import type { SkillStamp, ToolCallRecord } from '../storage/types.js';
import { AntiPatternDetector } from './anti-patterns.js';
import type { SkillIdentity } from './skill-identity.js';
import type { SkillRunOpenContext } from './skill-activation-tracker.js';
import {
  inferSkillRunOutcome,
  withReportedOutcome,
  type ReportedSkillOutcome,
  type SkillRunOutcome,
} from './skill-run-outcome.js';
import type { ClosedTurn } from './turn-cost-attributor.js';

/** One skill run, closed, with the totals of the work done inside it. */
export interface ClosedSkillRun {
  readonly stamp: SkillStamp;
  readonly sessionId: string | null;
  /** The subagent that opened the run. Absent when the main agent did. */
  readonly agentId?: string;
  readonly platform?: string;
  /** Hash, origin and owner of the skill file as it was when the run opened. Absent when none was found. */
  readonly identity?: SkillIdentity;
  readonly startedAt: number;
  readonly endedAt: number;
  readonly toolCallCount: number;
  /** The calls in `toolCallCount` whose turn got a token report. */
  readonly pricedCallCount: number;
  /** The calls in `toolCallCount` that failed. */
  readonly errorCount: number;
  /** Retry or thrash alerts raised by a call in the run. */
  readonly retryAlertCount: number;
  /** Anti-patterns found in the run's own calls, up to `MAX_ANTI_PATTERN_CALLS` of them. */
  readonly antiPatternCount: number;
  readonly costUsd: number;
  readonly inputTokens: number;
  readonly outputTokens: number;
  readonly cacheReadTokens: number;
  readonly cacheCreationTokens: number;
}

/**
 * A run whose outcome is not known yet, with its totals so far; `endedAt` is
 * its latest activity. `stopped`: its agent finished its turn or the run
 * closed, so only the outcome is still to come.
 */
export type PendingSkillRun = Omit<ClosedSkillRun, 'antiPatternCount'> & {
  readonly stopped: boolean;
};

type Totals = {
  -readonly [
    K in
      | 'endedAt'
      | 'toolCallCount'
      | 'pricedCallCount'
      | 'errorCount'
      | 'retryAlertCount'
      | 'costUsd'
      | 'inputTokens'
      | 'outputTokens'
      | 'cacheReadTokens'
      | 'cacheCreationTokens'
  ]: ClosedSkillRun[K];
};

interface Run {
  readonly base: Omit<ClosedSkillRun, keyof Totals | 'platform' | 'antiPatternCount'>;
  readonly totals: Totals;
  /** The opener's platform, else its first priced turn's, as on its `AiTurnCost` rows. */
  platform: string | undefined;
  /** The run's first calls, kept for the anti-pattern count taken when the run is handed over. */
  readonly calls: ToolCallRecord[];
  closedAt: number | null;
  /** The skill the same agent opened next in this session, once it has. */
  nextSkill?: string;
  /** Stamped calls still waiting in a turn for their token report. */
  unpriced: number;
}

// Same window TurnCostAttributor waits before it evicts a burst whose token
// report never came, after which these calls can no longer be priced.
const STALE_UNPRICED_MS = 10 * 60 * 1000;
const MAX_RUNS = 256;
const MAX_ANTI_PATTERN_CALLS = 500;
const MAX_SENT_RUN_IDS = 1024;

/**
 * `recorded`: the run's summary has not gone out, so it will carry the report.
 * `already-sent`: the summary went out without it, and nothing was recorded.
 * `unknown-run`: this ledger has no such run.
 */
export type ReportedOutcomeResult = 'recorded' | 'already-sent' | 'unknown-run';

/** A run that is closed and sent as `AiWorkUnit`, still waiting to learn whether its skill ran again. */
interface HeldRun {
  readonly run: ClosedSkillRun;
  readonly closedAt: number;
}

function agentKey(sessionId: string | null, agentId: string | undefined): string {
  return `${sessionId ?? ''}\u0000${agentId ?? ''}`;
}

/**
 * Totals each skill run and hands it to `onClosed` once. A run closes at the
 * next prompt in its session, when the agent that opened it opens another
 * skill, or when the tracker closes it on an idle gap. It is handed over when
 * every call it made has been priced, or after `STALE_UNPRICED_MS`, or on
 * `flush()`. Cost and tokens are the run's even shares of each turn, the same
 * values its `AiTurnCost` tool rows carry, for the calls recorded before it was
 * handed over. `onClosed` gets it then. `onSummary` gets it with its inferred
 * outcome once the same agent's next skill is known: when that agent opens a
 * skill, makes a call outside one, the session stops, or the run has waited
 * `STALE_UNPRICED_MS`, so that running the skill again is read as a sign the
 * first run fell short. A call stamped with the run after that, such as one that started
 * in it and ended after the next prompt, is on `AiTurnCost` only.
 */
export class SkillRunLedger {
  private readonly runs = new Map<string, Run>();
  /** Its own instance, since `analyze` caches its result for the detector's other readers. */
  private readonly antiPatterns = new AntiPatternDetector();

  /** Closed runs whose outcome waits on what their agent does next, by session and agent. */
  private readonly held = new Map<string, HeldRun>();

  /** Outcomes the runs' models reported, by run id, until each run's summary is sent. */
  private readonly reported = new Map<string, ReportedSkillOutcome>();
  /** The most recent runs whose summary has gone out, to tell a late report from a made-up id. */
  private readonly sent = new Set<string>();

  constructor(
    private readonly onClosed: (run: ClosedSkillRun) => void,
    private readonly onSummary: (run: ClosedSkillRun, outcome: SkillRunOutcome) => void = () => {},
  ) {}

  recordRunOpened(stamp: SkillStamp, ctx: SkillRunOpenContext, identity?: SkillIdentity): void {
    const at = ctx.timestamp ?? Date.now();
    for (const run of this.openRuns(ctx.sessionId)) {
      if (run.base.agentId !== ctx.agentId) continue;
      run.totals.endedAt = Math.max(run.totals.endedAt, at);
      this.close(run, at);
    }
    this.noteNextSkill(ctx.sessionId, ctx.agentId, stamp.name);
    this.runs.set(stamp.runId, {
      base: {
        stamp,
        sessionId: ctx.sessionId,
        ...(ctx.agentId !== undefined && { agentId: ctx.agentId }),
        ...(identity !== undefined && { identity }),
        startedAt: at,
      },
      totals: {
        endedAt: at,
        toolCallCount: 0,
        pricedCallCount: 0,
        errorCount: 0,
        retryAlertCount: 0,
        costUsd: 0,
        inputTokens: 0,
        outputTokens: 0,
        cacheReadTokens: 0,
        cacheCreationTokens: 0,
      },
      platform: ctx.platform,
      calls: [],
      closedAt: null,
      unpriced: 0,
    });
    if (this.runs.size > MAX_RUNS) {
      const runs = [...this.runs.values()];
      this.emit(runs.find((run) => run.closedAt !== null) ?? runs[0]!);
    }
  }

  /** Call before the prompt can open a slash run, so it closes only the runs before it. */
  recordPrompt(sessionId: string | null | undefined, timestamp: number): void {
    for (const run of this.openRuns(sessionId ?? null)) this.close(run, timestamp);
  }

  /** Records what the agent did after its closed runs that have no successor yet; `''` means something other than a skill. */
  private markNext(sessionId: string | null, agentId: string | undefined, name: string): void {
    for (const run of this.runs.values()) {
      if (run.closedAt === null || run.nextSkill !== undefined) continue;
      if (run.base.sessionId === sessionId && run.base.agentId === agentId) run.nextSkill = name;
    }
  }

  private noteNextSkill(sessionId: string | null, agentId: string | undefined, name: string): void {
    this.markNext(sessionId, agentId, name);
    const key = agentKey(sessionId, agentId);
    const held = this.held.get(key);
    if (held) this.release(key, held, name);
  }

  recordRunClosed(runId: string, timestamp: number): void {
    const run = this.runs.get(runId);
    if (run) this.close(run, timestamp);
  }

  /** The main agent finished its turn, so its open run was busy until now. */
  recordStop(sessionId: string | null | undefined, timestamp: number): void {
    for (const run of this.openRuns(sessionId ?? null)) {
      if (run.base.agentId === undefined) {
        run.totals.endedAt = Math.max(run.totals.endedAt, timestamp);
        // The turn is over, so the same skill in a later prompt is new work, not a rerun.
        run.nextSkill ??= '';
      }
    }
    for (const run of this.runs.values()) {
      if (run.closedAt === null || run.nextSkill !== undefined) continue;
      if (run.base.sessionId === (sessionId ?? null)) run.nextSkill = '';
    }
    for (const [key, held] of [...this.held]) {
      if (held.run.sessionId === (sessionId ?? null)) this.release(key, held);
    }
  }

  /** `raisedRetryAlert`: this call completed a retry or thrash pattern, which counts against its run. */
  recordToolCall(record: ToolCallRecord, raisedRetryAlert = false): void {
    if (!record.activeSkill) {
      this.markNext(record.sessionId, record.agentId, '');
      const key = agentKey(record.sessionId, record.agentId);
      const held = this.held.get(key);
      if (held) this.release(key, held);
    }
    const run = record.activeSkill && this.runs.get(record.activeSkill.runId);
    if (!run) return;
    run.totals.toolCallCount++;
    if (!record.success) run.totals.errorCount++;
    if (raisedRetryAlert) run.totals.retryAlertCount++;
    if (run.calls.length < MAX_ANTI_PATTERN_CALLS) run.calls.push(record);
    run.unpriced++;
    run.totals.endedAt = Math.max(run.totals.endedAt, record.timestamp + (record.durationMs ?? 0));
  }

  /** A call's outcome changed after it was recorded, as a late result for an orphan or a later failure event does. */
  recordAmend(previous: ToolCallRecord, amended: ToolCallRecord): void {
    const run = previous.activeSkill && this.runs.get(previous.activeSkill.runId);
    if (!run) return;
    run.totals.errorCount += Number(!amended.success) - Number(!previous.success);
    const index = run.calls.findIndex((call) => call.id === previous.id);
    if (index >= 0) run.calls[index] = amended;
  }

  recordClosedTurn(turn: ClosedTurn): void {
    const { attribution, calls } = turn;
    for (const call of calls) {
      const run = call.skill && this.runs.get(call.skill.runId);
      if (!run) continue;
      run.unpriced--;
      run.platform ??= turn.platform;
      run.totals.pricedCallCount++;
      run.totals.costUsd += attribution.costPerToolCall;
      run.totals.inputTokens += attribution.inputTokens / calls.length;
      run.totals.outputTokens += attribution.outputTokens / calls.length;
      run.totals.cacheReadTokens += attribution.cacheReadTokens / calls.length;
      run.totals.cacheCreationTokens += attribution.cacheCreationTokens / calls.length;
      this.settle(run);
    }
    for (const [key, held] of [...this.held]) {
      if (attribution.endTime - held.closedAt > STALE_UNPRICED_MS) this.release(key, held);
    }
    for (const run of [...this.runs.values()]) {
      if (run.closedAt !== null && attribution.endTime - run.closedAt > STALE_UNPRICED_MS) {
        this.emit(run);
      }
    }
  }

  /**
   * Takes the outcome a run's model reported. It reaches the run's summary
   * whether the run is open, closed and waiting on pricing, or held for its
   * successor; a later report for the same run replaces the earlier one.
   * With `sessionId`, a run of another session counts as unknown.
   */
  recordReportedOutcome(
    runId: string,
    reported: ReportedSkillOutcome,
    sessionId?: string | null,
  ): ReportedOutcomeResult {
    const inScope = (run: { sessionId: string | null }): boolean =>
      sessionId === undefined || run.sessionId === null || run.sessionId === sessionId;
    const open = this.runs.get(runId);
    const held = [...this.held.values()].find((h) => h.run.stamp.runId === runId);
    const known = open ? inScope(open.base) : held ? inScope(held.run) : false;
    if (!known) return this.sent.has(runId) ? 'already-sent' : 'unknown-run';
    this.reported.set(runId, reported);
    return 'recorded';
  }

  /**
   * The session's runs whose summary has not gone out: open, closed and
   * waiting on pricing, or held for what their agent does next. Each run is
   * here or has gone to `onSummary`, never both.
   */
  pendingRunsOf(sessionId: string): PendingSkillRun[] {
    const pending: PendingSkillRun[] = [];
    for (const run of this.runs.values()) {
      if (run.base.sessionId === sessionId) {
        const stopped = run.closedAt !== null || run.nextSkill !== undefined;
        pending.push({ ...run.base, platform: run.platform, ...run.totals, stopped });
      }
    }
    for (const { run } of this.held.values()) {
      if (run.sessionId === sessionId) pending.push({ ...run, stopped: true });
    }
    return pending;
  }

  /** Hands over every run, open or not, with what it has so far. */
  flush(): void {
    for (const run of [...this.runs.values()]) this.emit(run);
    for (const [key, held] of [...this.held]) this.release(key, held);
  }

  private openRuns(sessionId: string | null): Run[] {
    return [...this.runs.values()].filter(
      (run) => run.closedAt === null && run.base.sessionId === sessionId,
    );
  }

  private close(run: Run, at: number): void {
    run.closedAt = at;
    this.settle(run);
  }

  private settle(run: Run): void {
    if (run.closedAt !== null && run.unpriced <= 0) this.emit(run);
  }

  private emit(run: Run): void {
    this.runs.delete(run.base.stamp.runId);
    const closed: ClosedSkillRun = {
      ...run.base,
      platform: run.platform,
      ...run.totals,
      antiPatternCount: this.antiPatterns.analyze(run.calls).patterns.length,
    };
    this.onClosed(closed);
    if (run.closedAt === null || run.nextSkill !== undefined) {
      this.sendSummary(closed, run.nextSkill);
      return;
    }
    const key = agentKey(closed.sessionId, closed.agentId);
    const earlier = this.held.get(key);
    if (earlier) this.release(key, earlier);
    this.held.set(key, { run: closed, closedAt: run.closedAt });
    if (this.held.size > MAX_RUNS) {
      const [oldestKey, oldest] = this.held.entries().next().value!;
      this.release(oldestKey, oldest);
    }
  }

  private release(key: string, held: HeldRun, nextSkill?: string): void {
    this.held.delete(key);
    this.sendSummary(held.run, nextSkill);
  }

  private sendSummary(run: ClosedSkillRun, nextSkill: string | undefined): void {
    const runId = run.stamp.runId;
    const reported = this.reported.get(runId);
    this.reported.delete(runId);
    this.sent.add(runId);
    if (this.sent.size > MAX_SENT_RUN_IDS) this.sent.delete(this.sent.values().next().value!);
    this.onSummary(
      run,
      withReportedOutcome(inferSkillRunOutcome(run, nextSkill === run.stamp.name), reported),
    );
  }
}
