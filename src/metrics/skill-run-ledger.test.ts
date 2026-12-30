import { afterEach, beforeEach, describe, expect, it, jest } from '@jest/globals';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { HookEventProcessor } from '../hooks/event-processor.js';
import { appendToHookBuffer } from '../storage/hook-buffer.js';
import { LocalStore } from '../storage/local-store.js';
import type { SkillStamp, ToolCallRecord, TokenEvent } from '../storage/types.js';
import { NrIngestManager } from '../transport/nr-ingest.js';
import { SessionTracker } from './session-tracker.js';
import { SkillActivationTracker } from './skill-activation-tracker.js';
import { createSkillRunSummaryEmitter, createWorkUnitEmitter } from './skill-run-emitter.js';
import { type ClosedSkillRun, SkillRunLedger } from './skill-run-ledger.js';
import type { SkillRunOutcome } from './skill-run-outcome.js';
import { type ClosedTurn, TurnCostAttributor } from './turn-cost-attributor.js';

const SESSION = 'sess-unit';
const MODEL = 'claude-sonnet-4-5-20250929';

function makeStamp(runId: string, name = 'review'): SkillStamp {
  return { name, source: 'tool', runId };
}

function makeCall(overrides: Partial<ToolCallRecord> = {}): ToolCallRecord {
  return {
    id: overrides.toolUseId ?? 'r',
    sessionId: SESSION,
    toolName: 'Read',
    toolUseId: 'tu',
    timestamp: 1_000,
    durationMs: 100,
    success: true,
    ...overrides,
  };
}

function makeTokens(timestamp: number): TokenEvent {
  return {
    mode: 'token',
    sessionId: SESSION,
    timestamp,
    inputTokens: 1_000,
    outputTokens: 200,
    cacheReadTokens: 300,
    cacheCreationTokens: 40,
    model: MODEL,
  } as TokenEvent;
}

function makeLedger() {
  const closed: ClosedSkillRun[] = [];
  const attributor = new TurnCostAttributor();
  const ledger = new SkillRunLedger((run) => closed.push(run));
  const call = (record: ToolCallRecord) => {
    attributor.recordToolCall(record);
    ledger.recordToolCall(record);
  };
  const tokens = (timestamp: number) =>
    ledger.recordClosedTurn(attributor.recordTokenEvent(makeTokens(timestamp)));
  return { closed, ledger, call, tokens, attributor };
}

describe('SkillRunLedger', () => {
  it('marks an open run stopped once its agent stops, before the next prompt closes it', () => {
    const ledger = new SkillRunLedger(() => {});
    const stamp = makeStamp('run-1');
    ledger.recordRunOpened(stamp, { sessionId: SESSION, timestamp: 500 });
    expect(ledger.pendingRunsOf(SESSION)).toMatchObject([{ stopped: false }]);
    ledger.recordStop(SESSION, 3_000);
    expect(ledger.pendingRunsOf(SESSION)).toMatchObject([{ stamp, endedAt: 3_000, stopped: true }]);
  });

  it('lists a run with its totals so far until its summary goes out', () => {
    const summaries: string[] = [];
    const attributor = new TurnCostAttributor();
    const ledger = new SkillRunLedger(
      () => {},
      (run) => summaries.push(run.stamp.runId),
    );
    const stamp = makeStamp('run-1');
    ledger.recordRunOpened(stamp, { sessionId: SESSION, timestamp: 500 });
    const record = makeCall({ activeSkill: stamp, timestamp: 1_000, durationMs: 200 });
    attributor.recordToolCall(record);
    ledger.recordToolCall(record);
    ledger.recordClosedTurn(attributor.recordTokenEvent(makeTokens(2_000)));

    const [open] = ledger.pendingRunsOf(SESSION);
    expect(open).toMatchObject({ stamp, startedAt: 500, endedAt: 1_200, stopped: false });
    expect(open!.costUsd).toBeGreaterThan(0);
    expect(ledger.pendingRunsOf('other-session')).toEqual([]);

    // Closed and priced, it waits on what the agent does next, and is still pending.
    ledger.recordPrompt(SESSION, 5_000);
    expect(ledger.pendingRunsOf(SESSION)).toMatchObject([{ stamp, stopped: true }]);
    expect(summaries).toEqual([]);

    ledger.recordStop(SESSION, 6_000);
    expect(summaries).toEqual(['run-1']);
    expect(ledger.pendingRunsOf(SESSION)).toEqual([]);
  });

  it('holds a closed run until its last call is priced', () => {
    const { closed, ledger, call, tokens } = makeLedger();
    const stamp = makeStamp('run-1');
    ledger.recordRunOpened(stamp, { sessionId: SESSION, timestamp: 500 });
    call(makeCall({ activeSkill: stamp, timestamp: 1_000, durationMs: 200 }));
    ledger.recordPrompt(SESSION, 5_000);

    expect(closed).toEqual([]);
    tokens(6_000);
    expect(closed).toMatchObject([
      { stamp, startedAt: 500, endedAt: 1_200, toolCallCount: 1, pricedCallCount: 1 },
    ]);
    expect(closed[0]!.costUsd).toBeGreaterThan(0);
    expect(closed[0]).toMatchObject({
      inputTokens: 1_000,
      cacheReadTokens: 300,
      cacheCreationTokens: 40,
    });
  });

  it('ends a main-agent run at its Stop, not at the next prompt', () => {
    const { closed, ledger } = makeLedger();
    ledger.recordRunOpened(makeStamp('run-1'), { sessionId: SESSION, timestamp: 1_000 });
    ledger.recordStop(SESSION, 4_000);
    ledger.recordPrompt(SESSION, 90_000);

    expect(closed).toMatchObject([{ startedAt: 1_000, endedAt: 4_000, toolCallCount: 0 }]);
  });

  it('closes a run when the same agent opens the next skill, ending it there', () => {
    const { closed, ledger } = makeLedger();
    ledger.recordRunOpened(makeStamp('run-1'), { sessionId: SESSION, timestamp: 1_000 });
    ledger.recordRunOpened(makeStamp('run-sub'), {
      sessionId: SESSION,
      timestamp: 2_000,
      agentId: 'agent-a',
    });
    expect(closed).toEqual([]);

    ledger.recordRunOpened(makeStamp('run-2'), { sessionId: SESSION, timestamp: 3_000 });
    expect(closed).toMatchObject([{ stamp: { runId: 'run-1' }, endedAt: 3_000 }]);
  });

  it('hands over a run whose call is never priced once the burst would be evicted', () => {
    const { closed, ledger, call, tokens } = makeLedger();
    const stamp = makeStamp('run-1');
    ledger.recordRunOpened(stamp, { sessionId: SESSION, timestamp: 500 });
    call(makeCall({ activeSkill: stamp, timestamp: 1_000 }));
    ledger.recordPrompt(SESSION, 2_000);
    tokens(900);
    expect(closed).toEqual([]);

    tokens(2_000 + 10 * 60 * 1000 + 1);
    expect(closed).toMatchObject([{ toolCallCount: 1 }]);
  });

  it('waits for the unpriced call of an idle-closed run from the close, not before it', () => {
    const { closed, ledger, call, tokens } = makeLedger();
    const stamp = makeStamp('run-1');
    ledger.recordRunOpened(stamp, { sessionId: SESSION, timestamp: 700_000 });
    call(makeCall({ activeSkill: stamp, timestamp: 700_100 }));
    ledger.recordRunClosed('run-1', 740_000);
    tokens(700_050);
    expect(closed).toEqual([]);

    tokens(740_000 + 10 * 60 * 1000 + 1);
    expect(closed).toMatchObject([{ toolCallCount: 1 }]);
  });

  it('hands over open runs on flush, once', () => {
    const { closed, ledger } = makeLedger();
    ledger.recordRunOpened(makeStamp('run-1'), { sessionId: SESSION, timestamp: 500 });
    ledger.flush();
    expect(closed).toHaveLength(1);
    ledger.flush();
    ledger.recordPrompt(SESSION, 1_000);

    expect(closed).toHaveLength(1);
  });

  it('hands over a closed run before an open one when it holds too many', () => {
    const { closed, ledger, call } = makeLedger();
    ledger.recordRunOpened(makeStamp('run-open'), { sessionId: 's-open', timestamp: 0 });
    const waiting = makeStamp('run-waiting');
    ledger.recordRunOpened(waiting, { sessionId: SESSION, timestamp: 1 });
    call(makeCall({ activeSkill: waiting, timestamp: 2 }));
    ledger.recordPrompt(SESSION, 3);
    for (let i = 0; i < 255; i++) {
      ledger.recordRunOpened(makeStamp(`run-${i}`), { sessionId: `s-${i}`, timestamp: 4 });
    }

    expect(closed.map((run) => run.stamp.runId)).toEqual(['run-waiting']);
  });

  it('hands over the oldest open run when none is closed', () => {
    const { closed, ledger } = makeLedger();
    for (let i = 0; i <= 256; i++) {
      ledger.recordRunOpened(makeStamp(`run-${i}`), { sessionId: `s-${i}`, timestamp: i });
    }

    expect(closed.map((run) => run.stamp.runId)).toEqual(['run-0']);
  });
});

describe('SkillRunLedger run counts', () => {
  const bash = (toolUseId: string, extra: Partial<ToolCallRecord> = {}) =>
    makeCall({ toolName: 'Bash', toolUseId, command: 'npm test', ...extra });

  it('counts the failed calls, the retry alerts and the anti-patterns of the run alone', () => {
    const { closed, ledger, call, attributor } = makeLedger();
    const stamp = makeStamp('run-1');
    const other = makeStamp('run-2');
    ledger.recordRunOpened(stamp, { sessionId: SESSION, timestamp: 0 });
    ledger.recordRunOpened(other, { sessionId: 'other-session', timestamp: 0 });
    const callAlerting = (record: ToolCallRecord) => {
      attributor.recordToolCall(record);
      ledger.recordToolCall(record, true);
    };
    call(bash('a', { activeSkill: stamp, timestamp: 1_000, success: false }));
    callAlerting(bash('b', { activeSkill: stamp, timestamp: 2_000, success: false }));
    callAlerting(bash('c', { activeSkill: stamp, timestamp: 3_000 }));
    call(bash('d', { activeSkill: other, timestamp: 3_500, success: false }));
    ledger.recordToolCall(bash('e', { timestamp: 3_600 }), true);
    ledger.recordPrompt(SESSION, 5_000);
    ledger.flush();

    expect(closed.find((run) => run.stamp.runId === 'run-1')).toMatchObject({
      toolCallCount: 3,
      errorCount: 2,
      retryAlertCount: 2,
      antiPatternCount: 1,
    });
    expect(closed.find((run) => run.stamp.runId === 'run-2')).toMatchObject({
      toolCallCount: 1,
      errorCount: 1,
      retryAlertCount: 0,
      antiPatternCount: 0,
    });
  });

  it('follows a call whose outcome is amended after it was recorded', () => {
    const { closed, ledger, call } = makeLedger();
    const stamp = makeStamp('run-1');
    ledger.recordRunOpened(stamp, { sessionId: SESSION, timestamp: 0 });
    const orphan = bash('orphan', { activeSkill: stamp, timestamp: 1_000, success: false });
    const late = bash('late', { activeSkill: stamp, timestamp: 2_000 });
    call(orphan);
    call(late);
    call(bash('failed', { activeSkill: stamp, timestamp: 3_000, success: false }));

    ledger.recordAmend(orphan, { ...orphan, success: true });
    ledger.recordAmend(late, { ...late, success: false });
    ledger.recordAmend(bash('no-run', { timestamp: 4_000 }), bash('no-run', { success: false }));
    ledger.recordPrompt(SESSION, 5_000);
    ledger.flush();

    expect(closed).toMatchObject([{ toolCallCount: 3, errorCount: 2 }]);
  });

  it('counts anti-patterns over the amended outcomes', () => {
    const { closed, ledger, call } = makeLedger();
    const stamp = makeStamp('run-1');
    ledger.recordRunOpened(stamp, { sessionId: SESSION, timestamp: 0 });
    for (const i of [1, 2, 3]) {
      call(
        makeCall({
          toolName: 'Edit',
          toolUseId: `e${i}`,
          filePath: '/a.ts',
          activeSkill: stamp,
          timestamp: i * 1_000,
        }),
      );
      const test = bash(`t${i}`, {
        isTestCommand: true,
        activeSkill: stamp,
        timestamp: i * 1_000 + 500,
      });
      call(test);
      ledger.recordAmend(test, { ...test, success: false });
    }
    ledger.recordPrompt(SESSION, 9_000);
    ledger.flush();

    expect(closed).toMatchObject([{ errorCount: 3, antiPatternCount: 3 }]);
  });

  it('reports zeros for a run that made no calls', () => {
    const { closed, ledger } = makeLedger();
    ledger.recordRunOpened(makeStamp('run-1'), { sessionId: SESSION, timestamp: 0 });
    ledger.recordPrompt(SESSION, 1_000);

    expect(closed).toMatchObject([{ errorCount: 0, retryAlertCount: 0, antiPatternCount: 0 }]);
  });

  it('hands over a run once, so a second close cannot send it again', () => {
    const { closed, ledger } = makeLedger();
    const stamp = makeStamp('run-1');
    ledger.recordRunOpened(stamp, { sessionId: SESSION, timestamp: 0 });
    ledger.recordPrompt(SESSION, 1_000);
    ledger.recordRunClosed(stamp.runId, 2_000);
    ledger.flush();

    expect(closed).toHaveLength(1);
  });
});

describe('AiWorkUnit through the hook buffer', () => {
  let dir: string;
  let processor: HookEventProcessor | undefined;

  beforeEach(() => {
    jest.spyOn(console, 'error').mockImplementation(() => undefined);
    dir = mkdtempSync(join(tmpdir(), 'nr-work-unit-'));
  });

  afterEach(() => {
    processor?.stop();
    jest.restoreAllMocks();
    rmSync(dir, { recursive: true, force: true });
  });

  async function runFrames(frames: readonly object[]): Promise<Record<string, unknown>[]> {
    const sent: Record<string, unknown>[] = [];
    const ok = async (events: readonly Record<string, unknown>[]) => {
      sent.push(...events);
      return { success: true, statusCode: 202, retryCount: 0 };
    };
    const manager = new NrIngestManager({
      licenseKey: 'test-license-key',
      transportOptions: {},
      developer: 'dev',
      appName: 'app',
      sessionTracker: new SessionTracker(SESSION),
      eventHarvestIntervalMs: 3_600_000,
      metricHarvestIntervalMs: 3_600_000,
      logHarvestIntervalMs: 3_600_000,
      sendEventsFn: ok as never,
      sendMetricsFn: ok as never,
      sendLogsFn: ok as never,
      companionMode: true,
    });
    const attributor = new TurnCostAttributor();
    const emitterOptions = {
      stdio: true,
      getOwnSessionId: () => SESSION,
      getSink: () => manager,
    };
    const ledger = new SkillRunLedger(
      createWorkUnitEmitter(emitterOptions),
      createSkillRunSummaryEmitter(emitterOptions),
    );
    const skills = new SkillActivationTracker({
      onRunOpened: (stamp, ctx) => ledger.recordRunOpened(stamp, ctx),
      onRunIdleClosed: (stamp, timestamp) => ledger.recordRunClosed(stamp.runId, timestamp),
    });
    processor = new HookEventProcessor({
      store: new LocalStore(dir, SESSION),
      pollIntervalMs: 3_600_000,
      onRecord: (record) => {
        const activeSkill = skills.recordToolCall(record);
        const stamped = activeSkill ? { ...record, activeSkill } : record;
        attributor.recordToolCall(stamped);
        ledger.recordToolCall(stamped);
      },
      onTokenEvent: (event) => {
        const turn = attributor.recordTokenEvent(event, skills.openRun(event.sessionId));
        ledger.recordClosedTurn(turn);
        manager.ingestTurnCost(turn);
      },
      onUserPromptSubmit: (frame) => {
        ledger.recordPrompt(frame.sessionId, frame.timestamp);
        skills.recordPrompt(frame.sessionId, frame.slashCommand ?? null, frame.timestamp);
      },
      onStop: (frame) => ledger.recordStop(frame.sessionId, frame.timestamp),
    });
    manager.start();
    processor.start();
    const buffer = join(dir, `buffer-${SESSION}.jsonl`);
    for (const frame of frames) appendToHookBuffer(buffer, JSON.stringify(frame) + '\n');
    processor.stop();
    ledger.flush();
    await manager.stop();
    return sent;
  }

  const prompt = (timestamp: number, slashCommand?: string) => ({
    mode: 'user_prompt_submit',
    tool: 'user_prompt_submit',
    timestamp,
    sessionId: SESSION,
    ...(slashCommand && { slashCommand }),
  });
  const pair = (toolUseId: string, tool: string, start: number, end: number, extra = {}) => [
    { mode: 'pre', tool, timestamp: start, toolUseId, sessionId: SESSION, ...extra },
    { mode: 'post', tool, timestamp: end, toolUseId, sessionId: SESSION, success: true, ...extra },
  ];
  const tokens = (timestamp: number) => ({ ...makeTokens(timestamp), tool: 'transcript' });
  const stop = (timestamp: number) => ({
    mode: 'stop',
    tool: 'stop',
    timestamp,
    sessionId: SESSION,
  });

  it('closes a slash run with its cost, tokens, duration and cost authority on one row', async () => {
    const cc = { platform: 'claude-code' };
    const sent = await runFrames([
      prompt(1_000, 'my-skill'),
      ...pair('tu-1', 'Bash', 2_000, 2_100, cc),
      ...pair('tu-2', 'Grep', 2_200, 2_300, cc),
      tokens(3_000),
      stop(3_500),
      prompt(60_000),
    ]);

    const units = sent.filter((e) => e.eventType === 'AiWorkUnit');
    expect(units).toHaveLength(1);
    const runId = units[0]!.skill_run_id;
    const shares = sent.filter(
      (e) => e.eventType === 'AiTurnCost' && e.skill_run_id === runId && e.tool,
    );
    const sum = (key: string) => shares.reduce((total, e) => total + (e[key] as number), 0);
    expect(shares).toMatchObject([{ cost_authority: 'external' }, { cost_authority: 'external' }]);
    expect(units[0]).toMatchObject({
      event_version: 1,
      unit_kind: 'skill_run',
      skill_name: 'my-skill',
      skill_source: 'slash',
      session_id: SESSION,
      started_at: 1_000,
      duration_ms: 2_500,
      timestamp: 3_500,
      tool_call_count: 2,
      priced_call_count: 2,
      input_tokens: 1_000,
      output_tokens: 200,
      platform: 'claude-code',
      cost_authority: 'external',
    });
    expect(units[0]!.cost_usd).toBeGreaterThan(0);
    expect(units[0]!.cost_usd).toBeCloseTo(sum('cost_usd'), 12);
    expect(units[0]).not.toHaveProperty('parent_session_id');

    const summaries = sent.filter((e) => e.eventType === 'AiSkillRunSummary');
    expect(summaries).toHaveLength(1);
    expect(summaries[0]).toMatchObject({
      event_version: 1,
      skill_run_id: runId,
      skill_name: 'my-skill',
      started_at: 1_000,
      timestamp: 3_500,
      tool_call_count: 2,
      error_count: 0,
      retry_alert_count: 0,
      anti_pattern_count: 0,
      outcome: 'succeeded',
      outcome_source: 'inferred',
    });
    for (const key of ['cost_usd', 'duration_ms', 'input_tokens', 'cost_authority', 'unit_kind']) {
      expect(summaries[0]).not.toHaveProperty(key);
    }
  });

  it('sends one summary for a text-only slash run and counts a failed call in a run', async () => {
    const sent = await runFrames([
      prompt(1_000, 'text-only'),
      prompt(5_000, 'with-failure'),
      ...pair('tu-1', 'Bash', 6_000, 6_100, { success: false }),
      tokens(7_000),
      prompt(9_000),
    ]);

    const summaries = sent.filter((e) => e.eventType === 'AiSkillRunSummary');
    expect(summaries).toMatchObject([
      { skill_name: 'text-only', tool_call_count: 0, error_count: 0 },
      { skill_name: 'with-failure', tool_call_count: 1, error_count: 1 },
    ]);
    const runIds = (type: string) =>
      sent.filter((e) => e.eventType === type).map((e) => e.skill_run_id);
    expect(runIds('AiSkillRunSummary')).toEqual(runIds('AiWorkUnit'));
  });

  it('sends a run an idle gap closed, ending at its last call', async () => {
    const sent = await runFrames([
      ...pair('tu-skill', 'Skill', 1_000, 1_050, { toolInput: { skill: 'lint' } }),
      ...pair('tu-read', 'Read', 1_100, 1_400),
      tokens(2_000),
      ...pair('tu-bash', 'Bash', 40_000, 40_100),
    ]);

    expect(sent.filter((e) => e.eventType === 'AiWorkUnit')).toMatchObject([
      { skill_name: 'lint', started_at: 1_000, duration_ms: 400, tool_call_count: 2 },
    ]);
    expect(sent.filter((e) => e.eventType === 'AiSkillRunSummary')).toMatchObject([
      { skill_name: 'lint', started_at: 1_000, timestamp: 1_400, tool_call_count: 2 },
    ]);
  });

  it('names the parent session of a run a subagent opened', async () => {
    const agent = { agentId: 'agent-sub-1', agentType: 'Explore' };
    const sent = await runFrames([
      prompt(1_000),
      ...pair('tu-skill', 'Skill', 2_000, 2_050, { ...agent, toolInput: { skill: 'lint' } }),
      ...pair('tu-read', 'Read', 2_100, 2_400, agent),
      tokens(3_000),
      prompt(9_000),
    ]);

    expect(sent.filter((e) => e.eventType === 'AiWorkUnit')).toMatchObject([
      {
        skill_name: 'lint',
        skill_source: 'tool',
        agent_id: 'agent-sub-1',
        session_id: SESSION,
        parent_session_id: SESSION,
        started_at: 2_000,
        duration_ms: 400,
        tool_call_count: 2,
        priced_call_count: 2,
      },
    ]);
  });
});

describe('SkillRunLedger inferred outcome', () => {
  const NEXT = makeStamp('run-2');

  function makeSummaryLedger() {
    const summaries: Array<{ run: ClosedSkillRun; outcome: SkillRunOutcome }> = [];
    const ledger = new SkillRunLedger(
      () => undefined,
      (run, outcome) => summaries.push({ run, outcome }),
    );
    const outcomeOf = (runId: string) =>
      summaries.find((s) => s.run.stamp.runId === runId)?.outcome.outcome;
    return { ledger, summaries, outcomeOf };
  }

  function cleanRun(ledger: SkillRunLedger, stamp: SkillStamp, calls = 2): void {
    ledger.recordRunOpened(stamp, { sessionId: SESSION, timestamp: 0 });
    for (let i = 0; i < calls; i++) {
      ledger.recordToolCall(
        makeCall({ toolName: 'Read', toolUseId: `${stamp.runId}-${i}`, activeSkill: stamp }),
      );
    }
  }

  it('labels a clean run succeeded once the session moves on without the skill', () => {
    const { ledger, summaries, outcomeOf } = makeSummaryLedger();
    const stamp = makeStamp('run-1');
    cleanRun(ledger, stamp);
    ledger.recordPrompt(SESSION, 5_000);
    ledger.recordClosedTurn({
      attribution: { endTime: 5_000, costPerToolCall: 0 },
      calls: [{ skill: stamp }, { skill: stamp }],
    } as unknown as ClosedTurn);
    expect(summaries).toHaveLength(0);

    ledger.recordToolCall(makeCall({ toolUseId: 'unrelated' }));
    expect(outcomeOf('run-1')).toBe('succeeded');
    expect(summaries[0]!.outcome.outcomeSource).toBe('inferred');
  });

  it('does not label a run succeeded when it raised a thrash alert', () => {
    const { ledger, outcomeOf } = makeSummaryLedger();
    const stamp = makeStamp('run-1');
    cleanRun(ledger, stamp, 1);
    ledger.recordToolCall(makeCall({ toolUseId: 'thrash', activeSkill: stamp }), true);
    ledger.flush();
    expect(outcomeOf('run-1')).toBe('partial');
  });

  it('does not label a run succeeded when the same skill runs next, even when it was already sent', () => {
    const { ledger, outcomeOf } = makeSummaryLedger();
    const first = makeStamp('run-1');
    cleanRun(ledger, first, 0);
    ledger.recordToolCall(makeCall({ toolUseId: 'c1', activeSkill: first }));
    ledger.recordPrompt(SESSION, 5_000);
    ledger.recordClosedTurn({
      attribution: { endTime: 5_000, costPerToolCall: 0 },
      calls: [{ skill: first }],
    } as unknown as ClosedTurn);
    expect(outcomeOf('run-1')).toBeUndefined();

    ledger.recordRunOpened(NEXT, { sessionId: SESSION, timestamp: 6_000 });
    expect(outcomeOf('run-1')).toBe('partial');
  });

  it('keeps a clean run succeeded when a different skill runs next', () => {
    const { ledger, outcomeOf } = makeSummaryLedger();
    const first = makeStamp('run-1');
    cleanRun(ledger, first);
    ledger.recordPrompt(SESSION, 5_000);
    ledger.recordRunOpened(makeStamp('run-2', 'other'), { sessionId: SESSION, timestamp: 6_000 });
    ledger.flush();
    expect(outcomeOf('run-1')).toBe('succeeded');
  });

  it('reads a skill opened inside the run as a rerun only for the same agent', () => {
    const { ledger, outcomeOf } = makeSummaryLedger();
    const first = makeStamp('run-1');
    cleanRun(ledger, first);
    ledger.recordPrompt(SESSION, 5_000);
    ledger.recordRunOpened(NEXT, { sessionId: SESSION, agentId: 'sub-1', timestamp: 6_000 });
    ledger.flush();
    expect(outcomeOf('run-1')).toBe('succeeded');
  });

  it('keeps a held run waiting when a late call stamped with it arrives', () => {
    const { ledger, outcomeOf } = makeSummaryLedger();
    const first = makeStamp('run-1');
    cleanRun(ledger, first);
    ledger.recordPrompt(SESSION, 5_000);
    ledger.recordClosedTurn({
      attribution: { endTime: 5_000, costPerToolCall: 0 },
      calls: [{ skill: first }, { skill: first }],
    } as unknown as ClosedTurn);
    ledger.recordToolCall(makeCall({ toolUseId: 'late', activeSkill: first }));
    expect(outcomeOf('run-1')).toBeUndefined();
    ledger.recordRunOpened(NEXT, { sessionId: SESSION, timestamp: 6_000 });
    expect(outcomeOf('run-1')).toBe('partial');
  });

  it('ends the rerun window at the next call outside a skill, even for a run awaiting pricing', () => {
    const { ledger, outcomeOf } = makeSummaryLedger();
    const first = makeStamp('run-1');
    cleanRun(ledger, first);
    ledger.recordPrompt(SESSION, 5_000);
    ledger.recordToolCall(makeCall({ toolUseId: 'elsewhere', timestamp: 5_500 }));
    ledger.recordRunOpened(NEXT, { sessionId: SESSION, timestamp: 6_000 });
    ledger.flush();
    expect(outcomeOf('run-1')).toBe('succeeded');
  });

  it('ends the rerun window at a stop, even for a run awaiting pricing', () => {
    const { ledger, outcomeOf } = makeSummaryLedger();
    const first = makeStamp('run-1');
    cleanRun(ledger, first);
    ledger.recordPrompt(SESSION, 5_000);
    ledger.recordStop(SESSION, 5_500);
    ledger.recordRunOpened(NEXT, { sessionId: SESSION, timestamp: 6_000 });
    ledger.flush();
    expect(outcomeOf('run-1')).toBe('succeeded');
  });

  it('does not read the same skill in a later prompt as a rerun once the agent stopped', () => {
    const { ledger, outcomeOf } = makeSummaryLedger();
    const first = makeStamp('run-1');
    cleanRun(ledger, first);
    ledger.recordStop(SESSION, 4_000);
    ledger.recordPrompt(SESSION, 5_000);
    ledger.recordRunOpened(NEXT, { sessionId: SESSION, timestamp: 5_000 });
    ledger.flush();
    expect(outcomeOf('run-1')).toBe('succeeded');
  });

  it('labels a run failed when half its calls failed', () => {
    const { ledger, outcomeOf } = makeSummaryLedger();
    const stamp = makeStamp('run-1');
    cleanRun(ledger, stamp, 1);
    ledger.recordToolCall(makeCall({ toolUseId: 'bad', activeSkill: stamp, success: false }));
    ledger.flush();
    expect(outcomeOf('run-1')).toBe('failed');
  });

  it('labels a run with no calls unknown', () => {
    const { ledger, outcomeOf } = makeSummaryLedger();
    cleanRun(ledger, makeStamp('run-1'), 0);
    ledger.flush();
    expect(outcomeOf('run-1')).toBe('unknown');
  });

  it('sends each summary once', () => {
    const { ledger, summaries } = makeSummaryLedger();
    cleanRun(ledger, makeStamp('run-1'));
    ledger.recordPrompt(SESSION, 5_000);
    ledger.recordStop(SESSION, 6_000);
    ledger.flush();
    expect(summaries).toHaveLength(1);
  });
});

describe('SkillRunLedger reported outcome', () => {
  const NEXT = makeStamp('run-2');

  function makeSummaryLedger() {
    const summaries: Array<{ run: ClosedSkillRun; outcome: SkillRunOutcome }> = [];
    const ledger = new SkillRunLedger(
      () => undefined,
      (run, outcome) => summaries.push({ run, outcome }),
    );
    return { ledger, summaries, last: () => summaries[summaries.length - 1]!.outcome };
  }

  function openWithCalls(ledger: SkillRunLedger, stamp: SkillStamp, failed = 0, calls = 2): void {
    ledger.recordRunOpened(stamp, { sessionId: SESSION, timestamp: 0 });
    for (let i = 0; i < calls; i++) {
      ledger.recordToolCall(
        makeCall({
          toolUseId: `${stamp.runId}-${i}`,
          activeSkill: stamp,
          success: i >= failed,
        }),
      );
    }
  }

  it('sets the reported outcome of an open run and keeps the inferred one beside it', () => {
    const { ledger, last } = makeSummaryLedger();
    const stamp = makeStamp('run-1');
    openWithCalls(ledger, stamp, 2);
    expect(ledger.recordReportedOutcome('run-1', { outcome: 'succeeded', reason: 'other' })).toBe(
      'recorded',
    );
    ledger.flush();
    expect(last()).toEqual({
      outcome: 'succeeded',
      outcomeSource: 'reported',
      inferredOutcome: 'failed',
      reason: 'other',
    });
  });

  it('keeps the inferred outcome for a run that reported nothing', () => {
    const { ledger, last } = makeSummaryLedger();
    openWithCalls(ledger, makeStamp('run-1'));
    ledger.flush();
    expect(last()).toEqual({
      outcome: 'succeeded',
      outcomeSource: 'inferred',
      inferredOutcome: 'succeeded',
    });
  });

  it('applies a report made while the closed run waits on its pricing', () => {
    const { ledger, summaries, last } = makeSummaryLedger();
    const stamp = makeStamp('run-1');
    openWithCalls(ledger, stamp);
    ledger.recordPrompt(SESSION, 5_000);
    expect(ledger.recordReportedOutcome('run-1', { outcome: 'failed' })).toBe('recorded');
    ledger.recordClosedTurn({
      attribution: { endTime: 5_000, costPerToolCall: 0 },
      calls: [{ skill: stamp }, { skill: stamp }],
    } as unknown as ClosedTurn);
    ledger.recordToolCall(makeCall({ toolUseId: 'elsewhere', timestamp: 5_500 }));
    expect(summaries).toHaveLength(1);
    expect(last()).toMatchObject({ outcome: 'failed', outcomeSource: 'reported' });
  });

  it('applies a report made while the closed run is held for its successor', () => {
    const { ledger, summaries, last } = makeSummaryLedger();
    const stamp = makeStamp('run-1');
    openWithCalls(ledger, stamp);
    ledger.recordPrompt(SESSION, 5_000);
    ledger.recordClosedTurn({
      attribution: { endTime: 5_000, costPerToolCall: 0 },
      calls: [{ skill: stamp }, { skill: stamp }],
    } as unknown as ClosedTurn);
    expect(summaries).toHaveLength(0);

    expect(ledger.recordReportedOutcome('run-1', { outcome: 'partial' })).toBe('recorded');
    ledger.recordRunOpened(NEXT, { sessionId: SESSION, timestamp: 6_000 });
    expect(last()).toMatchObject({
      outcome: 'partial',
      outcomeSource: 'reported',
      inferredOutcome: 'partial',
    });
  });

  it('applies a report to a run held until a stop', () => {
    const { ledger, summaries, last } = makeSummaryLedger();
    const stamp = makeStamp('run-1');
    openWithCalls(ledger, stamp);
    ledger.recordClosedTurn({
      attribution: { endTime: 1_000, costPerToolCall: 0 },
      calls: [{ skill: stamp }, { skill: stamp }],
    } as unknown as ClosedTurn);
    ledger.recordPrompt(SESSION, 5_000);
    expect(summaries).toHaveLength(0);
    ledger.recordReportedOutcome('run-1', { outcome: 'failed', reason: 'user_cancelled' });
    ledger.recordStop(SESSION, 5_500);
    expect(last()).toMatchObject({
      outcome: 'failed',
      outcomeSource: 'reported',
      reason: 'user_cancelled',
    });
  });

  it('refuses a report once the summary was sent, and records nothing', () => {
    const { ledger, summaries } = makeSummaryLedger();
    openWithCalls(ledger, makeStamp('run-1'));
    ledger.flush();
    expect(ledger.recordReportedOutcome('run-1', { outcome: 'failed' })).toBe('already-sent');
    ledger.flush();
    expect(summaries).toHaveLength(1);
    expect(summaries[0]!.outcome.outcomeSource).toBe('inferred');
  });

  it('treats a run of another session as unknown when the caller names its session', () => {
    const { ledger, summaries } = makeSummaryLedger();
    openWithCalls(ledger, makeStamp('run-1'));
    expect(ledger.recordReportedOutcome('run-1', { outcome: 'failed' }, 'other-session')).toBe(
      'unknown-run',
    );
    expect(ledger.recordReportedOutcome('run-1', { outcome: 'failed' }, SESSION)).toBe('recorded');
    ledger.flush();
    expect(summaries[0]!.outcome.outcomeSource).toBe('reported');
  });

  it('refuses a report for a run it never saw', () => {
    const { ledger } = makeSummaryLedger();
    expect(ledger.recordReportedOutcome('nope', { outcome: 'failed' })).toBe('unknown-run');
  });

  it('lets the last report for a run win and does not carry it to the next run', () => {
    const { ledger, summaries } = makeSummaryLedger();
    openWithCalls(ledger, makeStamp('run-1'));
    ledger.recordReportedOutcome('run-1', { outcome: 'failed' });
    ledger.recordReportedOutcome('run-1', { outcome: 'succeeded' });
    openWithCalls(ledger, makeStamp('run-2', 'other'));
    ledger.flush();
    const byRun = (id: string) => summaries.find((s) => s.run.stamp.runId === id)!.outcome;
    expect(byRun('run-1')).toMatchObject({ outcome: 'succeeded', outcomeSource: 'reported' });
    expect(byRun('run-2').outcomeSource).toBe('inferred');
  });
});

describe('SkillRunLedger identity', () => {
  it('carries the identity given at open to the closed run and its summary', () => {
    const summaries: ClosedSkillRun[] = [];
    const closed: ClosedSkillRun[] = [];
    const ledger = new SkillRunLedger(
      (run) => closed.push(run),
      (run) => summaries.push(run),
    );
    const identity = { hash: 'abc123def456', origin: 'user' as const };
    ledger.recordRunOpened(makeStamp('run-1'), { sessionId: SESSION, timestamp: 1_000 }, identity);
    ledger.recordRunOpened(makeStamp('run-2', 'other'), { sessionId: SESSION, timestamp: 2_000 });
    ledger.flush();

    expect(closed.find((r) => r.stamp.runId === 'run-1')?.identity).toEqual(identity);
    expect(summaries.find((r) => r.stamp.runId === 'run-1')?.identity).toEqual(identity);
    expect(closed.find((r) => r.stamp.runId === 'run-2')).not.toHaveProperty('identity');
  });
});
