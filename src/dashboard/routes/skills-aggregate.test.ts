import { IncomingMessage, ServerResponse } from 'node:http';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { saveAsWriter } from '../../__test-utils__/save-as-writer.js';
import { makePersistedRun as makeRun } from '../../__test-utils__/skill-runs.js';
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

  it('returns an empty table when no session holds runs', () => {
    const empty = { sessionCount: 1, totalRuns: 0, skills: [] };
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

  it('returns no skill for a name with no runs in the window', () => {
    const none = { skill: null, versions: [], runs: [] };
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

  it('defaults to 30 days and clamps the window to 90', async () => {
    expect((await get('/api/skills')).body.windowDays).toBe(30);
    expect((await get('/api/skills?days=500')).body.windowDays).toBe(90);
  });
});
