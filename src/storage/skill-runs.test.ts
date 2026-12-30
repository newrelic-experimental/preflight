import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { saveAsWriter } from '../__test-utils__/save-as-writer.js';
import {
  makeClosedRun,
  makeOpenRun,
  makePersistedRun as makeRun,
  SKILL_RUN_SESSION_ID as SESSION_ID,
} from '../__test-utils__/skill-runs.js';
import type { SessionTracker } from '../metrics/session-tracker.js';
import {
  buildSessionSummary,
  deserializeFullSessionSummary,
  mergeSummaries,
  SessionStore,
  type FullSessionSummary,
} from './session-store.js';
import {
  MAX_PERSISTED_SKILL_RUNS,
  parseOpenSkillRuns,
  parseSkillRuns,
  toOpenSkillRun,
  toPersistedSkillRun,
  unionOpenSkillRuns,
  unionSkillRuns,
} from './skill-runs.js';

function makeSummary(overrides: Partial<FullSessionSummary> = {}): FullSessionSummary {
  return deserializeFullSessionSummary({
    sessionId: SESSION_ID,
    startTime: 1_000,
    endTime: 5_000,
    toolCallCount: 1,
    ...overrides,
  } as Parameters<typeof deserializeFullSessionSummary>[0]);
}

describe('toPersistedSkillRun', () => {
  it('keeps the summary fields, identity and cost, and leaves out what the run lacks', () => {
    const run = toPersistedSkillRun(
      makeClosedRun({
        stamp: { name: 'review', source: 'slash', runId: 'run-9', parentRunId: 'run-8' },
        agentId: 'agent-1',
        platform: 'kiro',
        identity: { hash: 'abcdef012345', origin: 'plugin', owner: 'Acme' },
      }),
      {
        outcome: 'failed',
        outcomeSource: 'reported',
        inferredOutcome: 'partial',
        reason: 'tests_failed',
      },
    );
    expect(run).toEqual({
      runId: 'run-9',
      skillName: 'review',
      source: 'slash',
      parentRunId: 'run-8',
      agentId: 'agent-1',
      platform: 'kiro',
      hash: 'abcdef012345',
      origin: 'plugin',
      owner: 'Acme',
      startedAt: 20_000,
      endedAt: 21_000,
      toolCallCount: 4,
      errorCount: 1,
      retryAlertCount: 0,
      antiPatternCount: 0,
      costUsd: 0.2,
      inputTokens: 100,
      outputTokens: 20,
      outcome: 'failed',
      outcomeSource: 'reported',
      inferredOutcome: 'partial',
      reason: 'tests_failed',
    });
    for (const key of ['parentRunId', 'agentId', 'platform', 'hash', 'origin', 'owner', 'reason'])
      expect(makeRun()).not.toHaveProperty(key);
  });
});

describe('toOpenSkillRun', () => {
  it('keeps the identity, the totals so far and whether its agent stopped, and no outcome', () => {
    const run = toOpenSkillRun({
      ...makeClosedRun({
        stamp: { name: 'review', source: 'slash', runId: 'run-9' },
        identity: { hash: 'abcdef012345', origin: 'plugin', owner: 'Acme' },
      }),
      stopped: true,
    });
    expect(run).toEqual({
      runId: 'run-9',
      skillName: 'review',
      source: 'slash',
      hash: 'abcdef012345',
      origin: 'plugin',
      owner: 'Acme',
      startedAt: 20_000,
      lastActivityAt: 21_000,
      stopped: true,
      toolCallCount: 4,
      errorCount: 1,
      costUsd: 0.2,
      inputTokens: 100,
      outputTokens: 20,
    });
  });
});

describe('unionOpenSkillRuns', () => {
  it('keeps the latest copy of each open run and drops one whose closed copy is saved', () => {
    const merged = unionOpenSkillRuns(
      [
        makeOpenRun({ runId: 'a', toolCallCount: 3, lastActivityAt: 30_000 }),
        makeOpenRun({ runId: 'closed' }),
      ],
      [makeOpenRun({ runId: 'a', toolCallCount: 1 })],
      [makeRun({ runId: 'closed' })],
    );
    expect(merged?.map((r) => `${r.runId}:${r.toolCallCount}`)).toEqual(['a:3']);
  });

  it('is absent when no open run is left', () => {
    expect(unionOpenSkillRuns(undefined, undefined, undefined)).toBeUndefined();
    const closed = [makeRun({ runId: 'run-1' })];
    expect(unionOpenSkillRuns([makeOpenRun()], undefined, closed)).toBeUndefined();
  });
});

describe('unionSkillRuns', () => {
  it('keeps one copy per run id, the second side winning, oldest first', () => {
    const merged = unionSkillRuns(
      [makeRun({ runId: 'b', endedAt: 30_000 }), makeRun({ runId: 'a', outcome: 'unknown' })],
      [makeRun({ runId: 'a', outcome: 'failed' })],
    );
    expect(merged?.map((r) => `${r.runId}:${r.outcome}`)).toEqual(['a:failed', 'b:succeeded']);
  });

  it('drops the oldest runs past the cap', () => {
    const runs = Array.from({ length: MAX_PERSISTED_SKILL_RUNS + 2 }, (_, i) =>
      makeRun({ runId: `r${i}`, endedAt: i }),
    );
    const kept = unionSkillRuns(runs, undefined)!;
    expect(kept).toHaveLength(MAX_PERSISTED_SKILL_RUNS);
    expect(kept[0]!.runId).toBe('r2');
  });
});

describe('parseSkillRuns', () => {
  it('reads a file without the field as absent', () => {
    expect(parseSkillRuns(undefined)).toBeUndefined();
    expect(unionSkillRuns(undefined, undefined)).toBeUndefined();
    expect(makeSummary().skillRuns).toBeUndefined();
  });

  it('drops a malformed run on its own and keeps the rest', () => {
    const good = makeRun();
    const parsed = parseSkillRuns([
      good,
      { ...good, runId: 'x', outcome: 'great' },
      { ...good, runId: 'y', outcomeSource: undefined },
      { ...good, runId: 'z', origin: 'elsewhere', costUsd: -1 },
      'not a run',
    ]);
    expect(parsed).toEqual([good, { ...good, runId: 'z', costUsd: 0 }]);
    expect(parsed?.[1]).not.toHaveProperty('origin');
  });
});

describe('parseOpenSkillRuns', () => {
  it('drops a malformed open run and one the closed runs already hold', () => {
    const good = makeOpenRun({ runId: 'open', stopped: true });
    const parsed = parseOpenSkillRuns(
      [
        good,
        { ...good, runId: 'no-activity', lastActivityAt: undefined },
        { ...good, runId: 'bad-source', source: 'other' },
        makeOpenRun({ runId: 'closed' }),
        null,
      ],
      [makeRun({ runId: 'closed' })],
    );
    expect(parsed).toEqual([good]);
    expect(parseOpenSkillRuns(undefined, undefined)).toBeUndefined();
  });
});

describe('skill runs on a session file', () => {
  let dir: string;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'skill-runs-'));
  });

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  it('survives a save and reload', () => {
    const runs = [makeRun({ hash: 'abcdef012345', origin: 'repo' })];
    saveAsWriter(new SessionStore({ storagePath: dir }), makeSummary({ skillRuns: runs }));
    expect(new SessionStore({ storagePath: dir }).loadSession(SESSION_ID)?.skillRuns).toEqual(runs);
  });

  it("keeps every writer's runs, each once", () => {
    const first = makeSummary({ skillRuns: [makeRun({ runId: 'first' })] });
    saveAsWriter(new SessionStore({ storagePath: dir }), first);
    saveAsWriter(new SessionStore({ storagePath: dir }), first);
    saveAsWriter(
      new SessionStore({ storagePath: dir }),
      makeSummary({ skillRuns: [makeRun({ runId: 'later', endedAt: 40_000 })] }),
    );
    const loaded = new SessionStore({ storagePath: dir }).loadSession(SESSION_ID);
    expect(loaded?.skillRuns?.map((r) => r.runId)).toEqual(['first', 'later']);
  });

  it('puts the given runs on the engine own session summary', () => {
    const sessionTracker = {
      getMetrics: () => ({ sessionId: SESSION_ID, sessionStartTime: 1_000, toolCallCount: 0 }),
    } as unknown as SessionTracker;
    const runs = [makeRun()];
    const open = [makeOpenRun({ runId: 'open' })];
    const summary = buildSessionSummary({
      sessionTracker,
      developer: 'dev',
      skillRuns: runs,
      openSkillRuns: open,
    });
    expect([summary.skillRuns, summary.openSkillRuns]).toEqual([runs, open]);
    expect(buildSessionSummary({ sessionTracker, developer: 'dev' })).not.toHaveProperty(
      'skillRuns',
    );
  });

  it('saves an open run, then keeps it once as finished when its closed copy is saved', () => {
    saveAsWriter(
      new SessionStore({ storagePath: dir }),
      makeSummary({ openSkillRuns: [makeOpenRun({ runId: 'run-1' })] }),
    );
    const open = new SessionStore({ storagePath: dir }).loadSession(SESSION_ID);
    expect(open?.openSkillRuns?.map((r) => r.runId)).toEqual(['run-1']);
    expect(open?.skillRuns).toBeUndefined();

    saveAsWriter(
      new SessionStore({ storagePath: dir }),
      makeSummary({ skillRuns: [makeRun({ runId: 'run-1' })] }),
    );
    const closed = new SessionStore({ storagePath: dir }).loadSession(SESSION_ID);
    expect(closed?.skillRuns?.map((r) => r.runId)).toEqual(['run-1']);
    expect(closed?.openSkillRuns).toBeUndefined();
  });

  it('keeps runs from either side of a merge', () => {
    const a = makeSummary({ skillRuns: [makeRun({ runId: 'a' })] });
    const b = makeSummary({ skillRuns: [makeRun({ runId: 'b', endedAt: 30_000 })] });
    const merged = mergeSummaries(a, b);
    expect(merged.skillRuns?.map((r) => r.runId)).toEqual(['a', 'b']);
  });
});
