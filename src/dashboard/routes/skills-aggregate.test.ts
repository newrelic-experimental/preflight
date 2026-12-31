import { IncomingMessage, ServerResponse } from 'node:http';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { saveAsWriter } from '../../__test-utils__/save-as-writer.js';
import { makeOpenRun, makePersistedRun as makeRun } from '../../__test-utils__/skill-runs.js';
import {
  deserializeFullSessionSummary,
  SessionStore,
  type FullSessionSummary,
} from '../../storage/session-store.js';
import type { SkillRunOutcomeValue } from '../../metrics/skill-run-outcome.js';
import { createApiHandler } from './api-handler.js';
import { buildSkillDetail, buildSkillsAggregate, MAX_DETAIL_RUNS } from './skills-aggregate.js';

const DAY_MS = 86_400_000;
const WINDOW = { startMs: 10_000, days: 7 };

function makeSummary(overrides: Partial<FullSessionSummary> = {}): FullSessionSummary {
  return deserializeFullSessionSummary({
    sessionId: 'a143754c-f742-40b7-bf1a-7dc01ad1932f',
    toolCallCount: 1,
    ...overrides,
  } as Parameters<typeof deserializeFullSessionSummary>[0]);
}

const B = 'bbbbbbbbbbbb';
const reported = (outcome: SkillRunOutcomeValue, inferredOutcome = outcome) =>
  ({ outcome, outcomeSource: 'reported', inferredOutcome }) as const;

const SESSIONS = [
  makeSummary({
    sessionId: 's1',
    skillRuns: [
      makeRun({ runId: 'old', endedAt: 5_000 }),
      makeRun({ runId: 'a', hash: 'aaaaaaaaaaaa', origin: 'repo' }),
      makeRun({ runId: 'b', hash: B, endedAt: 30_000, costUsd: 0.4, ...reported('failed') }),
      makeRun({ runId: 'c', skillName: 'deploy', costUsd: 1 }),
    ],
  }),
  makeSummary({
    sessionId: 's2',
    skillRuns: [
      makeRun({ runId: 'd', hash: B, endedAt: 40_000, ...reported('partial', 'succeeded') }),
      // The same run as another file holds counts once.
      makeRun({ runId: 'a', hash: 'aaaaaaaaaaaa', origin: 'repo' }),
    ],
  }),
  makeSummary({ sessionId: 's3' }),
];

describe('buildSkillsAggregate', () => {
  it('counts each window run once per skill, with adoption, cost per run and the outcome mix', () => {
    const result = buildSkillsAggregate(SESSIONS, WINDOW);
    expect(result).toMatchObject({ windowDays: 7, sessionCount: 3, totalRuns: 4 });
    expect(result.skills.map((s) => s.skillName)).toEqual(['review', 'deploy']);
    const review = result.skills[0]!;
    expect(review).toMatchObject({
      runs: 3,
      sessionCount: 2,
      origin: 'repo',
      owner: null,
      lastRunAt: 40_000,
      outcomes: {
        inferred: { succeeded: 1, partial: 0, failed: 0, unknown: 0 },
        reported: { succeeded: 0, partial: 1, failed: 1, unknown: 0 },
      },
    });
    expect(review.costUsd).toBeCloseTo(0.8);
    expect(review.costPerRunUsd).toBeCloseTo(0.8 / 3);
  });

  it('lists a skill whose only run is open, with no outcome or cost per run from it', () => {
    const sessions = [
      ...SESSIONS,
      makeSummary({
        sessionId: 's4',
        openSkillRuns: [
          makeOpenRun({ runId: 'live', skillName: 'pf-verify', lastActivityAt: 50_000 }),
          // A run another file already holds as finished is that finished run.
          makeOpenRun({ runId: 'c', skillName: 'deploy' }),
          makeOpenRun({ runId: 'stale', skillName: 'pf-verify', lastActivityAt: 5_000 }),
        ],
      }),
    ];
    const result = buildSkillsAggregate(sessions, WINDOW);
    expect(result).toMatchObject({ sessionCount: 4, totalRuns: 4, openRuns: 1 });
    const live = result.skills.find((s) => s.skillName === 'pf-verify');
    expect(live).toMatchObject({
      runs: 0,
      openRuns: 1,
      costUsd: 0,
      costPerRunUsd: null,
      toolCallCount: 0,
      sessionCount: 1,
      lastRunAt: 50_000,
      outcomes: {
        inferred: { succeeded: 0, partial: 0, failed: 0, unknown: 0 },
        reported: { succeeded: 0, partial: 0, failed: 0, unknown: 0 },
      },
    });
    expect(result.skills.find((s) => s.skillName === 'deploy')).toMatchObject({
      runs: 1,
      openRuns: 0,
    });
  });

  it('takes the owner from the newest run that read the file or names one, so a removed owner clears', () => {
    const owners = (runs: ReturnType<typeof makeRun>[]) =>
      buildSkillsAggregate([makeSummary({ skillRuns: runs })], WINDOW).skills[0]?.owner;
    const old = makeRun({ runId: 'old', endedAt: 20_000, origin: 'repo', hash: B, owner: 'Ada' });

    // The newest run read the file and it named no owner: the older owner is stale.
    expect(
      owners([
        old,
        makeRun({ runId: 'new', endedAt: 30_000, origin: 'repo', hash: 'cccccccccccc' }),
      ]),
    ).toBeNull();
    // A plugin skill whose file is missing still names its manifest's author.
    expect(
      owners([old, makeRun({ runId: 'new', endedAt: 30_000, origin: 'plugin', owner: 'Grace' })]),
    ).toBe('Grace');
    // No identity (highSecurity), or a plugin found but not its file (two marketplaces ship
    // it): the owner is unknown, not absent, so the last known owner stays.
    expect(owners([old, makeRun({ runId: 'new', endedAt: 30_000 })])).toBe('Ada');
    expect(owners([old, makeRun({ runId: 'new', endedAt: 30_000, origin: 'plugin' })])).toBe('Ada');
  });

  it('returns an empty table when no session holds runs', () => {
    const empty = { sessionCount: 1, totalRuns: 0, openRuns: 0, skills: [] };
    expect(buildSkillsAggregate([makeSummary()], WINDOW)).toMatchObject(empty);
  });
});

describe('buildSkillDetail', () => {
  it('splits a skill by file hash and lists its runs newest first with their session', () => {
    const detail = buildSkillDetail(SESSIONS, WINDOW, 'review');
    expect(detail.skill?.runs).toBe(3);
    expect(detail.versions.map((v) => [v.hash, v.runs])).toEqual([
      [B, 2],
      ['aaaaaaaaaaaa', 1],
    ]);
    expect(detail.versions[0]!.costPerRunUsd).toBeCloseTo(0.3);
    expect(detail.runs.map((r) => [r.runId, r.sessionId])).toEqual([
      ['d', 's2'],
      ['b', 's1'],
      ['a', 's2'],
    ]);
  });

  it('groups runs without a hash together and caps the run list', () => {
    const runs = Array.from({ length: MAX_DETAIL_RUNS + 5 }, (_, i) =>
      makeRun({ runId: `r${i}`, endedAt: 20_000 + i }),
    );
    const detail = buildSkillDetail([makeSummary({ skillRuns: runs })], WINDOW, 'review');
    expect(detail.versions).toHaveLength(1);
    expect(detail.versions[0]).toMatchObject({ hash: null, runs: MAX_DETAIL_RUNS + 5 });
    expect(detail.runs).toHaveLength(MAX_DETAIL_RUNS);
    expect(detail.runs[0]!.runId).toBe(`r${MAX_DETAIL_RUNS + 4}`);
  });

  it('lists open runs apart from finished ones and keeps them out of the outcome totals', () => {
    const sessions = [
      ...SESSIONS,
      makeSummary({
        sessionId: 's4',
        openSkillRuns: [
          makeOpenRun({ runId: 'early', hash: B, startedAt: 41_000, costUsd: 5 }),
          makeOpenRun({ runId: 'late', startedAt: 42_000, lastActivityAt: 43_000 }),
        ],
      }),
    ];
    const detail = buildSkillDetail(sessions, WINDOW, 'review');
    expect(detail.skill).toMatchObject({ runs: 3, openRuns: 2, lastRunAt: 43_000 });
    expect(detail.skill?.costPerRunUsd).toBeCloseTo(0.8 / 3);
    expect(detail.openRuns.map((r) => [r.runId, r.sessionId])).toEqual([
      ['late', 's4'],
      ['early', 's4'],
    ]);
    expect(detail.runs.map((r) => r.runId)).toEqual(['d', 'b', 'a']);
    expect(detail.versions.map((v) => [v.hash, v.runs, v.openRuns])).toEqual([
      [null, 0, 1],
      [B, 2, 1],
      ['aaaaaaaaaaaa', 1, 0],
    ]);
    expect(detail.versions[1]!.costPerRunUsd).toBeCloseTo(0.3);
  });

  it('returns a skill whose only run is open', () => {
    const open = [makeSummary({ openSkillRuns: [makeOpenRun({ skillName: 'live' })] })];
    const detail = buildSkillDetail(open, WINDOW, 'live');
    expect(detail.skill).toMatchObject({ runs: 0, openRuns: 1 });
    expect(detail.openRuns.map((r) => r.runId)).toEqual(['run-1']);
  });

  it('returns no skill for a name with no runs in the window', () => {
    const none = { skill: null, versions: [], runs: [], openRuns: [] };
    expect(buildSkillDetail(SESSIONS, WINDOW, 'missing')).toMatchObject(none);
  });
});

describe('GET /api/skills', () => {
  let dir: string;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'skills-route-'));
  });

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  async function get(url: string): Promise<{ status: number; body: Record<string, unknown> }> {
    let status = 0;
    let body = '';
    const res = {
      writeHead: (s: number) => {
        status = s;
      },
      setHeader: () => undefined,
      end: (chunk?: string) => {
        if (chunk) body += chunk;
      },
      headersSent: false,
    } as unknown as ServerResponse;
    await createApiHandler({ sessionStore: new SessionStore({ storagePath: dir }) })(
      { method: 'GET', url } as IncomingMessage,
      res,
    );
    return { status, body: JSON.parse(body) as Record<string, unknown> };
  }

  it('reads the runs saved in session files, inside the requested window', async () => {
    const now = Date.now();
    saveAsWriter(
      new SessionStore({ storagePath: dir }),
      makeSummary({
        startTime: now - 40 * DAY_MS,
        endTime: now,
        skillRuns: [
          makeRun({ runId: 'recent', startedAt: now - 1_000, endedAt: now }),
          makeRun({ runId: 'old', startedAt: now - 40 * DAY_MS, endedAt: now - 40 * DAY_MS }),
        ],
      }),
    );

    const [listed] = (await get('/api/sessions')).body as unknown as Array<object>;
    expect(listed).not.toHaveProperty('skillRuns');
    const week = await get('/api/skills?days=7');
    expect(week.status).toBe(200);
    expect(week.body).toMatchObject({ windowDays: 7, totalRuns: 1 });

    const detail = await get('/api/skills?days=90&skill=review');
    expect((detail.body.runs as Array<{ runId: string }>).map((r) => r.runId)).toEqual([
      'recent',
      'old',
    ]);
  });

  it('lists a run that is still open, and that run once when it closes', async () => {
    const now = Date.now();
    const session = { startTime: now - 1_000, endTime: now };
    const open = makeOpenRun({ runId: 'live', startedAt: now - 1_000, lastActivityAt: now });
    saveAsWriter(
      new SessionStore({ storagePath: dir }),
      makeSummary({ ...session, openSkillRuns: [open] }),
    );
    expect((await get('/api/skills?days=7')).body).toMatchObject({ totalRuns: 0, openRuns: 1 });
    const [listed] = (await get('/api/sessions')).body as unknown as Array<object>;
    expect(listed).not.toHaveProperty('openSkillRuns');

    saveAsWriter(
      new SessionStore({ storagePath: dir }),
      makeSummary({ ...session, skillRuns: [makeRun({ runId: 'live', endedAt: now })] }),
    );
    expect((await get('/api/skills?days=7')).body).toMatchObject({ totalRuns: 1, openRuns: 0 });
  });

  it('defaults to 30 days and clamps the window to 90', async () => {
    expect((await get('/api/skills')).body.windowDays).toBe(30);
    expect((await get('/api/skills?days=500')).body.windowDays).toBe(90);
  });
});
